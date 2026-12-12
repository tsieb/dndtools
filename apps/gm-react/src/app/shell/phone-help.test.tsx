// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../i18n';
import { removePreference } from '../../platform/preferences';

/**
 * UX third pass (ux-review item 6) — the phone gave ~45px of every screen to an always-on Help row
 * above the tab bar. Help now sits in the top bar on the phone too: still one trigger, still worded
 * "Help" (RC-UX-6.6), still in the same place on every screen (WCAG 3.2.6) — and the row is gone.
 *
 * The table controls, the account and the preview switcher are stubbed: this pins where Help is, not
 * what the other controls do (`TableControls.test.tsx` and `table-controls.spec.ts` cover those).
 */

vi.mock('../../runtime/RuntimeContext', () => ({
	useRuntime: () => ({ preview: null, state: {}, defaultActorId: 'dm' }),
}));
vi.mock('../ViewAsControl', () => ({
	ViewAsControl: () => null,
	takePreviewReturnFocus: () => false,
}));
vi.mock('../ProjectionControl', () => ({ ProjectionControl: () => null }));
vi.mock('../../net/SessionPanel', () => ({
	HostSessionButton: () => null,
	AccountButton: () => null,
}));
vi.mock('./session-posture', () => ({ useSessionPosture: () => ({ live: false, elapsed: null }) }));
vi.mock('../../screens/screen/useScreens', () => ({ useScreenRouteName: () => null }));
vi.mock('./MoreSheet', () => ({ MoreSheet: () => null }));
vi.mock('./ScreensSheet', () => ({ ScreensSheet: () => null }));

const { TopBar } = await import('./TopBar');
const { Footer } = await import('./Footer');

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	removePreference(LOCALE_STORAGE_KEY);
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	document.body.innerHTML = '';
});

async function mountPhoneShell() {
	await act(async () => {
		root.render(
			<MemoryRouter initialEntries={['/characters']}>
				<I18nProvider>
					<TopBar onOpenPalette={() => {}} viewport="phone" compactToolbar />
					<Footer />
				</I18nProvider>
			</MemoryRouter>,
		);
	});
}

const helpButtons = () =>
	[...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Help');

describe('phone Help lives in the top bar', () => {
	it('renders exactly one Help trigger, inside the header, worded "Help"', async () => {
		await mountPhoneShell();
		const help = helpButtons();
		expect(help).toHaveLength(1);
		expect(help[0]!.closest('header')).not.toBeNull();
		expect(help[0]!.getAttribute('aria-haspopup')).toBe('dialog');
	});

	it('spends nothing between the page and the tab bar: the tab bar is the footer’s first chrome', async () => {
		await mountPhoneShell();
		const nav = container.querySelector('nav')!;
		expect(nav).not.toBeNull();
		// No session is live, so the only thing the footer renders before the tab bar is nothing:
		// the old Help row sat exactly here.
		expect(nav.previousElementSibling?.tagName).toBe('HEADER');
		expect(nav.querySelectorAll('button')).not.toHaveLength(0);
		expect([...nav.querySelectorAll('button')].some((b) => b.textContent === 'Help')).toBe(false);
	});
});
