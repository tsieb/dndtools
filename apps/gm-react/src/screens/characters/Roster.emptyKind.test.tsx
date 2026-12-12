// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchCommand, type CoreCommand, type CoreStateSlice } from '@dndtools/core';
import { DM_ACTOR, PLAYER_ACTOR, buildInitialState, makeEnvironment } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';

/**
 * UX third pass — a new GM who opened the Bestiary (or NPCs, or Party) tab before adding one was told
 * "No one matches this filter" and offered "Clear filters", as if they had done something wrong. An
 * empty roster tab now says what is missing and gives the GM the step that fills it: the builder,
 * opened on that kind. A real filter miss (an owner or a tag) keeps the filter wording.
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
// The builder is its own suite's subject; here it only has to say which kind it opened on.
vi.mock('../../app/charBuilder', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../app/charBuilder')>()),
	CharBuilder: ({ initialKind }: { initialKind?: string }) => (
		<div data-testid="char-builder" data-kind={initialKind ?? ''} />
	),
}));

const { Characters } = await import('./index');

function rosterWithOneNpc(): CoreStateSlice {
	const env = makeEnvironment();
	let state = buildInitialState(DM_ACTOR, PLAYER_ACTOR);
	const run = (command: CoreCommand) => {
		const result = dispatchCommand(state, env, command);
		if (result.status !== 'accepted')
			throw new Error(`${command.type}: ${result.rejection.message}`);
		state = result.nextState;
	};
	run({
		type: 'character.quick-create',
		actorId: DM_ACTOR.id,
		payload: {
			kind: 'npc',
			name: 'Mother Ulla',
			visibility: 'player-visible',
			combat: { hp: 9, maxHp: 9, ac: 11 },
		},
	});
	return state as CoreStateSlice;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	host = document.createElement('div');
	document.body.append(host);
	root = createRoot(host);
	runtime.state = rosterWithOneNpc();
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

async function openTab(actorId: string, label: string) {
	runtime.defaultActorId = actorId;
	runtime.activeActorId = actorId;
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter initialEntries={['/characters']}>
					<Routes>
						<Route path="/characters/:id?" element={<Characters />} />
					</Routes>
				</MemoryRouter>
			</I18nProvider>,
		);
	});
	const tab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(
		(el) => el.textContent === label,
	)!;
	await act(async () => tab.click());
}

const buttonNamed = (name: string) =>
	[...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

describe('an empty roster tab', () => {
	it('says the bestiary is empty and opens the builder on a monster', async () => {
		await openTab(DM_ACTOR.id, 'Bestiary');
		expect(host.textContent).toContain('Nothing in the bestiary yet');
		expect(host.textContent).not.toContain('No one matches this filter');
		await act(async () => buttonNamed('New monster')!.click());
		expect(host.querySelector('[data-testid="char-builder"]')?.getAttribute('data-kind')).toBe(
			'monster',
		);
	});

	it('offers a new player character on an empty Party tab', async () => {
		await openTab(DM_ACTOR.id, 'Party');
		expect(host.textContent).toContain('No one in the party yet');
		await act(async () => buttonNamed('New player character')!.click());
		expect(host.querySelector('[data-testid="char-builder"]')?.getAttribute('data-kind')).toBe(
			'pc',
		);
	});

	it('gives a player the words without a button they cannot use', async () => {
		await openTab(PLAYER_ACTOR.id, 'Bestiary');
		expect(host.textContent).toContain('Nothing in the bestiary yet');
		expect(host.textContent).toContain('Switch to All to see everyone on the roster.');
		expect(buttonNamed('New monster')).toBeUndefined();
	});

	it('still shows the roster on a tab that has someone', async () => {
		await openTab(DM_ACTOR.id, 'NPCs');
		expect(host.textContent).toContain('Mother Ulla');
		expect(host.textContent).not.toContain('No NPCs yet');
	});
});
