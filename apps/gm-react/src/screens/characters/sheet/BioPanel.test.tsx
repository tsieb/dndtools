// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CharacterView, SearchHit } from '@dndtools/core';
import { I18nProvider, LOCALE_STORAGE_KEY, loadCatalog } from '../../../i18n';
import { removePreference, writePreference } from '../../../platform/preferences';
import { BioPanel } from './BioPanel';

/**
 * The sheet's "Mentioned in" rows name each hit's kind. They were the English literals "Note" and
 * "Story entry" in every locale; they now read the command palette's kind words from the catalog,
 * and the row's text starts at the reading edge (`start`, not `left`) for a right-to-left locale.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view = { id: 'pc-1', name: 'Mira', data: {} } as unknown as CharacterView;
const hit = (type: SearchHit['type'], id: string, title: string) =>
	({ id, type, title }) as unknown as SearchHit;
const mentions = [hit('note', 'n1', 'Harbour rumours'), hit('object', 'o1', 'The Salt Guild')];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
	removePreference(LOCALE_STORAGE_KEY);
	host = document.createElement('div');
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	removePreference(LOCALE_STORAGE_KEY);
});

async function mount() {
	await act(async () => {
		root.render(
			<I18nProvider>
				<BioPanel view={view} mentions={mentions} onOpenMention={() => {}} />
			</I18nProvider>,
		);
	});
	return [...host.querySelectorAll('button')];
}

describe('BioPanel mention rows', () => {
	it('names each kind in English', async () => {
		const rows = await mount();
		expect(rows.map((row) => row.textContent)).toEqual([
			'Harbour rumoursNote',
			'The Salt GuildStory entry',
		]);
	});

	it('names each kind from the Spanish catalog, not in English', async () => {
		writePreference(LOCALE_STORAGE_KEY, 'es');
		await loadCatalog('es');
		const rows = await mount();
		expect(rows.map((row) => row.textContent)).toEqual([
			'Harbour rumoursNota',
			'The Salt GuildEntrada de la historia',
		]);
	});

	it('aligns the row to its reading start, so a right-to-left row reads from the right', async () => {
		const rows = await mount();
		for (const row of rows) expect(row.style.textAlign).toBe('start');
	});
});
