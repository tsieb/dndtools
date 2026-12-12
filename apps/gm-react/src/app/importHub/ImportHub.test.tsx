// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DM_ACTOR, PLAYER_ACTOR, buildInitialState } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';

vi.mock('../../runtime/RuntimeContext', () => ({
	useRuntime: () => ({
		state: buildInitialState(DM_ACTOR, PLAYER_ACTOR),
		defaultActorId: DM_ACTOR.id,
		readOnly: false,
	}),
}));

const { ImportHub } = await import('./ImportHub');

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
	vi.unstubAllEnvs();
});

async function importers(): Promise<string[]> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter>
					<ImportHub defaultOpen />
				</MemoryRouter>
			</I18nProvider>,
		);
	});
	return [...document.querySelectorAll('[data-importer]')].map(
		(row) => row.getAttribute('data-importer') ?? '',
	);
}

describe('the import hub', () => {
	it('lists every importer on the dev server', async () => {
		expect(await importers()).toEqual(expect.arrayContaining(['maps', 'module', 'scene', 'notes']));
	});

	it('leaves out the importers that open a coming-soon area in a release build', async () => {
		vi.stubEnv('VITE_COMING_SOON', '1');
		const shown = await importers();
		expect(shown).not.toContain('maps');
		expect(shown).not.toContain('module');
		expect(shown).not.toContain('scene');
		expect(shown).toEqual(expect.arrayContaining(['notes', 'characters', 'backup']));
	});
});
