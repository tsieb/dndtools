import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';

// The app-api handler backs entitlements (SIMULATED checkout), the plaintext module
// marketplace, invites (incl. the one UNAUTHENTICATED resolve route), and account/device
// management. These tests drive the real handler against in-memory fakes of the AWS
// layers (Dynamo/S3 helpers + the Cognito Admin client), asserting the contract the
// verify script (infra/verify-app-api.mjs) and the client (apps/gm-react/src/cloud/appApi.ts)
// depend on: response shapes, tenant isolation, the simulated flag, and that the anonymous
// resolve route never leaks the inviter's sub. Env must be set before the module evaluates.
vi.hoisted(() => {
	process.env.APP_TABLE = 'app';
	process.env.MODULES_BUCKET = 'modules';
	process.env.SYNC_OPS_TABLE = 'ops';
	process.env.USER_POOL_ID = 'ca-central-1_pool';
	process.env.AWS_REGION = 'ca-central-1';
	// Invite-email delivery is configured by default so the send path is exercised; the
	// "not-configured" test deletes INVITE_SENDER at runtime (the handler reads it lazily).
	process.env.INVITE_SENDER = 'invites@dndtools.example';
	process.env.WEB_ORIGIN = 'https://app.example.test';
	process.env.ENTITLEMENT_PREVIEW_ENABLED = 'true';
});

const store = vi.hoisted(() => {
	const items = new Map<string, Record<string, string>>(); // `${pk}|${sk}` -> row
	const objects = new Map<string, unknown>(); // s3 key -> value
	const versions = new Map<string, Array<{ id: string; value: unknown }>>();
	const cognitoCalls: { name: string; input: Record<string, unknown> }[] = [];
	const cognitoUserNotFound = new Set<string>();
	const getItemCalls: Array<{ table: string; key: Record<string, string>; consistent: boolean }> =
		[];
	const queryCalls: Array<{ table: string; consistent: boolean }> = [];
	const sesCalls: Record<string, unknown>[] = []; // SendEmail inputs
	const ses = { shouldThrow: false };
	let versionSeq = 0;
	return {
		items,
		objects,
		versions,
		cognitoCalls,
		cognitoUserNotFound,
		getItemCalls,
		queryCalls,
		sesCalls,
		ses,
		failNextTransaction: false,
		throwAfterNextTransaction: false,
		tombstoneBeforeNextAccountTransaction: false,
		// Runs inside the next transaction, before its conditions are checked: a concurrent writer.
		beforeNextTransaction: null as null | (() => void),
		nextVersion: () => `version-${versionSeq++}`,
		resetVersions: () => {
			versionSeq = 0;
		},
	};
});

// SESv2 fake: records every SendEmail input and can be told to reject (unverified/sandbox).
vi.mock('@aws-sdk/client-sesv2', () => ({
	SESv2Client: class {
		async send(cmd: { input: Record<string, unknown> }) {
			store.sesCalls.push(cmd.input);
			if (store.ses.shouldThrow) {
				const err = new Error('rejected');
				err.name = 'MessageRejected';
				throw err;
			}
			return { MessageId: 'msg-1' };
		}
	},
	SendEmailCommand: class {
		constructor(public input: Record<string, unknown>) {}
	},
}));

vi.mock('../lib/aws.ts', () => {
	type Av = { S?: string; N?: string };
	const toItem = (obj: Record<string, string | number | undefined>): Record<string, Av> => {
		const item: Record<string, Av> = {};
		for (const [name, value] of Object.entries(obj)) {
			if (value !== undefined)
				item[name] = typeof value === 'number' ? { N: String(value) } : { S: value };
		}
		return item;
	};
	const fromItem = (item: Record<string, Av> | undefined): Record<string, string> | undefined => {
		if (!item) return undefined;
		return Object.fromEntries(
			Object.entries(item).map(([name, value]) => [name, value.S ?? value.N ?? '']),
		);
	};
	const flatKey = (key: Record<string, string>) => `${key.pk ?? key.vaultId}|${key.sk}`;
	const avKey = (key: Record<string, Av>) =>
		`${key.pk?.S ?? key.vaultId?.S ?? ''}|${key.sk?.S ?? ''}`;
	const applyFlatWrites = (
		writes: Array<
			{ put: Record<string, string | number | undefined> } | { delete: Record<string, string> }
		>,
	) => {
		for (const write of writes) {
			if ('put' in write) {
				const row = fromItem(toItem(write.put))!;
				store.items.set(flatKey(row), row);
			} else {
				store.items.delete(flatKey(write.delete));
			}
		}
	};
	type Op = {
		Key?: Record<string, Av>;
		Item?: Record<string, Av>;
		ConditionExpression?: string;
		UpdateExpression?: string;
		ExpressionAttributeNames?: Record<string, string>;
		ExpressionAttributeValues?: Record<string, Av>;
	};
	const attr = (token: string, op: Op) =>
		token.startsWith('#') ? (op.ExpressionAttributeNames?.[token] ?? token) : token;
	const value = (token: string, op: Op) =>
		op.ExpressionAttributeValues?.[token]?.S ?? op.ExpressionAttributeValues?.[token]?.N;
	// The condition grammar the handler uses: attribute_(not_)exists(x) and `x = :v`, ANDed.
	const conditionHolds = (row: Record<string, string> | undefined, op: Op) =>
		(op.ConditionExpression ?? '')
			.split(' AND ')
			.filter((clause) => clause.trim())
			.every((raw) => {
				const clause = raw.trim();
				const exists = /^attribute_(not_)?exists\((.+)\)$/.exec(clause);
				if (exists) {
					const present = row?.[attr(exists[2], op)] !== undefined;
					return exists[1] ? !present : present;
				}
				const equals = /^(\S+) = (:\w+)$/.exec(clause);
				if (equals) return row?.[attr(equals[1], op)] === value(equals[2], op);
				throw new Error(`fake DynamoDB: unsupported condition ${clause}`);
			});
	// `SET a = :x, b = :y ADD c :n, d :m` — the only update shapes the handler sends.
	const applyUpdate = (row: Record<string, string> | undefined, op: Op) => {
		const next: Record<string, string> = { ...(row ?? fromItem(op.Key)!) };
		const expression = op.UpdateExpression ?? '';
		const set = /SET (.+?)(?= ADD |$)/.exec(expression)?.[1];
		const add = /ADD (.+)$/.exec(expression)?.[1];
		for (const part of set?.split(',') ?? []) {
			const [name, token] = part.split('=').map((s) => s.trim());
			next[attr(name, op)] = value(token, op)!;
		}
		for (const part of add?.split(',') ?? []) {
			const [name, token] = part.trim().split(/\s+/);
			const field = attr(name, op);
			next[field] = String(Number(next[field] ?? 0) + Number(value(token, op)));
		}
		return next;
	};
	const transact = async (items: Array<Record<string, Op>>) => {
		const condition = items.find((item) => item.ConditionCheck)?.ConditionCheck;
		if (condition && store.tombstoneBeforeNextAccountTransaction) {
			store.tombstoneBeforeNextAccountTransaction = false;
			const key = avKey(condition.Key!);
			const [pk, sk] = key.split('|');
			store.items.set(key, { pk, sk, deletedAt: '2026-07-14T12:00:00.000Z' });
		}
		const racer = store.beforeNextTransaction;
		store.beforeNextTransaction = null;
		racer?.();
		// All or nothing: every item's condition is checked before any item is applied.
		for (const item of items) {
			const op = item.ConditionCheck ?? item.Put ?? item.Delete ?? item.Update;
			if (!op) continue;
			const key = op.Item ? flatKey(fromItem(op.Item)!) : avKey(op.Key!);
			if (!conditionHolds(store.items.get(key), op)) {
				throw Object.assign(new Error('condition failed'), {
					name: 'TransactionCanceledException',
				});
			}
		}
		if (store.failNextTransaction) {
			store.failNextTransaction = false;
			throw new Error('simulated transaction failure');
		}
		for (const item of items) {
			if (item.Put) {
				const row = fromItem(item.Put.Item)!;
				store.items.set(flatKey(row), row);
			}
			if (item.Delete) store.items.delete(avKey(item.Delete.Key!));
			if (item.Update) {
				const key = avKey(item.Update.Key!);
				store.items.set(key, applyUpdate(store.items.get(key), item.Update));
			}
		}
		if (store.throwAfterNextTransaction) {
			store.throwAfterNextTransaction = false;
			throw new Error('simulated lost transaction response');
		}
	};
	return {
		ddb: {
			send: async (command: { input: Record<string, unknown> }) => {
				const input = command.input;
				if (Array.isArray(input.TransactItems)) {
					await transact(input.TransactItems as Array<Record<string, Op>>);
					return {};
				}
				const values = input.ExpressionAttributeValues as Record<string, Av>;
				const pk = values[':pk'].S!;
				store.queryCalls.push({
					table: String(input.TableName),
					consistent: input.ConsistentRead === true,
				});
				return {
					Items: [...store.items.values()]
						.filter((row) => row.pk === pk)
						.sort((a, b) => a.sk.localeCompare(b.sk))
						.map(toItem),
				};
			},
		},
		toItem,
		fromItem,
		putItem: async (_table: string, obj: Record<string, string | number | undefined>) => {
			const row = fromItem(toItem(obj))!;
			store.items.set(flatKey(row), row);
		},
		putItemConditional: async (
			_table: string,
			obj: Record<string, string | number | undefined>,
			condition: { expression: string },
		) => {
			const row = fromItem(toItem(obj))!;
			const key = flatKey(row);
			const existing = store.items.get(key);
			if (
				condition.expression.includes('attribute_not_exists(#deletedAt)') &&
				existing?.deletedAt
			) {
				return false;
			}
			store.items.set(key, row);
			return true;
		},
		getItem: async (table: string, key: Record<string, string>, consistent = false) => {
			store.getItemCalls.push({ table, key, consistent });
			return store.items.get(flatKey(key));
		},
		deleteItem: async (_table: string, key: Record<string, string>) => {
			store.items.delete(flatKey(key));
		},
		queryPartition: async (
			_table: string,
			pk: { value: string },
			skRange?: { lo: string; hi: string },
		) =>
			[...store.items.values()]
				.filter((row) => row.pk === pk.value)
				.filter((row) => (skRange ? row.sk >= skRange.lo && row.sk <= skRange.hi : true))
				.sort((a, b) => a.sk.localeCompare(b.sk)),
		incrementCounterBelow: async (
			_table: string,
			key: Record<string, string>,
			limit: number,
			expiresAt: number,
		) => {
			const mapKey = flatKey(key);
			const current = Number(store.items.get(mapKey)?.requestCount ?? 0);
			if (current >= limit) return false;
			store.items.set(mapKey, {
				...key,
				requestCount: String(current + 1),
				expiresAt: String(expiresAt),
			});
			return true;
		},
		transactWrite: async (
			_table: string,
			writes: Array<
				{ put: Record<string, string | number | undefined> } | { delete: Record<string, string> }
			>,
		) => {
			if (store.failNextTransaction) {
				store.failNextTransaction = false;
				throw new Error('simulated transaction failure');
			}
			applyFlatWrites(writes);
			if (store.throwAfterNextTransaction) {
				store.throwAfterNextTransaction = false;
				throw new Error('simulated lost transaction response');
			}
		},
	};
});

vi.mock('../lib/s3.ts', () => ({
	putJson: async (_bucket: string, key: string, value: unknown) => {
		store.objects.set(key, value);
	},
	putJsonVersioned: async (_bucket: string, key: string, value: unknown) => {
		const versionId = store.nextVersion();
		store.versions.set(key, [...(store.versions.get(key) ?? []), { id: versionId, value }]);
		store.objects.set(key, value);
		return versionId;
	},
	getJson: async (_bucket: string, key: string) => store.objects.get(key) ?? null,
	getJsonVersioned: async (_bucket: string, key: string, versionId?: string) =>
		versionId
			? (store.versions.get(key)?.find((version) => version.id === versionId)?.value ?? null)
			: (store.objects.get(key) ?? null),
	deleteObject: async (_bucket: string, key: string) => {
		store.objects.delete(key);
		store.versions.delete(key);
	},
	deleteObjectVersion: async (_bucket: string, key: string, versionId: string) => {
		const remaining = (store.versions.get(key) ?? []).filter((version) => version.id !== versionId);
		if (remaining.length > 0) {
			store.versions.set(key, remaining);
			store.objects.set(key, remaining.at(-1)!.value);
		} else {
			store.versions.delete(key);
			store.objects.delete(key);
		}
	},
}));

// Cognito Admin client fake: records every call; AdminGetUser/AdminListDevices return
// canned identity data so profile/device mapping is exercised.
vi.mock('@aws-sdk/client-cognito-identity-provider', () => {
	const command = (name: string) =>
		class {
			readonly name = name;
			constructor(public input: Record<string, unknown>) {}
		};
	return {
		CognitoIdentityProviderClient: class {
			async send(cmd: { name: string; input: Record<string, unknown> }) {
				store.cognitoCalls.push({ name: cmd.name, input: cmd.input });
				if (store.cognitoUserNotFound.has(cmd.name)) {
					throw Object.assign(new Error('user missing'), { name: 'UserNotFoundException' });
				}
				if (cmd.name === 'AdminGetUser') {
					return {
						Username: cmd.input.Username,
						UserCreateDate: new Date('2026-01-01T00:00:00.000Z'),
						UserAttributes: [
							{ Name: 'email', Value: 'dm@example.com' },
							{ Name: 'name', Value: 'Sam Rivers' },
						],
					};
				}
				if (cmd.name === 'AdminListDevices') {
					return {
						Devices: [
							{
								DeviceKey: 'dk-1',
								DeviceAttributes: [{ Name: 'device_name', Value: 'MacBook' }],
								DeviceLastAuthenticatedDate: new Date('2026-07-01T00:00:00.000Z'),
							},
						],
					};
				}
				return {};
			}
		},
		AdminDeleteUserCommand: command('AdminDeleteUser'),
		AdminForgetDeviceCommand: command('AdminForgetDevice'),
		AdminGetUserCommand: command('AdminGetUser'),
		AdminListDevicesCommand: command('AdminListDevices'),
		AdminUpdateUserAttributesCommand: command('AdminUpdateUserAttributes'),
		AdminUserGlobalSignOutCommand: command('AdminUserGlobalSignOut'),
	};
});

// Billing runtime fake (ADR-027). `billing.runtime` is null by default — the stage has no Stripe
// configuration, which is the state every existing test ran in — and individual tests install a
// fake Stripe API surface that records what the handler asked Stripe to do.
const billing = vi.hoisted(() => ({
	runtime: null as null | Record<string, unknown>,
	customersCreated: [] as Array<Record<string, unknown>>,
	customersDeleted: [] as string[],
	checkoutSessions: [] as Array<Record<string, unknown>>,
	portalSessions: [] as Array<Record<string, unknown>>,
	deleteThrows: null as null | { code: string },
}));
vi.mock('../billing/runtime.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../billing/runtime.ts')>();
	return { ...actual, getBillingRuntime: async () => billing.runtime };
});
function installFakeStripe(over: { portalConfigurationId?: string; livemode?: boolean } = {}) {
	billing.runtime = {
		settings: {
			version: 1,
			livemode: over.livemode ?? false,
			prices: {
				lantern: { month: 'price_lm', year: 'price_ly' },
				beacon: { month: 'price_bm', year: 'price_by' },
			},
			portalConfigurationId: over.portalConfigurationId,
		},
		webhookSecret: 'whsec_test',
		priceIndex: new Map(),
		stripe: {
			customers: {
				create: async (params: Record<string, unknown>, opts: Record<string, unknown>) => {
					billing.customersCreated.push({ ...params, opts });
					return { id: `cus_${billing.customersCreated.length}` };
				},
				del: async (id: string) => {
					if (billing.deleteThrows) throw Object.assign(new Error('x'), billing.deleteThrows);
					billing.customersDeleted.push(id);
					return { id, deleted: true };
				},
			},
			checkout: {
				sessions: {
					create: async (params: Record<string, unknown>) => {
						billing.checkoutSessions.push(params);
						return { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' };
					},
				},
			},
			billingPortal: {
				sessions: {
					create: async (params: Record<string, unknown>) => {
						billing.portalSessions.push(params);
						return { url: 'https://billing.stripe.com/p/session/bps_1' };
					},
				},
			},
		},
	};
}

const { handler } = await import('./handler.ts');

function event(
	routeKey: string,
	opts: {
		sub?: string | null;
		name?: string;
		body?: unknown;
		params?: Record<string, string>;
		sourceIp?: string;
		query?: Record<string, string>;
	} = {},
) {
	const [method, rawPath] = routeKey.split(' ');
	const claims: Record<string, unknown> | undefined =
		opts.sub === null
			? undefined
			: {
					sub: opts.sub ?? 'user-1',
					'cognito:username': opts.sub ?? 'user-1',
					...(opts.name ? { name: opts.name } : {}),
				};
	return {
		routeKey,
		rawPath,
		requestContext: {
			http: { method, ...(opts.sourceIp ? { sourceIp: opts.sourceIp } : {}) },
			...(claims ? { authorizer: { jwt: { claims } } } : {}),
		},
		pathParameters: opts.params,
		queryStringParameters: opts.query,
		body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
	} as unknown as APIGatewayProxyEventV2;
}

const call = async (e: APIGatewayProxyEventV2) => {
	const res = (await handler(e, {} as never, () => {})) as {
		statusCode: number;
		body: string;
		headers?: Record<string, string>;
	};
	return { status: res.statusCode, body: JSON.parse(res.body), headers: res.headers };
};

const GOOD_MODULE = {
	name: 'Table Roller Panel',
	summary: 'A starter widget shell for rolling on your own random tables.',
	version: '1.0.0',
	package: { id: 'starter.table-roller', version: '1.0.0', widgets: [] },
};

// RC-CLD-4.1 — a `.dndmodule` bundle body per listing kind. The bundle is the wire format the
// core's `parseModuleBundle` validates; these fixtures are what a real publish sends.
function bundlePayload(kind: 'content-module' | 'scene-package') {
	const manifest = {
		kind,
		id: `sunken-crypt-${kind}`,
		name: 'The Sunken Crypt',
		summary: 'A three-session delve under a drowned chapel.',
		version: '1.0.0',
	};
	const payload =
		kind === 'content-module'
			? {
					format: 'dndtools-content-export',
					version: 1,
					mode: 'portable',
					files: [{ path: 'notes/crypt.md', markdown: '# The crypt' }],
				}
			: {
					format: 'dndtools-scene-package',
					version: 1,
					scenes: [{ id: 'scene-1', name: 'Flooded nave', document: { layers: [] } }],
				};
	return {
		format: 'dndmodule',
		schemaVersion: 1,
		manifest,
		payload,
		assets: [{ path: 'maps/crypt.png', mediaType: 'image/png', dataBase64: 'AAAA' }],
	};
}

function bundleBody(kind: 'content-module' | 'scene-package') {
	return {
		name: 'The Sunken Crypt',
		summary: 'A three-session delve under a drowned chapel.',
		version: '1.0.0',
		package: bundlePayload(kind) as Record<string, unknown>,
	};
}

const CONTENT_MODULE = bundleBody('content-module');

beforeEach(() => {
	store.items.clear();
	// The normal successful-deletion fixture represents a completed sync-api purge.
	store.items.set('user-1#primary|usage#quota', {
		vaultId: 'user-1#primary',
		sk: 'usage#quota',
		storedBytes: '0',
		operationCount: '0',
		state: 'deleted',
	});
	store.objects.clear();
	store.versions.clear();
	store.resetVersions();
	store.failNextTransaction = false;
	store.throwAfterNextTransaction = false;
	store.tombstoneBeforeNextAccountTransaction = false;
	store.beforeNextTransaction = null;
	delete process.env.MARKETPLACE_MAINTAINER_SUBS;
	store.cognitoCalls.length = 0;
	store.cognitoUserNotFound.clear();
	store.getItemCalls.length = 0;
	store.queryCalls.length = 0;
	store.sesCalls.length = 0;
	store.ses.shouldThrow = false;
	// Restore the default email config (a test may delete it to simulate not-configured).
	process.env.INVITE_SENDER = 'invites@dndtools.example';
	billing.runtime = null;
	billing.customersCreated.length = 0;
	billing.customersDeleted.length = 0;
	billing.checkoutSessions.length = 0;
	billing.portalSessions.length = 0;
	billing.deleteThrows = null;
	process.env.WEB_ORIGIN = 'https://app.example.test';
	process.env.ENTITLEMENT_PREVIEW_ENABLED = 'true';
});

describe('app-api handler — auth gate', () => {
	it('rejects a protected route with no verified claims (401)', async () => {
		const res = await call(event('GET /account/entitlements', { sub: null }));
		expect(res.status).toBe(401);
	});
});

describe('entitlements (explicit dev preview)', () => {
	it('defaults to the free plan with the feature matrix and simulated:true', async () => {
		const res = await call(event('GET /account/entitlements'));
		expect(res.status).toBe(200);
		expect(res.body.plan).toBe('hearth');
		expect(res.body.simulated).toBe(true);
		expect(res.body.canChangePlan).toBe(true);
		expect(Array.isArray(res.body.features)).toBe(true);
		expect(res.body.features[0].rows[0]).toHaveProperty('hearth');
	});

	it('round-trips a simulated plan change and stays marked simulated', async () => {
		const set = await call(event('POST /account/entitlements', { body: { plan: 'lantern' } }));
		expect(set.status).toBe(200);
		expect(set.body).toMatchObject({ plan: 'lantern', simulated: true, canChangePlan: true });
		const back = await call(event('GET /account/entitlements'));
		expect(back.body).toMatchObject({ plan: 'lantern', simulated: true });
	});

	it('rejects self-service simulated upgrades when the production gate is disabled', async () => {
		process.env.ENTITLEMENT_PREVIEW_ENABLED = 'false';
		const set = await call(event('POST /account/entitlements', { body: { plan: 'beacon' } }));
		expect(set.status).toBe(403);
		expect(set.body.error).toMatch(/not available/i);
		expect(store.items.has('account#user-1|entitlement')).toBe(false);

		const current = await call(event('GET /account/entitlements'));
		expect(current.body).toMatchObject({
			plan: 'hearth',
			simulated: false,
			canChangePlan: false,
		});
	});

	it('rejects a plan outside the allowlist (400)', async () => {
		const res = await call(event('POST /account/entitlements', { body: { plan: 'platinum' } }));
		expect(res.status).toBe(400);
	});

	it('RC-CLD-2.9: leaving a paid preview plan schedules the cloud deletion; a paid plan cancels it', async () => {
		const lapseRows = () => [...store.items.values()].filter((row) => row.pk === 'cloud-lapse');
		// Never paid: going "to" the free plan schedules nothing.
		await call(event('POST /account/entitlements', { body: { plan: 'hearth' } }));
		expect(lapseRows()).toEqual([]);
		expect(store.items.get('account#user-1|entitlement')?.cloudLapsedAt).toBeUndefined();

		await call(event('POST /account/entitlements', { body: { plan: 'lantern' } }));
		await call(event('POST /account/entitlements', { body: { plan: 'hearth' } }));
		const lapsedAt = store.items.get('account#user-1|entitlement')?.cloudLapsedAt;
		expect(lapsedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(lapseRows()).toEqual([
			expect.objectContaining({ sk: `${lapsedAt}#user-1`, sub: 'user-1', lapsedAt }),
		]);

		// The clock never restarts while the plan stays free.
		await call(event('POST /account/entitlements', { body: { plan: 'hearth' } }));
		expect(store.items.get('account#user-1|entitlement')?.cloudLapsedAt).toBe(lapsedAt);
		expect(lapseRows()).toHaveLength(1);

		// Subscribing again inside the window cancels the deletion and its record.
		await call(event('POST /account/entitlements', { body: { plan: 'beacon' } }));
		expect(store.items.get('account#user-1|entitlement')?.cloudLapsedAt).toBeUndefined();
		expect(lapseRows()).toEqual([]);
	});
});

describe('marketplace', () => {
	it('publishes, browses, fetches, and own-deletes a module', async () => {
		const pub = await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));
		expect(pub.status).toBe(200);
		const moduleId = pub.body.moduleId as string;
		expect(moduleId).toBeTruthy();

		const list = await call(event('GET /marketplace/modules'));
		const found = list.body.modules.find((m: { moduleId: string }) => m.moduleId === moduleId);
		expect(found).toMatchObject({
			name: GOOD_MODULE.name,
			version: '1.0.0',
			owned: true,
			// RC-CLD-4.1 — a bare payload is the legacy widget package, and says so.
			kind: 'widget-package',
		});
		expect(found.ownerSub).toBeUndefined(); // owner identity is a boolean, never a sub

		const one = await call(event('GET /marketplace/modules/{moduleId}', { params: { moduleId } }));
		expect(one.status).toBe(200);
		expect(one.body.package).toEqual(GOOD_MODULE.package);

		const del = await call(
			event('DELETE /marketplace/modules/{moduleId}', { params: { moduleId } }),
		);
		expect(del.status).toBe(200);
		expect(store.objects.size).toBe(0); // S3 payload removed too
		const gone = await call(event('GET /marketplace/modules/{moduleId}', { params: { moduleId } }));
		expect(gone.status).toBe(404);
	});

	it('physically removes a module version when its following DynamoDB transaction fails', async () => {
		store.failNextTransaction = true;
		const res = await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));
		expect(res.status).toBe(500);
		expect(store.objects.size).toBe(0);
		expect(store.versions.size).toBe(0);
		expect([...store.items.keys()].some((key) => key.startsWith('module#'))).toBe(false);
	});

	it('keeps a module version when a lost transaction response actually committed', async () => {
		store.throwAfterNextTransaction = true;
		const res = await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));
		expect(res.status).toBe(200);
		expect(store.objects.size).toBe(1);
		expect(store.versions.size).toBe(1);
		const fetched = await call(
			event('GET /marketplace/modules/{moduleId}', { params: { moduleId: res.body.moduleId } }),
		);
		expect(fetched.status).toBe(200);
	});

	it('cannot publish module rows when account deletion wins the transaction race', async () => {
		store.tombstoneBeforeNextAccountTransaction = true;
		const res = await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));
		expect(res.status).toBe(410);
		expect(store.objects.size).toBe(0);
		expect(store.versions.size).toBe(0);
		expect(
			[...store.items.values()].some(
				(row) => row.pk === 'modules' || row.pk?.startsWith('module#'),
			),
		).toBe(false);
		expect([...store.items.values()].some((row) => row.sk?.startsWith('budget#'))).toBe(false);
	});

	it("refuses deleting another owner's module (403) and an absent one (404)", async () => {
		const pub = await call(
			event('POST /marketplace/modules', { sub: 'owner-1', body: GOOD_MODULE }),
		);
		const moduleId = pub.body.moduleId as string;
		const foreign = await call(
			event('DELETE /marketplace/modules/{moduleId}', { sub: 'intruder-2', params: { moduleId } }),
		);
		expect(foreign.status).toBe(403);
		const absent = await call(
			event('DELETE /marketplace/modules/{moduleId}', {
				params: { moduleId: '00000000-0000-4000-8000-000000000000' },
			}),
		);
		expect(absent.status).toBe(404);
	});

	it('rejects an oversized module package (400, size cap)', async () => {
		const res = await call(
			event('POST /marketplace/modules', {
				body: { ...GOOD_MODULE, package: { blob: 'x'.repeat(512 * 1024) } },
			}),
		);
		expect(res.status).toBe(400);
		expect(res.body.error).toMatch(/too large/i);
	});

	// RC-CLD-4.1 — listing KINDS and the `.dndmodule` bundle format. The kind on a row is derived
	// from the payload the server validated, so a listing can never claim to be something its
	// contents are not.
	it('publishes a content module as a .dndmodule bundle and lists it under its kind', async () => {
		const pub = await call(event('POST /marketplace/modules', { body: CONTENT_MODULE }));
		expect(pub.status).toBe(200);
		const moduleId = pub.body.moduleId as string;

		const list = await call(event('GET /marketplace/modules'));
		const found = list.body.modules.find((m: { moduleId: string }) => m.moduleId === moduleId);
		expect(found).toMatchObject({ kind: 'content-module', name: CONTENT_MODULE.name });

		// The install side gets the bundle back verbatim — manifest, payload and assets.
		const one = await call(event('GET /marketplace/modules/{moduleId}', { params: { moduleId } }));
		expect(one.status).toBe(200);
		expect(one.body.kind).toBe('content-module');
		expect(one.body.package).toEqual(CONTENT_MODULE.package);
	});

	it('accepts every listing kind that arrives as a valid bundle', async () => {
		const kinds = ['content-module', 'scene-package'] as const;
		for (const kind of kinds) {
			const res = await call(
				event('POST /marketplace/modules', { body: bundleBody(kind), sub: `pub-${kind}` }),
			);
			expect(res.status).toBe(200);
			const one = await call(
				event('GET /marketplace/modules/{moduleId}', {
					params: { moduleId: res.body.moduleId as string },
				}),
			);
			expect(one.body.kind).toBe(kind);
		}
	});

	it('rejects a bundle whose payload does not match its manifest kind (400)', async () => {
		const lying = bundleBody('content-module');
		(lying.package as { manifest: { kind: string } }).manifest.kind = 'widget-package';
		const res = await call(event('POST /marketplace/modules', { body: lying }));
		expect(res.status).toBe(400);
		expect(res.body.error).toMatch(/widget-package/);
	});

	it('rejects a declared kind that disagrees with the bundle, and an unknown kind (400)', async () => {
		const mismatch = await call(
			event('POST /marketplace/modules', {
				body: { ...bundleBody('content-module'), kind: 'system-package' },
			}),
		);
		expect(mismatch.status).toBe(400);
		expect(mismatch.body.error).toMatch(/manifest/i);

		const unknown = await call(
			event('POST /marketplace/modules', { body: { ...GOOD_MODULE, kind: 'adventure' } }),
		);
		expect(unknown.status).toBe(400);
		expect(unknown.body.error).toMatch(/kind must be one of/);
	});

	it('refuses to publish a non-widget kind as a bare, unbundled payload (400)', async () => {
		const res = await call(
			event('POST /marketplace/modules', { body: { ...GOOD_MODULE, kind: 'content-module' } }),
		);
		expect(res.status).toBe(400);
		expect(res.body.error).toMatch(/\.dndmodule/);
	});

	it('rejects a malformed .dndmodule envelope with a field-level reason (400)', async () => {
		const broken = bundleBody('content-module');
		delete (broken.package as { assets?: unknown }).assets;
		(broken.package as { manifest: { version: string } }).manifest.version = 'latest';
		const res = await call(event('POST /marketplace/modules', { body: broken }));
		expect(res.status).toBe(400);
		expect(res.body.error).toMatch(/semver/i);
	});

	it('rejects a non-semver version and missing fields (400)', async () => {
		expect(
			(
				await call(
					event('POST /marketplace/modules', { body: { ...GOOD_MODULE, version: 'latest' } }),
				)
			).status,
		).toBe(400);
		expect((await call(event('POST /marketplace/modules', { body: { name: 'x' } }))).status).toBe(
			400,
		);
	});
});

describe('invites', () => {
	const mint = (sub = 'user-1') =>
		call(
			event('POST /invites', {
				sub,
				name: 'Sam the GM',
				body: { campaignName: 'The Sunken Outpost', note: 'Thursdays 7pm' },
			}),
		);

	it('mints an invite with a high-entropy token and lists it as pending', async () => {
		const res = await mint();
		expect(res.status).toBe(200);
		expect(res.body.inviteId).toBeTruthy();
		expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url
		expect(res.body.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000) + 13 * 24 * 60 * 60);

		const list = await call(event('GET /invites'));
		expect(list.body.invites).toHaveLength(1);
		expect(list.body.invites[0]).toMatchObject({
			inviteId: res.body.inviteId,
			campaignName: 'The Sunken Outpost',
		});
	});

	it('cannot mint or email an invite when account deletion wins the transaction race', async () => {
		store.tombstoneBeforeNextAccountTransaction = true;
		const res = await call(
			event('POST /invites', {
				name: 'Sam the GM',
				body: { campaignName: 'Too late', email: 'player@example.com' },
			}),
		);
		expect(res.status).toBe(410);
		expect([...store.items.values()].some((row) => row.sk?.startsWith('invite#'))).toBe(false);
		expect([...store.items.values()].some((row) => row.sk === 'redeem')).toBe(false);
		expect([...store.items.values()].some((row) => row.sk?.startsWith('budget#'))).toBe(false);
		expect(store.sesCalls).toHaveLength(0);
	});

	it('resolves publicly (no auth) with join metadata only — never the owner sub', async () => {
		const { body } = await mint();
		const pub = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: body.token } }),
		);
		expect(pub.status).toBe(200);
		expect(pub.body).toEqual({
			campaignName: 'The Sunken Outpost',
			note: 'Thursdays 7pm',
			role: 'player',
			invitedBy: 'Sam the GM',
			expiresAt: body.expiresAt,
		});
		expect(JSON.stringify(pub.body)).not.toContain('user-1');
	});

	it('mints a CO-DM invite: the role is stored, listed, and resolved (defaults to player otherwise)', async () => {
		const res = await call(
			event('POST /invites', {
				name: 'Sam the GM',
				body: { campaignName: 'The Sunken Outpost', role: 'co-dm' },
			}),
		);
		expect(res.status).toBe(200);
		expect(res.body.role).toBe('co-dm');

		const list = await call(event('GET /invites'));
		expect(list.body.invites[0].role).toBe('co-dm');

		const pub = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: res.body.token } }),
		);
		expect(pub.body.role).toBe('co-dm');

		// An invite minted without a role defaults to an ordinary player seat.
		const plain = await mint();
		expect(plain.body.role).toBe('player');
	});

	it('an unknown/garbage role fails closed to a player seat', async () => {
		const res = await call(
			event('POST /invites', { body: { campaignName: 'Camp', role: 'admin' } }),
		);
		expect(res.status).toBe(200);
		expect(res.body.role).toBe('player');
	});

	it('answers 404 for an absent, malformed, or expired token', async () => {
		const absent = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: 'A'.repeat(43) } }),
		);
		expect(absent.status).toBe(404);
		const malformed = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: '../../etc' } }),
		);
		expect(malformed.status).toBe(404);

		const { body } = await mint();
		const redeem = store.items.get(`invite#${body.token}|redeem`)!;
		redeem.expiresAt = String(Math.floor(Date.now() / 1000) - 10);
		const expired = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: body.token } }),
		);
		expect(expired.status).toBe(404);
	});

	it('revoke removes both rows so the join link dies immediately', async () => {
		const { body } = await mint();
		const rev = await call(
			event('DELETE /invites/{inviteId}', { params: { inviteId: body.inviteId } }),
		);
		expect(rev.status).toBe(200);
		const gone = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: body.token } }),
		);
		expect(gone.status).toBe(404);
		expect((await call(event('GET /invites'))).body.invites).toHaveLength(0);
	});

	it("cannot revoke another user's invite (404 — invites are sub-namespaced)", async () => {
		const { body } = await mint('owner-1');
		const res = await call(
			event('DELETE /invites/{inviteId}', {
				sub: 'intruder-2',
				params: { inviteId: body.inviteId },
			}),
		);
		expect(res.status).toBe(404);
	});

	it('preserves an optional co-DM role field on both rows and echoes it back', async () => {
		const res = await call(
			event('POST /invites', {
				name: 'Sam the GM',
				body: { campaignName: 'Co-run', role: 'co-dm' },
			}),
		);
		expect(res.status).toBe(200);
		expect(res.body.role).toBe('co-dm');
		// round-trips through the owner list and the public resolve response
		const list = await call(event('GET /invites'));
		expect(list.body.invites[0].role).toBe('co-dm');
		const pub = await call(
			event('GET /invites/resolve/{token}', { sub: null, params: { token: res.body.token } }),
		);
		expect(pub.body.role).toBe('co-dm');
	});
});

describe('invite email delivery (optional, fail-open)', () => {
	const mintWithEmail = (body: Record<string, unknown>) =>
		call(
			event('POST /invites', {
				name: 'Sam the GM',
				body: { campaignName: 'The Sunken Outpost', ...body },
			}),
		);

	it('emails the invite via SES when a recipient is supplied — link carries the token', async () => {
		const res = await mintWithEmail({ email: 'player@example.com', note: 'Thursdays 7pm' });
		expect(res.status).toBe(200);
		expect(res.body.emailStatus).toBe('sent');
		expect(res.body.emailedTo).toBe('player@example.com');
		expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/); // invite still minted normally
		// SES was called once, from the configured sender, to the recipient, with the join link.
		expect(store.sesCalls).toHaveLength(1);
		const input = store.sesCalls[0] as {
			FromEmailAddress: string;
			Destination: { ToAddresses: string[] };
			Content: { Simple: { Body: { Text: { Data: string } } } };
		};
		expect(input.FromEmailAddress).toBe('invites@dndtools.example');
		expect(input.Destination.ToAddresses).toEqual(['player@example.com']);
		const bodyText = input.Content.Simple.Body.Text.Data;
		expect(bodyText).toContain(`https://app.example.test/#/join?token=${res.body.token}`);
	});

	it('link-only invite (no email) does not call SES and reports emailStatus none', async () => {
		const res = await mintWithEmail({});
		expect(res.body.emailStatus).toBe('none');
		expect(res.body.emailedTo).toBeUndefined();
		expect(store.sesCalls).toHaveLength(0);
	});

	it('SES failure is non-fatal: the invite is still returned with emailStatus failed', async () => {
		store.ses.shouldThrow = true;
		const res = await mintWithEmail({ email: 'player@example.com' });
		expect(res.status).toBe(200);
		expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/); // link + QR still work
		expect(res.body.emailStatus).toBe('failed');
		expect(res.body.emailedTo).toBeUndefined();
		// The minted invite is still queryable (mint never rolls back on a send failure).
		expect((await call(event('GET /invites'))).body.invites).toHaveLength(1);
	});

	it('unconfigured sender is non-fatal: mints the invite with emailStatus not-configured', async () => {
		delete process.env.INVITE_SENDER; // no verified sender wired into this deployment
		const res = await mintWithEmail({ email: 'player@example.com' });
		expect(res.status).toBe(200);
		expect(res.body.emailStatus).toBe('not-configured');
		expect(store.sesCalls).toHaveLength(0); // never touches SES without a sender
		expect(res.body.token).toBeTruthy();
	});

	it('rejects a malformed email BEFORE minting (400 — a DM typo, not a send failure)', async () => {
		const res = await mintWithEmail({ email: 'not-an-email' });
		expect(res.status).toBe(400);
		expect(store.sesCalls).toHaveLength(0);
		// nothing was minted — the DM can fix the typo and retry
		expect((await call(event('GET /invites'))).body.invites).toHaveLength(0);
	});

	it('rejects an over-long email (400, length bound)', async () => {
		const res = await mintWithEmail({ email: `${'a'.repeat(250)}@x.co` });
		expect(res.status).toBe(400);
	});
});

describe('campaign wiki', () => {
	const PAGES = [
		{ slug: 'welcome', title: 'Welcome', markdown: '# Hi\nplayer-safe **lore**' },
		{ slug: 'factions', title: 'Factions', markdown: '- The Ashen Circle' },
	];
	// Publishing is Beacon-gated; put the caller on Beacon first.
	const asBeacon = async (sub = 'user-1') => {
		await call(event('POST /account/entitlements', { sub, body: { plan: 'beacon' } }));
	};
	const publish = (body: unknown, sub = 'user-1') => call(event('PUT /wiki', { sub, body }));

	it('serves documents from the published version and revokes them on unpublish', async () => {
		await asBeacon();
		const pub = await publish({
			title: 'Coast',
			access: 'public',
			pages: [{ ...PAGES[0], folder: 'Places', kind: 'recap' }],
		});
		const request = (document: string) =>
			event('GET /wikis/{wikiId}/{document}', {
				sub: null,
				params: { wikiId: pub.body.wikiId, document },
			});
		const read = async (document: string) =>
			(await handler(request(document), {} as never, () => {})) as {
				statusCode: number;
				body: string;
				headers: Record<string, string>;
			};
		const html = await read('reader');
		expect(html.statusCode).toBe(200);
		expect(html.body).toContain('<h2>Places</h2>');
		expect(html.body).not.toContain('user-1');
		expect((await read('rss.xml')).body).toContain('<item>');
		await publish({ title: 'Private', access: 'unlisted', pages: PAGES });
		expect((await read('sitemap.xml')).statusCode).toBe(404);
		expect((await read('reader')).headers['x-robots-tag']).toBe('noindex, nofollow');
		await publish({
			title: 'Locked',
			access: 'password',
			password: 'strong-password',
			pages: PAGES,
		});
		const locked = await read('reader');
		expect(locked.statusCode).toBe(302);
		expect(locked.headers.location).toContain('/#/wiki?id=');
		expect(locked.body).not.toContain('Locked');
		await call(event('DELETE /wiki'));
		expect((await read('reader')).statusCode).toBe(404);
	});

	it('publishes canonical URLs on a verified custom domain but keeps the app link on WEB_ORIGIN', async () => {
		await asBeacon();
		const pub = await publish({
			title: 'Coast',
			access: 'public',
			pages: [{ ...PAGES[0], folder: 'Places', kind: 'recap' }],
		});
		const saved = process.env.WIKI_CUSTOM_DOMAINS;
		process.env.WIKI_CUSTOM_DOMAINS = JSON.stringify({ [pub.body.wikiId]: 'campaign.example' });
		try {
			const html = (await handler(
				event('GET /wikis/{wikiId}/{document}', {
					sub: null,
					params: { wikiId: pub.body.wikiId, document: 'reader' },
				}),
				{} as never,
				() => {},
			)) as { body: string };
			expect(html.body).toContain('rel="canonical" href="https://campaign.example/wikis/');
			// The custom-domain distribution serves this wiki's documents and no SPA, so the app link
			// has to leave that host or it just bounces back to the text reader.
			expect(html.body).toContain('href="https://app.example.test/#/wiki?id=');
			expect(html.body).not.toContain('href="https://campaign.example/#/wiki');
		} finally {
			if (saved === undefined) delete process.env.WIKI_CUSTOM_DOMAINS;
			else process.env.WIKI_CUSTOM_DOMAINS = saved;
		}
	});

	it('strips secret callouts before storing or syndicating a recap', async () => {
		await asBeacon();
		const pub = await publish({
			title: 'Coast',
			access: 'public',
			pages: [
				{ ...PAGES[0], markdown: 'Shared lore\n> [!Secret]\n> Secret treasure', kind: 'recap' },
			],
		});
		expect(JSON.stringify(store.objects.get(`wikis/${pub.body.wikiId}.json`))).not.toContain(
			'Secret treasure',
		);
	});

	it('refuses to publish on a non-Beacon plan (403) — gate is honest even though plans are simulated', async () => {
		const res = await publish({ title: 'My Wiki', access: 'unlisted', pages: PAGES });
		expect(res.status).toBe(403);
		expect(res.body.error).toMatch(/beacon/i);
		// Nothing was written — no public site row exists.
		expect([...store.items.keys()].some((k) => k.startsWith('wiki#'))).toBe(false);
	});

	it('publishes on Beacon, returns a stable wikiId + status, and stores the bundle in S3', async () => {
		await asBeacon();
		const res = await publish({ title: 'My Wiki', access: 'unlisted', pages: PAGES });
		expect(res.status).toBe(200);
		expect(res.body.wikiId).toMatch(/^[A-Za-z0-9_-]{8,32}$/);
		expect(res.body).toMatchObject({ title: 'My Wiki', access: 'unlisted', pageCount: 2 });
		expect(res.body.size).toBeGreaterThan(0);
		// The status is readable back by the owner; the S3 bundle exists.
		const own = await call(event('GET /wiki'));
		expect(own.body).toMatchObject({ wikiId: res.body.wikiId, pageCount: 2 });
		expect(store.objects.has(`wikis/${res.body.wikiId}.json`)).toBe(true);
	});

	it('re-publish keeps the SAME wikiId + first publishedAt (readers’ links survive)', async () => {
		await asBeacon();
		const first = await publish({ title: 'V1', access: 'public', pages: PAGES });
		const again = await publish({ title: 'V2', access: 'unlisted', pages: [PAGES[0]] });
		expect(again.body.wikiId).toBe(first.body.wikiId);
		expect(again.body.publishedAt).toBe(first.body.publishedAt);
		expect(again.body.pageCount).toBe(1);
		expect(again.body.title).toBe('V2');
		expect(store.versions.get(`wikis/${first.body.wikiId}.json`)).toHaveLength(1);
	});

	it('removes a new wiki version when its following DynamoDB transaction fails', async () => {
		await asBeacon();
		store.failNextTransaction = true;
		const failed = await publish({ title: 'No orphan', access: 'public', pages: PAGES });
		expect(failed.status).toBe(500);
		expect(store.objects.size).toBe(0);
		expect(store.versions.size).toBe(0);
		expect((await call(event('GET /wiki'))).status).toBe(404);
	});

	it('cannot publish a wiki when account deletion wins the transaction race', async () => {
		await asBeacon();
		store.tombstoneBeforeNextAccountTransaction = true;
		const failed = await publish({ title: 'Too late', access: 'public', pages: PAGES });
		expect(failed.status).toBe(410);
		expect(store.objects.size).toBe(0);
		expect(store.versions.size).toBe(0);
		expect([...store.items.values()].some((row) => row.sk === 'site' || row.sk === 'wiki')).toBe(
			false,
		);
		expect([...store.items.values()].some((row) => row.sk?.startsWith('budget#'))).toBe(false);
	});

	it('reads a public wiki with NO auth and never leaks the owner sub', async () => {
		await asBeacon('owner-9');
		const pub = await publish({ title: 'Public Lore', access: 'public', pages: PAGES }, 'owner-9');
		const read = await call(
			event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: pub.body.wikiId } }),
		);
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({
			wikiId: pub.body.wikiId,
			title: 'Public Lore',
			pageCount: 2,
		});
		expect(read.body.pages).toHaveLength(2);
		expect(read.body.pages[0]).toMatchObject({ slug: 'welcome', title: 'Welcome' });
		expect(JSON.stringify(read.body)).not.toContain('owner-9');
		expect(read.body.ownerSub).toBeUndefined();
		expect(read.body.passwordHash).toBeUndefined();
	});

	it('answers 404 for an absent or malformed wiki id (hostile input is bounded)', async () => {
		expect(
			(await call(event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: 'ABCDEFGH' } })))
				.status,
		).toBe(404);
		expect(
			(await call(event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: '../../etc' } })))
				.status,
		).toBe(404);
	});

	it('password wikis: 401 without/with a wrong password, 200 with the right one — pages hidden until then', async () => {
		await asBeacon();
		const pub = await publish({
			title: 'Secret',
			access: 'password',
			password: 'dragons',
			pages: PAGES,
		});
		expect(pub.status).toBe(200);

		const noPw = await call(
			event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: pub.body.wikiId } }),
		);
		expect(noPw.status).toBe(401);
		expect(noPw.body.pages).toBeUndefined(); // content withheld

		const wrong = {
			...event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: pub.body.wikiId } }),
			headers: { 'x-wiki-password': 'nope' },
		};
		expect((await call(wrong as never)).status).toBe(401);

		const right = {
			...event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: pub.body.wikiId } }),
			headers: { 'x-wiki-password': 'dragons' },
		};
		const ok = await call(right as never);
		expect(ok.status).toBe(200);
		expect(ok.body.pages).toHaveLength(2);
	});

	it('rate-limits repeated public wiki password failures before doing more scrypt work', async () => {
		await asBeacon();
		const pub = await publish({
			title: 'Secret',
			access: 'password',
			password: 'dragons',
			pages: PAGES,
		});
		const wrong = () =>
			call({
				...event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: pub.body.wikiId } }),
				headers: { 'x-wiki-password': 'wrong' },
			} as never);
		for (let attempt = 0; attempt < 5; attempt += 1) expect((await wrong()).status).toBe(401);
		const limited = await wrong();
		expect(limited.status).toBe(429);
		expect(limited.body.error).toMatch(/too many/i);
	});

	it('rejects a password wiki with a too-short/absent password (400)', async () => {
		await asBeacon();
		expect(
			(await publish({ title: 'S', access: 'password', password: '123', pages: PAGES })).status,
		).toBe(400);
		expect((await publish({ title: 'S', access: 'password', pages: PAGES })).status).toBe(400);
	});

	it('validates page shape: bad slug, duplicate slug, empty pages, bad access (400)', async () => {
		await asBeacon();
		expect((await publish({ title: 'T', access: 'public', pages: [] })).status).toBe(400);
		expect(
			(
				await publish({
					title: 'T',
					access: 'public',
					pages: [{ slug: 'Not Kebab', title: 'x', markdown: '' }],
				})
			).status,
		).toBe(400);
		expect(
			(
				await publish({
					title: 'T',
					access: 'public',
					pages: [
						{ slug: 'a', title: 'x', markdown: '' },
						{ slug: 'a', title: 'y', markdown: '' },
					],
				})
			).status,
		).toBe(400);
		expect((await publish({ title: 'T', access: 'sometimes', pages: PAGES })).status).toBe(400);
	});

	it('drops unknown/hostile page fields — only text fields are persisted (no script survives)', async () => {
		await asBeacon();
		const pub = await publish({
			title: 'Clean',
			access: 'public',
			pages: [
				{
					slug: 'p',
					title: 'P',
					markdown: 'ok',
					onclick: 'alert(1)',
					__proto__: { polluted: true },
				},
			],
		});
		const bundle = store.objects.get(`wikis/${pub.body.wikiId}.json`) as {
			pages: Record<string, unknown>[];
		};
		expect(Object.keys(bundle.pages[0]).sort()).toEqual(['markdown', 'slug', 'title', 'updatedAt']);
	});

	it('rejects an oversized bundle (400, size cap)', async () => {
		await asBeacon();
		const huge = [{ slug: 'big', title: 'Big', markdown: 'x'.repeat(600 * 1024) }];
		const res = await publish({ title: 'T', access: 'public', pages: huge });
		expect(res.status).toBe(400);
		expect(res.body.error).toMatch(/too large/i);
	});

	it('unpublish kills the public link immediately and leaves no S3 bundle', async () => {
		await asBeacon();
		const pub = await publish({ title: 'Bye', access: 'public', pages: PAGES });
		const del = await call(event('DELETE /wiki'));
		expect(del.status).toBe(200);
		const gone = await call(
			event('GET /wikis/{wikiId}', { sub: null, params: { wikiId: pub.body.wikiId } }),
		);
		expect(gone.status).toBe(404);
		expect((await call(event('GET /wiki'))).status).toBe(404);
		expect(store.objects.has(`wikis/${pub.body.wikiId}.json`)).toBe(false);
	});

	it('is tenant-isolated: another account has no wiki even after this one publishes', async () => {
		await asBeacon('owner-1');
		await publish({ title: 'Mine', access: 'public', pages: PAGES }, 'owner-1');
		const other = await call(event('GET /wiki', { sub: 'intruder-2' }));
		expect(other.status).toBe(404);
	});

	it('export + delete-account include and purge the published wiki', async () => {
		await asBeacon();
		const pub = await publish({ title: 'Exported', access: 'unlisted', pages: PAGES });
		const exp = await call(event('POST /account/export'));
		expect(exp.body.publishedWiki).toMatchObject({ wikiId: pub.body.wikiId, title: 'Exported' });

		await call(event('DELETE /account'));
		expect(store.objects.has(`wikis/${pub.body.wikiId}.json`)).toBe(false);
		expect([...store.items.keys()].some((k) => k.startsWith('wiki#'))).toBe(false);
	});
});

describe('account', () => {
	it('returns the profile mapped from Cognito and updates the display name', async () => {
		const prof = await call(event('GET /account/profile'));
		expect(prof.body).toEqual({
			email: 'dm@example.com',
			displayName: 'Sam Rivers',
			createdAt: '2026-01-01T00:00:00.000Z',
		});

		const upd = await call(event('PUT /account/profile', { body: { displayName: 'Sam R.' } }));
		expect(upd.status).toBe(200);
		const cognitoCall = store.cognitoCalls.find((c) => c.name === 'AdminUpdateUserAttributes')!;
		expect(cognitoCall.input.UserAttributes).toEqual([{ Name: 'name', Value: 'Sam R.' }]);
		expect(cognitoCall.input.Username).toBe('user-1'); // from verified claims, not input
	});

	it('rejects an over-long display name (400)', async () => {
		const res = await call(
			event('PUT /account/profile', { body: { displayName: 'x'.repeat(61) } }),
		);
		expect(res.status).toBe(400);
	});

	it('lists devices and revokes one device vs all sessions', async () => {
		const list = await call(event('GET /account/devices'));
		expect(list.body.devices).toEqual([
			{ deviceKey: 'dk-1', name: 'MacBook', lastSeen: '2026-07-01T00:00:00.000Z' },
		]);

		const one = await call(event('POST /account/devices/revoke', { body: { deviceKey: 'dk-1' } }));
		expect(one.body.revoked).toBe('device');
		expect(
			store.cognitoCalls.some(
				(c) => c.name === 'AdminForgetDevice' && c.input.DeviceKey === 'dk-1',
			),
		).toBe(true);

		const all = await call(event('POST /account/devices/revoke', { body: {} }));
		expect(all.body.revoked).toBe('all-sessions');
		expect(store.cognitoCalls.some((c) => c.name === 'AdminUserGlobalSignOut')).toBe(true);
	});

	it('exports the account data (profile + entitlement + invites + own listings, E2EE note)', async () => {
		await call(event('POST /account/entitlements', { body: { plan: 'beacon' } }));
		await call(event('POST /invites', { body: { campaignName: 'Camp' } }));
		await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));
		await call(event('POST /marketplace/modules', { sub: 'someone-else', body: GOOD_MODULE }));

		const res = await call(event('POST /account/export'));
		expect(res.status).toBe(200);
		expect(res.body.profile.email).toBe('dm@example.com');
		expect(res.body.entitlement).toEqual({
			plan: 'beacon',
			simulated: true,
			canChangePlan: true,
		});
		expect(res.body.invites).toHaveLength(1);
		expect(res.body.publishedModules).toHaveLength(1); // only the caller's own
		expect(res.body.note).toMatch(/end-to-end encrypted/i);
	});

	it('locks direct callers and returns 202 until a strong sync purge marker exists', async () => {
		store.items.delete('user-1#primary|usage#quota');
		store.items.set('account#user-1|profile', {
			pk: 'account#user-1',
			sk: 'profile',
			displayName: 'Still here until phase two',
		});

		const first = await call(event('DELETE /account'));
		expect(first.status).toBe(202);
		expect(first.body).toMatchObject({
			ok: false,
			code: 'cloud-backup-purge-required',
		});
		expect(first.body.message).toMatch(/encrypted cloud backup/i);
		const firstDeletedAt = store.items.get('account#user-1|entitlement')?.deletedAt;
		expect(firstDeletedAt).toBeTruthy();
		expect(store.items.has('account#user-1|profile')).toBe(true);
		expect(store.cognitoCalls).toHaveLength(0);
		expect(store.getItemCalls).toContainEqual({
			table: 'ops',
			key: { vaultId: 'user-1#primary', sk: 'usage#quota' },
			consistent: true,
		});

		const retry = await call(event('DELETE /account'));
		expect(retry.status).toBe(202);
		expect(store.items.get('account#user-1|entitlement')?.deletedAt).toBe(firstDeletedAt);
		expect(store.cognitoCalls).toHaveLength(0);

		store.items.set('user-1#primary|usage#quota', {
			vaultId: 'user-1#primary',
			sk: 'usage#quota',
			storedBytes: '0',
			operationCount: '0',
			state: 'deleted',
		});
		const completed = await call(event('DELETE /account'));
		expect(completed.status).toBe(200);
		expect(store.items.has('account#user-1|profile')).toBe(false);
		expect(store.cognitoCalls.map((entry) => entry.name)).toEqual([
			'AdminUserGlobalSignOut',
			'AdminDeleteUser',
		]);
	});

	it('does not accept an incomplete or non-zero sync deletion marker', async () => {
		store.items.set('user-1#primary|usage#quota', {
			vaultId: 'user-1#primary',
			sk: 'usage#quota',
			storedBytes: '1',
			operationCount: '0',
			state: 'deleted',
		});
		const res = await call(event('DELETE /account'));
		expect(res.status).toBe(202);
		expect(store.cognitoCalls).toHaveLength(0);
	});

	it('delete account signs out everywhere, purges rows + payloads, then deletes the user', async () => {
		await call(event('POST /account/entitlements', { body: { plan: 'lantern' } }));
		const inv = await call(event('POST /invites', { body: { campaignName: 'Camp' } }));
		await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));

		const res = await call(event('DELETE /account'));
		expect(res.status).toBe(200);
		// Only the 45-day stale-token tombstone remains; all user content and public lookups are gone.
		expect([...store.items.keys()].filter((k) => k.startsWith('account#user-1|'))).toEqual([
			'account#user-1|entitlement',
		]);
		expect(store.items.get('account#user-1|entitlement')).toHaveProperty('deletedAt');
		expect(Number(store.items.get('account#user-1|entitlement')?.expiresAt)).toBeGreaterThan(
			Math.floor(Date.now() / 1000) + 44 * 24 * 60 * 60,
		);
		expect(store.items.has(`invite#${inv.body.token}|redeem`)).toBe(false);
		expect(store.objects.size).toBe(0);
		const names = store.cognitoCalls.map((c) => c.name);
		expect(names.indexOf('AdminUserGlobalSignOut')).toBeLessThan(names.indexOf('AdminDeleteUser'));
		expect(store.queryCalls).toContainEqual({ table: 'app', consistent: true });
	});

	it('treats Cognito UserNotFound as idempotent deletion success', async () => {
		store.cognitoUserNotFound.add('AdminUserGlobalSignOut');
		store.cognitoUserNotFound.add('AdminDeleteUser');
		const res = await call(event('DELETE /account'));
		expect(res.status).toBe(200);
		expect(store.cognitoCalls.map((entry) => entry.name)).toEqual([
			'AdminUserGlobalSignOut',
			'AdminDeleteUser',
		]);
		expect(store.items.get('account#user-1|entitlement')).toHaveProperty('deletedAt');
	});

	it('retains a tombstone that blocks stale JWTs from restoring a plan or account data', async () => {
		await call(event('POST /account/entitlements', { body: { plan: 'beacon' } }));
		expect((await call(event('DELETE /account'))).status).toBe(200);

		const stalePlan = await call(event('POST /account/entitlements', { body: { plan: 'beacon' } }));
		expect(stalePlan.status).toBe(410);
		expect(store.items.get('account#user-1|entitlement')).toMatchObject({
			pk: 'account#user-1',
			sk: 'entitlement',
		});
		expect(store.items.get('account#user-1|entitlement')?.plan).toBeUndefined();

		const staleInvite = await call(
			event('POST /invites', { body: { campaignName: 'Should not exist' } }),
		);
		expect(staleInvite.status).toBe(410);
		expect([...store.items.keys()].some((key) => key.startsWith('invite#'))).toBe(false);
	});
});

// --- RC-CLD-4.5: discovery — search and filters, featured, ratings, moderation --------------------
describe('discovery (RC-CLD-4.5)', () => {
	const MAINTAINER = 'maint-1';
	const ABSENT = '00000000-0000-4000-8000-000000000000';
	type Listing = { moduleId: string; featured: boolean; [key: string]: unknown };
	type Review = { reviewId: string; stars: number; mine: boolean; [key: string]: unknown };

	beforeEach(() => {
		process.env.MARKETPLACE_MAINTAINER_SUBS = MAINTAINER;
		// Every write below lands one second after the last, so "newest first" is deterministic.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-09-01T00:00:00.000Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const step = async (e: APIGatewayProxyEventV2) => {
		vi.setSystemTime(Date.now() + 1000);
		return call(e);
	};

	/** Publish a `.dndmodule` as `sub` with the facets a real manifest would carry. */
	async function publish(
		sub: string,
		over: {
			name?: string;
			summary?: string;
			kind?: 'content-module' | 'scene-package';
			systems?: string[];
			license?: string;
		} = {},
	) {
		const body = bundleBody(over.kind ?? 'content-module');
		const manifest = (body.package as { manifest: Record<string, unknown> }).manifest;
		if (over.systems) manifest.systems = over.systems;
		if (over.license) manifest.license = over.license;
		if (over.name) body.name = over.name;
		if (over.summary) body.summary = over.summary;
		const res = await step(event('POST /marketplace/modules', { sub, body }));
		expect(res.status).toBe(200);
		return res.body.moduleId as string;
	}

	const install = (sub: string, moduleId: string) =>
		step(event('POST /listings/{moduleId}/install', { sub, params: { moduleId } }));
	const rate = (sub: string, moduleId: string, body: unknown) =>
		step(event('PUT /listings/{moduleId}/review', { sub, params: { moduleId }, body }));
	const flag = (sub: string, moduleId: string, reviewId: string, body?: unknown) =>
		step(
			event('POST /listings/{moduleId}/reviews/{reviewId}/flag', {
				sub,
				params: { moduleId, reviewId },
				body,
			}),
		);
	const reviewsOf = (sub: string, moduleId: string) =>
		call(event('GET /listings/{moduleId}/reviews', { sub, params: { moduleId } }));
	const search = async (query: Record<string, string> = {}, sub = 'dm-1') => {
		const res = await call(event('GET /listings', { sub, query }));
		expect(res.status).toBe(200);
		return res.body as {
			listings: Listing[];
			total: number;
			facets: { systems: string[]; licenses: string[] };
		};
	};
	const ids = async (query: Record<string, string>) =>
		(await search(query)).listings.map((listing) => listing.moduleId);

	describe('GET /listings', () => {
		it('searches by words, kind, system and licence, newest first, with facets over the whole shelf', async () => {
			const crypt = await publish('pub-a', {
				name: 'The Sunken Crypt',
				summary: 'A three-session delve under a drowned chapel.',
				systems: ['DnD5e'],
				license: 'CC-BY-4.0',
			});
			const nave = await publish('pub-b', {
				kind: 'scene-package',
				name: 'Flooded Nave',
				summary: 'Battle maps for the drowned chapel.',
				systems: ['pathfinder-2e'],
				license: 'cc-by-4.0',
			});
			vi.setSystemTime(Date.now() + 1000);
			const legacy = (
				await call(event('POST /marketplace/modules', { sub: 'pub-c', body: GOOD_MODULE }))
			).body.moduleId as string;

			const all = await search();
			expect(all.listings.map((listing) => listing.moduleId)).toEqual([legacy, nave, crypt]);
			expect(all.total).toBe(3);
			expect(all.facets).toEqual({ systems: ['dnd5e', 'pathfinder-2e'], licenses: ['CC-BY-4.0'] });
			expect(all.listings.find((listing) => listing.moduleId === crypt)).toMatchObject({
				kind: 'content-module',
				systems: ['dnd5e'],
				license: 'CC-BY-4.0',
				rating: { average: null, count: 0 },
				featured: false,
				installed: false,
				myReview: null,
				owned: false,
			});
			// A legacy bare widget package carries neither facet, and no owner identity is echoed.
			expect(all.listings[0]).toMatchObject({ kind: 'widget-package', systems: [], license: '' });
			expect(JSON.stringify(all)).not.toMatch(/pub-[abc]/);

			expect(await ids({ kind: 'scene-package' })).toEqual([nave]);
			expect(await ids({ system: 'dnd5e' })).toEqual([crypt]);
			// Case and the builtin:/custom: namespace are folded away, as the facet was at publish.
			expect(await ids({ system: 'custom:DND5E' })).toEqual([crypt]);
			expect(await ids({ license: 'CC-BY-4.0' })).toEqual([nave, crypt]);
			expect(await ids({ q: 'drowned chapel' })).toEqual([nave, crypt]);
			expect(await ids({ q: 'CRYPT drowned' })).toEqual([crypt]);
			expect(await ids({ q: 'drowned', kind: 'content-module' })).toEqual([crypt]);
			expect(await ids({ q: 'nothing like this' })).toEqual([]);

			// Filtering never shrinks the menus it is chosen from.
			const filtered = await search({ system: 'dnd5e' });
			expect(filtered.total).toBe(1);
			expect(filtered.facets.systems).toEqual(['dnd5e', 'pathfinder-2e']);
		});

		it('rejects a malformed search (400) and an anonymous one (401)', async () => {
			const status = async (query: Record<string, string>) =>
				(await call(event('GET /listings', { query }))).status;
			expect(await status({ kind: 'spell-book' })).toBe(400);
			expect(await status({ q: 'x'.repeat(101) })).toBe(400);
			expect(await status({ q: 'a b c d e f g h i' })).toBe(400);
			expect(await status({ system: 's'.repeat(81) })).toBe(400);
			expect(await status({ license: 'l'.repeat(81) })).toBe(400);
			expect((await call(event('GET /listings', { sub: null }))).status).toBe(401);
		});
	});

	describe('featured set (GET is open to every account; PUT is maintainer-only)', () => {
		it('lets only a maintainer set the row, and fails closed with no maintainer configured', async () => {
			const a = await publish('pub-a', { name: 'Alpha' });
			const b = await publish('pub-b', { name: 'Beta' });
			expect((await call(event('GET /listings/featured'))).body).toEqual({ featured: [] });

			const denied = await call(
				event('PUT /listings/featured', { sub: 'dm-1', body: { moduleIds: [a] } }),
			);
			expect(denied.status).toBe(403);
			expect(denied.body.error).toMatch(/maintainers/);
			process.env.MARKETPLACE_MAINTAINER_SUBS = '';
			const noneConfigured = await call(
				event('PUT /listings/featured', { sub: MAINTAINER, body: { moduleIds: [a] } }),
			);
			expect(noneConfigured.status).toBe(403);
			expect([...store.items.keys()].some((key) => key.startsWith('featured|'))).toBe(false);

			process.env.MARKETPLACE_MAINTAINER_SUBS = ` someone-else , ${MAINTAINER}`;
			const set = await step(
				event('PUT /listings/featured', { sub: MAINTAINER, body: { moduleIds: [b, a] } }),
			);
			expect(set.status).toBe(200);
			expect(set.body.featured.map((listing: Listing) => listing.moduleId)).toEqual([b, a]);

			const read = await call(event('GET /listings/featured', { sub: 'dm-1' }));
			expect(read.body.featured.map((listing: Listing) => listing.moduleId)).toEqual([b, a]);
			expect(read.body.featured.every((listing: Listing) => listing.featured)).toBe(true);
			expect((await search()).listings.every((listing) => listing.featured)).toBe(true);

			// PUT replaces the set: what is not named any more leaves the row.
			await step(event('PUT /listings/featured', { sub: MAINTAINER, body: { moduleIds: [a] } }));
			const replaced = await call(event('GET /listings/featured'));
			expect(replaced.body.featured.map((listing: Listing) => listing.moduleId)).toEqual([a]);
			expect((await search()).listings.find((listing) => listing.moduleId === b)?.featured).toBe(
				false,
			);

			// A listing its publisher removes drops out of the row with it.
			await call(
				event('DELETE /marketplace/modules/{moduleId}', { sub: 'pub-a', params: { moduleId: a } }),
			);
			expect((await call(event('GET /listings/featured'))).body.featured).toEqual([]);
		});

		it('validates the set: an array of at most 12 distinct, existing listing ids', async () => {
			const a = await publish('pub-a');
			const put = (body: unknown) =>
				call(event('PUT /listings/featured', { sub: MAINTAINER, body }));
			expect((await put({ moduleIds: a })).status).toBe(400);
			expect((await put({ moduleIds: [a, a] })).status).toBe(400);
			expect((await put({ moduleIds: ['not-a-uuid'] })).status).toBe(400);
			const missing = await put({ moduleIds: [ABSENT] });
			expect(missing.status).toBe(400);
			expect(missing.body.error).toMatch(/no listing/);
			expect((await put({ moduleIds: Array.from({ length: 13 }, () => a) })).status).toBe(400);
			const cleared = await put({ moduleIds: [] });
			expect(cleared.status).toBe(200);
			expect(cleared.body.featured).toEqual([]);
		});
	});

	describe('installs and ratings', () => {
		it('requires an install record before a rating, and never lets a publisher rate their own module', async () => {
			const moduleId = await publish('pub-a');
			const early = await rate('dm-1', moduleId, { stars: 5 });
			expect(early.status).toBe(403);
			expect(early.body.error).toMatch(/install/i);
			expect([...store.items.keys()].some((key) => key.includes('review#'))).toBe(false);

			expect((await install('pub-a', moduleId)).status).toBe(200);
			const self = await rate('pub-a', moduleId, { stars: 5 });
			expect(self.status).toBe(403);
			expect(self.body.error).toMatch(/you published/i);

			expect((await install('dm-1', moduleId)).body).toEqual({ ok: true, installed: true });
			const rated = await rate('dm-1', moduleId, { stars: 4, note: '  Great dungeon.  ' });
			expect(rated.status).toBe(200);
			expect(rated.body.review).toMatchObject({ stars: 4, note: 'Great dungeon.' });
			expect(rated.body.rating).toEqual({ average: 4, count: 1 });

			const [seen] = (await search()).listings;
			expect(seen).toMatchObject({
				installed: true,
				rating: { average: 4, count: 1 },
				myReview: { reviewId: rated.body.review.reviewId, stars: 4, note: 'Great dungeon.' },
			});
			// Another DM sees the same average but none of dm-1's own state.
			const [other] = (await search({}, 'dm-2')).listings;
			expect(other).toMatchObject({ installed: false, myReview: null, rating: { average: 4 } });
		});

		it('validates stars (whole 1–5) and the 280-character note; 404s unknown listings', async () => {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			for (const stars of [0, 6, 2.5, '5', null, undefined]) {
				expect((await rate('dm-1', moduleId, { stars })).status).toBe(400);
			}
			expect((await rate('dm-1', moduleId, { stars: 3, note: 'x'.repeat(281) })).status).toBe(400);
			expect((await rate('dm-1', moduleId, { stars: 3, note: 'x'.repeat(280) })).status).toBe(200);
			expect((await rate('dm-1', ABSENT, { stars: 3 })).status).toBe(404);
			expect((await install('dm-1', ABSENT)).status).toBe(404);
			expect((await install('dm-1', 'not-a-uuid')).status).toBe(400);
			expect((await reviewsOf('dm-1', ABSENT)).status).toBe(404);
		});

		it('keeps one rating per DM: an edit moves the average, a second DM adds to the count', async () => {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			await install('dm-2', moduleId);
			const first = await rate('dm-1', moduleId, { stars: 2 });
			const edited = await rate('dm-1', moduleId, { stars: 5, note: 'Grew on me.' });
			expect(edited.body.review.reviewId).toBe(first.body.review.reviewId);
			expect(edited.body.review.createdAt).toBe(first.body.review.createdAt);
			expect(edited.body.rating).toEqual({ average: 5, count: 1 });
			const second = await rate('dm-2', moduleId, { stars: 4 });
			expect(second.body.rating).toEqual({ average: 4.5, count: 2 });

			const listed = await reviewsOf('dm-2', moduleId);
			expect(listed.status).toBe(200);
			expect(listed.body.reviews.map((r: Review) => [r.stars, r.mine])).toEqual([
				[4, true],
				[5, false],
			]);
			expect(listed.body.reviews[1].note).toBe('Grew on me.');
			expect(listed.body.rating).toEqual({ average: 4.5, count: 2 });
			// Authorship is a per-caller boolean; no reviewer's sub reaches the response.
			expect(JSON.stringify(listed.body)).not.toMatch(/dm-1|dm-2/);
		});

		it('refuses a concurrent save even when both revisions have the same timestamp', async () => {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			await rate('dm-1', moduleId, { stars: 3 });
			const mirrorKey = `account#dm-1|review#${moduleId}`;
			store.beforeNextTransaction = () => {
				const mirror = store.items.get(mirrorKey)!;
				store.items.set(mirrorKey, { ...mirror, revision: 'concurrent-revision' });
			};
			const raced = await rate('dm-1', moduleId, { stars: 5 });
			expect(raced.status).toBe(409);
			expect((await reviewsOf('dm-1', moduleId)).body.rating).toEqual({ average: 3, count: 1 });
		});

		it('does not recreate reviews after the listing is removed mid-request', async () => {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			store.beforeNextTransaction = () => {
				store.items.delete(`module#${moduleId}|listing`);
			};
			expect((await rate('dm-1', moduleId, { stars: 4 })).status).toBe(409);
			expect(store.items.has(`account#dm-1|review#${moduleId}`)).toBe(false);
			expect([...store.items.keys()].some((key) => key.startsWith('listing-ratings|'))).toBe(false);
			expect([...store.items.values()].some((row) => row.reviewerSub === 'dm-1')).toBe(false);
		});

		it('writes no rating once the account is deleted mid-request (410)', async () => {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			store.items.set('account#dm-1|entitlement', { pk: 'account#dm-1', sk: 'entitlement' });
			store.tombstoneBeforeNextAccountTransaction = true;
			expect((await rate('dm-1', moduleId, { stars: 4 })).status).toBe(410);
			expect(store.items.has(`account#dm-1|review#${moduleId}`)).toBe(false);
			expect([...store.items.keys()].some((key) => key.startsWith('listing-ratings|'))).toBe(false);
		});
	});

	describe('reports and the moderation queue (maintainer-only)', () => {
		async function ratedListing() {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			await install('dm-2', moduleId);
			const spam = (await rate('dm-1', moduleId, { stars: 1, note: 'Spam spam spam.' })).body.review
				.reviewId as string;
			const fair = (await rate('dm-2', moduleId, { stars: 5 })).body.review.reviewId as string;
			return { moduleId, spam, fair };
		}

		it('queues a reported review: one report per DM, never by the reviewer themself', async () => {
			const { moduleId, spam } = await ratedListing();
			expect((await flag('dm-1', moduleId, spam)).status).toBe(400);
			for (const sub of ['dm-2', 'dm-2', 'dm-3']) {
				expect((await flag(sub, moduleId, spam, { reason: 'Not a review.' })).status).toBe(200);
			}
			expect((await flag('dm-2', moduleId, ABSENT)).status).toBe(404);
			expect((await flag('dm-2', moduleId, 'not-a-uuid')).status).toBe(400);
			expect((await flag('dm-2', moduleId, spam, { reason: 'r'.repeat(281) })).status).toBe(400);

			expect((await call(event('GET /moderation/reviews', { sub: 'dm-2' }))).status).toBe(403);
			const queue = await call(event('GET /moderation/reviews', { sub: MAINTAINER }));
			expect(queue.status).toBe(200);
			expect(queue.body.reviews).toEqual([
				expect.objectContaining({
					moduleId,
					reviewId: spam,
					listingName: 'The Sunken Crypt',
					stars: 1,
					note: 'Spam spam spam.',
					flagCount: 2,
					lastReason: 'Not a review.',
				}),
			]);
			expect(JSON.stringify(queue.body)).not.toMatch(/dm-1/);
		});

		it('lets only a maintainer resolve: dismiss keeps the review, remove takes it out of the aggregate', async () => {
			const { moduleId, spam, fair } = await ratedListing();
			await flag('dm-3', moduleId, spam);
			await flag('dm-3', moduleId, fair);
			const resolve = (sub: string, body: unknown) =>
				step(event('POST /moderation/reviews/resolve', { sub, body }));

			expect((await resolve('dm-3', { moduleId, reviewId: spam, action: 'remove' })).status).toBe(
				403,
			);
			expect((await resolve(MAINTAINER, { moduleId, reviewId: spam, action: 'ban' })).status).toBe(
				400,
			);
			expect(
				(await resolve(MAINTAINER, { moduleId: 'x', reviewId: spam, action: 'remove' })).status,
			).toBe(400);

			expect(
				(await resolve(MAINTAINER, { moduleId, reviewId: fair, action: 'dismiss' })).body,
			).toEqual({
				ok: true,
				action: 'dismiss',
			});
			expect(
				(await resolve(MAINTAINER, { moduleId, reviewId: spam, action: 'remove' })).status,
			).toBe(200);
			expect(
				(await call(event('GET /moderation/reviews', { sub: MAINTAINER }))).body.reviews,
			).toEqual([]);

			const left = await reviewsOf('dm-3', moduleId);
			expect(left.body.reviews.map((r: Review) => r.reviewId)).toEqual([fair]);
			expect(left.body.rating).toEqual({ average: 5, count: 1 });
			// The reviewer's own copy went with it, so a fresh rating counts once, not twice.
			expect(store.items.has(`account#dm-1|review#${moduleId}`)).toBe(false);
			expect((await rate('dm-1', moduleId, { stars: 3 })).body.rating).toEqual({
				average: 4,
				count: 2,
			});
			expect(
				(await resolve(MAINTAINER, { moduleId, reviewId: spam, action: 'remove' })).status,
			).toBe(404);
		});
	});

	describe('removal and the account', () => {
		it('a removed listing takes its ratings, aggregate, featured slot, reports and reviewer copies with it', async () => {
			const moduleId = await publish('pub-a');
			await install('dm-1', moduleId);
			const reviewId = (await rate('dm-1', moduleId, { stars: 2 })).body.review.reviewId as string;
			await flag('dm-2', moduleId, reviewId);
			await step(
				event('PUT /listings/featured', { sub: MAINTAINER, body: { moduleIds: [moduleId] } }),
			);

			const removed = await call(
				event('DELETE /marketplace/modules/{moduleId}', { sub: 'pub-a', params: { moduleId } }),
			);
			expect(removed.status).toBe(200);
			// Only the rows that belong to other accounts' own history remain: dm-1's install record
			// and dm-2's one-report marker, both purged with those accounts.
			expect([...store.items.keys()].filter((key) => key.includes(moduleId)).sort()).toEqual([
				`account#dm-1|install#${moduleId}`,
				`account#dm-2|flag#${moduleId}#${reviewId}`,
			]);
		});

		it("exports the caller's ratings and installs; deleting the account withdraws its ratings", async () => {
			const moduleId = await publish('pub-a');
			await install('user-1', moduleId);
			await install('dm-2', moduleId);
			const own = (await rate('user-1', moduleId, { stars: 2, note: 'Not for me.' })).body.review
				.reviewId as string;
			await rate('dm-2', moduleId, { stars: 4 });
			await flag('dm-2', moduleId, own);

			const exported = await call(event('POST /account/export'));
			expect(exported.body.reviews).toEqual([
				expect.objectContaining({ moduleId, stars: 2, note: 'Not for me.' }),
			]);
			expect(exported.body.installedModules).toEqual([
				expect.objectContaining({ moduleId, version: '1.0.0' }),
			]);

			expect((await call(event('DELETE /account'))).status).toBe(200);
			const after = await reviewsOf('dm-2', moduleId);
			expect(after.body.reviews.map((r: Review) => r.stars)).toEqual([4]);
			expect(after.body.rating).toEqual({ average: 4, count: 1 });
			expect([...store.items.keys()].some((key) => key.startsWith('review-flags|'))).toBe(false);
			expect([...store.items.keys()].filter((key) => key.startsWith('account#user-1|'))).toEqual([
				'account#user-1|entitlement',
			]);
		});
	});
});

// --- Google Play AI-content policy: the in-app report of an AI response ---------------------------
describe('AI response reports (POST /ai-reports)', () => {
	const REPORT = {
		feature: 'assistant',
		reason: 'offensive',
		note: 'A slur in the second line.',
		text: 'An answer the DM finds offensive.',
		provider: 'anthropic',
		model: 'claude-test-1',
		appVersion: '0.4.7',
		platform: 'android',
	};
	const report = (body: unknown, sub: string | null = 'user-1') =>
		call(event('POST /ai-reports', { sub, body }));
	const reportRows = () => [...store.items.values()].filter((row) => row.pk === 'ai-reports');

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-12T12:00:10Z'));
	});
	afterEach(() => vi.useRealTimers());

	it('stores the report without the reporter’s identity and keeps it for 180 days', async () => {
		const res = await report(REPORT);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({
			ok: true,
			reportId: expect.stringMatching(/^[0-9a-f-]{36}$/),
			receivedAt: '2026-12-12T12:00:10.000Z',
		});
		const rows = reportRows();
		expect(rows).toEqual([
			{
				pk: 'ai-reports',
				sk: `report#2026-12-12T12:00:10.000Z#${res.body.reportId}`,
				reportId: res.body.reportId,
				receivedAt: '2026-12-12T12:00:10.000Z',
				feature: 'assistant',
				reason: 'offensive',
				note: 'A slur in the second line.',
				text: 'An answer the DM finds offensive.',
				provider: 'anthropic',
				model: 'claude-test-1',
				appVersion: '0.4.7',
				platform: 'android',
				expiresAt: String(Date.parse('2026-12-12T12:00:10Z') / 1000 + 180 * 24 * 60 * 60),
			},
		]);
		// Nothing in the row ties it to an account: no sub, username, name, email or address.
		expect(JSON.stringify(rows)).not.toContain('user-1');
		expect(store.sesCalls).toHaveLength(0);
	});

	it('requires a signed-in account', async () => {
		expect((await report(REPORT, null)).status).toBe(401);
		expect(reportRows()).toEqual([]);
	});

	it('refuses a malformed report with a safe message and writes nothing', async () => {
		const bad = await report({ ...REPORT, reason: 'spam' });
		expect(bad).toMatchObject({ status: 400, body: { error: 'reason is not recognised' } });
		expect((await report({ ...REPORT, sub: 'someone-else' })).status).toBe(400);
		expect((await report({ ...REPORT, note: 'n'.repeat(501) })).status).toBe(400);
		expect((await report({ ...REPORT, text: '' })).status).toBe(400);
		expect((await report([REPORT])).status).toBe(400);
		const huge = await report({ ...REPORT, text: 'x'.repeat(20 * 1024) });
		expect(huge).toMatchObject({ status: 400, body: { error: 'report is too large' } });
		expect(reportRows()).toEqual([]);
	});

	it('cuts a long response to 1,500 characters and marks it cut', async () => {
		expect((await report({ ...REPORT, text: 'y'.repeat(4000) })).status).toBe(200);
		const [row] = reportRows();
		expect(row?.text).toHaveLength(1500);
		expect(row?.truncated).toBe('true');
	});

	it('keeps a response the app already cut marked as cut, and stores it unchanged', async () => {
		const cut = `${'y'.repeat(1499)}…`;
		expect((await report({ ...REPORT, text: cut, truncated: true })).status).toBe(200);
		const [row] = reportRows();
		expect(row?.text).toBe(cut);
		expect(row?.truncated).toBe('true');
	});

	it('allows 20 reports a day per account, then answers 429 until the next day', async () => {
		for (let minute = 0; minute < 2; minute++) {
			vi.setSystemTime(new Date(Date.parse('2026-12-12T12:00:10Z') + minute * 60_000));
			for (let i = 0; i < 10; i++) expect((await report(REPORT)).status).toBe(200);
		}
		vi.setSystemTime(new Date('2026-12-12T12:05:00Z'));
		const limited = await report(REPORT);
		expect(limited).toMatchObject({
			status: 429,
			body: { error: 'Daily AI response report limit reached. Try again later.' },
		});
		expect(reportRows()).toHaveLength(20);
		// Another account has its own budget.
		expect((await report(REPORT, 'user-2')).status).toBe(200);
		vi.setSystemTime(new Date('2026-12-13T00:00:10Z'));
		expect((await report(REPORT)).status).toBe(200);
	});

	it('writes nothing once the account is deleted mid-request (410) and gives the budget back', async () => {
		store.items.set('account#user-1|entitlement', { pk: 'account#user-1', sk: 'entitlement' });
		store.tombstoneBeforeNextAccountTransaction = true;
		expect((await report(REPORT)).status).toBe(410);
		expect(reportRows()).toEqual([]);
		expect([...store.items.keys()].some((key) => key.includes('budget#ai-report#'))).toBe(false);
	});

	it('leaves the reports in place when the reporter deletes the account, since none names it', async () => {
		expect((await report(REPORT)).status).toBe(200);
		const exported = await call(event('POST /account/export'));
		expect(JSON.stringify(exported.body)).not.toContain('An answer the DM finds offensive.');
		expect((await call(event('DELETE /account'))).status).toBe(200);
		expect(reportRows()).toHaveLength(1);
	});
});

// --- ADR-027: Stripe billing routes ---------------------------------------------------------------
describe('billing (ADR-027 — hosted Checkout + portal; the webhook writes plans)', () => {
	const ENT_KEY = 'account#user-1|entitlement';
	const activeStripeRow = (plan = 'lantern') => ({
		pk: 'account#user-1',
		sk: 'entitlement',
		plan,
		billingProvider: 'stripe',
		stripeCustomerId: 'cus_existing',
		stripeSubscriptionId: 'sub_existing',
		stripeSubscriptionStatus: 'active',
		stripePriceId: 'price_lm',
		billingInterval: 'month',
		currentPeriodEnd: '1800000000',
		cancelAtPeriodEnd: 'false',
		billingSyncedAt: '1000',
		lastStripeEventId: 'evt_1',
	});

	it('reports billing:null on a stage with no Stripe configuration', async () => {
		const res = await call(event('GET /account/entitlements'));
		expect(res.status).toBe(200);
		expect(res.body.billing).toBeNull();
	});

	it('fails checkout and portal CLOSED (503) when billing is not configured', async () => {
		const checkout = await call(
			event('POST /billing/checkout-session', { body: { plan: 'lantern', interval: 'month' } }),
		);
		expect(checkout.status).toBe(503);
		expect(billing.checkoutSessions).toEqual([]);
		expect(store.items.has(ENT_KEY)).toBe(false);
		expect((await call(event('POST /billing/portal-session'))).status).toBe(503);
	});

	it('fails checkout CLOSED (503) when the stack has no real web origin to return to', async () => {
		installFakeStripe();
		const saved = process.env.WEB_ORIGIN;
		process.env.WEB_ORIGIN = 'https://invalid.example';
		try {
			const res = await call(
				event('POST /billing/checkout-session', { body: { plan: 'lantern', interval: 'month' } }),
			);
			expect(res.status).toBe(503);
			const ent = await call(event('GET /account/entitlements'));
			expect(ent.body.billing).toMatchObject({ checkoutAvailable: false });
		} finally {
			process.env.WEB_ORIGIN = saved;
		}
	});

	it('validates plan and interval (400) before touching Stripe', async () => {
		installFakeStripe();
		for (const body of [
			{ plan: 'hearth', interval: 'month' },
			{ plan: 'platinum', interval: 'month' },
			{ plan: 'lantern', interval: 'weekly' },
			{ plan: 'lantern' },
		]) {
			expect((await call(event('POST /billing/checkout-session', { body }))).status).toBe(400);
		}
		expect(billing.customersCreated).toEqual([]);
		expect(billing.checkoutSessions).toEqual([]);
	});

	it('starts hosted Checkout: creates + binds a customer, returns the Stripe URL', async () => {
		installFakeStripe();
		const res = await call(
			event('POST /billing/checkout-session', {
				body: { plan: 'beacon', interval: 'year' },
				name: 'Sam Rivers',
			}),
		);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_1' });
		// One customer, keyed on the account so a double-click cannot create two.
		expect(billing.customersCreated).toHaveLength(1);
		expect(billing.customersCreated[0]).toMatchObject({
			name: 'Sam Rivers',
			metadata: { cognito_sub: 'user-1' },
			opts: { idempotencyKey: 'customer:user-1' },
		});
		expect(store.items.get(ENT_KEY)).toMatchObject({
			plan: 'hearth',
			stripeCustomerId: 'cus_1',
			billingProvider: 'stripe',
		});
		expect(store.items.get('stripe-customer#cus_1|account')).toMatchObject({ sub: 'user-1' });
		// The session is subscription-mode on the configured price, bound to the account twice,
		// and returns to the web app's upgrade route in BOTH outcomes.
		const session = billing.checkoutSessions[0];
		expect(session).toMatchObject({
			mode: 'subscription',
			customer: 'cus_1',
			client_reference_id: 'user-1',
			line_items: [{ price: 'price_by', quantity: 1 }],
			subscription_data: { metadata: { cognito_sub: 'user-1', plan: 'beacon' } },
			success_url: 'https://app.example.test/#/upgrade?checkout=success',
			cancel_url: 'https://app.example.test/#/upgrade?checkout=cancelled',
		});
		// The plan is NOT written here — only the webhook grants a paid tier.
		expect(store.items.get(ENT_KEY)?.plan).toBe('hearth');
	});

	it('reuses the bound customer on a second checkout', async () => {
		installFakeStripe();
		await call(
			event('POST /billing/checkout-session', { body: { plan: 'lantern', interval: 'month' } }),
		);
		await call(
			event('POST /billing/checkout-session', { body: { plan: 'lantern', interval: 'year' } }),
		);
		expect(billing.customersCreated).toHaveLength(1);
		expect(billing.checkoutSessions.map((s) => s.customer)).toEqual(['cus_1', 'cus_1']);
	});

	it('refuses a second subscription (409) while one is active — the portal changes plans', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, activeStripeRow());
		const res = await call(
			event('POST /billing/checkout-session', { body: { plan: 'beacon', interval: 'month' } }),
		);
		expect(res.status).toBe(409);
		expect(res.body.error).toMatch(/Manage billing/);
		expect(billing.checkoutSessions).toEqual([]);
	});

	it('allows a fresh checkout after a subscription ended (canceled row keeps the customer)', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, {
			...activeStripeRow('hearth'),
			stripeSubscriptionStatus: 'canceled',
		});
		const res = await call(
			event('POST /billing/checkout-session', { body: { plan: 'lantern', interval: 'month' } }),
		);
		expect(res.status).toBe(200);
		expect(billing.customersCreated).toEqual([]); // reused cus_existing
		expect(billing.checkoutSessions[0].customer).toBe('cus_existing');
	});

	it('refuses checkout for a deleted account (410) without creating a customer', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, { pk: 'account#user-1', sk: 'entitlement', deletedAt: '2026-07-14' });
		const res = await call(
			event('POST /billing/checkout-session', { body: { plan: 'lantern', interval: 'month' } }),
		);
		expect(res.status).toBe(410);
		expect(billing.customersCreated).toEqual([]);
	});

	it('opens the hosted portal only for an account with a Stripe customer', async () => {
		installFakeStripe({ portalConfigurationId: 'bpc_configured1' });
		const none = await call(event('POST /billing/portal-session'));
		expect(none.status).toBe(400);
		expect(none.body.error).toMatch(/no billing history/i);

		store.items.set(ENT_KEY, activeStripeRow());
		const res = await call(event('POST /billing/portal-session'));
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ url: 'https://billing.stripe.com/p/session/bps_1' });
		expect(billing.portalSessions[0]).toEqual({
			customer: 'cus_existing',
			return_url: 'https://app.example.test/#/settings',
			configuration: 'bpc_configured1',
		});
	});

	it('reports the bound subscription in the entitlement read (plan stays the single source)', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, {
			...activeStripeRow('beacon'),
			stripeSubscriptionStatus: 'past_due',
			cancelAtPeriodEnd: 'true',
		});
		const res = await call(event('GET /account/entitlements'));
		expect(res.body.plan).toBe('beacon');
		expect(res.body.billing).toEqual({
			provider: 'stripe',
			checkoutAvailable: true,
			portalAvailable: true,
			status: 'past_due',
			active: true,
			interval: 'month',
			currentPeriodEnd: 1800000000,
			cancelAtPeriodEnd: true,
			livemode: false,
			// RC-CLD-2.9: set to end, so the cloud copy goes 30 days after the period does.
			cloudDeletionAt: 1800000000 + 30 * 86400,
		});
	});

	it('preview plan changes cannot overwrite a live Stripe subscription (409) but keep the binding otherwise', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, activeStripeRow());
		const refused = await call(event('POST /account/entitlements', { body: { plan: 'hearth' } }));
		expect(refused.status).toBe(409);
		expect(store.items.get(ENT_KEY)?.plan).toBe('lantern');

		store.items.set(ENT_KEY, {
			...activeStripeRow('hearth'),
			stripeSubscriptionStatus: 'canceled',
		});
		const ok = await call(event('POST /account/entitlements', { body: { plan: 'beacon' } }));
		expect(ok.status).toBe(200);
		const row = store.items.get(ENT_KEY)!;
		expect(row).toMatchObject({ plan: 'beacon', stripeCustomerId: 'cus_existing' });
		// Numeric billing fields survive as NUMBERS (a string would break the webhook's stale guard).
		expect(row.billingSyncedAt).toBe('1000');
		expect(ok.body.billing).toMatchObject({
			portalAvailable: true,
			status: 'canceled',
			active: false,
		});
	});

	it('account deletion deletes the Stripe customer FIRST (cancelling its subscriptions)', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, activeStripeRow());
		store.items.set('stripe-customer#cus_existing|account', {
			pk: 'stripe-customer#cus_existing',
			sk: 'account',
			sub: 'user-1',
		});
		const res = await call(event('DELETE /account'));
		expect(res.status).toBe(200);
		expect(billing.customersDeleted).toEqual(['cus_existing']);
		expect(store.items.has('stripe-customer#cus_existing|account')).toBe(false);
	});

	it('account deletion tolerates an already-deleted Stripe customer', async () => {
		installFakeStripe();
		billing.deleteThrows = { code: 'resource_missing' };
		store.items.set(ENT_KEY, activeStripeRow());
		expect((await call(event('DELETE /account'))).status).toBe(200);
	});

	it('account deletion fails CLOSED (503) when a customer exists but billing is unreachable', async () => {
		store.items.set(ENT_KEY, activeStripeRow()); // billing.runtime stays null
		const res = await call(event('DELETE /account'));
		expect(res.status).toBe(503);
		expect(res.body.error).toMatch(/subscription cannot be cancelled/i);
		// The account is locked (phase 1 tombstone) but nothing else was removed yet.
		expect(store.items.get(ENT_KEY)?.deletedAt).toBeTruthy();
		expect(store.cognitoCalls.map((c) => c.name)).not.toContain('AdminDeleteUser');
	});

	it('export names the Stripe identifiers the account is bound to', async () => {
		installFakeStripe();
		store.items.set(ENT_KEY, activeStripeRow());
		const res = await call(event('POST /account/export'));
		expect(res.body.billing).toEqual({
			provider: 'stripe',
			customerId: 'cus_existing',
			subscriptionId: 'sub_existing',
			status: 'active',
			currentPeriodEnd: 1800000000,
		});
	});
});

describe('app-api per-user minute write quota', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-09-12T12:00:10Z'));
	});
	afterEach(() => vi.useRealTimers());

	it('accepts 20 listing writes, rejects the 21st before side effects, and resets next minute', async () => {
		for (let i = 0; i < 20; i++) {
			expect((await call(event('POST /marketplace/modules', { body: GOOD_MODULE }))).status).toBe(
				200,
			);
		}
		const rowsBefore = structuredClone([...store.items.entries()]);
		const objectsBefore = structuredClone([...store.versions.entries()]);
		const rejected = await call(event('POST /marketplace/modules', { body: GOOD_MODULE }));
		expect(rejected.status).toBe(429);
		expect(rejected.headers?.['retry-after']).toBe('50');
		expect([...store.items.entries()]).toEqual(rowsBefore);
		expect([...store.versions.entries()]).toEqual(objectsBefore);
		expect((await call(event('GET /marketplace/modules'))).status).toBe(200);
		expect(
			(await call(event('POST /marketplace/modules', { sub: 'user-2', body: GOOD_MODULE }))).status,
		).toBe(200);
		vi.setSystemTime(new Date('2026-09-12T12:01:00Z'));
		expect((await call(event('POST /marketplace/modules', { body: GOOD_MODULE }))).status).toBe(
			200,
		);
	});

	it('shares quota across write routes and counts invalid attempts', async () => {
		for (let i = 0; i < 20; i++) {
			expect((await call(event('POST /marketplace/modules', { body: {} }))).status).toBe(400);
		}
		for (const route of [
			'PUT /account/profile',
			'DELETE /wiki',
			'POST /invites',
			'POST /billing/checkout-session',
			// Integration's discovery writes share this quota with publishing.
			'POST /listings/{moduleId}/install',
			'PUT /listings/{moduleId}/review',
			'POST /listings/{moduleId}/reviews/{reviewId}/flag',
			'POST /moderation/reviews/resolve',
			'POST /ai-reports',
		]) {
			expect((await call(event(route, { body: {} }))).status).toBe(429);
		}
		expect(store.objects.size).toBe(0);
		expect(store.sesCalls).toHaveLength(0);
		expect(billing.customersCreated).toHaveLength(0);
	});

	it('admits only 20 concurrent write attempts for the same user', async () => {
		const responses = await Promise.all(
			Array.from({ length: 30 }, () =>
				call(event('PUT /account/profile', { body: { displayName: 'Player' } })),
			),
		);
		expect(responses.filter((response) => response.status === 200)).toHaveLength(20);
		expect(responses.filter((response) => response.status === 429)).toHaveLength(10);
	});

	it('does not allocate counters for unauthenticated requests', async () => {
		expect(
			(await call(event('POST /marketplace/modules', { sub: null, body: GOOD_MODULE }))).status,
		).toBe(401);
		expect([...store.items.values()].some((row) => row.sk?.startsWith('rate#'))).toBe(false);
	});
});

describe('app-api per-IP minute budget on the unauthenticated routes', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-09-12T12:00:10Z'));
	});
	afterEach(() => vi.useRealTimers());

	const resolve = (sourceIp: string) =>
		call(event('GET /invites/resolve/{token}', { sub: null, params: { token: 'nope' }, sourceIp }));

	it('accepts 60 public requests from one address and rejects the 61st, then resets next minute', async () => {
		for (let i = 0; i < 60; i++) expect((await resolve('203.0.113.7')).status).toBe(404);
		const rejected = await resolve('203.0.113.7');
		expect(rejected.status).toBe(429);
		expect(rejected.headers?.['retry-after']).toBe('50');
		vi.setSystemTime(new Date('2026-09-12T12:01:00Z'));
		expect((await resolve('203.0.113.7')).status).toBe(404);
	});

	it('budgets each address separately and never persists the raw address', async () => {
		for (let i = 0; i < 60; i++) expect((await resolve('203.0.113.7')).status).toBe(404);
		expect((await resolve('203.0.113.7')).status).toBe(429);
		expect((await resolve('198.51.100.4')).status).toBe(404);
		const counters = [...store.items.values()].filter((row) => row.pk?.startsWith('ip-rate#'));
		expect(counters).toHaveLength(2);
		expect(JSON.stringify(counters)).not.toContain('203.0.113.7');
	});

	it('shares one address budget across all three public routes', async () => {
		// Publishing is Beacon-gated; put the owner on Beacon, then publish a public wiki.
		await call(event('POST /account/entitlements', { sub: 'owner-ip', body: { plan: 'beacon' } }));
		const pub = await call(
			event('PUT /wiki', {
				sub: 'owner-ip',
				body: {
					title: 'Public Lore',
					access: 'public',
					pages: [{ slug: 'welcome', title: 'Welcome', markdown: '# Hi' }],
				},
			}),
		);
		expect(pub.status).toBe(200);
		for (let i = 0; i < 60; i++) expect((await resolve('203.0.113.9')).status).toBe(404);
		const blocked = await call(
			event('GET /wikis/{wikiId}', {
				sub: null,
				params: { wikiId: pub.body.wikiId },
				sourceIp: '203.0.113.9',
			}),
		);
		expect(blocked.status).toBe(429);
		// The crawlable document route (RC-CLD-4.4) is unauthenticated too, and it calls readWiki
		// itself — so it must be charged by the same budget, and charged only once.
		const blockedDocument = (await handler(
			event('GET /wikis/{wikiId}/{document}', {
				sub: null,
				params: { wikiId: pub.body.wikiId, document: 'reader' },
				sourceIp: '203.0.113.9',
			}),
			{} as never,
			() => {},
		)) as { statusCode: number };
		expect(blockedDocument.statusCode).toBe(429);
	});

	it('charges the document route once per request, not once per internal readWiki call', async () => {
		await call(event('POST /account/entitlements', { sub: 'owner-doc', body: { plan: 'beacon' } }));
		const pub = await call(
			event('PUT /wiki', {
				sub: 'owner-doc',
				body: {
					title: 'Public Lore',
					access: 'public',
					pages: [{ slug: 'welcome', title: 'Welcome', markdown: '# Hi' }],
				},
			}),
		);
		expect(pub.status).toBe(200);
		// `reader` answers HTML, so go through the handler directly rather than the JSON-parsing
		// `call` helper.
		const readDocument = async () =>
			(await handler(
				event('GET /wikis/{wikiId}/{document}', {
					sub: null,
					params: { wikiId: pub.body.wikiId, document: 'reader' },
					sourceIp: '198.51.100.9',
				}),
				{} as never,
				() => {},
			)) as { statusCode: number };
		for (let i = 0; i < 60; i++) expect((await readDocument()).statusCode).toBe(200);
		expect((await readDocument()).statusCode).toBe(429);
	});

	it('leaves authenticated routes unaffected by a spent public budget', async () => {
		for (let i = 0; i < 61; i++) await resolve('203.0.113.7');
		expect(
			(await call(event('GET /marketplace/modules', { sourceIp: '203.0.113.7' }))).status,
		).toBe(200);
	});
});

describe('CloudFront origin boundary', () => {
	afterEach(() => {
		delete process.env.ORIGIN_SECRET;
	});
	it('rejects direct and forged-origin requests before route work', async () => {
		process.env.ORIGIN_SECRET = 'trusted-edge-secret';
		const request = event('GET /account/entitlements');
		expect((await call(request)).status).toBe(403);
		request.headers = { 'x-app-origin': 'forged', 'x-app-client-ip': '192.0.2.1' };
		expect((await call(request)).status).toBe(403);
		request.headers['x-app-origin'] = 'trusted-edge-secret';
		expect((await call(request)).status).toBe(200);
	});

	it('guards the anonymous routes too, since they carry no API Gateway authorizer', async () => {
		process.env.ORIGIN_SECRET = 'trusted-edge-secret';
		const request = event('GET /invites/resolve/{token}', { sub: null, params: { token: 'nope' } });
		expect((await call(request)).status).toBe(403);
		request.headers = { 'x-app-origin': 'trusted-edge-secret' };
		expect((await call(request)).status).toBe(404);
	});

	it('budgets by the edge-set viewer address, not the CloudFront hop', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-09-12T12:00:10Z'));
		process.env.ORIGIN_SECRET = 'trusted-edge-secret';
		const resolve = (viewer: string) => {
			const request = event('GET /invites/resolve/{token}', {
				sub: null,
				params: { token: 'nope' },
				sourceIp: '130.176.0.1',
			});
			request.headers = { 'x-app-origin': 'trusted-edge-secret', 'x-app-client-ip': viewer };
			return call(request);
		};
		for (let i = 0; i < 60; i++) expect((await resolve('192.0.2.1')).status).toBe(404);
		expect((await resolve('192.0.2.1')).status).toBe(429);
		// Same edge hop, different viewer: its own budget.
		expect((await resolve('192.0.2.2')).status).toBe(404);
		vi.useRealTimers();
	});

	it('does not pool viewers into one budget when the edge supplies no address', async () => {
		// The web-hosting `/wikis/*` behaviour forwards only x-wiki-password, so the per-IP bound
		// there is its WAF rate rule; keying on the edge hop would throttle every reader behind it.
		process.env.ORIGIN_SECRET = 'trusted-edge-secret';
		const request = event('GET /invites/resolve/{token}', {
			sub: null,
			params: { token: 'nope' },
			sourceIp: '130.176.0.1',
		});
		request.headers = { 'x-app-origin': 'trusted-edge-secret' };
		for (let i = 0; i < 61; i++) expect((await call(request)).status).toBe(404);
		expect([...store.items.values()].some((row) => row.pk?.startsWith('ip-rate#'))).toBe(false);
	});
});
