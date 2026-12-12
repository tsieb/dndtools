// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DM_ACTOR, PLAYER_ACTOR, buildInitialState } from '@dndtools/core/testing';
import { I18nProvider } from '../../i18n';
import { TIER_ATTR, TIER_KEY, setDocAttr } from './shared';
import { removePreference } from '../../platform/preferences';

/**
 * Google Play payments policy: the Android build sells nothing, so it offers no no-charge plan
 * preview either. Where the web build invites the GM to "try the Lantern or Beacon preview",
 * Android states the plan's limit and stops: Settings › Players with no Co-GM seats, and
 * Settings › Sync when cloud backup is not in the plan. (Settings › Subscription's failed-renewal
 * line and the invite dialog are covered next to their own harnesses.)
 */

const mocks = vi.hoisted(() => ({ runtimeKind: 'web' as string }));

vi.mock('../../platform/capabilities', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../platform/capabilities')>();
	const platformCapabilities = {
		...actual.platformCapabilities,
		get runtimeKind() {
			return mocks.runtimeKind as typeof actual.platformCapabilities.runtimeKind;
		},
	};
	return { ...actual, platformCapabilities };
});
vi.mock('../../cloud/config', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../cloud/config')>()),
	isAccountApiConfigured: true,
}));
vi.mock('../../cloud/AuthContext', () => ({
	useAuth: () => ({ status: 'signed-in', openAuthModal: vi.fn(), signOut: vi.fn() }),
}));
vi.mock('../../cloud/appApi', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../cloud/appApi')>()),
	listInvites: vi.fn(async () => []),
}));
vi.mock('../../cloud/cloudSync', () => ({
	documentCloudVaultId: () => null,
	forgetCloudSyncAccount: vi.fn(),
}));
vi.mock('../../cloud/CloudSyncContext', () => ({
	useCloudSync: () => ({
		available: true,
		enabled: false,
		// The free plan: cloud backup is not included, which is when the plan prompt shows.
		includedInPlan: false,
		gate: { canEnableOnThisDevice: true, custodyAvailable: true },
		engineStatus: { busy: false, lastError: null, lastSyncedAt: null, merge: null },
		accountId: 'acct-1',
		syncNow: vi.fn(),
		restore: vi.fn(),
		enable: vi.fn(),
		disable: vi.fn(),
		refresh: vi.fn(),
	}),
}));
vi.mock('../../cloud/entitlements', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../cloud/entitlements')>();
	return {
		...actual,
		useEntitlements: () => ({
			plan: 'hearth',
			loading: false,
			// The case that used to prompt: the account may change plans (the no-charge preview).
			canChangePlan: true,
			serverBacked: true,
			simulated: true,
			billing: null,
			features: [],
			setPlan: vi.fn(),
		}),
	};
});
vi.mock('../../runtime/RuntimeContext', async () => {
	const state = buildInitialState(DM_ACTOR, PLAYER_ACTOR);
	return {
		useRuntime: () => ({
			defaultActorId: DM_ACTOR.id,
			activeActorId: DM_ACTOR.id,
			vaultId: 'primary',
			readOnly: false,
			dispatch: vi.fn(async () => ({ status: 'accepted' })),
			reloadFromStorage: vi.fn(),
			runExclusiveMaintenance: vi.fn(),
			state,
		}),
		DEFAULT_DM_ACTOR_ID: DM_ACTOR.id,
		isPlaceholderActorName: () => false,
	};
});

const { SettingsSync } = await import('./Sync');
const { SettingsPlayers } = await import('./Players');

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

async function mount(node: React.ReactNode) {
	await act(async () => {
		root.render(
			<MemoryRouter>
				<I18nProvider>{node}</I18nProvider>
			</MemoryRouter>,
		);
	});
	for (let i = 0; i < 4; i++) await act(async () => {});
	return (container.textContent ?? '').replace(/\s+/g, ' ');
}

beforeEach(() => {
	// Every Settings section disclosed.
	setDocAttr(TIER_ATTR, TIER_KEY, 'advanced');
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	document.documentElement.removeAttribute(TIER_ATTR);
	removePreference(TIER_KEY);
	mocks.runtimeKind = 'web';
});

describe('Settings › Players with no Co-GM seats', () => {
	it('offers the no-charge preview on the web', async () => {
		const text = await mount(<SettingsPlayers />);
		expect(text).toContain('Your plan has no Co-DM seats.');
		expect(text).toContain('try the Lantern or Beacon preview at no charge');
	});

	it('on Android states the plan alone', async () => {
		mocks.runtimeKind = 'android';
		const text = await mount(<SettingsPlayers />);
		expect(text).toContain('Your plan has no Co-DM seats.');
		expect(text).not.toContain('preview');
		expect(text).not.toContain('no charge');
	});
});

describe('Settings › Sync when cloud backup is not in the plan', () => {
	it('names the preview plans on the web', async () => {
		const text = await mount(<SettingsSync />);
		expect(text).toContain('You can change preview plans at no charge.');
	});

	it('on Android states the plan alone', async () => {
		mocks.runtimeKind = 'android';
		const text = await mount(<SettingsSync />);
		expect(text).toContain('Not included in your current plan.');
		expect(text).not.toContain('preview plans');
		expect(text).not.toContain('no charge');
	});
});
