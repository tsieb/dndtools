// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DM_ACTOR, buildInitialState } from '@dndtools/core/testing';
import { I18nProvider } from '../i18n';
import { PREFERENCE_KEYS, removePreference, writePreference } from '../platform/preferences';

/**
 * The first onboarding screen's storage text. It used to open with an instruction ("Use
 * Cloud-Enhanced storage by default."), then say the server can read secrets, then that the vault
 * stays encrypted, which read as a contradiction. It now says, in order: where the campaign is
 * saved, which mode a new campaign uses, what that mode consents to, and what is true in this
 * edition. The three phrases the honest-limit contract requires (RC-CLD-2.2: the consent covers
 * secrets, the features are not in this edition, the data is end-to-end encrypted) stay in the one
 * paragraph, as `cloud-enhanced-honest-limit.spec.ts` checks in a browser.
 */

vi.mock('../runtime/RuntimeContext', () => ({
	useRuntime: () => ({
		state: buildInitialState(DM_ACTOR),
		defaultActorId: DM_ACTOR.id,
		vaultId: 'legacy',
		readOnly: false,
		dispatch: async () => ({ status: 'accepted' }),
	}),
}));

const { Onboarding } = await import('./Onboarding');

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;

/** The device-local wizard state this file touches, cleared around each test. */
function resetWizard() {
	for (const key of [
		PREFERENCE_KEYS.onboardingCampaign,
		PREFERENCE_KEYS.onboarded,
		PREFERENCE_KEYS.tier,
	] as const)
		removePreference(key);
}

beforeEach(() => {
	resetWizard();
	// A brand-new campaign at the default tier: the case that shows the storage paragraph.
	writePreference(PREFERENCE_KEYS.onboardingCampaign, 'pending');
	host = document.createElement('div');
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	resetWizard();
});

const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

async function storageParagraph(): Promise<string> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<MemoryRouter>
					<Onboarding />
				</MemoryRouter>
			</I18nProvider>,
		);
	});
	const paragraphs = [...host.querySelectorAll('[data-onboarding-content] p')].map((p) =>
		squash(p.textContent),
	);
	const storage = paragraphs.find((text) => text.includes('Cloud-Enhanced'));
	if (!storage) throw new Error('the first step shows no storage paragraph');
	return storage;
}

describe('the first onboarding step’s storage text', () => {
	it('says where the campaign lives, what Cloud-Enhanced consents to and what is true today', async () => {
		expect(await storageParagraph()).toBe(
			'Your campaign is saved on this device. By default it uses Cloud-Enhanced. ' +
				'Cloud-Enhanced means you agree that our server may read your campaign, including ' +
				'secrets, to run cloud features. Those features are not in this edition, so our server ' +
				'can’t read your campaign: cloud backup, if you use it, is end-to-end encrypted on your ' +
				'device first. Manage storage in Settings › Backup & history.',
		);
	});

	it('keeps the honest-limit phrases and gives no instruction to "use" a mode', async () => {
		const text = await storageParagraph();
		for (const phrase of ['including secrets', 'not in this edition', 'end-to-end encrypted'])
			expect(text).toContain(phrase);
		expect(text).not.toMatch(/^Use /);
	});
});
