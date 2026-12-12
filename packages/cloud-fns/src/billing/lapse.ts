// RC-CLD-2.9 — recording WHEN a paid plan ended, so the cloud copy can be deleted on time.
//
// The Terms promise that the encrypted cloud copy of a vault is kept for CLOUD_RETENTION_DAYS after
// the plan ends and then deleted, unless the account subscribes again or is deleted first. The
// entitlement write paths (the Stripe webhook, and the preview route on dev) call into this module:
//
//   • A row that granted a paid plan and now does not gets `cloudLapsedAt` (ISO time the plan ended:
//     the subscription's `ended_at` when Stripe has one, otherwise now). A lapse record is written
//     to the `cloud-lapse` partition FIRST, keyed by that time, so the scheduled sweep can find
//     everything due with one range query and never has to scan the table.
//   • Later non-granting writes carry `cloudLapsedAt` forward unchanged (the clock never restarts).
//   • A granting write drops it (resubscribing cancels the deletion) and removes the lapse record.
//   • An account that never had a paid plan never gets one: there is nothing to delete.
//
// The entitlement row is the truth; the lapse record is only an index into it. The sweep
// (billing/lapse-sweep.ts) re-reads the row and acts only when the row still names the same lapse,
// so a record left behind by a failed or stale write is harmless and is cleaned up on the next run.
// No @dndtools/core import here: this module rides in the webhook bundle, which stays lean. The
// retention period itself (CLOUD_RETENTION_DAYS) is applied by the sweep and the entitlement read.
import { deleteItem, putItem } from '../lib/aws.ts';

export const CLOUD_LAPSE_PK = 'cloud-lapse';
/** `<lapsedAt ISO>#<sub>` sorts by lapse time, so "due by T" is a range query. */
export const cloudLapseSk = (lapsedAt: string, sub: string) => `${lapsedAt}#${sub}`;

/** The plans that grant cloud sync (and so keep the cloud copy). */
export const PAID_PLAN_IDS = ['lantern', 'beacon'] as const;
const PAID_PLANS: ReadonlySet<string> = new Set(PAID_PLAN_IDS);

/** True when the row currently grants a paid (cloud) plan. */
export function rowHasPaidPlan(row: Record<string, string> | undefined): boolean {
	return Boolean(row && !row.deletedAt && PAID_PLANS.has(row.plan));
}

/**
 * Pure: the `cloudLapsedAt` the next write of this row should carry, or undefined for none.
 * `endedAtMs` is when the plan really ended (Stripe's `ended_at`), if known.
 */
export function nextCloudLapse(
	existing: Record<string, string> | undefined,
	granting: boolean,
	nowMs: number,
	endedAtMs?: number,
): string | undefined {
	if (granting || existing?.deletedAt) return undefined;
	if (existing?.cloudLapsedAt && Number.isFinite(Date.parse(existing.cloudLapsedAt)))
		return existing.cloudLapsedAt;
	if (!rowHasPaidPlan(existing)) return undefined; // never paid (or already free): nothing stored
	const ended =
		typeof endedAtMs === 'number' && Number.isFinite(endedAtMs) && endedAtMs > 0
			? Math.min(endedAtMs, nowMs)
			: nowMs;
	return new Date(ended).toISOString();
}

/** Index a NEW lapse for the sweep. Write it before the entitlement row that names it. */
export async function recordCloudLapse(
	table: string,
	sub: string,
	lapsedAt: string,
	nowIso: string = new Date().toISOString(),
): Promise<void> {
	await putItem(table, {
		pk: CLOUD_LAPSE_PK,
		sk: cloudLapseSk(lapsedAt, sub),
		sub,
		lapsedAt,
		recordedAt: nowIso,
	});
}

/**
 * Remove a lapse record once the row no longer names it (resubscribed). Best effort: a record
 * that survives is dropped by the sweep, which re-reads the row before it deletes anything.
 */
export async function clearCloudLapse(table: string, sub: string, lapsedAt: string): Promise<void> {
	try {
		await deleteItem(table, { pk: CLOUD_LAPSE_PK, sk: cloudLapseSk(lapsedAt, sub) });
	} catch (err) {
		console.error('cloud lapse record could not be cleared; the sweep will drop it', {
			sub: sub.slice(0, 8),
			err,
		});
	}
}
