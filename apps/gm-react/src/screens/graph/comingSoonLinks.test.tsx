// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createDemoMapState,
	dispatchCommand,
	type Actor,
	type CommandResult,
	type CoreCommand,
	type CoreStateSlice,
} from '@dndtools/core';
import { buildInitialState, makeEnvironment } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';
import { seedDemoContent } from '../../runtime/demo-seed';

/**
 * A release build shows Maps behind a "Coming soon" page (releaseScope.ts). The surfaces that
 * still led there from the released areas leave that destination out instead: the Notes search
 * lists no map markers and offers no Places chip, the Graph inspector says Maps are coming soon in
 * place of "Open in Maps", the palette's Go to offers no coming-soon section, and the live
 * session's stage panel no longer tells the GM to "create one in Maps". The dev server, like every
 * other suite, keeps the full app; `VITE_COMING_SOON=1` switches the release behaviour on here.
 */

const DM: Actor = { id: 'dm-1', role: 'dm', displayName: 'Dungeon Master' };
const PLAYER: Actor = { id: 'actor-player', role: 'player', displayName: 'Demo Player' };

const runtime = {
	state: buildInitialState(DM) as CoreStateSlice,
	defaultActorId: DM.id,
	activeActorId: DM.id,
	loaded: true,
	readOnly: false,
	env: makeEnvironment(),
	async dispatch(command: CoreCommand): Promise<CommandResult> {
		const result = dispatchCommand(runtime.state, runtime.env, command);
		if (result.status === 'accepted') runtime.state = result.nextState;
		return result;
	},
};

vi.mock('../../runtime/RuntimeContext', () => ({
	useRuntime: () => runtime,
	DEFAULT_DM_ACTOR_ID: 'dm-1',
	isPlaceholderActorName: () => false,
}));
vi.mock('../../app/useViewport', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../app/useViewport')>()),
	useViewport: () => 'desktop',
}));

const { Graph } = await import('../Graph');
const { FiltersPanel } = await import('../knowledge/Filters');
const { CommandPalette } = await import('../../app/CommandPalette');
const { StagePanel } = await import('../session/ActiveMap');

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const PLACE = 'Harbor Town';
const MAP = 'Western Reaches';

let root: Root;
let container: HTMLDivElement;

const textOf = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function mount(node: React.ReactNode) {
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter>{node}</MemoryRouter>
			</I18nProvider>,
		);
	});
}

async function typeInto(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
	await act(async () => {
		setter.call(input, value);
		input.dispatchEvent(new Event('input', { bubbles: true }));
	});
}

async function paletteOptions(query: string): Promise<string[]> {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		await mount(<CommandPalette open onClose={() => {}} />);
		const input = document.querySelector('[role="combobox"]') as HTMLInputElement;
		await typeInto(input, query);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(400);
		});
		return [...document.querySelectorAll('[role="option"]')].map(textOf);
	} finally {
		vi.useRealTimers();
	}
}

/** Select a Graph node by its result row and return the inspector's open control, if any. */
async function inspect(title: string) {
	await mount(<Graph />);
	const results = container.querySelector('.graph-results')!;
	const row = [...results.querySelectorAll('button')].find((b) => textOf(b).includes(title));
	expect(row, `${title} is a Graph result`).toBeDefined();
	await act(async () => row!.click());
	return {
		open: [...container.querySelectorAll('button')].find((b) => textOf(b) === 'Open in Maps'),
		soon: container.querySelector('[data-testid="graph-maps-coming-soon"]'),
	};
}

beforeEach(async () => {
	const base = buildInitialState(DM, PLAYER);
	runtime.state = { ...base, maps: createDemoMapState() };
	await seedDemoContent(runtime as never, { showcase: false });
	container = document.createElement('div');
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	document.body.innerHTML = '';
	vi.unstubAllEnvs();
});

describe('Notes search and map markers', () => {
	it('lists a place hit and the Places chip on the dev server', async () => {
		await mount(<FiltersPanel initialQuery={PLACE} />);
		expect(container.querySelector('[data-testid="filters-type-place"]')).not.toBeNull();
		expect(container.querySelector('[data-testid="filters-hit-poi-harbor-town"]')).not.toBeNull();
	});

	it('lists neither in a release build, where a place only opens in coming-soon Maps', async () => {
		vi.stubEnv('VITE_COMING_SOON', '1');
		await mount(<FiltersPanel initialQuery={PLACE} />);
		expect(container.querySelector('[data-testid="filters-type-place"]')).toBeNull();
		expect(container.querySelector('[data-testid="filters-hit-poi-harbor-town"]')).toBeNull();
		// Every hit still listed opens somewhere real.
		expect(textOf(container.querySelector('[data-testid="filters-results"]'))).not.toContain(PLACE);
	});
});

describe('the Graph inspector on a map node', () => {
	it('offers Open in Maps on the dev server', async () => {
		const { open, soon } = await inspect(MAP);
		expect(open).toBeDefined();
		expect(soon).toBeNull();
	});

	it('says Maps are coming soon in a release build, with no button into them', async () => {
		vi.stubEnv('VITE_COMING_SOON', '1');
		const { open, soon } = await inspect(MAP);
		expect(open).toBeUndefined();
		expect(textOf(soon)).toBe('Maps are coming soon, so this can’t be opened yet.');
	});
});

describe('the palette Go to rows', () => {
	it('include Maps on the dev server', async () => {
		const options = await paletteOptions('Maps');
		expect(options.some((o) => o.startsWith('Maps'))).toBe(true);
	});

	it('leave out coming-soon sections in a release build', async () => {
		vi.stubEnv('VITE_COMING_SOON', '1');
		expect((await paletteOptions('Maps')).some((o) => o.startsWith('Maps'))).toBe(false);
		expect((await paletteOptions('Community')).some((o) => o.startsWith('Community'))).toBe(false);
		// A released section is still a destination.
		expect((await paletteOptions('Characters')).some((o) => o.startsWith('Characters'))).toBe(true);
	});
});

describe('the live session stage panel with no maps', () => {
	const stage = () => (
		<StagePanel
			maps={[]}
			activeMapId={null}
			isDm
			isLive={false}
			previewing={false}
			onSelect={() => {}}
			onProject={() => {}}
		/>
	);

	it('points to Maps on the dev server', async () => {
		await mount(stage());
		expect(textOf(container)).toContain('No maps yet — create one in Maps.');
	});

	it('does not send the GM to Maps in a release build', async () => {
		vi.stubEnv('VITE_COMING_SOON', '1');
		await mount(stage());
		expect(textOf(container)).toContain('No maps yet. The map builder is coming soon.');
		expect(textOf(container)).not.toContain('create one in Maps');
	});
});
