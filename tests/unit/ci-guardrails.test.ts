// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

const repoRoot = process.cwd();

interface WorkflowStep {
	id?: string;
	name?: string;
	if?: string;
	uses?: string;
	run?: string;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
	'timeout-minutes'?: number;
}

interface WorkflowJob {
	needs?: string | string[];
	if?: string;
	outputs?: Record<string, string>;
	environment?: string | { name?: string };
	'timeout-minutes'?: number;
	strategy?: { matrix?: { include?: Array<Record<string, unknown>> } };
	steps?: WorkflowStep[];
}

interface WorkflowFile {
	on?: { workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> } };
	env?: Record<string, string>;
	jobs?: Record<string, WorkflowJob>;
}

describe('CI guardrails', () => {
	it('keeps the PLAT-010 tiered quality-gate enforcement wired through scripts and CI', () => {
		const packageJson = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'),
		) as { scripts?: Record<string, string> };
		const ciWorkflow = fs.readFileSync(
			path.join(repoRoot, '.github', 'workflows', 'ci.yml'),
			'utf-8',
		);

		// The gate enforcement script exists, is invoked by the gates script, runs inside the
		// full check gate, and runs in CI. Removing any of these would let an unowned or
		// over-budget gate slip through, so the guardrail fails closed against silent removal.
		expect(packageJson.scripts?.['gates']).toBe('tsx scripts/quality-gates.ts');
		expect(packageJson.scripts?.['check']).toContain('pnpm gates');
		expect(ciWorkflow).toContain('run: pnpm gates');
		expect(fs.existsSync(path.join(repoRoot, 'scripts', 'quality-gates.ts'))).toBe(true);
	});

	it('keeps declarative dev/prod configuration and cost guardrails fail-closed', () => {
		const packageJson = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'),
		) as { scripts?: Record<string, string> };
		const foundation = fs.readFileSync(
			path.join(repoRoot, 'infra', 'foundation', 'template.yaml'),
			'utf-8',
		);
		const foundationConfig = fs.readFileSync(
			path.join(repoRoot, 'infra', 'foundation', 'samconfig.toml'),
			'utf-8',
		);
		const deploy = fs.readFileSync(
			path.join(repoRoot, '.github', 'workflows', 'deploy.yml'),
			'utf-8',
		);
		const deployScript = fs.readFileSync(path.join(repoRoot, 'infra', 'deploy.sh'), 'utf-8');
		const dev = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'config', 'stages', 'dev.json'), 'utf-8'),
		) as { logRetentionDays: number };
		const prod = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'config', 'stages', 'prod.json'), 'utf-8'),
		) as { logRetentionDays: number; featureFlags: Array<{ enabled: boolean }> };

		expect(packageJson.scripts?.['cloud:stage-config:validate']).toBe(
			'node scripts/validate-stage-config.mjs',
		);
		expect(deploy).toContain('pnpm cloud:stage-config:validate');
		expect(deployScript).toContain('DNDTOOLS_PROD_PROFILE');
		expect(dev.logRetentionDays).toBe(14);
		expect(prod.logRetentionDays).toBe(90);
		expect(prod.featureFlags.every((flag) => !flag.enabled)).toBe(true);
		expect(foundation).toContain('AWS::CE::AnomalyMonitor');
		expect(foundation).toContain('AWS::CloudTrail::Trail');
		expect(foundationConfig).toContain('MonthlyBudgetUsd=12');
		expect(foundationConfig).toContain('MonthlyBudgetUsd=20');
		expect(foundationConfig).toContain('CreateGitHubOidcProvider=true');
		expect(foundationConfig).toContain('CreateApiGatewayAccountRole=true');
	});

	it('resolves every relative import used by the quality-gate entrypoint', () => {
		const entrypoint = path.join(repoRoot, 'scripts', 'quality-gates.ts');
		const source = fs.readFileSync(entrypoint, 'utf-8');
		const relativeImports = [...source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map(
			(match) => match[1],
		);

		expect(relativeImports.length).toBeGreaterThan(0);
		for (const specifier of relativeImports) {
			const resolved = path.resolve(path.dirname(entrypoint), specifier);
			expect(
				fs.existsSync(resolved),
				`quality-gate import does not resolve: ${specifier} (${resolved})`,
			).toBe(true);
		}
	});

	it('deploys dependent stacks in order and rebuilds every core-consuming cloud API', async () => {
		const workflowPath = path.join(repoRoot, '.github', 'workflows', 'deploy.yml');
		const workflow = YAML.parse(fs.readFileSync(workflowPath, 'utf-8')) as {
			on?: Record<string, unknown>;
			jobs?: {
				changes?: { if?: string; steps?: Array<{ name?: string; run?: string }> };
				infra?: { steps?: Array<{ name?: string }> };
			};
		};
		const steps = workflow.jobs?.infra?.steps ?? [];
		const turnIndex = steps.findIndex((step) => step.name === 'Deploy turn');
		const appApiIndex = steps.findIndex((step) => step.name === 'Deploy app-api');
		const signalingIndex = steps.findIndex((step) => step.name === 'Deploy signaling');
		const syncIndex = steps.findIndex((step) => step.name === 'Deploy sync-api');
		const appRefreshIndex = steps.findIndex(
			(step) => step.name === 'Refresh app-api sync purge verifier',
		);
		expect(turnIndex).toBeGreaterThanOrEqual(0);
		expect(signalingIndex).toBeGreaterThan(turnIndex);
		expect(appApiIndex).toBeGreaterThanOrEqual(0);
		expect(syncIndex).toBeGreaterThan(appApiIndex);
		expect(appRefreshIndex).toBeGreaterThan(syncIndex);

		// ADR-043: the dev deploy follows a green CI run on main, never a bare push, and only ships a
		// commit whose aggregate check passed.
		const on = workflow.on as { workflow_run?: { workflows?: string[]; branches?: string[] } };
		expect(on.workflow_run?.workflows).toEqual(['CI']);
		expect(on.workflow_run?.branches).toEqual(['main']);
		expect(workflow.on).not.toHaveProperty('push');
		expect(workflow.jobs?.changes?.if).toContain(
			"github.event.workflow_run.conclusion == 'success'",
		);
		expect(
			workflow.jobs?.changes?.steps?.some((step) =>
				step.run?.includes('scripts/ci/require-green.sh'),
			),
		).toBe(true);

		const { DEPLOY_TARGETS, changedTargets } = (await import(
			path.join(repoRoot, 'scripts', 'ci', 'changed-stacks.mjs')
		)) as {
			DEPLOY_TARGETS: Record<string, string[]>;
			changedTargets: (paths: string[]) => Record<string, boolean>;
		};
		expect(DEPLOY_TARGETS.signaling).toEqual(
			expect.arrayContaining([
				'infra/signaling/',
				'infra/identity/',
				'infra/turn/',
				'packages/core/',
			]),
		);
		expect(DEPLOY_TARGETS.sync_api).toEqual(
			expect.arrayContaining(['infra/identity/', 'packages/core/']),
		);
		expect(DEPLOY_TARGETS.app_api).toEqual(
			expect.arrayContaining(['infra/identity/', 'packages/core/']),
		);
		expect(DEPLOY_TARGETS.web_hosting).toEqual(
			expect.arrayContaining([
				'infra/web-hosting/',
				'infra/signaling/',
				'infra/sync-api/',
				'infra/app-api/',
			]),
		);
		expect(changedTargets(['packages/core/src/index.ts'])).toMatchObject({
			signaling: true,
			sync_api: true,
			app_api: true,
			app: true,
			web_hosting: false,
		});
		expect(changedTargets(['docs/README.md'])).toEqual(
			Object.fromEntries(Object.keys(DEPLOY_TARGETS).map((k) => [k, false])),
		);
	});

	it('keeps archived applications out of active workspace and release automation', () => {
		const workspace = fs.readFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf-8');
		const packageJson = fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8');
		const workflows = fs
			.readdirSync(path.join(repoRoot, '.github', 'workflows'))
			.filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
			.map((name) => fs.readFileSync(path.join(repoRoot, '.github', 'workflows', name), 'utf-8'))
			.join('\n');

		expect(workspace).not.toContain('archive/');
		expect(packageJson).not.toContain('archive/');
		expect(workflows).not.toContain('archive/');
	});

	it('keeps the root unit-suite contract complete and accurately documented', () => {
		const packageJson = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'),
		) as { scripts?: Record<string, string> };
		const testingDoc = fs.readFileSync(
			path.join(repoRoot, 'docs', 'development', 'TESTING.md'),
			'utf-8',
		);

		expect(packageJson.scripts?.test).toBe(
			'pnpm test:critical && pnpm test:cloud && pnpm test:app && pnpm test:tooling',
		);
		for (const script of ['test:critical', 'test:cloud', 'test:app', 'test:tooling']) {
			expect(testingDoc).toContain(`\`${script}\``);
		}
	});

	it('keeps the aggregate React verifier behind the managed Vite server', () => {
		const packageJson = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'),
		) as { scripts?: Record<string, string> };
		const verify = packageJson.scripts?.verify ?? '';

		expect(verify).toContain('scripts/validate/index.ts');
		expect(verify).toContain('--only=verify:routes,verify:roundtrip,verify:canvas,verify:ui');
		for (const script of ['verify:routes', 'verify:roundtrip', 'verify:canvas', 'verify:ui']) {
			expect(packageJson.scripts?.[script]).toMatch(/^node apps\/gm-react\/scripts\//);
		}
	});

	it('lets validation-owned Playwright checks reuse the managed server in CI', () => {
		const config = fs.readFileSync(
			path.join(repoRoot, 'apps', 'gm-react', 'playwright.config.ts'),
			'utf-8',
		);
		const registry = fs.readFileSync(
			path.join(repoRoot, 'scripts', 'validate', 'registry.ts'),
			'utf-8',
		);
		const signal = 'DNDTOOLS_PLAYWRIGHT_REUSE_MANAGED_SERVER';

		expect(config).toContain(`process.env.${signal} === '1'`);
		expect(config).toContain('reuseExistingServer: reuseValidationServer || !process.env.CI');
		expect(registry.match(new RegExp(`${signal}=1`, 'g'))).toHaveLength(2);
	});

	it('keeps release-risk workflows gated and diagnostic', () => {
		const ci = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8'),
		) as { jobs?: Record<string, unknown> };
		const release = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf-8'),
		) as WorkflowFile;
		const promotion = YAML.parse(
			fs.readFileSync(
				path.join(repoRoot, '.github', 'workflows', 'promote-production.yml'),
				'utf-8',
			),
		) as WorkflowFile;

		expect(Object.keys(ci.jobs ?? {})).toEqual(
			expect.arrayContaining([
				'static',
				'unit',
				'build',
				'e2e',
				'accessibility',
				'visual-regression',
				'desktop-smoke',
				'android-build',
				'ci-gate',
			]),
		);
		// ADR-043: `ci-gate` is the one required check; it must observe every leg and run regardless.
		const gate = (ci.jobs as Record<string, WorkflowJob>)['ci-gate'];
		const legs = Object.keys(ci.jobs ?? {}).filter((name) => name !== 'ci-gate');
		expect(gate?.if).toBe('always()');
		expect([...(gate?.needs as string[])].sort()).toEqual([...legs].sort());
		// Release and promotion ship only a commit the gate passed on; they do not re-run the suite.
		for (const [name, job] of [
			['release.yml', release.jobs?.verify],
			['promote-production.yml', promotion.jobs?.preflight],
		] as const) {
			expect(
				job?.steps?.some((step) => step.run?.includes('scripts/ci/require-green.sh')),
				`${name} requires a green ci-gate`,
			).toBe(true);
		}
		const configJob = release.jobs?.['production-cloud-config'];
		const packageJob = release.jobs?.package;
		const draftJob = release.jobs?.['draft-release'];
		expect(release.env?.RELEASE_CHANNEL).toContain("|| 'preview'");
		expect(configJob?.needs).toBe('verify');
		expect(configJob?.if).toBe(
			"github.event_name == 'workflow_dispatch' && (inputs.channel == 'production' || inputs.android_cloud)",
		);
		expect(configJob?.environment).toBe('production');
		// The Google Play build: production always carries cloud to Android; preview/rc opt in, and a
		// tag push never does (it must not wait on the production environment).
		expect(release.on?.workflow_dispatch?.inputs?.android_cloud).toMatchObject({
			type: 'boolean',
			default: false,
		});
		expect(release.env?.ANDROID_CLOUD).toBe(
			"${{ github.event_name == 'workflow_dispatch' && (inputs.channel == 'production' || inputs.android_cloud) && 'true' || 'false' }}",
		);
		expect(packageJob?.needs).toEqual(['verify', 'production-cloud-config']);
		const packageIf = (packageJob?.if ?? '').replace(/\s+/g, ' ');
		expect(packageIf).toMatch(/^!cancelled\(\) && /);
		expect(packageIf).toContain("needs.verify.result == 'success'");
		// Whenever the config job is meant to run it must have succeeded; otherwise it must be skipped.
		expect(packageIf).toContain(
			"(github.event_name == 'workflow_dispatch' && (inputs.channel == 'production' || inputs.android_cloud) && needs.production-cloud-config.result == 'success')",
		);
		expect(packageIf).toContain(
			"((github.event_name != 'workflow_dispatch' || (inputs.channel != 'production' && !inputs.android_cloud)) && needs.production-cloud-config.result == 'skipped')",
		);
		expect(release.jobs?.package?.environment).toBe('desktop-release');
		expect(draftJob?.needs).toEqual(['verify', 'production-cloud-config', 'package']);
		expect(draftJob?.if).toBe(
			"${{ !cancelled() && needs.verify.result == 'success' && needs.package.result == 'success' }}",
		);
		expect(promotion.jobs?.promote?.environment).toMatchObject({ name: 'production' });
		expect(promotion.jobs?.preflight?.outputs?.release_sha).toBe(
			'${{ steps.release_ref.outputs.sha }}',
		);

		const configArtifact = configJob?.steps?.find(
			(step) => step.name === 'Stage trusted build coordinates',
		);
		expect(configArtifact?.with).toMatchObject({
			name: 'production-cloud-config',
			path: 'apps/gm-react/.env.local',
			'include-hidden-files': true,
			'if-no-files-found': 'error',
		});
		const releaseRef = release.jobs?.verify?.steps?.find((step) => step.id === 'release_ref');
		expect(releaseRef?.run).toContain('git show-ref --verify --quiet');
		expect(releaseRef?.run).toContain('git merge-base --is-ancestor');
		expect(release.jobs?.verify?.outputs?.release_sha).toBe('${{ steps.release_ref.outputs.sha }}');
		for (const jobName of ['production-cloud-config', 'package', 'draft-release']) {
			const checkout = release.jobs?.[jobName]?.steps?.find((step) =>
				step.uses?.startsWith('actions/checkout@'),
			);
			expect(checkout?.with?.ref, `${jobName} must checkout the verified release commit`).toBe(
				'${{ needs.verify.outputs.release_sha }}',
			);
		}
		const promotionCheckout = promotion.jobs?.promote?.steps?.find((step) =>
			step.uses?.startsWith('actions/checkout@'),
		);
		expect(promotionCheckout?.with?.ref).toBe('${{ needs.preflight.outputs.release_sha }}');

		const previewBuild = packageJob?.steps?.find((step) => step.name === 'Build preview renderer');
		const previewPackage = packageJob?.steps?.find(
			(step) => step.name === 'Package unsigned preview installers',
		);
		expect(previewBuild?.if).toBe("env.RELEASE_CHANNEL != 'production'");
		expect(previewPackage?.if).toBe("env.RELEASE_CHANNEL != 'production'");
		expect(JSON.stringify([previewBuild, previewPackage])).not.toContain('secrets.');
		for (const step of packageJob?.steps ?? []) {
			if (JSON.stringify(step).includes('secrets.')) {
				expect(
					step.if,
					`${step.name ?? 'unnamed step'} exposes a secret outside production`,
				).toContain("env.RELEASE_CHANNEL == 'production'");
			}
		}

		const promotionSteps = promotion.jobs?.promote?.steps ?? [];
		const syncDeployIndex = promotionSteps.findIndex((step) => step.name === 'Deploy sync API');
		const purgeVerifierIndex = promotionSteps.findIndex(
			(step) => step.name === 'Refresh app API sync purge verifier',
		);
		expect(syncDeployIndex).toBeGreaterThanOrEqual(0);
		expect(purgeVerifierIndex).toBe(syncDeployIndex + 1);
		const pullIndex = promotionSteps.findIndex(
			(step) => step.name === 'Pull production cloud coordinates',
		);
		const validationIndex = promotionSteps.findIndex(
			(step) => step.name === 'Validate production cloud coordinates',
		);
		expect(pullIndex).toBeGreaterThanOrEqual(0);
		expect(validationIndex).toBe(pullIndex + 1);
		expect(promotionSteps[validationIndex]?.run).toContain(
			'node --env-file=apps/gm-react/.env.local',
		);
		expect(promotionSteps[validationIndex]?.run).toContain('--required');

		// The Android (Play) renderer is built from the same trusted coordinates as production desktop
		// and must pass the production legal-placeholder gate, both in dist and in the synced APK assets.
		const draftSteps = draftJob?.steps ?? [];
		const stepIndex = (name: string) => draftSteps.findIndex((step) => step.name === name);
		const androidDownload = stepIndex('Download trusted production cloud coordinates for Android');
		const androidRequire = stepIndex('Require production cloud coordinates for Android');
		const androidBuild = stepIndex('Build renderer and synchronize Capacitor');
		const androidVerify = stepIndex(
			'Verify the Android renderer carries production cloud and legal identity',
		);
		const gradleBuild = stepIndex('Run Android unit and lint gates and build signed packages');
		expect(androidDownload).toBeGreaterThanOrEqual(0);
		expect(androidRequire).toBe(androidDownload + 1);
		expect(androidBuild).toBe(androidRequire + 1);
		expect(androidVerify).toBe(androidBuild + 1);
		expect(gradleBuild).toBeGreaterThan(androidVerify);
		for (const index of [androidDownload, androidRequire, androidVerify]) {
			expect(draftSteps[index]?.if).toBe("env.ANDROID_CLOUD == 'true'");
		}
		expect(draftSteps[androidDownload]?.with).toMatchObject({
			name: 'production-cloud-config',
			path: 'apps/gm-react',
		});
		expect(draftSteps[androidRequire]?.run).toContain("grep -qx 'VITE_CLOUD_STAGE=prod'");
		expect(draftSteps[androidRequire]?.run).toContain('validate-cloud-env.mjs --required');
		expect(draftSteps[androidVerify]?.run).toContain(
			'node scripts/check-legal-placeholders.mjs apps/gm-react/dist',
		);
		expect(draftSteps[androidVerify]?.run).toContain(
			'node scripts/check-legal-placeholders.mjs apps/gm-react/android/app/src/main/assets/public',
		);
		expect(
			packageJob?.steps?.find(
				(step) => step.name === 'Reject unresolved legal placeholders in the production renderer',
			)?.if,
		).toBe("env.RELEASE_CHANNEL == 'production'");

		const releaseProtection = release.jobs?.['draft-release']?.steps?.find(
			(step) => step.name === 'Protect published and signed releases from preview replacement',
		);
		expect(releaseProtection?.run).toContain('refusing to mutate an already-published release');
		const provenance = release.jobs?.['draft-release']?.steps?.find(
			(step) => step.name === 'Sign build provenance for installers, checksums, and SBOM',
		);
		expect(provenance?.uses).toMatch(/^actions\/attest-build-provenance@[0-9a-f]{40}$/);
	});

	it('lets a cancelled run stop every job that runs in a secret-bearing environment', () => {
		// `always()` starts a job even after the run is cancelled, so a cancelled release could
		// still open the `desktop-release` signing secrets. Environment jobs use `!cancelled()`.
		const workflowsRoot = path.join(repoRoot, '.github', 'workflows');
		let environmentJobs = 0;
		for (const name of fs
			.readdirSync(workflowsRoot)
			.filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))) {
			const workflow = YAML.parse(
				fs.readFileSync(path.join(workflowsRoot, name), 'utf-8'),
			) as WorkflowFile;
			for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
				if (!job.environment) continue;
				environmentJobs += 1;
				expect(job.if ?? '', `${name} job ${jobName} runs in an environment`).not.toMatch(
					/\balways\s*\(\s*\)/,
				);
			}
		}
		expect(environmentJobs).toBeGreaterThan(0);
	});

	it('runs every browser leg inside the one pinned Playwright image', () => {
		// On b25ec1e8 a slow Ubuntu mirror stretched `playwright install --with-deps` to 7.7 minutes
		// and a green shard was killed; a broken Google apt source once took out every browser job.
		// The browser legs run in the Playwright image instead, which also keeps the functional, axe
		// and visual suites rendering in the environment the visual baselines describe.
		const ci = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8'),
		) as WorkflowFile & { jobs?: Record<string, WorkflowJob & { container?: { image?: string } }> };
		const script = fs.readFileSync(
			path.join(repoRoot, 'apps', 'gm-react', 'tests', 'visual', 'run-in-container.sh'),
			'utf-8',
		);
		const pinned = script.match(/^IMAGE='([^']+)'$/m)?.[1];
		expect(pinned).toMatch(/^mcr\.microsoft\.com\/playwright:v[\d.]+-\w+@sha256:[0-9a-f]{64}$/);
		const playwrightVersion = (
			JSON.parse(
				fs.readFileSync(path.join(repoRoot, 'apps', 'gm-react', 'package.json'), 'utf-8'),
			) as { devDependencies?: Record<string, string> }
		).devDependencies?.['@playwright/test']?.replace(/^[\^~]/, '');
		expect(pinned, 'image tag matches @playwright/test').toContain(`:v${playwrightVersion}-`);
		for (const jobName of ['e2e', 'accessibility', 'visual-regression']) {
			const job = ci.jobs?.[jobName];
			expect(job?.container?.image, `${jobName} runs in the pinned image`).toBe(pinned);
			expect(
				job?.steps?.some((step) => step.uses === './.github/actions/setup-e2e'),
				`${jobName} installs no browser`,
			).toBe(false);
			expect(job?.['timeout-minutes'], `${jobName} is capped`).toBeLessThanOrEqual(25);
		}
		// Blocking runs exclude quarantined tests; the nightly runs them (TESTING.md §10).
		const shard = ci.jobs?.e2e?.steps?.find((step) => step.name === 'Run Playwright shard');
		expect(shard?.run).toContain('--grep-invert @quarantine');
		const nightly = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'nightly.yml'), 'utf-8'),
		) as WorkflowFile;
		expect(
			nightly.jobs?.quarantine?.steps?.some((step) => step.run?.includes('--grep @quarantine')),
		).toBe(true);
		// The emulator legs never block a landing: nightly and release only.
		expect(JSON.stringify(ci)).not.toContain('android-emulator-runner');
		expect(JSON.stringify(nightly)).toContain('android-emulator-runner');
	});

	it('splits browser E2E into enough complete shards to stay under the step cap', () => {
		// At 1,916 tests three shards ran 17-19 minutes each, and on 582ed519 a shard that had
		// finished 626 passed / 13 skipped was killed by the 19-minute step cap. Growth gets more
		// shards, not a bigger cap; the matrix must also cover every shard exactly once.
		const ci = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8'),
		) as WorkflowFile & {
			jobs?: Record<string, WorkflowJob & { strategy?: { matrix?: { shard?: number[] } } }>;
		};
		const shards = ci.jobs?.e2e?.strategy?.matrix?.shard ?? [];
		const total = shards.length;
		expect(total, 'e2e shard count').toBeGreaterThanOrEqual(5);
		expect(shards).toEqual(Array.from({ length: total }, (_, index) => index + 1));
		const run = ci.jobs?.e2e?.steps?.find((step) => step.name === 'Run Playwright shard');
		expect(run?.env?.PLAYWRIGHT_SHARD).toBe(`\${{ matrix.shard }}/${total}`);
	});

	it('pins third-party actions to immutable commits and keeps foundation bootstrap-only', () => {
		const workflowsRoot = path.join(repoRoot, '.github', 'workflows');
		const workflowFiles = fs
			.readdirSync(workflowsRoot)
			.filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'));
		for (const name of workflowFiles) {
			const source = fs.readFileSync(path.join(workflowsRoot, name), 'utf-8');
			const document = YAML.parseDocument(source, { strict: true, uniqueKeys: true });
			expect(
				document.errors.map((error) => error.message),
				`${name} is not valid YAML`,
			).toEqual([]);
			for (const match of source.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)\s*(?:#.*)?$/gm)) {
				// The local action is versioned with the checkout, not a remote tag.
				if (match[1].startsWith('./.github/actions/')) continue;
				expect(match[1], `${name} has a mutable action reference`).toMatch(
					/^[^@\s]+@[0-9a-f]{40}$/,
				);
			}
			const workflow = YAML.parse(source) as WorkflowFile;
			for (const job of Object.values(workflow.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					if (!step.uses?.startsWith('actions/checkout@')) continue;
					expect(step.with?.['persist-credentials'], `${name} checkout token persistence`).toBe(
						false,
					);
				}
			}
		}

		const devDeploy = fs.readFileSync(path.join(workflowsRoot, 'deploy.yml'), 'utf-8');
		const production = fs.readFileSync(path.join(workflowsRoot, 'promote-production.yml'), 'utf-8');
		expect(devDeploy).not.toContain('run: infra/deploy.sh foundation');
		expect(production).not.toContain('run: infra/deploy.sh foundation');

		const supplyChain = fs.readFileSync(path.join(workflowsRoot, 'supply-chain.yml'), 'utf-8');
		expect(supplyChain).toContain('actionlint -color');
		expect(supplyChain).toContain('zizmor --pedantic .');
		expect(supplyChain).toContain('sha256sum --check');
	});

	it('uses the package-manager pin consistently in every workflow', () => {
		const packageJson = JSON.parse(
			fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'),
		) as { packageManager?: string };
		const expectedVersion = packageJson.packageManager?.match(/^pnpm@(.+)$/)?.[1];
		expect(expectedVersion).toBeTruthy();

		const workflowsRoot = path.join(repoRoot, '.github', 'workflows');
		const files = fs
			.readdirSync(workflowsRoot)
			.filter((file) => file.endsWith('.yml'))
			.map((file) => path.join(workflowsRoot, file));
		files.push(path.join(repoRoot, '.github', 'actions', 'setup-workspace', 'action.yml'));
		let setupSteps = 0;
		for (const file of files) {
			const document = YAML.parse(fs.readFileSync(file, 'utf-8')) as WorkflowFile & {
				runs?: { steps?: WorkflowStep[] };
			};
			const jobs = Object.values(document.jobs ?? {});
			if (document.runs) jobs.push({ steps: document.runs.steps });
			for (const job of jobs) {
				for (const step of job.steps ?? []) {
					if (!step.uses?.startsWith('pnpm/action-setup@')) continue;
					setupSteps += 1;
					expect(String(step.with?.version), `${path.basename(file)} pnpm setup version`).toBe(
						expectedVersion,
					);
				}
			}
		}
		expect(setupSteps).toBeGreaterThan(0);
	});

	it('parses every CloudFormation template without duplicate mapping keys', () => {
		const infraRoot = path.join(repoRoot, 'infra');
		const templates = fs
			.readdirSync(infraRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(infraRoot, entry.name, 'template.yaml'))
			.filter((template) => fs.existsSync(template));

		expect(templates.length).toBeGreaterThan(0);
		for (const template of templates) {
			const document = YAML.parseDocument(fs.readFileSync(template, 'utf-8'), {
				strict: true,
				uniqueKeys: true,
			});
			expect(
				document.errors.map((error) => error.message),
				`${path.relative(repoRoot, template)} is not valid YAML`,
			).toEqual([]);
			// CloudFormation rejects a Description over 1024 characters — but only when the changeset
			// is created, after `sam validate` and `sam build` have both passed. A deploy that fails
			// there is easy to miss behind a piped tail (it happened to app-api on 2026-09-10).
			const description = document.toJS()?.Description;
			if (typeof description === 'string') {
				expect(
					description.length,
					`${path.relative(repoRoot, template)} Description exceeds CloudFormation's 1024-char limit`,
				).toBeLessThanOrEqual(1024);
			}
		}
	});

	it('never asks the Android SDK for the retired `tools` package', () => {
		// Google retired the standalone `tools` package, and android-actions/setup-android still
		// defaults its `packages` input to `tools platform-tools`. Taking that default fails the
		// whole Android job at SDK setup. Dropping the `with:` block is the likelier regression
		// than reintroducing the literal, so require the pin to be present, not merely correct.
		const workflowsRoot = path.join(repoRoot, '.github', 'workflows');
		let setupSteps = 0;
		for (const name of fs.readdirSync(workflowsRoot).filter((file) => file.endsWith('.yml'))) {
			const workflow = YAML.parse(
				fs.readFileSync(path.join(workflowsRoot, name), 'utf-8'),
			) as WorkflowFile;
			for (const job of Object.values(workflow.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					if (!step.uses?.startsWith('android-actions/setup-android@')) continue;
					setupSteps += 1;
					const packages = step.with?.['packages'];
					expect(typeof packages, `${name} setup-android must pin \`packages\``).toBe('string');
					const requested = String(packages).split(/\s+/).filter(Boolean);
					expect(requested, `${name} setup-android requests the retired \`tools\``).not.toContain(
						'tools',
					);
					expect(requested, `${name} setup-android drops \`platform-tools\``).toContain(
						'platform-tools',
					);
				}
			}
		}
		expect(setupSteps).toBeGreaterThan(0);
	});

	it('installs Android SDK packages only through the retrying install script', () => {
		// A single truncated dl.google.com download used to fail the Android job outright
		// (c73572cf). scripts/android-sdk-install.sh retries it; a bare `sdkmanager` call in a
		// workflow step would quietly bring that single point of failure back.
		const workflowsRoot = path.join(repoRoot, '.github', 'workflows');
		let installSteps = 0;
		for (const name of fs.readdirSync(workflowsRoot).filter((file) => file.endsWith('.yml'))) {
			const workflow = YAML.parse(
				fs.readFileSync(path.join(workflowsRoot, name), 'utf-8'),
			) as WorkflowFile;
			for (const job of Object.values(workflow.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					const run = step.run ?? '';
					expect(run, `${name} "${step.name}" calls sdkmanager directly`).not.toMatch(
						/\bsdkmanager\b/,
					);
					if (run.includes('scripts/android-sdk-install.sh')) installSteps += 1;
				}
			}
		}
		expect(installSteps).toBeGreaterThan(0);
	});

	it('keeps the always-on TURN relay bounded and application-health monitored', () => {
		const turn = fs.readFileSync(path.join(repoRoot, 'infra', 'turn', 'template.yaml'), 'utf-8');

		expect(turn).toContain('Encrypted: true');
		expect(turn).toContain('--log-opt max-size=10m --log-opt max-file=5');
		expect(turn).toContain('cloudwatch:PutMetricData');
		expect(turn).toContain('dndtools-turn-health.timer');
		expect(turn).toContain('TurnApplicationHealthAlarm:');
		expect(turn).toContain('TreatMissingData: breaching');
	});
});
