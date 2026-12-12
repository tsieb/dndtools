import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { Discovery, SERVICE_TYPE } = require('../../apps/gm-react/electron/discovery.cjs');
const {
	APP_ORIGIN,
	APP_ENTRY_URL,
	registerAppScheme,
	resolveAppAssetPath,
} = require('../../apps/gm-react/electron/app-protocol.cjs');
const {
	isAllowedMigratedPreference,
	validateLegacySchema,
} = require('../../apps/gm-react/electron/storage-origin-migration.cjs');
const {
	CLOUD_CORS_ALLOW_HEADERS,
	cloudApiCorsOrigins,
	withCloudCorsHeaders,
} = require('../../apps/gm-react/electron/cloud-cors.cjs');
const mainPath = fileURLToPath(new URL('../../apps/gm-react/electron/main.cjs', import.meta.url));
const builderPath = fileURLToPath(
	new URL('../../apps/gm-react/electron-builder.yml', import.meta.url),
);

function discoveryResponse(ttl: number) {
	const sessionId = 'sess-expiry-test';
	const instance = `${sessionId}.${SERVICE_TYPE}`;
	return {
		answers: [{ name: SERVICE_TYPE, type: 'PTR', ttl, data: instance }],
		additionals: [
			{
				name: instance,
				type: 'SRV',
				ttl,
				data: { port: 43120, target: '192.168.1.20' },
			},
			{
				name: instance,
				type: 'TXT',
				ttl,
				data: [Buffer.from('name=Expiry Test'), Buffer.from(`session=${sessionId}`)],
			},
		],
	};
}

function createDiscoveryHarness() {
	let now = 1_000;
	let scheduledCallback: (() => void) | undefined;
	const mdns = {
		on: vi.fn(),
		removeListener: vi.fn(),
		query: vi.fn(),
		destroy: vi.fn(),
	};
	const setTimeout = vi.fn((callback: () => void) => {
		scheduledCallback = callback;
		return { unref: vi.fn() };
	});
	const discovery = new Discovery({
		mdns,
		now: () => now,
		setTimeout,
		clearTimeout: vi.fn(),
	});
	const rosters: Array<Array<{ sessionId: string }>> = [];
	discovery.setHandlers({
		onServices: (services: Array<{ sessionId: string }>) => rosters.push(services),
	});
	discovery.startBrowse();
	return {
		discovery,
		rosters,
		setTimeout,
		advanceTo: (timestamp: number) => {
			now = timestamp;
		},
		runScheduled: () => scheduledCallback?.(),
	};
}

describe('Electron LAN discovery lifecycle', () => {
	it('removes a discovered service when its mDNS TTL expires', () => {
		const harness = createDiscoveryHarness();
		harness.discovery.ingestResponse(discoveryResponse(2));

		expect(harness.rosters.at(-1)).toEqual([
			expect.objectContaining({ sessionId: 'sess-expiry-test', name: 'Expiry Test' }),
		]);
		expect(harness.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 2_000);

		harness.advanceTo(3_000);
		harness.runScheduled();
		expect(harness.rosters.at(-1)).toEqual([]);
	});

	it('honors a zero-TTL goodbye immediately', () => {
		const harness = createDiscoveryHarness();
		harness.discovery.ingestResponse(discoveryResponse(120));
		harness.discovery.ingestResponse(discoveryResponse(0));

		expect(harness.rosters.at(-1)).toEqual([]);
	});
});

describe('packaged Electron hardening policy', () => {
	it('registers a normal secure app origin without bypassing CSP', () => {
		const registerSchemesAsPrivileged = vi.fn();
		registerAppScheme({ registerSchemesAsPrivileged });

		expect(APP_ORIGIN).toBe('dndtools://app');
		expect(APP_ENTRY_URL).toBe('dndtools://app/index.html');
		expect(registerSchemesAsPrivileged).toHaveBeenCalledWith([
			{
				scheme: 'dndtools',
				privileges: {
					standard: true,
					secure: true,
					supportFetchAPI: true,
					corsEnabled: true,
					stream: true,
					codeCache: true,
				},
			},
		]);
	});

	it('maps only the app host into the renderer bundle', () => {
		const root = path.resolve('/virtual/renderer');

		expect(resolveAppAssetPath(APP_ENTRY_URL, root)).toBe(path.join(root, 'index.html'));
		expect(resolveAppAssetPath(`${APP_ORIGIN}/assets/app.js?v=1`, root)).toBe(
			path.join(root, 'assets', 'app.js'),
		);
		expect(resolveAppAssetPath('dndtools://auth/index.html', root)).toBeNull();
		expect(resolveAppAssetPath('dndtools://app/%2e%2e%2fsecret.txt', root)).toBeNull();
		expect(resolveAppAssetPath('dndtools://app/..%5csecret.txt', root)).toBeNull();
		expect(resolveAppAssetPath('file:///etc/passwd', root)).toBeNull();
	});

	it('keeps privileged window and persistence controls fail-closed', () => {
		const source = readFileSync(mainPath, 'utf8');

		expect(source).toContain('http://[::1]:*');
		expect(source).toContain("permission === 'clipboard-sanitized-write'");
		expect(source).toContain("permission === 'speaker-selection'");
		// Every window's webPreferences (main, child, and the kiosk display opened through
		// setWindowOpenHandler) must gate DevTools on packaging. A hard-coded count went stale the
		// moment a third window was added, so pin it to the number of webPreferences blocks instead.
		const webPreferenceBlocks = source.match(/webPreferences:\s*\{/g) ?? [];
		expect(webPreferenceBlocks.length).toBeGreaterThanOrEqual(2);
		expect(source.match(/devTools: !app\.isPackaged/g)).toHaveLength(webPreferenceBlocks.length);
		expect(source).toContain('app.requestSingleInstanceLock()');
		expect(source).toContain("fs.openSync(tempFile, 'wx', 0o600)");
		expect(source).toContain('fs.renameSync(tempFile, file)');
		expect(source).toContain('event.senderFrame === event.sender.mainFrame');
		expect(source).toContain('isTrustedDisplayUrl(url)');
		expect(source).toContain("child.webContents.on('did-navigate-in-page'");
		expect(source.match(/\bshell\s*\.\s*openExternal\s*\([^)]*\)/g)).toEqual([
			'shell.openExternal(BETA_FEEDBACK_URL)',
		]);
		expect(source).toContain('installAppProtocol(protocol, net, RENDERER_ROOT)');
		expect(source).toContain('await runStorageOriginMigration({');
		expect(source).toContain('win.loadURL(APP_ENTRY_URL)');
		expect(source).not.toContain('win.loadFile(');
	});

	it('distinguishes a damaged encrypted credential store from an empty store', () => {
		const source = readFileSync(mainPath, 'utf8');

		expect(source).toContain("error?.code === 'ENOENT' ? {} : null");
		expect(source).toContain(
			"throw new Error('The encrypted credential store is damaged or unreadable.')",
		);
		expect(source).not.toContain('all === null ? []');
		expect(source).toContain('An encrypted credential could not be decrypted on this device.');
	});

	it('copies only explicitly reviewed, account-scoped legacy preferences', () => {
		expect(isAllowedMigratedPreference('dndtools:react:theme')).toBe(true);
		expect(isAllowedMigratedPreference('dndtools.ai.provider-settings')).toBe(true);
		expect(isAllowedMigratedPreference('dndtools:react:cloud-sync-enabled:account-123')).toBe(true);
		expect(isAllowedMigratedPreference('dndtools:react:cloud-sync-enabled')).toBe(false);
		expect(isAllowedMigratedPreference('dndtools:react:entitlements:last')).toBe(false);
		expect(isAllowedMigratedPreference('dndtools:react:notifications')).toBe(false);
		expect(isAllowedMigratedPreference('dndtools.ai.provider-key')).toBe(false);
		expect(isAllowedMigratedPreference('dndtools:react:unknown-future-key')).toBe(false);
	});

	it('accepts only the three released Dexie native schemas for origin migration', () => {
		const stores = {
			documents: {
				name: 'documents',
				keyPath: 'key',
				autoIncrement: false,
				indexes: [],
			},
			operations: {
				name: 'operations',
				keyPath: 'id',
				autoIncrement: false,
				indexes: [{ name: 'sequence', keyPath: 'sequence', unique: false, multiEntry: false }],
			},
			migrationJournal: {
				name: 'migrationJournal',
				keyPath: 'key',
				autoIncrement: false,
				indexes: [],
			},
			assetBlobs: {
				name: 'assetBlobs',
				keyPath: 'id',
				autoIncrement: false,
				indexes: [],
			},
		};
		const v30 = {
			name: 'dndtools-v2',
			version: 30,
			stores: [stores.assetBlobs, stores.documents, stores.migrationJournal, stores.operations],
		};
		expect(validateLegacySchema(v30)).toBe(v30);
		expect(() => validateLegacySchema({ ...v30, version: 40 })).toThrow(/not supported/);
		expect(() =>
			validateLegacySchema({
				...v30,
				stores: [{ ...stores.assetBlobs, keyPath: null }, ...v30.stores.slice(1)],
			}),
		).toThrow(/unexpected schema/);
	});

	it('declares the macOS local-network and Bonjour usage metadata', () => {
		const config = parse(readFileSync(builderPath, 'utf8'));

		expect(config.mac.extendInfo.NSLocalNetworkUsageDescription).toContain('local network');
		expect(config.mac.extendInfo.NSBonjourServices).toContain('_dndtools._tcp');
	});
});

describe('packaged Electron cloud API CORS', () => {
	const SYNC = 'https://abc123.execute-api.ca-central-1.amazonaws.com';
	const APP = 'https://d111111abcdef8.cloudfront.net';
	const COGNITO = 'https://cognito-idp.ca-central-1.amazonaws.com';
	const apiOrigins = cloudApiCorsOrigins([
		'wss://ws.example.com',
		SYNC,
		APP,
		COGNITO,
		'https://example.com/with-path',
		'http://plain.example.com',
		42,
	]);

	it('answers only for the exact HTTPS API origins compiled into the build', () => {
		expect([...apiOrigins].sort()).toEqual([APP, SYNC].sort());
		expect(cloudApiCorsOrigins([])).toEqual(new Set());
	});

	it('lets the app origin read an API response without credentials', () => {
		const headers = withCloudCorsHeaders(
			{
				url: `${SYNC}/prod/vaults/v1/operations?since=3`,
				method: 'GET',
				responseHeaders: {
					'content-type': ['application/json'],
					'access-control-allow-origin': ['https://lamplight.click'],
					'Access-Control-Allow-Credentials': ['true'],
					vary: ['Accept-Encoding'],
				},
			},
			apiOrigins,
			APP_ORIGIN,
		);
		expect(headers).toEqual({
			'content-type': ['application/json'],
			Vary: ['Accept-Encoding, Origin'],
			'Access-Control-Allow-Origin': ['dndtools://app'],
		});
	});

	it('answers a preflight with the methods and headers the APIs declare', () => {
		const headers = withCloudCorsHeaders(
			{ url: `${APP}/entitlements`, method: 'OPTIONS', responseHeaders: {} },
			apiOrigins,
			APP_ORIGIN,
		);
		expect(headers?.['Access-Control-Allow-Origin']).toEqual(['dndtools://app']);
		expect(headers?.['Access-Control-Allow-Methods']?.[0]).toContain('PUT');
		expect(headers?.['Access-Control-Allow-Headers']).toEqual([CLOUD_CORS_ALLOW_HEADERS]);
		expect(headers?.Vary).toEqual(['Origin']);
		// Same list the API Gateway CORS configurations allow.
		for (const stack of ['sync-api', 'app-api']) {
			const template = parse(
				readFileSync(
					fileURLToPath(new URL(`../../infra/${stack}/template.yaml`, import.meta.url)),
					'utf8',
				),
				{ logLevel: 'silent' },
			) as {
				Resources: Record<
					string,
					{ Type?: string; Properties?: { CorsConfiguration?: { AllowHeaders?: string[] } } }
				>;
			};
			const api = Object.values(template.Resources).find(
				(resource) => resource.Type === 'AWS::Serverless::HttpApi',
			);
			const allowed = api?.Properties?.CorsConfiguration?.AllowHeaders ?? [];
			expect(allowed.length, stack).toBeGreaterThan(0);
			for (const header of allowed) {
				expect(CLOUD_CORS_ALLOW_HEADERS.split(', '), `${stack} ${header}`).toContain(header);
			}
		}
	});

	it('leaves every other response untouched', () => {
		for (const url of [
			`${COGNITO}/`,
			'https://api.open5e.com/v2/spells/',
			`${SYNC.replace('https:', 'http:')}/prod/vaults`,
			'https://abc123.execute-api.ca-central-1.amazonaws.com.evil.example/prod',
			'not a url',
		]) {
			expect(withCloudCorsHeaders({ url, method: 'GET' }, apiOrigins, APP_ORIGIN), url).toBeNull();
		}
	});

	it('shares the one onHeadersReceived listener with the app CSP', () => {
		const source = readFileSync(mainPath, 'utf8');
		// Electron keeps only the last listener per session event; a second registration would
		// silently drop the CSP or the CORS answer.
		expect(source.match(/webRequest\.onHeadersReceived\(/g)).toHaveLength(1);
		expect(source).toContain('withCloudCorsHeaders(details, packagedCloudCorsOrigins, APP_ORIGIN)');
		expect(source).toContain(
			'packagedCloudCorsOrigins = cloudApiCorsOrigins(packagedNetworkOrigins)',
		);
	});
});
