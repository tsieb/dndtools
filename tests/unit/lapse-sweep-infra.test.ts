// @vitest-environment node
// RC-CLD-2.9 — the lapse sweep deletes customer data on a schedule, so its deployment must be safe
// by default: off unless a stage says otherwise, a dry run on dev, never enforcing in production
// without an explicit operator setting, and a role that can never change an entitlement.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

const repoRoot = process.cwd();
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf-8');

interface Statement {
	Effect: string;
	Action: string | string[];
	Resource: unknown;
	Condition?: Record<string, Record<string, unknown>>;
}
interface Template {
	Parameters: Record<string, { Default?: unknown; AllowedValues?: unknown[] }>;
	Conditions: Record<string, unknown>;
	Resources: Record<
		string,
		{ Type: string; Condition?: string; Properties: Record<string, unknown> }
	>;
}

/** Read a nested template value by key path. */
const at = (value: unknown, ...path: string[]): unknown =>
	path.reduce<unknown>((v, key) => (v as Record<string, unknown> | undefined)?.[key], value);

// Unknown intrinsic tags (!Ref, !If, …) parse as their plain scalar or sequence.
const sync = YAML.parse(read('infra/sync-api/template.yaml'), { logLevel: 'silent' }) as Template;
const fn = sync.Resources.LapseSweepFn!;
const statements = (at(fn, 'Properties', 'Policies') as Array<{ Statement: Statement[] }>).flatMap(
	(policy) => policy.Statement,
);
const actions = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);
const onAppTable = statements.filter((s) => String(s.Resource).includes('app-api/table-name'));

describe('RC-CLD-2.9 lapse sweep deployment', () => {
	it('is off unless the stage sets a mode, and only knows three modes', () => {
		expect(sync.Parameters.LapsePurgeMode).toMatchObject({
			Default: 'off',
			AllowedValues: ['off', 'dry-run', 'enforce'],
		});
		expect(at(fn, 'Properties', 'Environment', 'Variables', 'LAPSE_PURGE_MODE')).toBe(
			'LapsePurgeMode',
		);
		// The schedule itself is disabled while the mode is off.
		expect(at(fn, 'Properties', 'Events', 'Daily', 'Type')).toBe('Schedule');
		expect(at(fn, 'Properties', 'Events', 'Daily', 'Properties', 'State')).toEqual([
			'LapseSweepScheduled',
			'ENABLED',
			'DISABLED',
		]);
		expect(sync.Parameters.LapsePurgeMaxAccountsPerRun).toMatchObject({ Default: 25 });
	});

	it('defaults dev to a dry run and prod to off, and rejects any other value', () => {
		const deploy = read('infra/deploy.sh');
		expect(deploy).toContain('/dndtools/$STAGE/sync/lapse-purge-mode');
		expect(deploy).toMatch(/dev\)\s+LAPSE_PURGE_MODE=dry-run/);
		expect(deploy).toMatch(/\*\)\s+LAPSE_PURGE_MODE=off/);
		expect(deploy).toMatch(/off\|dry-run\|enforce\) ;;/);
		expect(deploy).toContain('PARAM_OVERRIDES+=("LapsePurgeMode=$LAPSE_PURGE_MODE")');
		// samconfig never pins a mode: an explicit operator setting is the only way to enforce.
		expect(read('infra/sync-api/samconfig.toml')).not.toContain('LapsePurgeMode');
	});

	it('can read lapse records and entitlements but never write an entitlement', () => {
		const appActions = onAppTable.flatMap(actions);
		// ConditionCheckItem only evaluates a condition (the purge's start transaction re-checks the
		// entitlement); it can never write the row.
		expect(appActions.sort()).toEqual([
			'dynamodb:ConditionCheckItem',
			'dynamodb:DeleteItem',
			'dynamodb:GetItem',
			'dynamodb:Query',
		]);
		const check = onAppTable.find((s) => actions(s).includes('dynamodb:ConditionCheckItem'))!;
		expect(check.Condition).toEqual({
			'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['cloud-lapse', 'account#*'] },
		});
		for (const statement of onAppTable)
			expect(Object.values(statement.Condition ?? {})[0]).toHaveProperty('dynamodb:LeadingKeys');
		const del = onAppTable.find((s) => actions(s).includes('dynamodb:DeleteItem'))!;
		expect(del.Condition).toEqual({
			'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['cloud-lapse'] },
		});
		expect(statements.flatMap(actions)).not.toContain('dynamodb:Scan');
		expect(statements.flatMap(actions)).not.toContain('dynamodb:UpdateItem');
	});

	it('is built, logged and alarmed like the other functions', () => {
		expect(read('packages/cloud-fns/build.mjs')).toContain(
			"{ name: 'lapse-sweep', entry: 'src/billing/lapse-sweep.ts' }",
		);
		expect(at(fn, 'Properties', 'CodeUri')).toBe('../../packages/cloud-fns/build/lapse-sweep');
		expect(at(fn, 'Properties', 'LoggingConfig', 'LogGroup')).toBe('LapseSweepFunctionLogGroup');
		expect(sync.Resources.LapseSweepErrorsAlarm).toMatchObject({
			Condition: 'ShouldCreateAlarms',
		});
	});
});
