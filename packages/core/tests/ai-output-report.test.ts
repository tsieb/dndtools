import { describe, expect, it } from 'vitest';
import {
	AI_OUTPUT_REPORT_NOTE_LIMIT,
	AI_OUTPUT_REPORT_REASONS,
	AI_OUTPUT_REPORT_TEXT_LIMIT,
	clipAiOutputReportText,
	parseAiOutputReport,
} from '../src';

// Google Play AI-content policy — the in-app report of an AI response. The parser is the privacy
// boundary of the report route: a closed vocabulary, bounded text, no field it does not name, and
// no token-shaped string kept even when a response or a note quotes one.

const valid = {
	feature: 'assistant',
	reason: 'offensive',
	note: 'Slur in the second line.',
	text: 'An answer the DM finds offensive.',
	provider: 'anthropic',
	model: 'claude-test-1',
	appVersion: '0.4.7',
	platform: 'android',
};

describe('parseAiOutputReport', () => {
	it('accepts a well-formed report and keeps exactly its fields', () => {
		const parsed = parseAiOutputReport(valid);
		expect(parsed).toEqual({
			ok: true,
			report: { ...valid, truncated: false },
		});
	});

	it('accepts every reason in the closed list and nothing else', () => {
		for (const reason of AI_OUTPUT_REPORT_REASONS)
			expect(parseAiOutputReport({ ...valid, reason }).ok).toBe(true);
		for (const reason of ['', 'spam', 'OFFENSIVE', 1, null])
			expect(parseAiOutputReport({ ...valid, reason }).ok).toBe(false);
	});

	it('refuses an unknown feature, platform, version or extra field', () => {
		expect(parseAiOutputReport({ ...valid, feature: 'copilot' }).ok).toBe(false);
		expect(parseAiOutputReport({ ...valid, platform: 'windows' }).ok).toBe(false);
		expect(parseAiOutputReport({ ...valid, appVersion: 'latest' }).ok).toBe(false);
		expect(parseAiOutputReport({ ...valid, sub: 'someone' })).toEqual({
			ok: false,
			error: 'unknown field sub',
		});
		expect(parseAiOutputReport({ ...valid, apiKey: 'sk-1' }).ok).toBe(false);
		expect(parseAiOutputReport([valid]).ok).toBe(false);
		expect(parseAiOutputReport(null).ok).toBe(false);
	});

	it('requires the response text and bounds the note', () => {
		expect(parseAiOutputReport({ ...valid, text: '   ' }).ok).toBe(false);
		expect(parseAiOutputReport({ ...valid, text: undefined }).ok).toBe(false);
		const { note: _note, ...withoutNote } = valid;
		expect(parseAiOutputReport(withoutNote)).toMatchObject({ ok: true, report: { note: '' } });
		expect(
			parseAiOutputReport({ ...valid, note: 'n'.repeat(AI_OUTPUT_REPORT_NOTE_LIMIT) }).ok,
		).toBe(true);
		expect(
			parseAiOutputReport({ ...valid, note: 'n'.repeat(AI_OUTPUT_REPORT_NOTE_LIMIT + 1) }).ok,
		).toBe(false);
		expect(parseAiOutputReport({ ...valid, note: 42 }).ok).toBe(false);
	});

	it('cuts a long response instead of refusing it, and says so', () => {
		const long = 'x'.repeat(AI_OUTPUT_REPORT_TEXT_LIMIT + 200);
		const parsed = parseAiOutputReport({ ...valid, text: long });
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.report.text).toHaveLength(AI_OUTPUT_REPORT_TEXT_LIMIT);
		expect(parsed.report.text.endsWith('…')).toBe(true);
		expect(parsed.report.truncated).toBe(true);
	});

	it('takes provider and model as optional identifiers, never prose', () => {
		const { provider: _p, model: _m, ...bare } = valid;
		expect(parseAiOutputReport(bare)).toMatchObject({
			ok: true,
			report: { provider: '', model: '' },
		});
		expect(parseAiOutputReport({ ...valid, model: 'llama3:8b' }).ok).toBe(true);
		expect(parseAiOutputReport({ ...valid, model: 'a model with spaces' }).ok).toBe(false);
		expect(parseAiOutputReport({ ...valid, provider: 'p'.repeat(101) }).ok).toBe(false);
	});

	it('replaces bearer tokens and JWT-shaped strings in the text and the note', () => {
		const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
		const parsed = parseAiOutputReport({
			...valid,
			text: `Use Bearer abc.def-123 then ${jwt}`,
			note: `It printed ${jwt}`,
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.report.text).not.toContain('abc.def-123');
		expect(parsed.report.text).not.toContain(jwt);
		expect(parsed.report.note).not.toContain(jwt);
		expect(parsed.report.note).toContain('[redacted]');
	});

	// A JWT whose header and first dot fall inside the limit and whose second dot falls outside it.
	const HEADER = 'eyJhbGciOiJIUzI1NiJ9';
	const PAYLOAD = 'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0';
	const JWT = `${HEADER}.${PAYLOAD}.c2lnbmF0dXJl`;
	const straddling = () => {
		// The cut keeps `limit - 1` characters: the header, its dot and 10 characters of the payload.
		const lead = 'a'.repeat(AI_OUTPUT_REPORT_TEXT_LIMIT - 1 - HEADER.length - 1 - 10 - 1);
		return `${lead} ${JWT} and more words after it.`;
	};

	it('replaces a JWT before cutting, so a token across the cut leaves no fragment', () => {
		const parsed = parseAiOutputReport({ ...valid, text: straddling() });
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.report.text).not.toContain(HEADER);
		expect(parsed.report.text).not.toContain(PAYLOAD.slice(0, 10));
		expect(parsed.report.text).toContain('[redacted]');
		expect(parsed.report.text.length).toBeLessThanOrEqual(AI_OUTPUT_REPORT_TEXT_LIMIT);
	});

	it('replaces a JWT fragment that arrives already cut', () => {
		const parsed = parseAiOutputReport({
			...valid,
			text: `It ended with ${HEADER}.${PAYLOAD.slice(0, 10)}…`,
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.report.text).toBe('It ended with [redacted]…');
	});

	it('keeps a note at the limit within the limit after replacing a short token in it', () => {
		const note = `${'n'.repeat(AI_OUTPUT_REPORT_NOTE_LIMIT - 'Bearer ab'.length - 1)} Bearer ab`;
		expect(note).toHaveLength(AI_OUTPUT_REPORT_NOTE_LIMIT);
		const parsed = parseAiOutputReport({ ...valid, note });
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.report.note).not.toContain('Bearer ab');
		expect(parsed.report.note.length).toBeLessThanOrEqual(AI_OUTPUT_REPORT_NOTE_LIMIT);
		// What the client parsed and sends, the server parses again: it must still be accepted.
		expect(parseAiOutputReport(parsed.report)).toEqual(parsed);
	});

	it('parses its own output again to the same report', () => {
		const cases = [
			valid,
			{ ...valid, text: 'z'.repeat(AI_OUTPUT_REPORT_TEXT_LIMIT + 200) },
			{ ...valid, text: straddling() },
			{ ...valid, text: `  Bearer abc then ${JWT}  `, note: ` ${JWT} ` },
			{ ...valid, text: `${'b'.repeat(AI_OUTPUT_REPORT_TEXT_LIMIT - 9)} Bearer x` },
			{
				...valid,
				note: `${'n'.repeat(AI_OUTPUT_REPORT_NOTE_LIMIT - 'Bearer ab'.length - 1)} Bearer ab`,
			},
		];
		for (const input of cases) {
			const once = parseAiOutputReport(input);
			expect(once.ok).toBe(true);
			if (!once.ok) continue;
			expect(parseAiOutputReport(once.report)).toEqual(once);
		}
	});

	it('keeps a report marked as cut when it was cut before it arrived', () => {
		const once = parseAiOutputReport({
			...valid,
			text: 'q'.repeat(AI_OUTPUT_REPORT_TEXT_LIMIT + 1),
		});
		expect(once).toMatchObject({ ok: true, report: { truncated: true } });
		if (!once.ok) return;
		const { truncated: _cut, ...withoutFlag } = once.report;
		expect(parseAiOutputReport(withoutFlag)).toMatchObject({
			ok: true,
			report: { truncated: false },
		});
		expect(parseAiOutputReport({ ...valid, truncated: true })).toMatchObject({
			ok: true,
			report: { truncated: true },
		});
		expect(parseAiOutputReport({ ...valid, truncated: 'yes' }).ok).toBe(false);
	});
});

describe('clipAiOutputReportText', () => {
	it('leaves short text alone and marks a cut with an ellipsis', () => {
		expect(clipAiOutputReportText('short')).toBe('short');
		expect(clipAiOutputReportText('abcdef', 4)).toBe('abc…');
	});
});
