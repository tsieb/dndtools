import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { metaSize } from '../app/screen-kit';

// UX third pass (ux-review item 7) — no phone text below 12px.
//
// The phone's tab labels and live-session strip were 10px, and the companion, the character cards,
// the sheet panels and the phone's Screens/More sheet rows drew their meta at 10–11.5px as raw
// literals. The floor is now a token: `--text-floor` (12px) for text only a phone shows, and
// `--text-floor-phone` (0 above 640px, the floor at or below) for shared dense meta written through
// screen-kit's `metaSize`, which keeps desktop density exactly where it was.
//
// This suite pins both halves: the tokens resolve as described, and no source on a phone code path
// writes a font size under 12px that the floor cannot lift.

const SRC = fileURLToPath(new URL('..', import.meta.url));
const typography = readFileSync(join(SRC, 'styles/tokens/typography.css'), 'utf8');

/** The surfaces a phone renders in the first Android release's scope, plus the phone chrome. */
const PHONE_ROOTS = [
	'app/shell',
	'ds/components/navigation/BottomTabBar.tsx',
	'screens/characters',
	'screens/knowledge',
	'screens/campaign',
	'screens/Campaign.tsx',
	'screens/player',
	'screens/play',
];

/** Chrome a phone never mounts (`AppShell.tsx` renders these only on the rail and desktop tiers). */
const NOT_ON_A_PHONE = new Set(['app/shell/Sidebar.tsx', 'app/shell/RailNav.tsx']);

function walk(path: string, out: string[] = []): string[] {
	const full = join(SRC, path);
	if (!statSync(full).isDirectory()) {
		out.push(path);
		return out;
	}
	for (const entry of readdirSync(full)) walk(join(path, entry), out);
	return out;
}

const files = PHONE_ROOTS.flatMap((root) => walk(root))
	.map((file) => relative(SRC, join(SRC, file)).split('\\').join('/'))
	.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
	.filter((file) => !NOT_ON_A_PHONE.has(file));

/** Every font size under 12px written in a `font:` / `fontSize:` string, outside a `max()` floor. */
function smallFonts(source: string): string[] {
	const found: string[] = [];
	for (const m of source.matchAll(/\b(?:font|fontSize)\s*:\s*([`'"])([^`'"]*)\1/g)) {
		const value = m[2]!.replace(/max\([^)]*\)/g, '');
		if (value.includes('--text-2xs')) found.push(m[0]);
		for (const size of value.matchAll(/(^|[\s(])(\d+(?:\.\d+)?)px/g)) {
			if (Number(size[2]) < 12) found.push(m[0]);
		}
	}
	return found;
}

describe('the 12px readable floor on a phone', () => {
	it('declares the floor at 12px and lifts shared meta to it only at phone width', () => {
		expect(typography).toMatch(/--text-xs:\s*0\.75rem;/);
		expect(typography).toMatch(/--text-floor:\s*var\(--text-xs\);/);
		expect(typography).toMatch(/--text-floor-phone:\s*0px;/);
		expect(typography).toMatch(
			/@media \(max-width: 640px\)\s*\{\s*:root\s*\{\s*--text-floor-phone:\s*var\(--text-floor\);/,
		);
	});

	it('writes shared meta as its desktop size, floored by the phone token', () => {
		expect(metaSize(10.5)).toBe('max(10.5px, var(--text-floor-phone))');
	});

	it('finds the phone sources it scans (guards against the walker silently finding nothing)', () => {
		expect(files).toContain('app/shell/Footer.tsx');
		expect(files).toContain('screens/play/Home.tsx');
		expect(files.length).toBeGreaterThan(40);
	});

	it('leaves no font size under 12px on a phone code path', () => {
		const offenders = files.flatMap((file) =>
			smallFonts(readFileSync(join(SRC, file), 'utf8')).map((hit) => `${file}: ${hit}`),
		);
		expect(offenders).toEqual([]);
	});
});
