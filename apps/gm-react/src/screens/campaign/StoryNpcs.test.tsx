// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchCommand, type CoreCommand, type CoreStateSlice } from '@dndtools/core';
import { DM_ACTOR, PLAYER_ACTOR, buildInitialState, makeEnvironment } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';

/**
 * UX third pass — Story's NPCs tab offered "New NPC" only in its empty state. Once a campaign had
 * one NPC there was no way to add a second from Story (Quests and Factions each keep their own
 * "New …" above the cards). The populated tab now has the same "New NPC", which opens the
 * character builder on an NPC, and the empty state keeps its one button.
 */

vi.mock('../../app/useViewport', () => ({
	useViewport: () => 'phone',
	useListDetailSplit: () => false,
}));
const runtime = vi.hoisted(() => ({
	state: undefined as unknown,
	defaultActorId: '',
	activeActorId: '',
	readOnly: false,
	actors: [] as unknown[],
	newId: () => 'new-id',
	dispatch: async () => ({ status: 'accepted', events: [] }),
}));
vi.mock('../../runtime/RuntimeContext', () => ({ useRuntime: () => runtime }));

const { Campaign } = await import('../Campaign');

function campaign(withNpc: boolean): CoreStateSlice {
	const env = makeEnvironment();
	let state = buildInitialState(DM_ACTOR, PLAYER_ACTOR);
	const run = (command: CoreCommand) => {
		const result = dispatchCommand(state, env, command);
		if (result.status !== 'accepted')
			throw new Error(`${command.type}: ${result.rejection.message}`);
		state = result.nextState;
	};
	if (withNpc)
		run({
			type: 'character.quick-create',
			actorId: DM_ACTOR.id,
			payload: {
				kind: 'npc',
				name: 'Mother Ulla',
				visibility: 'dm-only',
				combat: { hp: 9, maxHp: 9, ac: 11 },
			},
		});
	return state as CoreStateSlice;
}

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
	runtime.defaultActorId = DM_ACTOR.id;
	runtime.activeActorId = DM_ACTOR.id;
	landed = null;
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

async function openNpcsTab(withNpc: boolean) {
	runtime.state = campaign(withNpc);
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter initialEntries={['/campaign']}>
					<Routes>
						<Route path="/campaign" element={<Campaign />} />
						<Route path="/characters" element={<Landing />} />
					</Routes>
				</MemoryRouter>
			</I18nProvider>,
		);
	});
	const tab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(
		(el) => el.textContent === 'NPCs',
	)!;
	await act(async () => tab.click());
}

const newNpcButtons = () =>
	[...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'New NPC');

describe('Story’s NPCs tab', () => {
	it('keeps "New NPC" once the campaign has an NPC, and it opens the builder on an NPC', async () => {
		await openNpcsTab(true);
		expect(host.textContent).toContain('Mother Ulla');
		expect(newNpcButtons()).toHaveLength(1);
		await act(async () => newNpcButtons()[0]!.click());
		expect(landed).toEqual({ pathname: '/characters', state: { create: true, kind: 'npc' } });
	});

	it('shows one "New NPC" in the empty state, never two', async () => {
		await openNpcsTab(false);
		expect(newNpcButtons()).toHaveLength(1);
	});
});
