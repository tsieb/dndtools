// @vitest-environment jsdom

import type React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Tabs as RawTabs, tabPanelProps } from './Tabs';

// Preserve the existing partial and malformed runtime fixtures through this test-only adapter.
// Public consumer typing is checked separately in contracts.typecheck.tsx.
type DsProps = Record<string, unknown> & { children?: React.ReactNode };
const Tabs = RawTabs as unknown as React.ComponentType<DsProps>;

// Tabs declared role="tablist"/role="tab" but emitted no `aria-controls`, and NO consumer in the app
// rendered a role="tabpanel" — so assistive tech got a naked tablist with no link to the content
// each tab governs (WCAG 4.1.2 / ARIA APG tabs pattern). `idBase` + `tabPanelProps` wire both ends.

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

function render(node: React.ReactNode): void {
	act(() => root.render(node));
}

const TABS = [
	{ id: 'playback', label: 'Playback' },
	{ id: 'presets', label: 'Presets' },
];

function tabs(): HTMLElement[] {
	return Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
}

describe('Tabs ↔ tabpanel wiring', () => {
	it('points each tab at its panel, and the panel back at its tab', () => {
		render(
			<>
				<Tabs tabs={TABS} value="playback" onChange={() => {}} idBase="audio" />
				<div {...tabPanelProps('audio', 'playback')}>Playback body</div>
			</>,
		);

		const [playback] = tabs();
		const panelId = playback!.getAttribute('aria-controls');
		expect(panelId).toBe('audio-panel-playback');

		const panel = document.getElementById(panelId!);
		expect(panel).not.toBeNull();
		expect(panel!.getAttribute('role')).toBe('tabpanel');
		// The panel names itself from the tab, so the relationship resolves in both directions.
		expect(panel!.getAttribute('aria-labelledby')).toBe(playback!.id);
		expect(playback!.id).toBe('audio-tab-playback');
	});

	it('re-labels one shared panel element as the active tab changes', () => {
		// Consumers mount only the active body, so a single wrapper carries the panel identity.
		render(
			<>
				<Tabs tabs={TABS} value="presets" onChange={() => {}} idBase="audio" />
				<div {...tabPanelProps('audio', 'presets')}>Presets body</div>
			</>,
		);
		const presets = tabs()[1]!;
		expect(presets.getAttribute('aria-controls')).toBe('audio-panel-presets');
		expect(document.getElementById('audio-panel-presets')!.getAttribute('aria-labelledby')).toBe(
			presets.id,
		);
	});

	it('emits nothing without `idBase`, so an unwired consumer never dangles aria-controls', () => {
		// A tab pointing at an id that does not exist is worse for AT than no pointer at all.
		render(<Tabs tabs={TABS} value="playback" onChange={() => {}} />);
		for (const tab of tabs()) {
			expect(tab.hasAttribute('aria-controls')).toBe(false);
			expect(tab.id).toBe('');
		}
		expect(tabPanelProps(undefined, 'playback')).toEqual({});
	});

	it('sanitises ids so a tab id with spaces or punctuation still resolves', () => {
		render(
			<>
				<Tabs
					tabs={[{ id: 'dm only', label: 'DM only' }]}
					value="dm only"
					onChange={() => {}}
					idBase="scene view"
				/>
				<div {...tabPanelProps('scene view', 'dm only')}>Body</div>
			</>,
		);
		const tab = tabs()[0]!;
		const panelId = tab.getAttribute('aria-controls')!;
		expect(panelId).toBe('scene-view-panel-dm-only');
		// getElementById would fail on a raw id containing a space in a CSS selector context.
		expect(document.getElementById(panelId)).not.toBeNull();
	});

	it('keeps the roving tab stop and arrow-key selection it already had', () => {
		render(<Tabs tabs={TABS} value="playback" onChange={() => {}} idBase="audio" />);
		expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
	});
});

// UX third pass (ux-review item 8) — at 390px Story's and Characters' tab rows wrapped into two
// rows under one underline. A row that does not fit now scrolls sideways, and keeps every tab
// reachable: arrow keys still move through all of them, and the tab that takes focus (or is
// selected) is scrolled whole into view, clear of the fade that marks a hidden end.
describe('Tabs that do not fit scroll instead of wrapping', () => {
	function stubBox(el: HTMLElement, left: number, width: number) {
		el.getBoundingClientRect = () =>
			({
				left,
				right: left + width,
				width,
				top: 0,
				bottom: 40,
				height: 40,
				x: left,
				y: 0,
			}) as DOMRect;
	}

	it('lays the row out on one line that scrolls, each tab at its own width', () => {
		render(<Tabs tabs={TABS} value="playback" onChange={() => {}} idBase="audio" />);
		const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
		expect(list.style.flexWrap).toBe('nowrap');
		expect(list.style.overflowX).toBe('auto');
		// A scroll container may otherwise shrink to nothing in a height-bounded column (the scene
		// editor's phone inspector), leaving the panel below drawn over its tabs.
		expect(list.style.minHeight).toBe('max-content');
		for (const tab of tabs()) {
			expect(tab.style.flex).toBe('0 0 auto');
			expect(tab.style.whiteSpace).toBe('nowrap');
			// The focus ring is drawn inside the tab, where the scrolling row cannot clip it.
			expect(tab.style.outlineOffset).toContain('-1');
		}
	});

	it('scrolls a focused tab that sits past the end of the row into view, and back', () => {
		const many = ['One', 'Two', 'Three', 'Four', 'Five'].map((label) => ({
			id: label.toLowerCase(),
			label,
		}));
		render(<Tabs tabs={many} value="one" onChange={() => {}} idBase="story" />);
		const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
		Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 500 });
		Object.defineProperty(list, 'clientWidth', { configurable: true, value: 300 });
		// A browser clamps a left-to-right row's scroll to 0…(scrollWidth - clientWidth); jsdom does not.
		let scrolled = 0;
		Object.defineProperty(list, 'scrollLeft', {
			configurable: true,
			get: () => scrolled,
			set: (next: number) => {
				scrolled = Math.min(200, Math.max(0, next));
			},
		});
		stubBox(list, 0, 300);
		const [first, , , , last] = tabs();

		// The last tab ends at 480px of a 300px row: focusing it scrolls the row to its end.
		stubBox(last!, 380, 100);
		act(() => last!.focus());
		expect(list.scrollLeft).toBe(200);

		// Back to the first, now 200px off the start: it scrolls all the way back.
		stubBox(first!, -200, 80);
		act(() => first!.focus());
		expect(list.scrollLeft).toBe(0);
	});

	it('fades the end once its tabs outgrow a row that kept its own size (a font or label change)', () => {
		// A row whose own box never changes still overflows when its tabs widen, so the tabs are
		// observed too; observing the row alone left the fade off and hid that there was more.
		const observed = new Set<Element>();
		let notify: () => void = () => {};
		const original = globalThis.ResizeObserver;
		globalThis.ResizeObserver = class {
			constructor(callback: () => void) {
				notify = callback;
			}
			observe(el: Element) {
				observed.add(el);
			}
			unobserve() {}
			disconnect() {
				observed.clear();
			}
		} as unknown as typeof ResizeObserver;
		try {
			render(<Tabs tabs={TABS} value="playback" onChange={() => {}} idBase="audio" />);
			const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
			for (const tab of tabs()) expect(observed.has(tab)).toBe(true);
			expect(list.style.maskImage).toBe('');

			// The labels widen (the row stays 300px): only a tab's own resize reports it.
			Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 420 });
			Object.defineProperty(list, 'clientWidth', { configurable: true, value: 300 });
			act(() => notify());
			expect(list.style.maskImage).toContain('linear-gradient(to right');
		} finally {
			globalThis.ResizeObserver = original;
		}
	});

	it('leaves a row that fits alone', () => {
		render(<Tabs tabs={TABS} value="presets" onChange={() => {}} idBase="audio" />);
		const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
		const presets = tabs()[1]!;
		stubBox(presets, 400, 100);
		act(() => presets.focus());
		expect(list.scrollLeft).toBe(0);
		expect(list.style.maskImage).toBe('');
	});
});
