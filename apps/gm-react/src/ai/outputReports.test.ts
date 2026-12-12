// @vitest-environment jsdom
/**
 * Google Play AI-content policy — reporting an assistant response. A report is recorded on this
 * device and becomes an email DRAFT the DM reads and sends themselves; nothing here sends anything.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PREFERENCE_KEYS, removePreference, writePreference } from '../platform/preferences';
import {
	REPORT_HISTORY_LIMIT,
	REPORT_TEXT_LIMIT,
	buildAiOutputReportEmail,
	clipReportText,
	isUsableSupportAddress,
	readAiOutputReports,
	recordAiOutputReport,
} from './outputReports';

afterEach(() => removePreference(PREFERENCE_KEYS.aiOutputReports));

describe('the local report record', () => {
	it('keeps each report, newest first, with when it was made', () => {
		recordAiOutputReport('first answer', new Date('2026-12-01T10:00:00Z'));
		recordAiOutputReport('second answer', new Date('2026-12-02T10:00:00Z'));
		expect(readAiOutputReports()).toEqual([
			{ at: '2026-12-02T10:00:00.000Z', text: 'second answer' },
			{ at: '2026-12-01T10:00:00.000Z', text: 'first answer' },
		]);
	});

	it('keeps at most the newest reports, each cut to the text limit', () => {
		for (let i = 0; i < REPORT_HISTORY_LIMIT + 5; i++) recordAiOutputReport(`answer ${i}`);
		const reports = readAiOutputReports();
		expect(reports).toHaveLength(REPORT_HISTORY_LIMIT);
		expect(reports[0]?.text).toBe(`answer ${REPORT_HISTORY_LIMIT + 4}`);

		recordAiOutputReport('x'.repeat(REPORT_TEXT_LIMIT + 200));
		expect(readAiOutputReports()[0]?.text).toHaveLength(REPORT_TEXT_LIMIT);
	});

	it('reads a damaged record as no reports instead of throwing', () => {
		writePreference(PREFERENCE_KEYS.aiOutputReports, '{not json');
		expect(readAiOutputReports()).toEqual([]);
		writePreference(PREFERENCE_KEYS.aiOutputReports, JSON.stringify([{ at: 1 }, 'x']));
		expect(readAiOutputReports()).toEqual([]);
	});
});

describe('the report email draft', () => {
	it('quotes the response in the body and encodes it into a mailto link', () => {
		const email = buildAiOutputReportEmail({
			to: 'support@example.com',
			subject: 'Report: a response',
			intro: 'I’m reporting this response:',
			reasonPrompt: 'Why (optional):',
			text: 'A rude line & more',
		});
		expect(email.body).toBe(
			'I’m reporting this response:\n\n---\nA rude line & more\n---\n\nWhy (optional):\n',
		);
		expect(email.href.startsWith('mailto:support@example.com?subject=')).toBe(true);
		const query = new URLSearchParams(email.href.split('?')[1]);
		expect(query.get('subject')).toBe('Report: a response');
		expect(query.get('body')).toBe(email.body);
	});

	it('cuts a long response so the draft stays a sensible size', () => {
		expect(clipReportText('abcdef', 4)).toBe('abc…');
		expect(clipReportText('abc', 4)).toBe('abc');
	});

	it('tells a real support address from a dev build placeholder', () => {
		expect(isUsableSupportAddress('support@lamplight.click')).toBe(true);
		expect(isUsableSupportAddress('[CONTACT EMAIL]')).toBe(false);
		expect(isUsableSupportAddress('')).toBe(false);
	});
});
