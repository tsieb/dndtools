// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DM_ACTOR, PLAYER_ACTOR, buildInitialState } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';

const runtime = {
	state: buildInitialState(DM_ACTOR, PLAYER_ACTOR),
	defaultActorId: DM_ACTOR.id,
	activeActorId: DM_ACTOR.id,
	readOnly: false,
	dispatch: vi.fn(),
	newId: () => 'id',
};

vi.mock('../../runtime/RuntimeContext', () => ({ useRuntime: () => runtime }));

const { Player } = await import('./index');

let root: Root;
let host: HTMLDivElement;
let landed: { pathname: string; state: unknown } | null = null;

function Landing() {
	const location = useLocation();
	landed = { pathname: location.pathname, state: location.state };
	return null;
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	host = document.createElement('div');
	document.body.append(host);
	root = createRoot(host);
	landed = null;
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

async function mount(actorId: string) {
	runtime.defaultActorId = actorId;
	runtime.activeActorId = actorId;
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter initialEntries={['/player']}>
					<Routes>
						<Route path="/player" element={<Player />} />
						<Route path="/characters" element={<Landing />} />
					</Routes>
				</MemoryRouter>
			</I18nProvider>,
		);
	});
}

describe('the player view with no character', () => {
	it('gives the GM the step that fills it', async () => {
		await mount(DM_ACTOR.id);
		const create = [...host.querySelectorAll('button')].find(
			(button) => button.textContent === 'New player character',
		);
		expect(create).toBeDefined();
		await act(async () => create!.click());
		expect(landed).toEqual({ pathname: '/characters', state: { create: true, kind: 'pc' } });
	});

	it('tells a player who gives them a character, with nothing to press', async () => {
		await mount(PLAYER_ACTOR.id);
		expect(host.textContent).toContain('hasn’t given you a character yet');
		expect(host.querySelector('button')).toBeNull();
	});
});
