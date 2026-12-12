// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

// The Android shell (Capacitor) loads the renderer from https://localhost and its WebView enforces
// CORS like any browser, so both bearer-token APIs must list that origin in every stage or the Play
// build signs in but cannot back up, sync, read plans or redeem invites.
const repoRoot = process.cwd();
const ANDROID_ORIGIN = 'https://localhost';

interface CorsConfiguration {
	AllowOrigins?: unknown[];
	AllowHeaders?: string[];
	AllowMethods?: string[];
	AllowCredentials?: unknown;
}

interface Template {
	Resources?: Record<string, { Type?: string; Properties?: { CorsConfiguration?: unknown } }>;
}

function corsOf(stack: string): CorsConfiguration {
	// Unknown CloudFormation tags are read as their plain payload: `!Ref WebOrigin` becomes
	// 'WebOrigin' and a conditional element becomes its [condition, then, else] array.
	const template = YAML.parse(
		fs.readFileSync(path.join(repoRoot, 'infra', stack, 'template.yaml'), 'utf-8'),
		{ logLevel: 'silent' },
	) as Template;
	const apis = Object.values(template.Resources ?? {}).filter(
		(resource) => resource.Type === 'AWS::Serverless::HttpApi',
	);
	expect(apis, `${stack} has exactly one HTTP API`).toHaveLength(1);
	const cors = apis[0]?.Properties?.CorsConfiguration;
	expect(cors, `${stack} configures CORS`).toBeTypeOf('object');
	return cors as CorsConfiguration;
}

describe.each(['sync-api', 'app-api'])('%s CORS origins', (stack) => {
	it('allows the Android WebView origin unconditionally', () => {
		const origins = corsOf(stack).AllowOrigins ?? [];
		// A plain string element survives every stage; a conditional one would drop it in prod.
		expect(origins).toContain(ANDROID_ORIGIN);
		expect(origins).toContain('WebOrigin');
	});

	it('keeps the list literal and free of wildcards or custom schemes', () => {
		const origins = corsOf(stack).AllowOrigins;
		expect(Array.isArray(origins)).toBe(true);
		const plain = (origins ?? []).filter((origin): origin is string => typeof origin === 'string');
		expect(plain).not.toContain('*');
		// API Gateway rejects a custom-scheme origin and fails the stack update.
		expect(plain.some((origin) => origin.startsWith('dndtools:'))).toBe(false);
		expect(plain.some((origin) => origin.startsWith('capacitor:'))).toBe(false);
	});

	it('never sends credentials, so listing a local origin grants no ambient authority', () => {
		const cors = corsOf(stack);
		expect(cors.AllowCredentials).toBeUndefined();
		expect(cors.AllowHeaders).toContain('authorization');
	});
});

describe('Capacitor origin contract', () => {
	it('serves the Android renderer from https://localhost', () => {
		const config = fs.readFileSync(
			path.join(repoRoot, 'apps', 'gm-react', 'capacitor.config.ts'),
			'utf-8',
		);
		expect(config).toMatch(/androidScheme:\s*'https'/);
		// A custom hostname would move the origin away from the CORS lists and, worse, orphan the
		// IndexedDB vault of every installed build.
		expect(config).not.toMatch(/\bhostname\s*:/);
		// Native HTTP would silently reroute every fetch (AI streaming included) around the WebView.
		expect(config).not.toMatch(/CapacitorHttp/);
	});
});
