import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SaxesParser } from 'saxes';
import { describe, expect, it } from 'vitest';

// Google Play shows every permission the merged manifest requests, and a reviewer asks why each is
// there. Lamplight needs two: INTERNET and POST_NOTIFICATIONS. Every other permission a Capacitor
// plugin merges in must be removed with tools:node="remove" in the app manifest, so a plugin update
// that adds one fails here instead of shipping silently. The merged result on a device is checked
// by AndroidPlatformContractInstrumentedTest.

const appRoot = fileURLToPath(new URL('../../apps/gm-react/', import.meta.url));
const appManifest = join(appRoot, 'android/app/src/main/AndroidManifest.xml');
const ALLOWED = new Set(['android.permission.INTERNET', 'android.permission.POST_NOTIFICATIONS']);

interface Permission {
	name: string;
	removed: boolean;
}

function permissions(xml: string): Permission[] {
	const found: Permission[] = [];
	const parser = new SaxesParser({ xmlns: true });
	parser.on('opentag', (tag) => {
		if (tag.local !== 'uses-permission') return;
		const name = tag.attributes['android:name'];
		const node = tag.attributes['tools:node'];
		const value = (attribute: typeof name) =>
			typeof attribute === 'string' ? attribute : (attribute?.value ?? '');
		found.push({ name: value(name), removed: value(node) === 'remove' });
	});
	parser.write(xml).close();
	return found;
}

/** Android manifests of every Capacitor plugin the app depends on, as installed. */
function pluginManifests(): Array<[plugin: string, path: string]> {
	const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')) as {
		dependencies?: Record<string, string>;
	};
	const require = createRequire(join(appRoot, 'package.json'));
	return Object.keys(pkg.dependencies ?? {})
		.filter((name) => name.startsWith('@capacitor/') && name !== '@capacitor/core')
		.map((name) => {
			const root = dirname(require.resolve(`${name}/package.json`));
			const path =
				name === '@capacitor/android'
					? join(root, 'capacitor/src/main/AndroidManifest.xml')
					: join(root, 'android/src/main/AndroidManifest.xml');
			return [name, path] as [string, string];
		});
}

describe('Android manifest permissions', () => {
	const own = permissions(readFileSync(appManifest, 'utf8'));
	const requested = own.filter((p) => !p.removed).map((p) => p.name);
	const removed = new Set(own.filter((p) => p.removed).map((p) => p.name));

	it('requests only INTERNET and POST_NOTIFICATIONS itself', () => {
		expect(new Set(requested)).toEqual(ALLOWED);
	});

	it('removes every other permission a Capacitor plugin merges in', () => {
		const manifests = pluginManifests();
		expect(manifests.map(([name]) => name)).toContain('@capacitor/local-notifications');
		const unexplained: string[] = [];
		for (const [plugin, path] of manifests) {
			for (const { name } of permissions(readFileSync(path, 'utf8'))) {
				if (!ALLOWED.has(name) && !removed.has(name)) unexplained.push(`${plugin}: ${name}`);
			}
		}
		expect(unexplained).toEqual([]);
	});

	it('never asks for exact alarms or a boot receiver', () => {
		for (const name of [
			'android.permission.SCHEDULE_EXACT_ALARM',
			'android.permission.USE_EXACT_ALARM',
			'android.permission.RECEIVE_BOOT_COMPLETED',
		]) {
			expect(requested).not.toContain(name);
		}
		expect(removed.has('android.permission.SCHEDULE_EXACT_ALARM')).toBe(true);
		expect(removed.has('android.permission.RECEIVE_BOOT_COMPLETED')).toBe(true);
	});
});
