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
//     Account deletion may take over a lapse purge at any point; a lapse purge never takes over, or
//     finishes, an account deletion's fence.
import {
	batchDeleteItems,
	deleteItemConditional,
	getItem,
	putItemConditional,
	queryPartition,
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
	| { state: 'account-deletion-in-progress'; deleted: 0 };

/**
 * Purge a lapsed account's primary vault, fencing writes for the duration. `shouldContinue` is
 * asked before every page (the sweep's time budget). Idempotent: a re-run resumes an unfinished
 * purge, and a run over an already-empty vault just sets and lifts the fence.
 */
export async function purgeLapsedVault(
	table: string,
	bucket: string,
	sub: string,
	lapsedAt: string,
	shouldContinue: () => boolean,
	nowIso: string = new Date().toISOString(),
): Promise<LapsePurgeResult> {
	const { pk, prefix } = primaryVaultLocation(sub);
	const usageKey = { vaultId: pk, sk: USAGE_SK };
	const fenced = await putItemConditional(
		table,
		{
			...usageKey,
			storedBytes: 0,
			operationCount: 0,
			state: 'deleting',
			purgeReason: LAPSE_PURGE_REASON,
			lapsedAt,
			schemaVersion: 1,
			updatedAt: nowIso,
		},
		{
			expression:
				'attribute_not_exists(#vault) OR #state = :active OR (#state = :deleting AND #reason = :lapsed)',
			names: { '#vault': 'vaultId', '#state': 'state', '#reason': 'purgeReason' },
			values: { ':active': 'active', ':deleting': 'deleting', ':lapsed': LAPSE_PURGE_REASON },
		},
	);
	if (!fenced) return { state: 'account-deletion-in-progress', deleted: 0 };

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
		names: { '#state': 'state', '#reason': 'purgeReason' },
		values: { ':deleting': 'deleting', ':lapsed': LAPSE_PURGE_REASON },
	});
	if (!lifted) {
		const marker = await getItem(table, usageKey, true);
		if (marker && marker.purgeReason !== LAPSE_PURGE_REASON)
			return { state: 'account-deletion-in-progress', deleted: 0 };
		throw new Error('lapse purge fence changed unexpectedly');
	}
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
