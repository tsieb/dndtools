// @vitest-environment jsdom
/**
 * Google Play AI-content policy — reporting an assistant response. A report is recorded on this
 * device and becomes an email DRAFT the DM reads and sends themselves; nothing here sends anything.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AI_OUTPUT_REPORT_NOTE_LIMIT, parseAiOutputReport } from '@dndtools/core';
import { PREFERENCE_KEYS, removePreference, writePreference } from '../platform/preferences';
import {
	REPORT_HISTORY_LIMIT,
	REPORT_TEXT_LIMIT,
	aiOutputReportPlatform,
	buildAiOutputReportEmail,
	buildAiOutputReportRequest,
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

describe('the in-app report request', () => {
	it('names the platform as a coarse cohort', () => {
		expect(aiOutputReportPlatform('electron')).toBe('desktop');
		expect(aiOutputReportPlatform('android')).toBe('android');
		expect(aiOutputReportPlatform('web')).toBe('web');
	});

	it('builds exactly what the server accepts, with the response cut', () => {
		const request = buildAiOutputReportRequest({
			reason: 'other',
			note: '  odd  ',
			text: 'r'.repeat(REPORT_TEXT_LIMIT + 50),
			provider: 'openai',
			model: 'gpt-test',
			runtimeKind: 'android',
		});
		expect(request).toMatchObject({
			feature: 'assistant',
			reason: 'other',
			note: 'odd',
			provider: 'openai',
			model: 'gpt-test',
			platform: 'android',
		});
		expect(request.text).toHaveLength(REPORT_TEXT_LIMIT);
		expect(parseAiOutputReport(request).ok).toBe(true);
	});

	it('replaces a JWT before cutting the response, and says the response was cut', () => {
		const header = 'eyJhbGciOiJIUzI1NiJ9';
		const payload = 'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0';
		// The cut keeps `limit - 1` characters: the header, its dot and 10 characters of the payload.
		const lead = 'a'.repeat(REPORT_TEXT_LIMIT - 1 - header.length - 1 - 10 - 1);
		const request = buildAiOutputReportRequest({
			reason: 'harmful',
			note: '',
			text: `${lead} ${header}.${payload}.c2lnbmF0dXJl and the rest of the answer.`,
		});
		expect(request.text).not.toContain(header);
		expect(request.text).not.toContain(payload.slice(0, 10));
		expect(request.text).toContain('[redacted]');
		expect(request.text.length).toBeLessThanOrEqual(REPORT_TEXT_LIMIT);
		expect(request).toMatchObject({ truncated: true });
		// The client's parse and the server's parse after it keep the same text, still marked cut.
		const sent = parseAiOutputReport(request);
		expect(sent).toMatchObject({ ok: true, report: { text: request.text, truncated: true } });
		if (!sent.ok) return;
		expect(parseAiOutputReport(sent.report)).toEqual(sent);
	});

	it('builds a report with a note at the limit that the server still accepts', () => {
		const note = `${'n'.repeat(AI_OUTPUT_REPORT_NOTE_LIMIT - 'Bearer ab'.length - 1)} Bearer ab`;
		const request = buildAiOutputReportRequest({ reason: 'other', note, text: 'answer' });
		// The client parses before sending; the server parses what it sent again.
		const sent = parseAiOutputReport(request);
		expect(sent.ok).toBe(true);
		if (!sent.ok) return;
		expect(sent.report.note).not.toContain('Bearer ab');
		expect(parseAiOutputReport(sent.report)).toEqual(sent);
	});

	it('leaves out a provider or model name that is not an identifier', () => {
		const request = buildAiOutputReportRequest({
			reason: 'offensive',
			note: '',
			text: 'answer',
			provider: 'my provider',
			model: undefined,
		});
		expect(request.provider).toBe('');
		expect(request.model).toBe('');
		expect(parseAiOutputReport(request).ok).toBe(true);
	});
});
