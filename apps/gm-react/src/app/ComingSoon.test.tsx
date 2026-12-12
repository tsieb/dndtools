// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../i18n';
import { ComingSoon } from './ComingSoon';
import type { ComingSoonArea } from './releaseScope';

let root: Root;
let container: HTMLDivElement;

async function mount(area: ComingSoonArea, standalone = false) {
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter>
					<ComingSoon area={area} standalone={standalone} />
				</MemoryRouter>
			</I18nProvider>,
		);
	});
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe('ComingSoon', () => {
	it('names the map builder as coming soon inside the shell', async () => {
		await mount('atlas');
		expect(container.querySelector('[data-coming-soon="atlas"]')).not.toBeNull();
		expect(container.textContent).toContain('The map builder is coming soon');
		expect(container.textContent).toContain('Coming soon');
		// Inside the shell the page heading comes from the shell, so no <h1> and no way-back button.
		expect(container.querySelector('h1')).toBeNull();
		expect(container.querySelector('button')).toBeNull();
	});

	it('titles a chrome-less route itself and offers the way back', async () => {
		await mount('publicWiki', true);
		expect(container.querySelector('h1')?.textContent).toBe('Public wikis are coming soon');
		expect(container.querySelector('button')?.textContent).toContain('Back to Lamplight');
	});

	it('covers community', async () => {
		await mount('community');
		expect(container.textContent).toContain('Community is coming soon');
	});
});
