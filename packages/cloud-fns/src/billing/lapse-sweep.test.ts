import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Stripe from 'stripe';
import { CLOUD_RETENTION_DAYS, cloudDeletionDueAt } from '@dndtools/core';

// RC-CLD-2.9 contract tests: the lapse is recorded on the entitlement write path, and the scheduled
// sweep deletes a lapsed vault's cloud copy after exactly CLOUD_RETENTION_DAYS — and never touches
// an active, recently lapsed, resubscribed, deleted or never-paid account. Driven over an in-memory
// DynamoDB (with real condition-expression semantics for the expressions these modules use) and an
// in-memory versioned S3 bucket.
vi.hoisted(() => {
	process.env.AWS_REGION = 'ca-central-1';
	process.env.SYNC_OPS_TABLE = 'ops'; // read at import by sync/vault-usage.ts
});

const db = vi.hoisted(() => {
	const tables = new Map<string, Map<string, Record<string, string>>>();
	const table = (name: string) => {
		let t = tables.get(name);
		if (!t) tables.set(name, (t = new Map()));
		return t;
	};
	const keyNames = (name: string) => (name === 'ops' ? ['vaultId', 'sk'] : ['pk', 'sk']);
	const keyOf = (name: string, obj: Record<string, unknown>) =>
		keyNames(name)
			.map((k) => String(obj[k]))
			.join('|');
	const writes: string[] = [];
	// One-shot hooks that let a test land a concurrent write at an exact point in the sweep.
	const hooks = {
		afterRead: new Map<string, () => Promise<unknown>>(),
		afterWrite: new Map<string, () => Promise<unknown>>(),
	};
	return { tables, table, keyNames, keyOf, writes, hooks };
});

const s3 = vi.hoisted(() => ({
	/** key → version ids still stored */
	versions: new Map<string, string[]>(),
	pageSize: 1000,
}));

vi.mock('../lib/aws.ts', () => {
	type Values = Record<string, string | number>;
	// A small recursive-descent evaluator for DynamoDB condition expressions: attribute_exists,
	// attribute_not_exists, =, <=, IN, NOT, AND, OR and parentheses.
	const evaluate = (
		expression: string,
		row: Record<string, string> | undefined,
		names: Record<string, string> = {},
		values: Values = {},
	): boolean => {
		const tokens = expression.match(/\(|\)|,|<=|=|[#:]?\w+/g) ?? [];
		let i = 0;
		const attr = (t: string) => row?.[names[t] ?? t];
		const val = (t: string) => String(values[t]);
		const primary = (): boolean => {
			const t = tokens[i++]!;
			if (t === 'NOT') return !primary();
			if (t === '(') {
				const v = or();
				i++; // ')'
				return v;
			}
			if (t === 'attribute_exists' || t === 'attribute_not_exists') {
				i++; // '('
				const a = tokens[i++]!;
				i++; // ')'
				return (attr(a) !== undefined) === (t === 'attribute_exists');
			}
			const op = tokens[i++]!;
			if (op === '=') return attr(t) === val(tokens[i++]!);
			if (op === '<=') return Number(attr(t)) <= Number(val(tokens[i++]!));
			if (op === 'IN') {
				i++; // '('
				const options: string[] = [];
				while (tokens[i] !== ')') {
					if (tokens[i] !== ',') options.push(val(tokens[i]!));
					i++;
				}
				i++;
				return options.includes(String(attr(t)));
			}
			throw new Error(`fake cannot evaluate ${expression}`);
		};
		const and = (): boolean => {
			let v = primary();
			while (tokens[i] === 'AND') {
				i++;
				const r = primary();
				v = v && r;
			}
			return v;
		};
		const or = (): boolean => {
			let v = and();
			while (tokens[i] === 'OR') {
				i++;
				const r = and();
				v = v || r;
			}
			return v;
		};
		return or();
	};
	const stringify = (obj: Record<string, string | number | undefined>) => {
		const row: Record<string, string> = {};
		for (const [k, v] of Object.entries(obj)) if (v !== undefined) row[k] = String(v);
		return row;
	};
	type Cond = { expression: string; names?: Record<string, string>; values?: Values };
	const afterWrite = async (entry: string) => {
		db.writes.push(entry);
		const hook = db.hooks.afterWrite.get(entry);
		if (hook) {
			db.hooks.afterWrite.delete(entry);
			await hook();
		}
	};
	return {
		getItem: async (t: string, key: Record<string, string>) => {
			const k = db.keyOf(t, key);
			const row = db.table(t).get(k);
			const result = row ? { ...row } : undefined;
			const hook = db.hooks.afterRead.get(`${t} ${k}`);
			if (hook) {
				db.hooks.afterRead.delete(`${t} ${k}`);
				await hook();
			}
			return result;
		},
		putItem: async (t: string, obj: Record<string, string | number | undefined>) => {
			db.writes.push(`put ${t} ${db.keyOf(t, obj)}`);
			db.table(t).set(db.keyOf(t, obj), stringify(obj));
		},
		putItemConditional: async (
			t: string,
			obj: Record<string, string | number | undefined>,
			c: Cond,
		) => {
			const k = db.keyOf(t, obj);
			if (!evaluate(c.expression, db.table(t).get(k), c.names, c.values)) return false;
			db.table(t).set(k, stringify(obj));
			await afterWrite(`put ${t} ${k}`);
			return true;
		},
		// One TransactWriteItems: a ConditionCheck on the guard row and the conditional Put, atomic.
		guardedPut: async (
			t: string,
			obj: Record<string, string | number | undefined>,
			c: Cond,
			guard: { table: string; key: Record<string, string>; condition: Cond },
		) => {
			const g = guard.condition;
			const guardRow = db.table(guard.table).get(db.keyOf(guard.table, guard.key));
			const k = db.keyOf(t, obj);
			if (
				!evaluate(g.expression, guardRow, g.names, g.values) ||
				!evaluate(c.expression, db.table(t).get(k), c.names, c.values)
			)
				return false;
			db.table(t).set(k, stringify(obj));
			await afterWrite(`put ${t} ${k}`);
			return true;
		},
		deleteItem: async (t: string, key: Record<string, string>) => {
			db.writes.push(`delete ${t} ${db.keyOf(t, key)}`);
			db.table(t).delete(db.keyOf(t, key));
		},
		deleteItemConditional: async (t: string, key: Record<string, string>, c: Cond) => {
			const k = db.keyOf(t, key);
			if (!evaluate(c.expression, db.table(t).get(k), c.names, c.values)) return false;
			db.writes.push(`delete ${t} ${k}`);
			db.table(t).delete(k);
			return true;
		},
		batchDeleteItems: async (t: string, keys: Array<Record<string, string>>) => {
			for (const key of keys) {
				db.writes.push(`delete ${t} ${db.keyOf(t, key)}`);
				db.table(t).delete(db.keyOf(t, key));
			}
		},
		queryPartition: async (
			t: string,
			pk: { name: string; value: string },
			skRange: { name: string; lo: string; hi: string } | undefined,
			_pageSize: number,
			maxItems: number,
		) =>
			[...db.table(t).values()]
				.filter((row) => row[pk.name] === pk.value)
				.filter((row) => !skRange || (row.sk! >= skRange.lo && row.sk! <= skRange.hi))
				.sort((a, b) => (a.sk! < b.sk! ? -1 : 1))
				.slice(0, maxItems)
				.map((row) => ({ ...row })),
	};
});

vi.mock('../lib/s3.ts', () => ({
	deleteObjectVersionsPage: async (_bucket: string, prefix: string) => {
		let deleted = 0;
		for (const [key, ids] of s3.versions) {
			if (!key.startsWith(prefix)) continue;
			while (ids.length && deleted < s3.pageSize) {
				ids.pop();
				deleted += 1;
			}
			if (!ids.length) s3.versions.delete(key);
		}
		const hasMore = [...s3.versions.keys()].some((key) => key.startsWith(prefix));
		return { deleted, hasMore };
	},
}));

const sweep = await import('./lapse-sweep.ts');
const lapse = await import('./lapse.ts');
const ent = await import('./entitlements.ts');
const { ensureVaultUsage } = await import('../sync/vault-usage.ts');

const DAY = 24 * 60 * 60 * 1000;
const RETENTION = 30 * DAY;
const NOW = Date.parse('2027-03-01T12:00:00.000Z');
const CONFIG = {
	mode: 'enforce' as const,
	appTable: 'app',
	syncTable: 'ops',
	bucket: 'ciphertext',
	maxAccounts: 25,
};

/** A synced vault: index rows, a fence in `active`, and two S3 versions per op. */
function seedVault(sub: string, ops = 3) {
	const ops_ = db.table('ops');
	const pk = `${sub}#primary`;
	ops_.set(`${pk}|usage#quota`, {
		vaultId: pk,
		sk: 'usage#quota',
		state: 'active',
		storedBytes: '300',
		operationCount: String(ops),
	});
	ops_.set(`${pk}|mode#registration`, { vaultId: pk, sk: 'mode#registration', mode: 'private' });
	ops_.set(`${pk}|snapshot#latest`, { vaultId: pk, sk: 'snapshot#latest', revision: '3' });
	for (let r = 0; r < ops; r++) {
		ops_.set(`${pk}|op#${r}`, { vaultId: pk, sk: `op#${r}`, revision: String(r) });
		s3.versions.set(`${sub}/primary/ops/${r}`, ['v1', 'v2']);
	}
	s3.versions.set(`${sub}/primary/snapshot`, ['v1']);
}
const vaultRows = (sub: string) =>
	[...db.table('ops').values()].filter((row) => row.vaultId === `${sub}#primary`);
const vaultObjects = (sub: string) =>
	[...s3.versions.keys()].filter((key) => key.startsWith(`${sub}/primary/`));
const lapseRecords = () => [...db.table('app').values()].filter((row) => row.pk === 'cloud-lapse');

/** An account whose paid plan lapsed at `lapsedAt` (row + index record, as the webhook writes). */
function seedLapsed(sub: string, lapsedAt: string, row: Record<string, string> = {}) {
	db.table('app').set(`account#${sub}|entitlement`, {
		pk: `account#${sub}`,
		sk: 'entitlement',
		plan: 'hearth',
		stripeSubscriptionStatus: 'canceled',
		cloudLapsedAt: lapsedAt,
		...row,
	});
	db.table('app').set(`cloud-lapse|${lapsedAt}#${sub}`, {
		pk: 'cloud-lapse',
		sk: `${lapsedAt}#${sub}`,
		sub,
		lapsedAt,
	});
}
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => {
	db.tables.clear();
	db.writes.length = 0;
	db.hooks.afterRead.clear();
	db.hooks.afterWrite.clear();
	s3.versions.clear();
	s3.pageSize = 1000;
});

describe('lapse sweep: what it deletes', () => {
	it('deletes the cloud copy at exactly 30 days, keeping the account and other tenants', async () => {
		seedVault('user-1');
		seedVault('user-10'); // shares a prefix of the id: must be untouched
		seedLapsed('user-1', iso(NOW - RETENTION));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ mode: 'enforce', due: 1, purged: 1, recordsDropped: 1 });
		expect(vaultRows('user-1')).toEqual([]); // ops, snapshot, mode registration AND the fence
		expect(vaultObjects('user-1')).toEqual([]);
		expect(lapseRecords()).toEqual([]);
		// The account stays: same row, still free, still remembering when the plan ended.
		expect(db.table('app').get('account#user-1|entitlement')).toMatchObject({
			plan: 'hearth',
			cloudLapsedAt: iso(NOW - RETENTION),
		});
		expect(vaultRows('user-10')).toHaveLength(6);
		expect(vaultObjects('user-10')).toHaveLength(4);
	});

	it('leaves the vault able to sync again if the account subscribes later', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		await sweep.runSweep(CONFIG, { nowMs: NOW });
		// No `deleted` proof marker is left behind (that is account deletion's), so the sync
		// service initialises a fresh, empty quota on the first write.
		const usage = await ensureVaultUsage('user-1#primary');
		expect(usage).toMatchObject({ state: 'active', storedBytes: '0', operationCount: '0' });
	});

	it('purges an account that never synced without error', async () => {
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary.purged).toBe(1);
		expect(vaultRows('user-1')).toEqual([]);
		expect(lapseRecords()).toEqual([]);
	});

	it('resumes a large purge across runs, keeping writes fenced in between', async () => {
		seedVault('user-1', 5);
		s3.pageSize = 3;
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		let budget = 2; // the record check and one purge page, then the time budget is spent
		const first = await sweep.runSweep(CONFIG, {
			nowMs: NOW,
			remainingMs: () => (budget-- > 0 ? 120_000 : 0),
		});
		expect(first).toMatchObject({ purged: 0, inProgress: 1, stoppedForTime: true });
		expect(db.table('ops').get('user-1#primary|usage#quota')).toMatchObject({
			state: 'deleting',
			purgeReason: 'plan-lapsed',
		});
		await expect(ensureVaultUsage('user-1#primary')).rejects.toThrow(/being removed/);
		expect(lapseRecords()).toHaveLength(1);

		const second = await sweep.runSweep(CONFIG, { nowMs: NOW + DAY });
		expect(second.purged).toBe(1);
		expect(vaultRows('user-1')).toEqual([]);
		expect(vaultObjects('user-1')).toEqual([]);
		expect(lapseRecords()).toEqual([]);
	});

	it('is idempotent: a second run changes nothing', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION));
		await sweep.runSweep(CONFIG, { nowMs: NOW });
		db.writes.length = 0;
		const again = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(again).toMatchObject({ due: 0, purged: 0 });
		expect(db.writes).toEqual([]);
	});
});

describe('lapse sweep: what it never touches', () => {
	it('a lapse one millisecond short of 30 days', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION + 1));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ due: 0, purged: 0 });
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(lapseRecords()).toHaveLength(1);
		expect(db.writes).toEqual([]);
	});

	it('an account that subscribed again inside the window (record dropped, vault kept)', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY), {
			plan: 'lantern',
			stripeSubscriptionStatus: 'active',
		});
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary.decisions).toEqual({ resubscribed: 1 });
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(vaultObjects('user-1')).toHaveLength(4);
		expect(lapseRecords()).toEqual([]);
	});

	it('an active account whose row no longer names any lapse', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		const row = db.table('app').get('account#user-1|entitlement')!;
		delete row.cloudLapsedAt;
		await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(vaultRows('user-1')).toHaveLength(6);
	});

	it('a lapse superseded by a newer one (resubscribed, then lapsed again recently)', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY), { cloudLapsedAt: iso(NOW - DAY) });
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary.decisions).toEqual({ superseded: 1 });
		expect(vaultRows('user-1')).toHaveLength(6);
	});

	it('a deleted account (tombstoned, or its row already gone)', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY), { deletedAt: iso(NOW - 2 * DAY) });
		seedVault('user-2');
		seedLapsed('user-2', iso(NOW - RETENTION - DAY));
		db.table('app').delete('account#user-2|entitlement');
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary.decisions).toEqual({ 'account-deleted': 2 });
		expect(summary.purged).toBe(0);
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(vaultRows('user-2')).toHaveLength(6);
		expect(lapseRecords()).toEqual([]);
	});

	it('a never-paid account, which has no lapse to find', async () => {
		seedVault('user-1');
		db.table('app').set('account#user-1|entitlement', {
			pk: 'account#user-1',
			sk: 'entitlement',
			plan: 'hearth',
		});
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW + 365 * DAY });
		expect(summary.due).toBe(0);
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(db.writes).toEqual([]);
	});

	it('a vault whose fence belongs to an account deletion in progress', async () => {
		seedVault('user-1');
		db.table('ops').set('user-1#primary|usage#quota', {
			vaultId: 'user-1#primary',
			sk: 'usage#quota',
			state: 'deleting',
			storedBytes: '0',
			operationCount: '0',
		});
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ purged: 0, deferredToAccountDeletion: 1 });
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(db.table('ops').get('user-1#primary|usage#quota')?.purgeReason).toBeUndefined();
	});

	it('a malformed record (dropped and logged, nothing addressed from it)', async () => {
		seedVault('user-1');
		db.table('app').set('cloud-lapse|2020-01-01T00:00:00.000Z#../x', {
			pk: 'cloud-lapse',
			sk: '2020-01-01T00:00:00.000Z#../x',
			sub: '../x',
			lapsedAt: '2020-01-01T00:00:00.000Z',
		});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		errors.mockRestore();
		expect(summary.decisions).toEqual({ 'invalid-record': 1 });
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(lapseRecords()).toEqual([]);
	});
});

describe('lapse sweep: races with a resubscription', () => {
	const runtime = {
		priceIndex: new Map([
			['price_lanternMonth1', { plan: 'lantern' as const, interval: 'month' as const }],
		]),
	};
	/** The Stripe webhook's write when the customer subscribes again. */
	const resubscribe = (sub: string, atMs: number) =>
		ent.applyEntitlement(
			'app',
			sub,
			ent.deriveEntitlement(
				{
					id: 'sub_2',
					customer: 'cus_1',
					status: 'active',
					cancel_at_period_end: false,
					metadata: { cognito_sub: sub },
					items: { data: [{ price: { id: 'price_lanternMonth1' }, current_period_end: 1 }] },
				} as unknown as Stripe.Subscription,
				runtime,
			),
			atMs,
			`evt_${atMs}`,
			iso(atMs),
		);
	const fence = (sub: string) => db.table('ops').get(`${sub}#primary|usage#quota`);
	const inFlight = () =>
		[...db.table('ops').values()].filter((row) => row.vaultId === 'cloud-lapse-purges');
	const dataRows = (sub: string) => vaultRows(sub).filter((row) => row.sk !== 'usage#quota');

	/** Nothing was deleted, the fence is gone, and the paid account can back up again. */
	async function expectUntouchedAndWritable(sub: string) {
		expect(dataRows(sub)).toHaveLength(5);
		expect(vaultObjects(sub)).toHaveLength(4);
		expect(fence(sub)).toBeUndefined();
		expect(inFlight()).toEqual([]);
		expect(await ensureVaultUsage(`${sub}#primary`)).toMatchObject({
			state: 'active',
			operationCount: '3',
		});
	}

	it('a resubscription landing after the sweep read the row, before the fence, deletes nothing', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		db.hooks.afterRead.set('app account#user-1|entitlement', () => resubscribe('user-1', NOW));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ decisions: { purge: 1 }, purged: 0, cancelled: 1 });
		expect(db.table('app').get('account#user-1|entitlement')).toMatchObject({ plan: 'lantern' });
		await expectUntouchedAndWritable('user-1');
		expect(lapseRecords()).toEqual([]);
	});

	it('a resubscription landing after the fence, before deletion begins, deletes nothing', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		db.hooks.afterWrite.set('put ops user-1#primary|usage#quota', () => resubscribe('user-1', NOW));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ purged: 0, cancelled: 1 });
		await expectUntouchedAndWritable('user-1');
	});

	it('a resubscription after deletion began lets it finish, then the account syncs again', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		// First put is the fence, second the guarded start of deletion: resubscribe right after it.
		db.hooks.afterWrite.set('put ops user-1#primary|usage#quota', async () => {
			db.hooks.afterWrite.set('put ops user-1#primary|usage#quota', () =>
				resubscribe('user-1', NOW),
			);
		});
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ purged: 1, cancelled: 0 });
		expect(vaultRows('user-1')).toEqual([]);
		expect(vaultObjects('user-1')).toEqual([]);
		expect(inFlight()).toEqual([]);
		expect(await ensureVaultUsage('user-1#primary')).toMatchObject({
			state: 'active',
			operationCount: '0',
		});
	});

	it('an interrupted purge is finished and its fence lifted after the account resubscribes', async () => {
		seedVault('user-1', 5);
		s3.pageSize = 3;
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		let budget = 2;
		const first = await sweep.runSweep(CONFIG, {
			nowMs: NOW,
			remainingMs: () => (budget-- > 0 ? 120_000 : 0),
		});
		expect(first).toMatchObject({ inProgress: 1, stoppedForTime: true });
		await resubscribe('user-1', NOW + DAY / 2);
		expect(lapseRecords()).toEqual([]); // the webhook cleared the lapse record
		await expect(ensureVaultUsage('user-1#primary')).rejects.toThrow(/being removed/);

		db.writes.length = 0;
		const dry = await sweep.runSweep({ ...CONFIG, mode: 'dry-run' }, { nowMs: NOW + DAY });
		expect(dry).toMatchObject({ inFlight: 1, fencesReleased: 0 });
		expect(db.writes).toEqual([]);

		const second = await sweep.runSweep(CONFIG, { nowMs: NOW + DAY });
		expect(second).toMatchObject({ inFlight: 1, fencesReleased: 1, due: 0 });
		// Deletion had begun, so it is finished rather than reopening a half-deleted copy.
		expect(vaultRows('user-1')).toEqual([]);
		expect(vaultObjects('user-1')).toEqual([]);
		expect(inFlight()).toEqual([]);
		expect(await ensureVaultUsage('user-1#primary')).toMatchObject({ state: 'active' });
		expect(db.table('app').get('account#user-1|entitlement')).toMatchObject({ plan: 'lantern' });
	});

	it('a fence left before deletion began is lifted, deleting nothing, after a resubscription', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		// The run dies right after fencing (a timeout or fault before the guarded start).
		db.hooks.afterWrite.set('put ops user-1#primary|usage#quota', async () => {
			throw new Error('Task timed out');
		});
		await expect(sweep.runSweep(CONFIG, { nowMs: NOW })).rejects.toThrow(/timed out/);
		expect(fence('user-1')).toMatchObject({ state: 'deleting', purgeReason: 'plan-lapsed' });
		await resubscribe('user-1', NOW + DAY / 2);

		const next = await sweep.runSweep(CONFIG, { nowMs: NOW + DAY });
		expect(next).toMatchObject({ inFlight: 1, fencesReleased: 1, purged: 0 });
		await expectUntouchedAndWritable('user-1');
	});

	it('resolves the fence when the lapse record survived the resubscription too', async () => {
		seedVault('user-1', 5);
		s3.pageSize = 3;
		const lapsedAt = iso(NOW - RETENTION - DAY);
		seedLapsed('user-1', lapsedAt);
		let budget = 2;
		await sweep.runSweep(CONFIG, { nowMs: NOW, remainingMs: () => (budget-- > 0 ? 120_000 : 0) });
		await resubscribe('user-1', NOW + DAY / 2);
		// The webhook's best-effort clear failed: the record is still there.
		db.table('app').set(`cloud-lapse|${lapsedAt}#user-1`, {
			pk: 'cloud-lapse',
			sk: `${lapsedAt}#user-1`,
			sub: 'user-1',
			lapsedAt,
		});
		const next = await sweep.runSweep(CONFIG, { nowMs: NOW + DAY });
		expect(next).toMatchObject({ fencesReleased: 1, decisions: { resubscribed: 1 } });
		expect(fence('user-1')).toBeUndefined();
		expect(lapseRecords()).toEqual([]);
		expect(await ensureVaultUsage('user-1#primary')).toMatchObject({ state: 'active' });
	});

	it("never lifts or finishes an account deletion's fence", async () => {
		seedVault('user-1');
		db.table('ops').set('user-1#primary|usage#quota', {
			vaultId: 'user-1#primary',
			sk: 'usage#quota',
			state: 'deleting',
			storedBytes: '0',
			operationCount: '0',
		});
		db.table('ops').set('cloud-lapse-purges|user-1', {
			vaultId: 'cloud-lapse-purges',
			sk: 'user-1',
			sub: 'user-1',
			lapsedAt: iso(NOW - RETENTION - DAY),
		});
		db.table('app').set('account#user-1|entitlement', {
			pk: 'account#user-1',
			sk: 'entitlement',
			plan: 'hearth',
			deletedAt: iso(NOW - DAY),
		});
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW });
		expect(summary).toMatchObject({ inFlight: 1, fencesReleased: 0, purged: 0 });
		expect(fence('user-1')).toMatchObject({ state: 'deleting' });
		expect(fence('user-1')?.purgeReason).toBeUndefined();
		expect(dataRows('user-1')).toHaveLength(5);
		expect(inFlight()).toEqual([]);
	});
});

describe('lapse sweep: safe by default', () => {
	it('off does nothing, not even a read', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		const summary = await sweep.runSweep({ ...CONFIG, mode: 'off' }, { nowMs: NOW });
		expect(summary).toMatchObject({ mode: 'off', due: 0, purged: 0 });
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(lapseRecords()).toHaveLength(1);
	});

	it.each([undefined, '', 'ON', 'true', 'Enforce'])('an unknown mode %j is off', (raw) => {
		expect(sweep.parseMode(raw)).toBe('off');
		expect(sweep.configFromEnv({ LAPSE_PURGE_MODE: raw }).mode).toBe('off');
	});

	it('dry-run reports what it would delete and writes nothing', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		seedLapsed('user-2', iso(NOW - RETENTION - DAY), { plan: 'beacon' });
		const summary = await sweep.runSweep({ ...CONFIG, mode: 'dry-run' }, { nowMs: NOW });
		expect(summary).toMatchObject({ mode: 'dry-run', due: 2, wouldPurge: 1, purged: 0 });
		expect(summary.decisions).toEqual({ purge: 1, resubscribed: 1 });
		expect(db.writes).toEqual([]);
		expect(vaultRows('user-1')).toHaveLength(6);
		expect(lapseRecords()).toHaveLength(2);
	});

	it('a manual {"dryRun": true} invocation of an enforcing stage only reads', async () => {
		seedVault('user-1');
		seedLapsed('user-1', iso(NOW - RETENTION - DAY));
		const summary = await sweep.runSweep(CONFIG, { nowMs: NOW, dryRun: true });
		expect(summary.mode).toBe('dry-run');
		expect(db.writes).toEqual([]);
	});

	it('refuses to delete anything when more accounts are due than the safety limit', async () => {
		for (const sub of ['user-1', 'user-2', 'user-3']) {
			seedVault(sub);
			seedLapsed(sub, iso(NOW - RETENTION - DAY));
		}
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(sweep.runSweep({ ...CONFIG, maxAccounts: 2 }, { nowMs: NOW })).rejects.toThrow(
			/refused/,
		);
		errors.mockRestore();
		expect(db.writes).toEqual([]);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dry = await sweep.runSweep(
			{ ...CONFIG, mode: 'dry-run', maxAccounts: 2 },
			{ nowMs: NOW },
		);
		warn.mockRestore();
		expect(dry).toMatchObject({ refused: 'too-many-due', wouldPurge: 2 });
		expect(db.writes).toEqual([]);
	});

	it('caps the per-run limit and defaults it when unset', () => {
		expect(sweep.configFromEnv({}).maxAccounts).toBe(25);
		expect(sweep.configFromEnv({ LAPSE_PURGE_MAX_ACCOUNTS: '100000' }).maxAccounts).toBe(500);
		expect(sweep.configFromEnv({ LAPSE_PURGE_MAX_ACCOUNTS: '-1' }).maxAccounts).toBe(25);
	});
});

describe('the lapse is recorded on the entitlement write path', () => {
	const runtime = {
		priceIndex: new Map([
			['price_lanternMonth1', { plan: 'lantern' as const, interval: 'month' as const }],
		]),
	};
	const subscription = (over: Record<string, unknown> = {}) =>
		({
			id: 'sub_1',
			customer: 'cus_1',
			status: 'active',
			cancel_at_period_end: false,
			metadata: { cognito_sub: 'user-1' },
			items: { data: [{ price: { id: 'price_lanternMonth1' }, current_period_end: 1 }] },
			...over,
		}) as unknown as Stripe.Subscription;
	const apply = (over: Record<string, unknown>, fetchedAt: number, nowIso: string) =>
		ent.applyEntitlement(
			'app',
			'user-1',
			ent.deriveEntitlement(subscription(over), runtime),
			fetchedAt,
			`evt_${fetchedAt}`,
			nowIso,
		);
	const row = () => db.table('app').get('account#user-1|entitlement');

	it('stamps the time the subscription ENDED, which the sweep then honours to the day', async () => {
		await apply({}, 1, iso(NOW - 60 * DAY));
		expect(row()?.cloudLapsedAt).toBeUndefined();
		// The webhook ran two days late (Stripe retries); the lapse is Stripe's ended_at.
		const endedAt = NOW - RETENTION;
		await apply({ status: 'canceled', ended_at: endedAt / 1000 }, 2, iso(endedAt + 2 * DAY));
		expect(row()).toMatchObject({ plan: 'hearth', cloudLapsedAt: iso(endedAt) });
		expect(lapseRecords()).toEqual([
			expect.objectContaining({ sk: `${iso(endedAt)}#user-1`, lapsedAt: iso(endedAt) }),
		]);
		seedVault('user-1');
		expect((await sweep.runSweep(CONFIG, { nowMs: NOW - 1 })).purged).toBe(0);
		expect((await sweep.runSweep(CONFIG, { nowMs: NOW })).purged).toBe(1);
	});

	it('keeps the first lapse time through later events and clears it on resubscribing', async () => {
		await apply({}, 1, iso(NOW - 10 * DAY));
		await apply({ status: 'unpaid' }, 2, iso(NOW - 5 * DAY));
		expect(row()?.cloudLapsedAt).toBe(iso(NOW - 5 * DAY));
		await apply({ status: 'canceled', ended_at: (NOW - DAY) / 1000 }, 3, iso(NOW - DAY));
		expect(row()?.cloudLapsedAt).toBe(iso(NOW - 5 * DAY));
		expect(lapseRecords()).toHaveLength(1);
		await apply({ id: 'sub_2' }, 4, iso(NOW));
		expect(row()).toMatchObject({ plan: 'lantern', stripeSubscriptionId: 'sub_2' });
		expect(row()?.cloudLapsedAt).toBeUndefined();
		expect(lapseRecords()).toEqual([]);
	});

	it('records nothing for a subscription that never granted a plan', async () => {
		await apply({ status: 'incomplete' }, 1, iso(NOW - DAY));
		await apply({ status: 'incomplete_expired' }, 2, iso(NOW));
		expect(row()).toMatchObject({ plan: 'hearth' });
		expect(row()?.cloudLapsedAt).toBeUndefined();
		expect(lapseRecords()).toEqual([]);
	});

	it('an ended OTHER subscription neither downgrades nor schedules a deletion', async () => {
		await apply({ id: 'sub_new' }, 1, iso(NOW - DAY));
		expect(await apply({ id: 'sub_old', status: 'canceled' }, 2, iso(NOW))).toBe(
			'ignored-other-subscription',
		);
		expect(row()?.cloudLapsedAt).toBeUndefined();
		expect(lapseRecords()).toEqual([]);
	});

	it('the shared retention is the 30 days the Terms print', () => {
		expect(CLOUD_RETENTION_DAYS).toBe(30);
		expect(cloudDeletionDueAt(NOW)).toBe(NOW + RETENTION);
	});

	it('a lapse time is never moved later than now, nor restarted', () => {
		const paid = { plan: 'lantern' };
		expect(lapse.nextCloudLapse(paid, false, NOW, NOW + DAY)).toBe(iso(NOW));
		expect(lapse.nextCloudLapse(paid, false, NOW)).toBe(iso(NOW));
		expect(lapse.nextCloudLapse({ plan: 'hearth', cloudLapsedAt: iso(0) }, false, NOW)).toBe(
			iso(0),
		);
		expect(lapse.nextCloudLapse({ plan: 'hearth' }, false, NOW)).toBeUndefined();
		expect(lapse.nextCloudLapse(paid, true, NOW)).toBeUndefined();
		expect(lapse.nextCloudLapse({ ...paid, deletedAt: iso(0) }, false, NOW)).toBeUndefined();
	});
});

describe('decide (pure)', () => {
	const record = (lapsedAt: string, sub = 'user-1') => ({
		pk: 'cloud-lapse',
		sk: `${lapsedAt}#${sub}`,
		sub,
		lapsedAt,
	});
	const lapsedRow = (lapsedAt: string) => ({ plan: 'hearth', cloudLapsedAt: lapsedAt });
	it('is due at exactly the retention boundary and not a millisecond before', () => {
		const at = iso(NOW - RETENTION);
		expect(sweep.decide(record(at), lapsedRow(at), NOW)).toBe('purge');
		expect(sweep.decide(record(at), lapsedRow(at), NOW - 1)).toBe('not-due');
	});
	it('refuses records whose key does not match their contents', () => {
		const at = iso(NOW - RETENTION);
		expect(sweep.decide({ ...record(at), sk: `${at}#user-2` }, lapsedRow(at), NOW)).toBe(
			'invalid-record',
		);
		expect(sweep.decide(record(at, 'a/b'), lapsedRow(at), NOW)).toBe('invalid-record');
	});
});
