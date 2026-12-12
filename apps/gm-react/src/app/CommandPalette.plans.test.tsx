// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	dispatchCommand,
	type Actor,
	type CommandResult,
	type CoreCommand,
	type CoreStateSlice,
} from '@dndtools/core';
import { buildInitialState, makeEnvironment } from '@dndtools/core/testing';
import { I18nProvider } from '../i18n';

/**
 * Google Play payments policy: the Android build is consumption-only and shows no plan offers, so the
 * jump-anywhere palette must not list Plans & cloud there (the route itself redirects to the
 * read-only plan status). Web and desktop keep it as a destination.
 */

const mocks = vi.hoisted(() => ({ runtimeKind: 'web' as string }));

const DM: Actor = { id: 'dm-1', role: 'dm', displayName: 'Dungeon Master' };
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

vi.mock('../runtime/RuntimeContext', () => ({
	useRuntime: () => runtime,
	DEFAULT_DM_ACTOR_ID: 'dm-1',
	isPlaceholderActorName: () => false,
}));
vi.mock('./useViewport', async (importOriginal) => ({
	...(await importOriginal<typeof import('./useViewport')>()),
	useViewport: () => 'desktop',
}));
vi.mock('../platform/capabilities', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../platform/capabilities')>();
	const platformCapabilities = {
		...actual.platformCapabilities,
		get runtimeKind() {
			return mocks.runtimeKind as typeof actual.platformCapabilities.runtimeKind;
		},
	};
	return { ...actual, platformCapabilities };
});

const { CommandPalette } = await import('./CommandPalette');

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

let root: Root;
let container: HTMLDivElement;

const textOf = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function typeInto(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
	await act(async () => {
		setter.call(input, value);
		input.dispatchEvent(new Event('input', { bubbles: true }));
	});
}

async function optionsFor(query: string): Promise<string[]> {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		await act(async () => {
			root.render(
				<I18nProvider>
					<MemoryRouter>
						<CommandPalette open onClose={() => {}} />
					</MemoryRouter>
				</I18nProvider>,
			);
		});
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

beforeEach(() => {
	runtime.state = buildInitialState(DM) as CoreStateSlice;
	container = document.createElement('div');
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	document.body.innerHTML = '';
	mocks.runtimeKind = 'web';
});

describe('Plans & cloud in the command palette', () => {
	it('is a destination on the web build', async () => {
		const options = await optionsFor('Plans');
		expect(options.some((o) => o.startsWith('Plans & cloud'))).toBe(true);
	});

	it('is not offered on the Android (Google Play) build', async () => {
		mocks.runtimeKind = 'android';
		const options = await optionsFor('Plans');
		expect(options.some((o) => o.startsWith('Plans & cloud'))).toBe(false);
	});
});
