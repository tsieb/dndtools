// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HistoryBtn } from './canvas/frameParts';

/**
 * FRICTIONLESS M2 and M7 (ux-review item 11) — on a touch screen that is not the Android build (a
 * tablet browser at 834 wide), the edit-mode controls were 24-34px and the companion's dice mode and
 * modifier buttons 28-29px. A coarse pointer now lifts every control in a `data-touch-targets` region
 * to the 44px touch target; a mouse keeps desktop density.
 *
 * jsdom evaluates no media queries, so the rule itself is read from the stylesheet, and the regions
 * that must carry the marker are checked where they are drawn.
 */

// A path, not a `URL`: under jsdom the global `URL` is jsdom's, which `node:fs` does not accept.
const HERE = dirname(fileURLToPath(import.meta.url));
const source = (path: string) => readFileSync(join(HERE, path), 'utf8');
const css = source('../styles/index.css');

/** The body of the one `@media (pointer: coarse)` block. */
function coarseBlock(): string {
	const start = css.indexOf('@media (pointer: coarse)');
	expect(start).toBeGreaterThan(-1);
	let depth = 0;
	for (let i = css.indexOf('{', start); i < css.length; i += 1) {
		if (css[i] === '{') depth += 1;
		if (css[i] === '}' && (depth -= 1) === 0) return css.slice(start, i + 1);
	}
	throw new Error('unterminated @media (pointer: coarse) block');
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	host = document.createElement('div');
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

describe('44px touch targets under a coarse pointer', () => {
	it('lifts marked controls to --touch-target-min, only under a coarse pointer', () => {
		const block = coarseBlock();
		expect(block).toMatch(/\[data-touch-targets\]/);
		expect(block).toMatch(/min-width:\s*var\(--touch-target-min\)/);
		expect(block).toMatch(/min-height:\s*var\(--touch-target-min\)/);
		// Outside that block nothing reads the marker, so a mouse keeps desktop density.
		expect(css.replace(block, '').replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(
			/data-touch-targets/,
		);
		expect(source('../styles/tokens/spacing.css')).toMatch(/--touch-target-min:\s*2\.75rem;/);
	});

	it('marks the canvas Undo, Redo and zoom buttons', () => {
		act(() =>
			root.render(<HistoryBtn icon="undo" label="Undo" disabled={false} onClick={() => {}} />),
		);
		const button = host.querySelector('button')!;
		expect(button.hasAttribute('data-touch-targets')).toBe(true);
		// The mouse size is untouched.
		expect(button.style.width).toBe('28px');
	});

	it.each([
		[
			'the screen toolbar (Pin, details, Flow/Canvas, preview as)',
			'../screens/sceneEditor/SceneToolbar.tsx',
			2,
		],
		['the widget inspector (Close inspector)', '../screens/sceneEditor/Inspector.tsx', 1],
		['the tile resize handle', './canvas/WidgetFrame.tsx', 1],
		['the companion’s d20 mode and modifier steppers', '../screens/play/Dice.tsx', 2],
	])('marks %s', (_name, path, count) => {
		expect(source(path).match(/data-touch-targets=""/g) ?? []).toHaveLength(count);
	});
});
