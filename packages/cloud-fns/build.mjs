// Bundle each Lambda handler into build/<name>/index.mjs.
//
// @dndtools/core resolves to raw TypeScript source (its package `exports` point
// at ./src/index.ts) — esbuild transpiles it inline, exactly how the Vite app
// consumes it. aws-jwt-verify is bundled too. The AWS SDK v3 (@aws-sdk/*,
// @smithy/*) is provided by the nodejs24.x runtime, so it stays external to keep
// the bundle small.
import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, 'build');

const ENTRYPOINTS = [
	{ name: 'signaling-authorizer', entry: 'src/signaling/authorizer.ts' },
	{ name: 'signaling-handler', entry: 'src/signaling/handler.ts' },
	{ name: 'sync-handler', entry: 'src/sync/handler.ts' },
	{ name: 'app-api-handler', entry: 'src/app-api/handler.ts' },
	// RC-CLD-1.4 — opt-in analytics ingestion; its own tiny bundle so the open, unauthenticated
	// route shares no code path (and no IAM role) with the account-scoped app-api handler.
	{ name: 'telemetry-handler', entry: 'src/app-api/telemetry.ts' },
	// ADR-027 — the Stripe webhook: the only writer of paid entitlements. Its own bundle and IAM
	// role, for the same reason as telemetry — an unauthenticated write surface shares nothing.
	{ name: 'billing-webhook-handler', entry: 'src/billing/webhook.ts' },
	// RC-CLD-2.9 — the scheduled lapse sweep (sync-api stack): deletes a lapsed vault's cloud copy
	// 30 days after its paid plan ended. No HTTP surface; its own narrowly scoped role.
	{ name: 'lapse-sweep', entry: 'src/billing/lapse-sweep.ts' },
];

rmSync(out, { recursive: true, force: true });

for (const e of ENTRYPOINTS) {
	await build({
		entryPoints: [resolve(here, e.entry)],
		bundle: true,
		platform: 'node',
		target: 'node24',
		format: 'esm',
		outfile: resolve(out, e.name, 'index.mjs'),
		external: ['@aws-sdk/*', '@smithy/*'],
		// Some transitive deps use CommonJS require(); provide a shim under ESM.
		banner: {
			js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
		},
		logLevel: 'info',
	});
	console.log(`built ${e.name} -> build/${e.name}/index.mjs`);
}
