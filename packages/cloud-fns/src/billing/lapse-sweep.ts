// RC-CLD-2.9 — the scheduled LAPSE SWEEP. Deletes the encrypted cloud copy of a vault once its
// paid plan has been over for CLOUD_RETENTION_DAYS (the number the Terms print), unless the
// account subscribed again or was deleted first. The account, its login and every local vault stay.
//
// Runs once a day from EventBridge, in the sync-api stack (it needs the ciphertext bucket), with a
// role that can read the lapse index and entitlement rows, delete lapse records, and purge vaults.
//
// SAFE BY DEFAULT. `LAPSE_PURGE_MODE` (a stage setting; see docs/runbooks/stripe-billing.md):
//   • off      — the schedule is disabled and an invocation does nothing. The template default,
//                and production's value until the operator sets it explicitly.
//   • dry-run  — reads and logs what it WOULD delete and changes nothing at all. Dev's default.
//   • enforce  — deletes. A manual invocation with `{"dryRun": true}` still only reads.
// Any other value is treated as off.
//
// SAFETY LIMITS on every run:
//   • The lapse index is only a pointer. Before anything is deleted the entitlement row is re-read
//     (strongly consistent) and must still be on the free plan, not deleted, and name the SAME
//     lapse time; the time must be at least CLOUD_RETENTION_DAYS in the past. Anything else is
//     skipped, and in enforce mode its stale record is dropped. The same condition is checked
//     again, atomically, by the transaction that begins deletion (after the vault is fenced), so a
//     resubscription that lands while the sweep works cancels the purge with nothing deleted.
//   • Every run first resolves IN-FLIGHT purges (sync/vault-purge.ts): a purge still due is
//     resumed; one whose lapse no longer applies (resubscribed, lapsed again, deleted) has its
//     fence lifted, or its already-begun deletion finished, so a paid account is never left fenced.
//   • More due accounts than `LAPSE_PURGE_MAX_ACCOUNTS` means something upstream is wrong (for
//     example a bad price config downgrading everyone), so an enforce run deletes NOTHING and fails
//     loudly (the Lambda-errors alarm) until an operator looks and raises the limit.
//   • Each purge runs in bounded pages under the Lambda's time budget and resumes on the next run.
//   • Only the account's primary vault, addressed from a validated account id, is ever touched.
import type { Context } from 'aws-lambda';
import { CLOUD_RETENTION_DAYS, CLOUD_RETENTION_MS } from '@dndtools/core';
import { deleteItem, getItem, queryPartition, type RowGuard } from '../lib/aws.ts';
import {
	LAPSE_PURGES_PK,
	listInFlightLapsePurges,
	purgeLapsedVault,
	releaseLapseFence,
	type LapsePurgeResult,
} from '../sync/vault-purge.ts';
import { CLOUD_LAPSE_PK, PAID_PLAN_IDS, cloudLapseSk, rowHasPaidPlan } from './lapse.ts';

export type LapsePurgeMode = 'off' | 'dry-run' | 'enforce';

export interface SweepConfig {
	mode: LapsePurgeMode;
	appTable: string;
	syncTable: string;
	bucket: string;
	maxAccounts: number;
}

export type Decision =
	| 'purge'
	| 'not-due'
	| 'resubscribed'
	| 'superseded'
	| 'account-deleted'
	| 'invalid-record';

export interface SweepSummary {
	mode: LapsePurgeMode;
	retentionDays: number;
	cutoff: string;
	due: number;
	refused?: 'too-many-due';
	decisions: Partial<Record<Decision, number>>;
	purged: number;
	/** Purges called off because the lapse stopped applying before deletion began. */
	cancelled: number;
	/** In-flight purges found at the start of the run (normally 0, or 1 resuming). */
	inFlight: number;
	/** Lapse fences resolved for accounts the lapse no longer applies to. */
	fencesReleased: number;
	inProgress: number;
	deferredToAccountDeletion: number;
	wouldPurge: number;
	recordsDropped: number;
	stoppedForTime: boolean;
}

const DEFAULT_MAX_ACCOUNTS = 25;
const HARD_MAX_ACCOUNTS = 500;
/** Stop starting work when less than this is left; a purge page takes a few seconds at most. */
const TIME_RESERVE_MS = 60_000;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SUB_RE = /^[A-Za-z0-9-]{1,128}$/;

export function parseMode(raw: string | undefined): LapsePurgeMode {
	return raw === 'dry-run' || raw === 'enforce' ? raw : 'off';
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SweepConfig {
	const max = Number(env.LAPSE_PURGE_MAX_ACCOUNTS);
	return {
		mode: parseMode(env.LAPSE_PURGE_MODE),
		appTable: env.APP_TABLE ?? '',
		syncTable: env.SYNC_OPS_TABLE ?? '',
		bucket: env.CIPHERTEXT_BUCKET ?? '',
		maxAccounts:
			Number.isSafeInteger(max) && max > 0
				? Math.min(max, HARD_MAX_ACCOUNTS)
				: DEFAULT_MAX_ACCOUNTS,
	};
}

/**
 * Pure: what to do with one lapse record, given the entitlement row as it is NOW. Only `purge`
 * leads to a deletion; `not-due` keeps the record; everything else drops it.
 */
export function decide(
	record: Record<string, string>,
	entitlement: Record<string, string> | undefined,
	nowMs: number,
): Decision {
	const { sub, lapsedAt } = record;
	if (
		!sub ||
		!SUB_RE.test(sub) ||
		!lapsedAt ||
		!ISO_RE.test(lapsedAt) ||
		record.sk !== `${lapsedAt}#${sub}`
	)
		return 'invalid-record';
	if (!entitlement || entitlement.deletedAt) return 'account-deleted';
	if (rowHasPaidPlan(entitlement) || !entitlement.cloudLapsedAt) return 'resubscribed';
	if (entitlement.cloudLapsedAt !== lapsedAt) return 'superseded';
	const lapsedMs = Date.parse(lapsedAt);
	if (!Number.isFinite(lapsedMs) || nowMs - lapsedMs < CLOUD_RETENTION_MS) return 'not-due';
	return 'purge';
}

/**
 * `decide`'s entitlement conditions as a DynamoDB condition on the entitlement row: still not
 * deleted, still naming THIS lapse, still not on a paid plan. Deletion begins only in a
 * transaction that checks it (sync/vault-purge.ts `purgeLapsedVault`).
 */
export function stillLapsedGuard(appTable: string, sub: string, lapsedAt: string): RowGuard {
	const paid = PAID_PLAN_IDS.map((_, i) => `:paid${i}`);
	return {
		table: appTable,
		key: { pk: `account#${sub}`, sk: 'entitlement' },
		condition: {
			expression: `attribute_not_exists(#deletedAt) AND #lapsedAt = :lapsedAt AND NOT (#plan IN (${paid.join(', ')}))`,
			names: { '#deletedAt': 'deletedAt', '#lapsedAt': 'cloudLapsedAt', '#plan': 'plan' },
			values: {
				':lapsedAt': lapsedAt,
				...Object.fromEntries(PAID_PLAN_IDS.map((plan, i) => [paid[i], plan])),
			},
		},
	};
}

const short = (sub: string | undefined) => (sub ?? '').slice(0, 8);

export async function runSweep(
	config: SweepConfig,
	options: { nowMs?: number; dryRun?: boolean; remainingMs?: () => number } = {},
): Promise<SweepSummary> {
	const nowMs = options.nowMs ?? Date.now();
	const remainingMs = options.remainingMs ?? (() => Number.POSITIVE_INFINITY);
	const mode: LapsePurgeMode =
		config.mode === 'enforce' && options.dryRun ? 'dry-run' : config.mode;
	const cutoff = new Date(nowMs - CLOUD_RETENTION_MS).toISOString();
	const summary: SweepSummary = {
		mode,
		retentionDays: CLOUD_RETENTION_DAYS,
		cutoff,
		due: 0,
		decisions: {},
		purged: 0,
		cancelled: 0,
		inFlight: 0,
		fencesReleased: 0,
		inProgress: 0,
		deferredToAccountDeletion: 0,
		wouldPurge: 0,
		recordsDropped: 0,
		stoppedForTime: false,
	};
	if (mode === 'off') {
		console.log('lapse sweep is off; nothing read or changed', { mode: config.mode });
		return summary;
	}
	if (!config.appTable || !config.syncTable || !config.bucket)
		throw new Error('lapse sweep is missing its table or bucket configuration');

	const hasTime = () => remainingMs() >= TIME_RESERVE_MS;
	const dropRecord = async (record: Record<string, string>) => {
		await deleteItem(config.appTable, { pk: CLOUD_LAPSE_PK, sk: record.sk! });
		summary.recordsDropped += 1;
	};
	/** Purge one due account. Returns false when the run must stop (time budget spent). */
	const purge = async (
		sub: string,
		record: Record<string, string>,
		context: Record<string, unknown>,
	): Promise<boolean> => {
		const result: LapsePurgeResult = await purgeLapsedVault(
			config.syncTable,
			config.bucket,
			sub,
			record.lapsedAt!,
			stillLapsedGuard(config.appTable, sub, record.lapsedAt!),
			hasTime,
		);
		console.log('lapse sweep purge', { ...context, result: result.state, deleted: result.deleted });
		if (result.state === 'in-progress') {
			summary.inProgress += 1;
			summary.stoppedForTime = true;
			return false;
		}
		if (result.state === 'account-deletion-in-progress') {
			// The account is being deleted; that flow finishes the purge and the next run drops this.
			summary.deferredToAccountDeletion += 1;
			return true;
		}
		// Purged, or cancelled because the lapse stopped applying first: either way the record goes.
		if (result.state === 'cancelled') summary.cancelled += 1;
		else summary.purged += 1;
		await dropRecord(record);
		return true;
	};

	// 1. In-flight purges. Each has a fence on its vault; its app-table lapse record may already be
	//    gone (a resubscription clears it), so these are found from the sync table instead.
	const inFlight = await listInFlightLapsePurges(config.syncTable, HARD_MAX_ACCOUNTS);
	summary.inFlight = inFlight.length;
	for (const marker of inFlight) {
		if (!hasTime()) {
			summary.stoppedForTime = true;
			break;
		}
		const record: Record<string, string> = {
			pk: CLOUD_LAPSE_PK,
			sk: cloudLapseSk(marker.lapsedAt ?? '', marker.sub ?? ''),
			sub: marker.sub ?? '',
			lapsedAt: marker.lapsedAt ?? '',
		};
		const sub = SUB_RE.test(record.sub!) && marker.sk === record.sub ? record.sub! : '';
		const entitlement = sub
			? await getItem(config.appTable, { pk: `account#${sub}`, sk: 'entitlement' }, true)
			: undefined;
		const decision = sub ? decide(record, entitlement, nowMs) : 'invalid-record';
		const context = { sub: short(record.sub), lapsedAt: record.lapsedAt, decision, mode };
		console.log('lapse sweep found an in-flight purge', context);
		if (mode !== 'enforce' || decision === 'not-due') continue;
		if (decision === 'invalid-record') {
			console.error('in-flight lapse purge record is malformed', context);
			await deleteItem(config.syncTable, { vaultId: LAPSE_PURGES_PK, sk: marker.sk! });
			continue;
		}
		if (decision === 'purge') {
			if (!(await purge(sub, record, context))) break;
			continue;
		}
		// The lapse no longer applies: lift the fence (or finish a deletion already begun).
		const released = await releaseLapseFence(config.syncTable, config.bucket, sub, hasTime);
		console.log('lapse sweep released an in-flight purge', {
			...context,
			result: released.state,
			deleted: released.deleted,
		});
		if (released.state === 'in-progress') {
			summary.inProgress += 1;
			summary.stoppedForTime = true;
			break;
		}
		if (released.state !== 'none') summary.fencesReleased += 1;
	}
	if (summary.stoppedForTime) {
		console.log('lapse sweep finished', summary);
		return summary;
	}

	// 2. Everything that lapsed at or before the cutoff: `<lapsedAt>#<sub>` sorts by time, and '#'
	//    sorts below '￿', so the upper bound includes a lapse at exactly the cutoff (the
	//    30-day boundary).
	const due = await queryPartition(
		config.appTable,
		{ name: 'pk', value: CLOUD_LAPSE_PK },
		{ name: 'sk', lo: '0', hi: `${cutoff}#￿` },
		100,
		config.maxAccounts + 1,
		true,
	);
	summary.due = due.length;
	if (due.length > config.maxAccounts) {
		summary.refused = 'too-many-due';
		const message = `lapse sweep refused: more than ${config.maxAccounts} accounts are due at once`;
		if (mode === 'enforce') {
			console.error(message, { cutoff });
			throw new Error(message);
		}
		console.warn(`${message} (dry run continues read-only over the first ${config.maxAccounts})`);
	}

	for (const record of due.slice(0, config.maxAccounts)) {
		if (!hasTime()) {
			summary.stoppedForTime = true;
			break;
		}
		const sub = SUB_RE.test(record.sub ?? '') ? record.sub! : '';
		const entitlement = sub
			? await getItem(config.appTable, { pk: `account#${sub}`, sk: 'entitlement' }, true)
			: undefined;
		const decision = decide(record, entitlement, nowMs);
		summary.decisions[decision] = (summary.decisions[decision] ?? 0) + 1;
		const context = { sub: short(record.sub), lapsedAt: record.lapsedAt, decision, mode };

		if (decision === 'invalid-record') console.error('lapse record is malformed', context);
		if (decision === 'not-due') {
			console.log('lapse record not due yet', context);
			continue;
		}
		if (decision !== 'purge') {
			// Any fence this lapse left was resolved above from its in-flight record.
			console.log('lapse record no longer applies', context);
			if (mode === 'enforce') await dropRecord(record);
			continue;
		}
		if (mode === 'dry-run') {
			summary.wouldPurge += 1;
			console.log('lapse sweep WOULD delete this cloud copy (dry run)', context);
			continue;
		}
		if (!(await purge(sub, record, context))) break;
	}
	console.log('lapse sweep finished', summary);
	return summary;
}

/** EventBridge schedule target. A manual `{"dryRun": true}` invocation only reads. */
export const handler = async (
	event: { dryRun?: unknown } | undefined,
	context?: Pick<Context, 'getRemainingTimeInMillis'>,
): Promise<SweepSummary> =>
	runSweep(configFromEnv(), {
		dryRun: event?.dryRun === true,
		remainingMs: context ? () => context.getRemainingTimeInMillis() : undefined,
	});
