// The ONE physical purge of a vault's cloud copy, shared by account deletion (DELETE /vaults/{id}
// in sync/handler.ts) and the RC-CLD-2.9 lapse sweep (billing/lapse-sweep.ts).
//
// A purge removes, in bounded pages, every index row in the vault's DynamoDB partition (operation
// rows, the snapshot pointer, the privacy-mode registration) and every S3 version and delete marker
// below the vault's ciphertext prefix. It is fenced by the vault's `usage#quota` row: while that row
// is not `active`, every ciphertext and consent write is refused (sync/vault-usage.ts), so nothing
// can be added behind the purge. The two callers differ only in how the fence ends:
//
//   • Account deletion leaves a `deleted` proof marker (45-day TTL) that the app-api checks before it
//     removes the login; stale clients can never recreate data.
//   • A lapse purge (`purgeReason: plan-lapsed`) removes the fence once the vault is empty, so the
//     account (which stays, with its login and local vaults) can sync again if it subscribes later.
//     Its deletion begins only through one transaction that re-checks the entitlement row and
//     stamps the fence `deletionStartedAt`; before that the fence can be lifted with nothing
//     deleted, after it the purge is always finished. Every lapse fence has an in-flight record
//     (`LAPSE_PURGES_PK`) so the sweep can always find and resolve it, even after a resubscription
//     cleared the app-table lapse record. Account deletion may take over a lapse purge at any
//     point; a lapse purge never takes over, or finishes, an account deletion's fence.
import {
	batchDeleteItems,
	deleteItem,
	deleteItemConditional,
	getItem,
	guardedPut,
	putItem,
	putItemConditional,
	queryPartition,
	type RowGuard,
} from '../lib/aws.ts';
import { deleteObjectVersionsPage } from '../lib/s3.ts';

export const USAGE_SK = 'usage#quota';
export const MAX_DELETE_ROWS = 500;
export const LAPSE_PURGE_REASON = 'plan-lapsed';

/** The only vault id the service accepts (sync/handler.ts `requireVaultId`). */
export const PRIMARY_VAULT_ID = 'primary';
/** Cognito subs are UUIDs; anything with a separator could widen a key prefix. Fail closed. */
const SUB_RE = /^[A-Za-z0-9-]{1,128}$/;

export function primaryVaultLocation(sub: string): { pk: string; prefix: string } {
	if (!SUB_RE.test(sub)) throw new Error('refusing to address a vault for a malformed account id');
	return { pk: `${sub}#${PRIMARY_VAULT_ID}`, prefix: `${sub}/${PRIMARY_VAULT_ID}/` };
}

/**
 * Remove one bounded page of a FENCED vault: up to MAX_DELETE_ROWS index rows (never the usage
 * fence itself) and one page of S3 versions. Physically deletes exact versions instead of adding
 * delete markers; starting from the S3 prefix also catches versions left by a write that failed
 * before its DynamoDB commit. Callers repeat until `hasMore` is false.
 */
export async function purgeVaultPage(
	table: string,
	bucket: string,
	pk: string,
	prefix: string,
): Promise<{ deleted: number; hasMore: boolean }> {
	const rows = await queryPartition(
		table,
		{ name: 'vaultId', value: pk },
		undefined,
		MAX_DELETE_ROWS + 2,
		MAX_DELETE_ROWS + 2,
		true,
	);
	const dataRows = rows.filter((row) => row.sk !== USAGE_SK);
	const page = dataRows.slice(0, MAX_DELETE_ROWS);
	const versions = await deleteObjectVersionsPage(bucket, prefix);
	await batchDeleteItems(
		table,
		page.map((row) => ({ vaultId: pk, sk: row.sk })),
	);
	return {
		deleted: page.length + versions.deleted,
		hasMore: dataRows.length > MAX_DELETE_ROWS || versions.hasMore,
	};
}

export type LapsePurgeResult =
	/** Every row and object is gone and the fence is lifted. */
	| { state: 'purged'; deleted: number }
	/** The budget ran out with more to delete; the fence stays and the next run continues. */
	| { state: 'in-progress'; deleted: number }
	/** Account deletion owns this vault's fence; it finishes the purge itself. */
	| { state: 'account-deletion-in-progress'; deleted: 0 }
	/** The lapse no longer applied when deletion was to begin: fence lifted, nothing deleted. */
	| { state: 'cancelled'; deleted: 0 };

export type LapseFenceRelease =
	/** No lapse fence of this purge was left on the vault (only its in-flight record went). */
	| { state: 'none'; deleted: 0 }
	/** Deletion had not begun: the fence is lifted and nothing was deleted. */
	| { state: 'released'; deleted: 0 }
	/** Deletion had begun, so it was finished (a half-deleted copy is never reopened). */
	| { state: 'purged'; deleted: number }
	| { state: 'in-progress'; deleted: number };

/**
 * In-flight lapse purges, one row per account (`sk` = sub), in the sync table. Written BEFORE a
 * lapse fence goes up and removed only after it is gone, so a fence can always be found again
 * even when the account resubscribes and its app-table lapse record is cleared. Vault partition
 * keys always end in `#primary`, so this key can never collide with a vault.
 */
export const LAPSE_PURGES_PK = 'cloud-lapse-purges';

const LAPSE_FENCE = {
	names: { '#state': 'state', '#reason': 'purgeReason' },
	values: { ':deleting': 'deleting', ':lapsed': LAPSE_PURGE_REASON },
};

const isLapseFence = (row: Record<string, string> | undefined): row is Record<string, string> =>
	row?.state === 'deleting' && row.purgeReason === LAPSE_PURGE_REASON;
/** Deletion has begun under this fence: the guarded start committed. */
const deletionBegun = (row: Record<string, string> | undefined) =>
	isLapseFence(row) && Boolean(row.deletionStartedAt);

const inFlightKey = (sub: string) => ({ vaultId: LAPSE_PURGES_PK, sk: sub });

/**
 * Lift a lapse fence on which deletion has NOT begun (always safe: nothing was deleted under it,
 * and the sync API still refuses writes from an account without a paid plan).
 */
async function liftUnstartedFence(
	table: string,
	usageKey: Record<string, string>,
): Promise<boolean> {
	return deleteItemConditional(table, usageKey, {
		expression: '#state = :deleting AND #reason = :lapsed AND attribute_not_exists(#started)',
		names: { ...LAPSE_FENCE.names, '#started': 'deletionStartedAt' },
		values: LAPSE_FENCE.values,
	});
}

/** Page out a fenced vault, then lift the fence and clear the in-flight record. */
async function finishLapsePurge(
	table: string,
	bucket: string,
	sub: string,
	shouldContinue: () => boolean,
): Promise<
	| { state: 'purged' | 'in-progress'; deleted: number }
	| { state: 'account-deletion-in-progress'; deleted: 0 }
> {
	const { pk, prefix } = primaryVaultLocation(sub);
	const usageKey = { vaultId: pk, sk: USAGE_SK };
	let deleted = 0;
	let hasMore = true;
	while (hasMore && shouldContinue()) {
		const page = await purgeVaultPage(table, bucket, pk, prefix);
		deleted += page.deleted;
		hasMore = page.hasMore;
	}
	if (hasMore) return { state: 'in-progress', deleted };

	// Lift the fence only if it is still ours: account deletion may have taken it over meanwhile.
	const lifted = await deleteItemConditional(table, usageKey, {
		expression: '#state = :deleting AND #reason = :lapsed',
		...LAPSE_FENCE,
	});
	if (!lifted) {
		const marker = await getItem(table, usageKey, true);
		if (marker && marker.purgeReason !== LAPSE_PURGE_REASON) {
			await deleteItem(table, inFlightKey(sub));
			return { state: 'account-deletion-in-progress', deleted: 0 };
		}
		throw new Error('lapse purge fence changed unexpectedly');
	}
	await deleteItem(table, inFlightKey(sub));
	// Prove it: a strongly consistent read of the partition finds nothing left behind.
	const left = await queryPartition(table, { name: 'vaultId', value: pk }, undefined, 1, 1, true);
	if (left.length > 0) {
		// Only a fresh `usage#quota` from a resubscribed account's first write can appear here.
		if (left.every((row) => row.sk === USAGE_SK && row.state === 'active'))
			return { state: 'purged', deleted };
		throw new Error('lapse purge left index rows behind');
	}
	return { state: 'purged', deleted };
}

/**
 * Purge a lapsed account's primary vault, fencing writes for the duration. `shouldContinue` is
 * asked before every page (the sweep's time budget). Idempotent: a re-run resumes an unfinished
 * purge, and a run over an already-empty vault just sets and lifts the fence.
 *
 * `stillLapsed` is the caller's condition that the account is still due for this purge (its
 * entitlement row, in the app table). Deletion begins only through ONE transaction that checks it
 * and marks the fence `deletionStartedAt`, so a resubscription that commits before that moment
 * cancels the purge (the fence is lifted, nothing is deleted), and one after it finds deletion
 * already under way. Once begun, a purge is always finished, never reopened half-deleted.
 */
export async function purgeLapsedVault(
	table: string,
	bucket: string,
	sub: string,
	lapsedAt: string,
	stillLapsed: RowGuard,
	shouldContinue: () => boolean,
	nowIso: string = new Date().toISOString(),
): Promise<LapsePurgeResult> {
	const { pk } = primaryVaultLocation(sub);
	const usageKey = { vaultId: pk, sk: USAGE_SK };
	const current = await getItem(table, usageKey, true);
	if (current && current.state !== 'active' && !isLapseFence(current))
		return { state: 'account-deletion-in-progress', deleted: 0 };

	if (!deletionBegun(current)) {
		// 1. Record the in-flight purge, so its fence can always be found and resolved.
		await putItem(table, { ...inFlightKey(sub), sub, lapsedAt, recordedAt: nowIso });
		// 2. Fence: from here no ciphertext or consent write is accepted (sync/vault-usage.ts).
		const fence = {
			...usageKey,
			storedBytes: 0,
			operationCount: 0,
			state: 'deleting',
			purgeReason: LAPSE_PURGE_REASON,
			lapsedAt,
			schemaVersion: 1,
			updatedAt: nowIso,
		};
		const fenced = await putItemConditional(table, fence, {
			expression:
				'attribute_not_exists(#vault) OR #state = :active OR (#state = :deleting AND #reason = :lapsed AND attribute_not_exists(#started))',
			names: { ...LAPSE_FENCE.names, '#vault': 'vaultId', '#started': 'deletionStartedAt' },
			values: { ...LAPSE_FENCE.values, ':active': 'active' },
		});
		if (!fenced) {
			const marker = await getItem(table, usageKey, true);
			if (marker && !isLapseFence(marker)) {
				await deleteItem(table, inFlightKey(sub));
				return { state: 'account-deletion-in-progress', deleted: 0 };
			}
			throw new Error('lapse purge fence could not be established');
		}
		// 3. Begin deletion only while the account is still lapsed: one transaction across the app
		//    table (entitlement) and this one (fence), so no resubscription can slip in between.
		const begun = await guardedPut(
			table,
			{ ...fence, deletionStartedAt: nowIso },
			{
				expression:
					'#state = :deleting AND #reason = :lapsed AND #lapsedAt = :lapsedAt AND attribute_not_exists(#started)',
				names: { ...LAPSE_FENCE.names, '#lapsedAt': 'lapsedAt', '#started': 'deletionStartedAt' },
				values: { ...LAPSE_FENCE.values, ':lapsedAt': lapsedAt },
			},
			stillLapsed,
		);
		if (!begun) {
			const marker = await getItem(table, usageKey, true);
			if (marker && !isLapseFence(marker)) {
				await deleteItem(table, inFlightKey(sub));
				return { state: 'account-deletion-in-progress', deleted: 0 };
			}
			if (deletionBegun(marker)) throw new Error('lapse purge fence changed unexpectedly');
			// The account is no longer lapsed (or no longer this lapse): stand down untouched.
			await liftUnstartedFence(table, usageKey);
			await deleteItem(table, inFlightKey(sub));
			return { state: 'cancelled', deleted: 0 };
		}
	}
	return finishLapsePurge(table, bucket, sub, shouldContinue);
}

/**
 * Resolve an in-flight lapse purge whose lapse NO LONGER applies (the account subscribed again,
 * lapsed again later, or was deleted): lift a fence on which deletion had not begun, or finish a
 * deletion that had (its copy is already partly gone; finishing leaves an empty vault the account
 * can sync into again). Never touches an account deletion's fence. Clears the in-flight record.
 */
export async function releaseLapseFence(
	table: string,
	bucket: string,
	sub: string,
	shouldContinue: () => boolean,
): Promise<LapseFenceRelease> {
	const { pk } = primaryVaultLocation(sub);
	const usageKey = { vaultId: pk, sk: USAGE_SK };
	const current = await getItem(table, usageKey, true);
	if (deletionBegun(current)) {
		const finished = await finishLapsePurge(table, bucket, sub, shouldContinue);
		return finished.state === 'account-deletion-in-progress'
			? { state: 'none', deleted: 0 }
			: finished;
	}
	const released = isLapseFence(current) && (await liftUnstartedFence(table, usageKey));
	await deleteItem(table, inFlightKey(sub));
	return released ? { state: 'released', deleted: 0 } : { state: 'none', deleted: 0 };
}

/** The in-flight lapse purges recorded in the sync table (normally none, at most a handful). */
export async function listInFlightLapsePurges(
	table: string,
	limit: number,
): Promise<Array<Record<string, string>>> {
	return queryPartition(
		table,
		{ name: 'vaultId', value: LAPSE_PURGES_PK },
		undefined,
		100,
		limit,
		true,
	);
}
