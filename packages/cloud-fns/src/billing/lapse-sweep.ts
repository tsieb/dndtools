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
//     skipped, and in enforce mode its stale record is dropped.
//   • More due accounts than `LAPSE_PURGE_MAX_ACCOUNTS` means something upstream is wrong (for
//     example a bad price config downgrading everyone), so an enforce run deletes NOTHING and fails
//     loudly (the Lambda-errors alarm) until an operator looks and raises the limit.
//   • Each purge runs in bounded pages under the Lambda's time budget and resumes on the next run.
//   • Only the account's primary vault, addressed from a validated account id, is ever touched.
import type { Context } from 'aws-lambda';
import { CLOUD_RETENTION_DAYS, CLOUD_RETENTION_MS } from '@dndtools/core';
import { deleteItem, getItem, queryPartition } from '../lib/aws.ts';
import { purgeLapsedVault, type LapsePurgeResult } from '../sync/vault-purge.ts';
import { CLOUD_LAPSE_PK, rowHasPaidPlan } from './lapse.ts';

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

	// Everything that lapsed at or before the cutoff: `<lapsedAt>#<sub>` sorts by time, and '#' sorts
	// below '￿', so the upper bound includes a lapse at exactly the cutoff (the 30-day boundary).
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
		if (remainingMs() < TIME_RESERVE_MS) {
			summary.stoppedForTime = true;
			break;
		}
		const sub = SUB_RE.test(record.sub ?? '') ? record.sub : '';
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
			console.log('lapse record no longer applies', context);
			if (mode === 'enforce') {
				await deleteItem(config.appTable, { pk: CLOUD_LAPSE_PK, sk: record.sk });
				summary.recordsDropped += 1;
			}
			continue;
		}
		if (mode === 'dry-run') {
			summary.wouldPurge += 1;
			console.log('lapse sweep WOULD delete this cloud copy (dry run)', context);
			continue;
		}

		const result: LapsePurgeResult = await purgeLapsedVault(
			config.syncTable,
			config.bucket,
			sub,
			record.lapsedAt,
			() => remainingMs() >= TIME_RESERVE_MS,
		);
		console.log('lapse sweep purge', { ...context, result: result.state, deleted: result.deleted });
		if (result.state === 'in-progress') {
			summary.inProgress += 1;
			summary.stoppedForTime = true;
			break;
		}
		if (result.state === 'account-deletion-in-progress') {
			// The account is being deleted; that flow finishes the purge and the next run drops this.
			summary.deferredToAccountDeletion += 1;
			continue;
		}
		summary.purged += 1;
		await deleteItem(config.appTable, { pk: CLOUD_LAPSE_PK, sk: record.sk });
		summary.recordsDropped += 1;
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
