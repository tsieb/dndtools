// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

const repoRoot = process.cwd();
const scriptPath = path.join(repoRoot, 'scripts', 'android-emulator-acceptance.sh');

type WorkflowStep = {
	uses?: string;
	env?: Record<string, string>;
	with?: { script?: string; 'ram-size'?: string };
};

type Workflow = {
	jobs?: Record<string, { steps?: WorkflowStep[] }>;
};

describe('Android emulator acceptance gate', () => {
	it.each(['[0,0][0,0]', '[52,2339][1002,2339]'])(
		'does not tap an offscreen button with empty accessibility bounds %s',
		(bounds) => {
			const source = fs.readFileSync(scriptPath, 'utf-8');
			const helpers = ['tap_ui_button', 'visible_node_bounds'].map(
				(name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source)?.[0] ?? '',
			);
			expect(helpers.every(Boolean)).toBe(true);
			const result = spawnSync(
				'bash',
				[
					'-c',
					[
						'set -Eeuo pipefail',
						`dump_ui() { printf '%s' '<hierarchy><node text="Settings" class="android.widget.Button" clickable="true" enabled="true" bounds="${bounds}" /></hierarchy>'; }`,
						'adb() { echo "unexpected tap: $*"; }',
						'sleep() { :; }',
						...helpers,
						"tap_ui_button 'Settings'",
					].join('\n'),
				],
				{ encoding: 'utf-8' },
			);
			expect(result.stdout).toBe('');
			expect(result.status).toBe(1);
		},
	);

	it.each([true, false])(
		'scrolls to Settings and fails closed if absent (present=%s)',
		(present) => {
			const source = fs.readFileSync(scriptPath, 'utf-8');
			const helpers = [
				'tap_ui_button',
				'visible_node_bounds',
				'swipe_scrollable',
				'tap_ui_scrolling',
				'tap_ui_button_scrolling',
			].map((name) => {
				const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source);
				expect(match, `missing helper ${name}`).not.toBeNull();
				return match?.[0] ?? '';
			});
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-scroll-'));
			try {
				const node = (bounds: string) =>
					`<node text="Settings" class="android.widget.Button" clickable="true" enabled="true" bounds="${bounds}" />`;
				const tree = (button: string) =>
					`<hierarchy><node scrollable="true" enabled="true" bounds="[20,400][1060,2200]">${button}</node></hierarchy>`;
				fs.writeFileSync(path.join(dir, 'before.xml'), tree(node('[55,2200][1026,2200]')));
				fs.writeFileSync(
					path.join(dir, 'after.xml'),
					tree(present ? node('[55,1800][1025,1920]') : ''),
				);
				const result = spawnSync(
					'bash',
					[
						'-c',
						[
							'set -Eeuo pipefail',
							'dump_ui() { if [[ -f scrolled ]]; then cat after.xml; else cat before.xml; fi; }',
							'adb() { echo "$*"; if [[ "$3" == swipe ]]; then touch scrolled; fi; }',
							'sleep() { :; }',
							...helpers,
							"tap_ui_button_scrolling 'Settings'",
						].join('\n'),
					],
					{ cwd: dir, encoding: 'utf-8' },
				);
				const events = result.stdout.trim().split('\n');
				expect(result.status, result.stderr).toBe(present ? 0 : 1);
				if (present) {
					expect(events).toEqual([
						'shell input swipe 540 1750 540 850 300',
						'shell input tap 540 1860',
					]);
				} else {
					expect(events).toHaveLength(11);
					expect(events.every((event) => event === 'shell input swipe 540 1750 540 850 300')).toBe(
						true,
					);
				}
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it('scrolls a button out from under the end of the main pane before tapping it', () => {
		// Nightly 48893496154 (API 36): on the fresh vault the Command Center's "Open scene" read
		// [131,2065][574,2193] while #main-content's scroll region ended at 2031. WebView clips a
		// node only to the WebView, so the centre tap (352,2129) landed below the pane and the app
		// stayed on Command Center. The button has to be scrolled into the pane first.
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helpers = [
			'tap_ui_button',
			'visible_node_bounds',
			'swipe_scrollable',
			'tap_ui_scrolling',
			'tap_ui_button_scrolling',
		].map((name) => {
			const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source);
			expect(match, `missing helper ${name}`).not.toBeNull();
			return match?.[0] ?? '';
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-main-pane-'));
		try {
			const tree = (cta: string) =>
				[
					'<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">',
					'<node text="Lamplight — Command Center" class="android.webkit.WebView" scrollable="false" enabled="true" bounds="[0,128][1080,2339]">',
					'<node text="" class="android.view.View" scrollable="true" enabled="true" bounds="[0,306][1080,2031]">',
					'<node text="Resume or open a scene to run live play" class="android.widget.TextView" clickable="false" enabled="true" bounds="[175,1970][955,2015]" />',
					`<node text="Open scene" class="android.widget.Button" clickable="true" enabled="true" bounds="${cta}" />`,
					'</node>',
					'<node text="Help" class="android.widget.Button" clickable="true" enabled="true" bounds="[847,2041][1063,2170]" />',
					'<node text="Characters" class="android.widget.Button" clickable="true" enabled="true" bounds="[273,2191][543,2330]" />',
					'</node>',
					'</hierarchy>',
				].join('');
			fs.writeFileSync(path.join(dir, 'before.xml'), tree('[131,2065][574,2193]'));
			fs.writeFileSync(path.join(dir, 'after.xml'), tree('[131,1203][574,1331]'));
			const result = spawnSync(
				'bash',
				[
					'-c',
					[
						'set -Eeuo pipefail',
						'dump_ui() { if [[ -f scrolled ]]; then cat after.xml; else cat before.xml; fi; }',
						'adb() { echo "$*"; if [[ "$3" == swipe ]]; then touch scrolled; fi; }',
						'sleep() { :; }',
						...helpers,
						"tap_ui_button_scrolling 'Open scene'",
					].join('\n'),
				],
				{ cwd: dir, encoding: 'utf-8' },
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim().split('\n')).toEqual([
				'shell input swipe 540 1599 540 737 300',
				'shell input tap 352 1267',
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('taps only the part of a button its scroll region shows', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helpers = ['tap_ui_button', 'visible_node_bounds'].map(
			(name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source)?.[0] ?? '',
		);
		expect(helpers.every(Boolean)).toBe(true);
		const result = spawnSync(
			'bash',
			[
				'-c',
				[
					'set -Eeuo pipefail',
					`dump_ui() { printf '%s' '<hierarchy><node scrollable="true" enabled="true" bounds="[0,306][1080,2031]"><node text="Open scene" class="android.widget.Button" clickable="true" enabled="true" bounds="[131,1903][574,2131]" /></node><node text="Characters" class="android.widget.Button" clickable="true" enabled="true" bounds="[273,2191][543,2330]" /></hierarchy>'; }`,
					'adb() { echo "$*"; }',
					'sleep() { :; }',
					...helpers,
					"tap_ui_button 'Open scene'",
					"tap_ui_button 'Characters'",
				].join('\n'),
			],
			{ encoding: 'utf-8' },
		);
		expect(result.status, result.stderr).toBe(0);
		// The clipped button is tapped in the middle of its visible 128px; the tab bar, outside any
		// scroll region, keeps its full bounds.
		expect(result.stdout.trim().split('\n')).toEqual([
			'shell input tap 352 1967',
			'shell input tap 408 2260',
		]);
	});

	it('does not tap an offscreen select or option with empty accessibility bounds', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helpers = ['tap_ui_control', 'visible_node_bounds'].map(
			(name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source)?.[0] ?? '',
		);
		expect(helpers.every(Boolean)).toBe(true);
		const result = spawnSync(
			'bash',
			[
				'-c',
				[
					'set -Eeuo pipefail',
					`dump_ui() { printf '%s' '<hierarchy><node text="Settings section" class="android.widget.Spinner" clickable="true" enabled="true" bounds="[52,280][1002,280]" /></hierarchy>'; }`,
					'adb() { echo "unexpected tap: $*"; }',
					'sleep() { :; }',
					...helpers,
					"tap_ui_control 'Settings section'",
				].join('\n'),
			],
			{ encoding: 'utf-8' },
		);
		expect(result.stdout).toBe('');
		expect(result.status).toBe(1);
	});

	it('scrolls back up to a control above the fold', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helpers = [
			'tap_ui_control',
			'visible_node_bounds',
			'swipe_scrollable',
			'tap_ui_scrolling',
		].map((name) => {
			const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source);
			expect(match, `missing helper ${name}`).not.toBeNull();
			return match?.[0] ?? '';
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-scroll-up-'));
		try {
			const node = (bounds: string) =>
				`<node text="Settings section" class="android.widget.Spinner" clickable="true" enabled="true" bounds="${bounds}" />`;
			const tree = (control: string) =>
				`<hierarchy><node scrollable="true" enabled="true" bounds="[20,400][1060,2200]">${control}</node></hierarchy>`;
			fs.writeFileSync(path.join(dir, 'before.xml'), tree(node('[55,400][1026,400]')));
			fs.writeFileSync(path.join(dir, 'after.xml'), tree(node('[55,440][1025,560]')));
			const result = spawnSync(
				'bash',
				[
					'-c',
					[
						'set -Eeuo pipefail',
						'dump_ui() { if [[ -f scrolled ]]; then cat after.xml; else cat before.xml; fi; }',
						'adb() { echo "$*"; if [[ "$3" == swipe ]]; then touch scrolled; fi; }',
						'sleep() { :; }',
						...helpers,
						"tap_ui_scrolling tap_ui_control 'Settings section' up",
					].join('\n'),
				],
				{ cwd: dir, encoding: 'utf-8' },
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim().split('\n')).toEqual([
				'shell input swipe 540 850 540 1750 300',
				'shell input tap 540 500',
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('raises a fresh install to the Expert tier before choosing Backup & history', () => {
		// RC-UX-5.2 hides Backup & history below the advanced tier, and a fresh install starts at
		// Beginner, so the section picker has no Backup choice until the level is raised.
		const lines = fs.readFileSync(scriptPath, 'utf-8').split('\n');
		const at = (prefix: string, from = 0) =>
			lines.findIndex((line, i) => i >= from && line.startsWith(prefix));
		const expert = at("tap_ui_scrolling choose_experience_level 'Expert' down");
		const picker = at("tap_ui_scrolling tap_ui_control 'Settings section' up", expert);
		const backup = at("tap_ui_control 'Backup'", picker);
		expect(expert).toBeGreaterThan(-1);
		expect(picker).toBe(expert + 2);
		expect(backup).toBe(picker + 3);
	});

	it('scrolls a control out from under the sticky header before tapping it', () => {
		// The API 36 dump that failed: the picker reported [198,327] while its scroll region starts
		// at 306, so its centre (262) was on the top bar and the native dropdown never opened.
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helpers = [
			'tap_ui_control',
			'visible_node_bounds',
			'swipe_scrollable',
			'tap_ui_scrolling',
		].map((name) => {
			const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source);
			expect(match, `missing helper ${name}`).not.toBeNull();
			return match?.[0] ?? '';
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-sticky-'));
		try {
			const tree = (picker: string) =>
				[
					'<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">',
					'<node text="" class="android.webkit.WebView" scrollable="false" enabled="true" bounds="[0,128][1080,2339]">',
					'<node text="Settings" class="android.widget.TextView" clickable="false" enabled="true" bounds="[28,191][769,243]" />',
					'<node text="" class="android.view.View" scrollable="true" enabled="true" bounds="[0,306][1080,1989]">',
					'<node text="Settings navigation" class="android.view.View" enabled="true" bounds="[34,198][1021,327]">',
					`<node text="Appearance" class="android.view.View" clickable="true" enabled="true" bounds="${picker}" hint="Settings section" />`,
					'</node>',
					'</node>',
					'<node text="Home" class="android.widget.Button" clickable="true" enabled="true" bounds="[7,2191][223,2330]" />',
					'</node>',
					'</hierarchy>',
				].join('');
			fs.writeFileSync(path.join(dir, 'before.xml'), tree('[34,198][1021,327]'));
			fs.writeFileSync(path.join(dir, 'after.xml'), tree('[34,330][1021,459]'));
			const result = spawnSync(
				'bash',
				[
					'-c',
					[
						'set -Eeuo pipefail',
						'dump_ui() { if [[ -f scrolled ]]; then cat after.xml; else cat before.xml; fi; }',
						'adb() { echo "$*"; if [[ "$3" == swipe ]]; then touch scrolled; fi; }',
						'sleep() { :; }',
						...helpers,
						"tap_ui_scrolling tap_ui_control 'Settings section' up",
					].join('\n'),
				],
				{ cwd: dir, encoding: 'utf-8' },
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim().split('\n')).toEqual([
				'shell input swipe 540 726 540 1568 300',
				'shell input tap 527 394',
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	describe('choose_experience_level', () => {
		const run = (states: string[], command = "choose_experience_level 'Expert'") => {
			const source = fs.readFileSync(scriptPath, 'utf-8');
			const helpers = [
				'choose_experience_level',
				'visible_node_bounds',
				'swipe_scrollable',
				'tap_ui_scrolling',
			].map(
				(name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source)?.[0] ?? '',
			);
			expect(helpers.every(Boolean)).toBe(true);
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-level-'));
			try {
				states.forEach((xml, i) => fs.writeFileSync(path.join(dir, `${i}.xml`), xml));
				const result = spawnSync(
					'bash',
					[
						'-c',
						[
							'set -Eeuo pipefail',
							// Each dump returns the next recorded state, holding at the last one.
							`dump_ui() { local n; n=$(cat n 2>/dev/null || echo 0); cat "$n.xml"; ((n < ${states.length - 1})) && echo $((n + 1)) > n; return 0; }`,
							'adb() { echo "$*"; }',
							'sleep() { :; }',
							...helpers,
							command,
						].join('\n'),
					],
					{ cwd: dir, encoding: 'utf-8' },
				);
				return { status: result.status, events: result.stdout.trim(), stderr: result.stderr };
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		};
		// Shaped on the API 36 dump: the panel badge names the active level exactly, each card's
		// text runs on into its blurb, and aria-checked never surfaces as checked="true".
		const screen = (active: string, bounds: string) =>
			`<hierarchy><node text="${active}" class="android.widget.TextView" checked="false" clickable="false" enabled="true" bounds="[850,128][955,128]" /><node text="Expert Everything on, nothing hidden" class="android.widget.Button" checked="false" clickable="true" enabled="true" bounds="${bounds}" /></hierarchy>`;

		it('taps the leading row of a card clipped by the fold and confirms it through the badge', () => {
			// Only the top 300px of the card is revealed: its centre (2050) is where the bottom
			// navigation sits, so the tap must land near the top edge instead.
			const result = run([
				screen('Beginner', '[55,1900][1025,2200]'),
				screen('Expert', '[55,1900][1025,2200]'),
			]);
			expect(result.status, result.stderr).toBe(0);
			expect(result.events).toBe('shell input tap 540 1948');
		});

		it('fails when the tap did not change the level', () => {
			const result = run([screen('Beginner', '[55,1000][1025,1500]')]);
			expect(result.events).toBe('shell input tap 540 1048');
			expect(result.status).toBe(1);
		});

		it('scrolls a card out from under the bottom navigation before tapping it', () => {
			// CI 37188122128: the radio sat below its scroll region ([0,306][1080,1989]) but reported
			// bounds down to the WebView's edge, so the leading-row tap (2198) opened Characters from
			// the bottom navigation. Only the part inside the scroll region counts.
			const page = (active: string, card: string) =>
				[
					'<hierarchy rotation="0">',
					'<node text="" class="android.webkit.WebView" scrollable="false" enabled="true" bounds="[0,128][1080,2337]">',
					'<node text="" class="android.view.View" scrollable="true" enabled="true" bounds="[0,306][1080,1989]">',
					`<node text="${active}" class="android.widget.TextView" clickable="false" enabled="true" bounds="[850,400][955,440]" />`,
					`<node text="Expert Everything on, nothing hidden" class="android.widget.Button" clickable="true" enabled="true" bounds="${card}" />`,
					'</node>',
					'<node text="Characters" class="android.widget.Button" clickable="true" enabled="true" bounds="[433,2191][648,2330]" />',
					'</node>',
					'</hierarchy>',
				].join('');
			const result = run(
				[
					page('Beginner', '[34,2150][1021,2337]'),
					page('Beginner', '[34,2150][1021,2337]'),
					page('Beginner', '[34,1400][1021,1700]'),
					page('Expert', '[34,1400][1021,1700]'),
				],
				"tap_ui_scrolling choose_experience_level 'Expert' down",
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.events.split('\n')).toEqual([
				'shell input swipe 540 1568 540 726 300',
				'shell input tap 527 1448',
			]);
		});

		it('does not tap a sliver of a card and leaves an already-chosen level alone', () => {
			expect(run([screen('Beginner', '[55,2150][1025,2200]')])).toMatchObject({
				status: 1,
				events: '',
			});
			expect(run([screen('Expert', '[55,1000][1025,1500]')])).toMatchObject({
				status: 0,
				events: '',
			});
		});
	});

	it('fails closed across install, lifecycle, native surfaces, persistence, Back, and same-key upgrade checks', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');

		expect(source).toContain('set -Eeuo pipefail');
		for (const contract of [
			'apksigner',
			'adb install --no-streaming "$APK_PATH"',
			'airplane-mode enable',
			'svc wifi disable',
			'KEYCODE_HOME',
			'dismissing first-run setup',
			'the session.set-workflow command was not accepted',
			'Session is in standby',
			// The fullscreen quick-map editor check is paused while Maps is Coming soon (0.4.9); its
			// replacement still proves Back follows router history from a section route.
			'Back from Maps did not return to the root destination',
			'external HTTPS navigation remained inside the embedded WebView',
			'native vault backup did not open the Android share/save sheet',
			'cancelled native share left an app-private temporary export',
			'vault restore did not open the Android file picker',
			'class="android.widget.CheckedTextView"',
			"tap_ui_control 'Backup'",
			'the accepted session command was not restored after offline process death',
			'am force-stop',
			'user_rotation 1',
			'KEYCODE_BACK',
			'adb install --no-streaming -r "$APK_PATH"',
			'indexeddb',
			'android-alpha-acceptance-marker',
			'ANDROID_EXPECTED_SIGNER_SHA256',
			'ANDROID_EXPECT_PRIVATE_DATA',
		]) {
			expect(source, `missing acceptance contract: ${contract}`).toContain(contract);
		}
		expect(fs.statSync(scriptPath).mode & 0o111).not.toBe(0);
	});

	it('waits for a settled system-surface focus before injecting Back into one', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');

		// A key injected while Android is handing the foreground to a system surface is dropped by
		// the input dispatcher, which is what made the share-sheet cancellation intermittently fail.
		// Every Back aimed at a surface the app does not own must first wait for that surface to
		// hold input focus, so the press is delivered rather than swallowed.
		expect(source).toContain('mCurrentFocus=Window{');
		const lines = source.split('\n');
		const systemSurfaceWaits = lines.flatMap((line, index) =>
			/^wait_until_not_foreground \|\| fail '(external HTTPS|native vault backup|vault restore)/.test(
				line,
			)
				? [index]
				: [],
		);
		expect(systemSurfaceWaits).toHaveLength(3);
		for (const index of systemSurfaceWaits) {
			expect(lines[index + 1], `unsettled Back after: ${lines[index]}`).toMatch(
				/^wait_for_settled_system_focus \|\| fail '/,
			);
			expect(lines[index + 2]).toBe('adb shell input keyevent KEYCODE_BACK');
		}
	});

	it('waits for a rendered root destination before rotating and pressing the minimize Back', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');

		// Rotating and pressing Back into a still-booting WebView tripped an input-dispatch ANR; the
		// headless emulator kills the ANR'd process, which the minimize assertion misread as Back
		// killing the app. The restart and the portrait restore must both settle first.
		const lines = source.split('\n');
		const restart = lines.findIndex((line) => line.startsWith('NEW_PID=$(wait_for_pid)'));
		const rotateLandscape = lines.indexOf('adb shell settings put system user_rotation 1');
		const rotatePortrait = lines.indexOf('adb shell settings put system user_rotation 0');
		const minimizeBack = lines.indexOf('adb shell input keyevent KEYCODE_BACK', rotatePortrait);
		expect(restart).toBeGreaterThan(-1);
		expect(rotateLandscape).toBeGreaterThan(restart);
		expect(minimizeBack).toBeGreaterThan(rotatePortrait);

		const settles = (from: number, to: number) =>
			lines.slice(from, to).some((line) => line.startsWith('wait_for_root_destination || fail'));
		expect(settles(restart, rotateLandscape), 'rotated before the restart rendered').toBe(true);
		expect(settles(rotatePortrait, minimizeBack), 'Back before portrait settled').toBe(true);
	});

	it('relaunches offline only after the network is gone and settles before tapping Session', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');

		// Relaunching while the radios were still tearing down starved the cold WebView into a
		// FocusEvent ANR, and until the default network is gone the relaunch does not prove offline boot.
		expect(source).toContain('Active default network: ');
		const lines = source.split('\n');
		const offline = lines.indexOf("step 'offline process-death recovery'");
		const at = (predicate: (line: string) => boolean) =>
			lines.findIndex((line, index) => index > offline && predicate(line));
		const wifiOff = at((line) => line.startsWith("\t|| fail 'Wi-Fi remained enabled"));
		const noNetwork = at((line) => line.startsWith(`[[ "$(default_network)" == none ]] || fail '`));
		const broadcastIdle = at((line) => line.includes('am wait-for-broadcast-idle'));
		const relaunch = at((line) => line === 'adb shell am force-stop "$PACKAGE_ID"');
		const rootRendered = at((line) =>
			line.startsWith("wait_for_root_destination || fail 'offline cold relaunch"),
		);
		const settled = at((line) => line.startsWith('wait_for_settled_app_rotation 0 || fail'));
		const tapSession = at((line) => line.startsWith("open_screen_shortcut 'Session' || fail"));
		expect(offline).toBeGreaterThan(-1);
		expect(wifiOff).toBeGreaterThan(offline);
		expect(noNetwork, 'relaunched before the default network was gone').toBeGreaterThan(wifiOff);
		expect(broadcastIdle).toBeGreaterThan(noNetwork);
		expect(relaunch).toBeGreaterThan(broadcastIdle);
		expect(rootRendered).toBeGreaterThan(relaunch);
		expect(settled, 'tapped Session before the offline relaunch settled').toBeGreaterThan(
			rootRendered,
		);
		expect(settled).toBeLessThan(tapSession);
	});

	it('lets each rotation settle in the app window before the next configuration change', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');

		// Restoring portrait 2s after landscape stacked two WebView relayouts on the software-GPU
		// emulator and raised an ANR dialog, so the root destination never re-rendered. Each rotation
		// must be observed on the app's own window (the ANR dialog title also names the package).
		expect(source).toContain('rotation=\\"$expected\\"');
		expect(source).toContain('"$focus" == "$PACKAGE_ID/"*');
		const lines = source.split('\n');
		const rotateLandscape = lines.indexOf('adb shell settings put system user_rotation 1');
		const rotatePortrait = lines.indexOf('adb shell settings put system user_rotation 0');
		const minimizeBack = lines.indexOf('adb shell input keyevent KEYCODE_BACK', rotatePortrait);
		const restart = lines.findIndex((line) => line.startsWith('NEW_PID=$(wait_for_pid)'));
		const settledAt = (rotation: number, from = 0) =>
			lines.findIndex(
				(line, index) =>
					index >= from && line.startsWith(`wait_for_settled_app_rotation ${rotation} || fail`),
			);
		// A rendered root did not mean the cold process was idle: the landscape relayout queued behind
		// it stalled one frame past the focus-event deadline. Settle in portrait before rotating too.
		expect(settledAt(0, restart), 'rotated before the restarted app settled').toBeGreaterThan(
			restart,
		);
		expect(settledAt(0, restart)).toBeLessThan(rotateLandscape);
		expect(settledAt(1), 'portrait restored before landscape settled').toBeGreaterThan(
			rotateLandscape,
		);
		expect(settledAt(1)).toBeLessThan(rotatePortrait);
		expect(
			settledAt(0, rotatePortrait),
			'Back before the portrait rotation settled',
		).toBeGreaterThan(rotatePortrait);
		expect(settledAt(0, rotatePortrait)).toBeLessThan(minimizeBack);
		expect(source).toContain('ANR in ');
	});

	it("chooses Wait on another process's ANR dialog but never on the app's own", () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helper = (name: string) => {
			const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source);
			expect(match, `missing helper ${name}`).not.toBeNull();
			return match?.[0] ?? '';
		};
		// A System UI ANR raised while the emulator was still booting held focus over the app, so the
		// first-run dialog never became readable (CI run 36220588362).
		const anrDialog =
			'<hierarchy rotation="0"><node text="System UI isn\'t responding" package="android" bounds="[0,0][1080,600]" />' +
			'<node text="Wait" resource-id="android:id/aerr_wait" class="android.widget.Button" package="android" bounds="[100,500][500,600]" /></hierarchy>';
		const appWindow =
			'<hierarchy rotation="0"><node text="Skip setup" package="com.dndtools.gm" bounds="[0,0][10,10]" /></hierarchy>';

		const run = (focusedPackage: string) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-anr-'));
			try {
				fs.writeFileSync(path.join(dir, 'anr.xml'), anrDialog);
				fs.writeFileSync(path.join(dir, 'app.xml'), appWindow);
				// Fake adb: the dialog holds focus until something taps the screen.
				fs.writeFileSync(
					path.join(dir, 'adb'),
					[
						'#!/usr/bin/env bash',
						`dir=${JSON.stringify(dir)}`,
						'case "$*" in',
						'  "shell input tap "*) echo "$4 $5" >>"$dir/taps" ;;',
						'  "shell dumpsys window"*)',
						'    if [[ -f "$dir/taps" ]]; then echo "  mCurrentFocus=Window{1 u0 com.dndtools.gm/com.dndtools.gm.MainActivity}"',
						`    else echo "  mCurrentFocus=Window{1 u0 Application Not Responding: ${focusedPackage}}"; fi ;;`,
						'  "exec-out cat "*) if [[ -f "$dir/taps" ]]; then cat "$dir/app.xml"; else cat "$dir/anr.xml"; fi ;;',
						'esac',
					].join('\n'),
					{ mode: 0o755 },
				);
				const script = [
					'set -Eeuo pipefail',
					'PACKAGE_ID=com.dndtools.gm',
					'sleep() { :; }',
					helper('focused_window'),
					helper('dismiss_foreign_anr_dialog'),
					helper('dump_ui'),
					'dump_ui',
				].join('\n');
				const ui = execFileSync('bash', ['-c', script], {
					env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
					encoding: 'utf-8',
					stdio: ['ignore', 'pipe', 'ignore'],
				});
				const tapsPath = path.join(dir, 'taps');
				const taps = fs.existsSync(tapsPath) ? fs.readFileSync(tapsPath, 'utf-8').trim() : '';
				return { ui, taps };
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		};

		const systemAnr = run('com.android.systemui');
		expect(systemAnr.taps, 'Wait was not tapped at the centre of its button').toBe('300 550');
		expect(systemAnr.ui).toContain('Skip setup');

		for (const own of ['com.dndtools.gm', 'com.dndtools.gm:remote']) {
			const appAnr = run(own);
			expect(appAnr.taps, `the app's own ANR dialog (${own}) was dismissed`).toBe('');
			expect(appAnr.ui).toContain('android:id/aerr_wait');
		}
	});

	it('clears a foreign ANR dialog before the cold launch, never after it', () => {
		const source = fs.readFileSync(scriptPath, 'utf-8');
		const helper = (name: string) => {
			const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(source);
			expect(match, `missing helper ${name}`).not.toBeNull();
			return match?.[0] ?? '';
		};
		// Tapping Wait seven seconds into the cold launch handed the resulting TouchModeEvent to a
		// MainActivity still starting its WebView, and the app itself ANR'd (CI run 36255858538).
		const anrDialog =
			'<hierarchy rotation="0"><node text="System UI isn\'t responding" package="android" bounds="[0,0][1080,600]" />' +
			'<node text="Wait" resource-id="android:id/aerr_wait" class="android.widget.Button" package="android" bounds="[100,500][500,600]" /></hierarchy>';

		const run = (focusedPackage: string) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-anr-launch-'));
			try {
				fs.writeFileSync(path.join(dir, 'anr.xml'), anrDialog);
				fs.writeFileSync(path.join(dir, 'events'), '');
				// Fake adb: the dialog holds focus over the launcher until something taps the screen.
				fs.writeFileSync(
					path.join(dir, 'adb'),
					[
						'#!/usr/bin/env bash',
						`dir=${JSON.stringify(dir)}`,
						'case "$*" in',
						'  "shell input tap "*) echo tap >>"$dir/events"; touch "$dir/tapped" ;;',
						'  "shell dumpsys window"*)',
						'    if [[ -f "$dir/tapped" ]]; then echo "  mCurrentFocus=Window{1 u0 com.google.android.apps.nexuslauncher/.NexusLauncherActivity}"',
						`    else echo "  mCurrentFocus=Window{1 u0 Application Not Responding: ${focusedPackage}}"; fi ;;`,
						'  "exec-out cat "*) cat "$dir/anr.xml" ;;',
						'  "shell am start "*) echo launch >>"$dir/events"; echo "Status: ok" ;;',
						'  "shell pidof "*) echo 4044 ;;',
						'esac',
					].join('\n'),
					{ mode: 0o755 },
				);
				const script = [
					'set -Eeuo pipefail',
					'PACKAGE_ID=com.dndtools.gm',
					'COMPONENT=com.dndtools.gm/.MainActivity',
					'sleep() { :; }',
					helper('fail'),
					helper('wait_for_pid'),
					helper('focused_window'),
					helper('dismiss_foreign_anr_dialog'),
					helper('dump_ui'),
					helper('clear_foreign_anr_dialogs'),
					helper('launch_app'),
					'launch_app',
				].join('\n');
				const result = spawnSync('bash', ['-c', script], {
					env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
					encoding: 'utf-8',
				});
				const events = fs.readFileSync(path.join(dir, 'events'), 'utf-8').trim().split('\n');
				return { status: result.status, stderr: result.stderr, events: events.filter(Boolean) };
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		};

		const systemAnr = run('com.android.systemui');
		expect(systemAnr.status, systemAnr.stderr).toBe(0);
		expect(systemAnr.events, 'Wait must be chosen before the app starts').toEqual([
			'tap',
			'launch',
		]);

		const appAnr = run('com.dndtools.gm');
		expect(appAnr.status).toBe(1);
		expect(appAnr.stderr).toContain('an ANR dialog still held focus before the app launched');
		expect(appAnr.events, "the app's own ANR dialog was dismissed or launched over").toEqual([]);
	});

	it('runs instrumentation and the shared script in the nightly and signed release emulators', () => {
		// ADR-043: the emulator legs never block a landing; they run nightly against loop/rc and
		// on every release tag. ci.yml keeps the compile, unit and lint gates only.
		const ci = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'nightly.yml'), 'utf-8'),
		) as Workflow;
		expect(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8'),
		).not.toContain('android-emulator-runner');
		const release = YAML.parse(
			fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf-8'),
		) as Workflow;

		const ciEmulator = ci.jobs?.['android-emulator']?.steps?.find((step) =>
			step.uses?.startsWith('reactivecircus/android-emulator-runner@'),
		);
		const releaseEmulator = release.jobs?.['draft-release']?.steps?.find((step) =>
			step.uses?.startsWith('reactivecircus/android-emulator-runner@'),
		);
		for (const step of [ciEmulator, releaseEmulator]) {
			expect(step?.uses).toMatch(/@[0-9a-f]{40}$/);
			expect(step?.with?.script).toContain('connectedDebugAndroidTest');
			expect(step?.with?.script).toContain('scripts/android-emulator-acceptance.sh');
		}
		expect(ciEmulator?.with?.script).toContain('app-debug.apk');
		expect(releaseEmulator?.with?.script).toContain('app-release.apk');
		// The 2560M default paged API 36 system code in and out under the acceptance script.
		for (const step of [ciEmulator, releaseEmulator]) {
			expect(Number.parseInt(String(step?.with?.['ram-size']), 10)).toBeGreaterThanOrEqual(4096);
		}
		expect(ciEmulator?.env?.ANDROID_EXPECT_PRIVATE_DATA).toBe('1');
		expect(releaseEmulator?.env?.ANDROID_EXPECT_PRIVATE_DATA).toBe('1');
		expect(releaseEmulator?.env?.ANDROID_EXPECTED_SIGNER_SHA256).toBe(
			'A9:34:D3:0B:1D:F9:F3:43:68:06:78:0B:B8:37:B3:E4:FE:CC:A6:95:CB:7B:37:F7:AF:03:72:AD:30:4C:AD:70',
		);
	});
});
