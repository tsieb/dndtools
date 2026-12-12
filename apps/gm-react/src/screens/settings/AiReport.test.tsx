// @vitest-environment jsdom
/**
 * Google Play AI-content policy — the "Report" action on an assistant response.
 *
 * Signed in and online, the report is sent from inside the app (reason, optional note, the
 * response) and recorded on this device. Otherwise — no account service, signed out, offline, or a
 * failed send — the dialog shows the whole email draft (recipient, subject, the quoted response)
 * BEFORE anything opens; the mail app opens only on the DM's press, and the report is recorded on
 * this device.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	canOpenMailDraft: vi.fn(() => true),
	openMailDraft: vi.fn(() => true),
	copyToClipboard: vi.fn(async () => true),
	submitAiOutputReport: vi.fn(async (_request: unknown) => ({
		reportId: 'r-1',
		receivedAt: 'now',
	})),
	accountApiConfigured: false,
	authStatus: null as null | 'signed-in' | 'signed-out',
	online: true,
}));

vi.mock('../../cloud/config', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../cloud/config')>();
	return {
		...actual,
		get isAccountApiConfigured() {
			return mocks.accountApiConfigured;
		},
	};
});
vi.mock('../../cloud/appApi', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../cloud/appApi')>();
	return { ...actual, submitAiOutputReport: mocks.submitAiOutputReport };
});
vi.mock('../../cloud/AuthContext', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../cloud/AuthContext')>();
	return {
		...actual,
		useAuthIfMounted: () => (mocks.authStatus ? { status: mocks.authStatus } : null),
	};
});

vi.mock('../../platform/capabilities', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../platform/capabilities')>();
	return {
		...actual,
		canOpenMailDraft: mocks.canOpenMailDraft,
		openMailDraft: mocks.openMailDraft,
	};
});
vi.mock('../../platform/preferences', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../platform/preferences')>();
	return { ...actual, copyToClipboard: mocks.copyToClipboard, isOnline: () => mocks.online };
});
vi.mock('../../ai/providerConfig', () => ({
	resolveAiProviderConfig: () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'k' }),
}));

const { PREFERENCE_KEYS, removePreference } = await import('../../platform/preferences');
const { readAiOutputReports } = await import('../../ai/outputReports');
const { Toaster, ToastViewport } = await import('../../ds');
const { I18nProvider } = await import('../../i18n');
const { ReportAiResponse } = await import('./AiReport');

const RESPONSE = 'An answer the DM finds offensive.';
let root: Root;
let container: HTMLDivElement;

function render(address: string) {
	act(() => {
		root.render(
			<I18nProvider>
				<ReportAiResponse text={RESPONSE} supportAddress={address} />
				<ToastViewport />
			</I18nProvider>,
		);
	});
}

const buttonNamed = (label: string) => {
	const found = [...document.querySelectorAll('button')].find(
		(b) => b.textContent?.trim() === label,
	);
	if (!found) throw new Error(`test: no "${label}" button`);
	return found;
};

async function press(label: string) {
	await act(async () => {
		buttonNamed(label).click();
		for (let i = 0; i < 6; i++) await Promise.resolve();
	});
}

beforeEach(() => {
	(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	mocks.canOpenMailDraft.mockReturnValue(true);
	mocks.openMailDraft.mockClear();
	mocks.copyToClipboard.mockClear();
	mocks.submitAiOutputReport.mockReset();
	mocks.submitAiOutputReport.mockResolvedValue({ reportId: 'r-1', receivedAt: 'now' });
	mocks.accountApiConfigured = false;
	mocks.authStatus = null;
	mocks.online = true;
	Toaster.clear();
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	Toaster.clear();
	removePreference(PREFERENCE_KEYS.aiOutputReports);
});

describe('Report on an assistant response', () => {
	it('names what it reports for a screen reader', () => {
		render('support@lamplight.click');
		expect(buttonNamed('Report this response')).toBeTruthy();
	});

	it('shows the whole draft first, and opens it only on the DM’s press', async () => {
		render('support@lamplight.click');
		await press('Report this response');

		const dialog = document.querySelector('[data-testid="ai-report-dialog"]');
		expect(dialog?.textContent).toContain('support@lamplight.click');
		expect(dialog?.textContent).toContain('Nothing is sent until you send the email yourself.');
		const draft = document.querySelector('[data-testid="ai-report-draft"]');
		expect(draft?.textContent).toContain(RESPONSE);
		expect(draft?.textContent).toContain('Model: anthropic · test-model');
		// Seeing the draft records and opens nothing yet.
		expect(mocks.openMailDraft).not.toHaveBeenCalled();
		expect(readAiOutputReports()).toEqual([]);

		await press('Open email draft');
		expect(mocks.openMailDraft).toHaveBeenCalledTimes(1);
		const href = (mocks.openMailDraft.mock.calls[0] as unknown as [string])[0];
		expect(href.startsWith('mailto:support@lamplight.click?')).toBe(true);
		expect(new URLSearchParams(href.split('?')[1]).get('body')).toContain(RESPONSE);
		expect(readAiOutputReports().map((r) => r.text)).toEqual([RESPONSE]);
		expect(buttonNamed('Reported this response')).toBeTruthy();
	});

	it('records a response once, however often the draft is reopened', async () => {
		render('support@lamplight.click');
		await press('Report this response');
		await press('Open email draft');
		await press('Reported this response');
		await press('Open email draft');
		expect(mocks.openMailDraft).toHaveBeenCalledTimes(2);
		expect(readAiOutputReports()).toHaveLength(1);
	});

	it('offers to copy the draft where the runtime cannot open a mail app', async () => {
		mocks.canOpenMailDraft.mockReturnValue(false);
		render('support@lamplight.click');
		await press('Report this response');
		expect(document.body.textContent).toContain(
			'Copy the report and email it to support@lamplight.click.',
		);
		expect([...document.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
			'Open email draft',
		);

		await press('Copy report');
		const copied = (mocks.copyToClipboard.mock.calls[0] as unknown as [string])[0];
		expect(copied).toContain('To: support@lamplight.click');
		expect(copied).toContain(RESPONSE);
		expect(readAiOutputReports()).toHaveLength(1);
		expect(mocks.openMailDraft).not.toHaveBeenCalled();
	});

	it('keeps the report on the device only when the build has no support address', async () => {
		render('[CONTACT EMAIL]');
		await press('Report this response');
		expect(document.body.textContent).toContain('This build has no support email address');
		expect(document.querySelector('[data-testid="ai-report-draft"]')).toBeNull();

		await press('Save report');
		expect(readAiOutputReports().map((r) => r.text)).toEqual([RESPONSE]);
		expect(mocks.openMailDraft).not.toHaveBeenCalled();
		expect(mocks.copyToClipboard).not.toHaveBeenCalled();
	});
});

describe('Report sent from inside the app (signed in and online)', () => {
	beforeEach(() => {
		mocks.accountApiConfigured = true;
		mocks.authStatus = 'signed-in';
	});

	function choose(selector: string, value: string) {
		const el = document.querySelector(selector) as HTMLSelectElement | HTMLTextAreaElement;
		const proto = Object.getPrototypeOf(el) as object;
		act(() => {
			Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
			el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
		});
	}

	it('shows the reason, note, response and what is sent, and sends nothing until pressed', async () => {
		render('support@lamplight.click');
		await press('Report this response');
		const dialog = document.querySelector('[data-testid="ai-report-dialog"]');
		expect(dialog?.textContent).toContain('sent to the Lamplight team from the app');
		expect(dialog?.textContent).toContain('Your account, email and device are not stored');
		expect(document.querySelector('[data-testid="ai-report-response"]')?.textContent).toBe(
			RESPONSE,
		);
		// No email draft on this path.
		expect(document.querySelector('[data-testid="ai-report-draft"]')).toBeNull();
		expect(mocks.submitAiOutputReport).not.toHaveBeenCalled();
		expect(readAiOutputReports()).toEqual([]);
	});

	it('sends the chosen reason and note with the response, records it, and says it was sent', async () => {
		render('support@lamplight.click');
		await press('Report this response');
		choose('[data-testid="ai-report-dialog"] select', 'sexual');
		choose('[data-testid="ai-report-dialog"] textarea', '  Not for my table.  ');
		await press('Send report');

		expect(mocks.submitAiOutputReport).toHaveBeenCalledTimes(1);
		expect(mocks.submitAiOutputReport.mock.calls[0]?.[0]).toEqual({
			feature: 'assistant',
			reason: 'sexual',
			note: 'Not for my table.',
			text: RESPONSE,
			provider: 'anthropic',
			model: 'test-model',
			appVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
			platform: 'web',
		});
		// The provider config holds a key; the request never does.
		expect(JSON.stringify(mocks.submitAiOutputReport.mock.calls[0]?.[0])).not.toContain('"k"');
		expect(readAiOutputReports().map((r) => r.text)).toEqual([RESPONSE]);
		expect(document.body.textContent).toContain('Report sent. Thank you.');
		expect(document.querySelector('[data-testid="ai-report-dialog"]')).toBeNull();
		expect(buttonNamed('Reported this response')).toBeTruthy();
		expect(mocks.openMailDraft).not.toHaveBeenCalled();
	});

	it('falls back to the email draft, keeping the reason and note, when the send fails', async () => {
		mocks.submitAiOutputReport.mockRejectedValueOnce(new Error('network'));
		render('support@lamplight.click');
		await press('Report this response');
		choose('[data-testid="ai-report-dialog"] select', 'harmful');
		choose('[data-testid="ai-report-dialog"] textarea', 'Told players to do something risky.');
		await press('Send report');

		expect(document.querySelector('[data-testid="ai-report-send-failed"]')?.textContent).toContain(
			'could not be sent. It is saved on this device',
		);
		const draft = document.querySelector('[data-testid="ai-report-draft"]')?.textContent ?? '';
		expect(draft).toContain(RESPONSE);
		expect(draft).toContain('Reason: Dangerous or harmful');
		expect(draft).toContain('Told players to do something risky.');
		expect(readAiOutputReports()).toHaveLength(1);

		await press('Open email draft');
		expect(mocks.openMailDraft).toHaveBeenCalledTimes(1);
		// Still one local record for the one response.
		expect(readAiOutputReports()).toHaveLength(1);
	});

	it('uses the email draft while offline, and says how to send it from the app', async () => {
		mocks.online = false;
		render('support@lamplight.click');
		await press('Report this response');
		expect(document.querySelector('[data-testid="ai-report-draft"]')).not.toBeNull();
		expect(document.body.textContent).toContain('sign in to your Lamplight account and connect');
		expect([...document.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
			'Send report',
		);
		expect(mocks.submitAiOutputReport).not.toHaveBeenCalled();
	});

	it('uses the email draft while signed out', async () => {
		mocks.authStatus = 'signed-out';
		render('support@lamplight.click');
		await press('Report this response');
		expect(document.querySelector('[data-testid="ai-report-draft"]')).not.toBeNull();
		expect(document.body.textContent).toContain('sign in to your Lamplight account');
		expect(mocks.submitAiOutputReport).not.toHaveBeenCalled();
	});
});
