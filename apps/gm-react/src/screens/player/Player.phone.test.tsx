// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchCommand, type CoreCommand, type CoreStateSlice } from '@dndtools/core';
import { DM_ACTOR, PLAYER_ACTOR, buildInitialState, makeEnvironment } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';

/**
 * UX third pass (ux-review item 9) — on a phone the Player view's vitals bar ran edge to edge with
 * 24px side padding, out of line with the page gutters under it, and its rest buttons and
 * Inspiration wrapped in wherever they fit beside the name. On a phone the bar now sits in the
 * page's own gutter (`--page-gutter-phone`, the same token `Page` uses) with the page's padding, and
 * rests and Inspiration share a row of their own. Desktop keeps its bar as it was.
 */

const viewport = vi.hoisted(() => ({ current: 'phone' as 'phone' | 'desktop' }));
vi.mock('../../app/useViewport', () => ({
	useViewport: () => viewport.current,
	useListDetailSplit: () => false,
}));
const runtime = vi.hoisted(() => ({
	state: undefined as unknown,
	defaultActorId: '',
	activeActorId: '',
	readOnly: false,
	actors: [] as unknown[],
	newId: () => 'new-id',
	dispatch: async () => ({ status: 'accepted' }),
}));
vi.mock('../../runtime/RuntimeContext', () => ({ useRuntime: () => runtime }));

const { Player } = await import('./index');

function campaignWithAPc(): CoreStateSlice {
	const env = makeEnvironment();
	let state = buildInitialState(DM_ACTOR, PLAYER_ACTOR);
	const run = (command: CoreCommand) => {
		const result = dispatchCommand(state, env, command);
		if (result.status !== 'accepted')
			throw new Error(`${command.type}: ${result.rejection.message}`);
		state = result.nextState;
	};
	run({
		type: 'character.create-draft',
		actorId: DM_ACTOR.id,
		payload: { ownerActorId: PLAYER_ACTOR.id, name: 'Ysolde', visibility: 'player-visible' },
	});
	const draftId = Object.keys(state.characters.drafts)[0]!;
	const step = (stepId: string, values: Record<string, unknown>) =>
		run({
			type: 'character.update-draft-step',
			actorId: PLAYER_ACTOR.id,
			payload: { draftId, stepId, values },
		});
	step('identity', { name: 'Ysolde', background: 'sage' });
	step('abilities', { str: 10, dex: 14, con: 12, int: 15, wis: 11, cha: 10 });
	step('class', { class: 'wizard' });
	run({ type: 'character.finalize-draft', actorId: PLAYER_ACTOR.id, payload: { draftId } });
	return state as CoreStateSlice;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	host = document.createElement('div');
	document.body.append(host);
	root = createRoot(host);
	runtime.state = campaignWithAPc();
	runtime.defaultActorId = DM_ACTOR.id;
	runtime.activeActorId = DM_ACTOR.id;
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

async function mount() {
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter initialEntries={['/player']}>
					<Player />
				</MemoryRouter>
			</I18nProvider>,
		);
	});
}

const bar = () => host.querySelector<HTMLElement>('[data-testid="player-vitals-bar"]')!;
const button = (name: string) =>
	[...bar().querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

describe('the Player view’s vitals bar on a phone', () => {
	it('sits in the page gutter with the page’s padding', async () => {
		viewport.current = 'phone';
		await mount();
		expect(bar()).not.toBeNull();
		expect(bar().style.margin).toBe('var(--space-4) var(--page-gutter-phone) 0');
		expect(bar().style.padding).toBe('var(--space-3)');
	});

	it('gives the rests and Inspiration a row of their own under the name', async () => {
		viewport.current = 'phone';
		await mount();
		const row = bar().querySelector<HTMLElement>('[data-testid="player-vitals-actions"]')!;
		expect(row).not.toBeNull();
		expect(row.style.flexBasis).toBe('100%');
		for (const name of ['Short rest', 'Long rest', 'No inspiration']) {
			expect(button(name), name).toBeDefined();
			expect(row.contains(button(name)!), name).toBe(true);
		}
	});

	it('leaves the desktop bar as it was', async () => {
		viewport.current = 'desktop';
		await mount();
		expect(bar().style.margin).toBe('var(--space-5) auto');
		expect(bar().style.padding).toBe('var(--space-3) var(--space-6)');
		expect(bar().querySelector('[data-testid="player-vitals-actions"]')).toBeNull();
		expect(button('No inspiration')).toBeDefined();
	});
});
