// RC-CLD-2.9 — how long the encrypted cloud copy of a vault outlives the paid plan that stored it.
//
// ONE source of truth: the production Terms print this number (apps/gm-react legal content's
// `cloudRetention`), the account backend stamps when a plan lapses, and the scheduled lapse sweep
// (packages/cloud-fns) deletes the vault once this many whole days have passed without a new paid
// plan. Changing it changes a promise made to customers: update the Terms' effective date with it.
export const CLOUD_RETENTION_DAYS = 30;

export const CLOUD_RETENTION_MS = CLOUD_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** The moment (epoch ms) a vault whose plan lapsed at `lapsedAtMs` becomes due for deletion. */
export function cloudDeletionDueAt(lapsedAtMs: number): number {
	return lapsedAtMs + CLOUD_RETENTION_MS;
}
