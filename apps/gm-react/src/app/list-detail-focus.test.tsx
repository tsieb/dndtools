// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * FRICTIONLESS M5 (ux-review item 10) — at split-pane widths (834 and 1024 wide) a new note opened in
 * the detail pane with focus on the pane's <section>, not in the note's body, so capturing a note
 * cost an extra tap. The note editor autofocuses its body; `ListDetail` then pulled focus back to
 * the pane. It now leaves focus where the detail put it, still scrolls an ordinary detail into view
 * with focus on the pane, and still hands focus back to the opener on close.
 */

vi.mock('./useViewport', async (importOriginal) => ({
	...(await importOriginal<typeof import('./useViewport')>()),
	useListDetailSplit: () => true,
	useViewport: () => 'rail',
}));

const { ListDetail } = await import('./screen-kit');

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

const list = (
	<div>
		<input aria-label="New note title" />
	</div>
);

function show(detail: ReactNode, detailKey: string | null) {
	act(() =>
		root.render(
			<ListDetail
				list={list}
				detail={detail}
				detailKey={detailKey}
				detailLabel="Harbour rumours"
			/>,
		),
	);
}

const composer = () => host.querySelector<HTMLInputElement>('input[aria-label="New note title"]')!;
const pane = () => host.querySelector<HTMLElement>('section[data-pane="detail"]')!;

describe('ListDetail focus when a detail opens beside the list', () => {
	it('leaves focus in the field the new detail focused itself (a new note’s body)', () => {
		show(null, null);
		composer().focus();
		show(<textarea aria-label="Note body" autoFocus />, 'note-1');
		expect(document.activeElement).toBe(host.querySelector('textarea'));
	});

	it('still moves focus to the pane for a detail that focuses nothing', () => {
		show(null, null);
		composer().focus();
		show(<p>Harbour rumours</p>, 'note-2');
		expect(document.activeElement).toBe(pane());
	});

	it('still moves focus to the pane when a control already focused inside it switches the detail', () => {
		// A control in the pane that survives the switch (a Next button, a backlink the new detail
		// also shows) was focused BEFORE the switch: the detail did not put focus there, so the pane
		// takes it, scrolled to the top, instead of leaving the reader halfway down the new detail.
		const detail = (
			<>
				<button type="button">Next note</button>
				<p>Body</p>
			</>
		);
		show(null, null);
		composer().focus();
		show(detail, 'note-1');
		const next = host.querySelector<HTMLButtonElement>('section button')!;
		next.focus();
		show(detail, 'note-2');
		expect(document.activeElement).toBe(pane());
		// And the opener is still the list's composer, not the in-pane button.
		show(null, null);
		expect(document.activeElement).toBe(composer());
	});

	it('still returns focus to the opener when the detail closes', () => {
		show(null, null);
		composer().focus();
		show(<textarea aria-label="Note body" autoFocus />, 'note-1');
		// Closing unmounts the focused body, so focus would otherwise fall to <body>.
		show(null, null);
		expect(document.activeElement).toBe(composer());
	});
});
