/**
 * Reporting an assistant response (Google Play's AI-generated content policy: users must be able
 * to report or flag offensive output from inside the app).
 *
 * A report does two things, both on this device and both visible to the DM:
 *   1. it is recorded locally (`recordAiOutputReport`), so the DM keeps a record of what they
 *      reported and when;
 *   2. it becomes an email DRAFT to the app's support address (`buildAiOutputReportEmail`). The
 *      DM's own mail app opens with the reported text in the body; nothing leaves the device until
 *      they read the draft and press Send there.
 *
 * When the DM is signed in to a Lamplight account and online, the Report dialog can instead send
 * the report from inside the app (`cloud/appApi` `submitAiOutputReport`); this module only builds
 * that request (`buildAiOutputReportRequest`). Nothing here makes a network call.
 */
import {
	AI_OUTPUT_REPORT_TEXT_LIMIT,
	isAiOutputReportName,
	normalizeAiOutputReportText,
	type AiOutputReportPlatform,
	type AiOutputReportReason,
} from '@dndtools/core';
import pkg from '../../package.json';
import { platformCapabilities, type RuntimeKind } from '../platform/capabilities';
import { PREFERENCE_KEYS, readPreference, writePreference } from '../platform/preferences';

/** One locally recorded report. */
export interface AiOutputReport {
	/** ISO time the DM reported it. */
	at: string;
	/** The reported response, cut to `REPORT_TEXT_LIMIT` characters. */
	text: string;
}

/** The most reports kept on the device; older ones drop off first. */
export const REPORT_HISTORY_LIMIT = 50;
/** The most characters of a response kept in a record or put in an email draft. */
export const REPORT_TEXT_LIMIT = AI_OUTPUT_REPORT_TEXT_LIMIT;

/** Cut text to `limit` characters, marking the cut with an ellipsis. */
export function clipReportText(text: string, limit: number = REPORT_TEXT_LIMIT): string {
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** The reports recorded on this device, newest first. Unreadable storage reads as none. */
export function readAiOutputReports(): AiOutputReport[] {
	const raw = readPreference(PREFERENCE_KEYS.aiOutputReports);
	if (raw === null) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is AiOutputReport =>
				typeof entry === 'object' &&
				entry !== null &&
				typeof (entry as AiOutputReport).at === 'string' &&
				typeof (entry as AiOutputReport).text === 'string',
		);
	} catch {
		return [];
	}
}

/** Record a report on this device and return the stored entry. */
export function recordAiOutputReport(text: string, now: Date = new Date()): AiOutputReport {
	const report: AiOutputReport = { at: now.toISOString(), text: clipReportText(text) };
	const next = [report, ...readAiOutputReports()].slice(0, REPORT_HISTORY_LIMIT);
	writePreference(PREFERENCE_KEYS.aiOutputReports, JSON.stringify(next));
	return report;
}

/** True when `address` is a real email address rather than a dev build's `[PLACEHOLDER]`. */
export function isUsableSupportAddress(address: string): boolean {
	return /^[^\s@[\]]+@[^\s@[\]]+\.[^\s@[\]]+$/.test(address);
}

/** The email draft a report opens: what the DM sees before anything is sent. */
export interface AiOutputReportEmail {
	to: string;
	subject: string;
	body: string;
	/** The `mailto:` link that opens this draft in the DM's mail app. */
	href: string;
}

/**
 * Build the report's email draft. `intro` and `reasonPrompt` are the translated lines around the
 * quoted response, so the draft reads in the DM's language.
 */
export function buildAiOutputReportEmail(input: {
	to: string;
	subject: string;
	intro: string;
	reasonPrompt: string;
	text: string;
}): AiOutputReportEmail {
	const quoted = clipReportText(input.text);
	const body = `${input.intro}\n\n---\n${quoted}\n---\n\n${input.reasonPrompt}\n`;
	const href = `mailto:${input.to}?subject=${encodeURIComponent(input.subject)}&body=${encodeURIComponent(body)}`;
	return { to: input.to, subject: input.subject, body, href };
}

/** The platform a report names: a coarse cohort (the desktop shell is `desktop`). */
export function aiOutputReportPlatform(
	runtimeKind: RuntimeKind = platformCapabilities.runtimeKind,
): AiOutputReportPlatform {
	return runtimeKind === 'electron' ? 'desktop' : runtimeKind;
}

/** A provider or model name a report can carry, or '' (an odd custom name is left out, not sent). */
function reportName(value: string | undefined): string {
	const trimmed = value?.trim() ?? '';
	return trimmed && isAiOutputReportName(trimmed) ? trimmed : '';
}

/**
 * The body of an in-app report: exactly the fields the app-api accepts (see the core's
 * `parseAiOutputReport`), and nothing that identifies the DM or the device. The provider and model
 * are names only, never a key. Token-shaped strings in the response are replaced BEFORE it is cut
 * (a cut first could split a token into a fragment no pattern recognises), and a cut response says
 * so (`truncated`), so the server still knows it was cut after the client did the cutting.
 */
export function buildAiOutputReportRequest(input: {
	reason: AiOutputReportReason;
	note: string;
	text: string;
	provider?: string;
	model?: string;
	runtimeKind?: RuntimeKind;
}) {
	const response = normalizeAiOutputReportText(input.text);
	return {
		feature: 'assistant',
		reason: input.reason,
		note: input.note.trim(),
		text: response.text,
		...(response.truncated ? { truncated: true } : {}),
		provider: reportName(input.provider),
		model: reportName(input.model),
		appVersion: pkg.version,
		platform: aiOutputReportPlatform(input.runtimeKind),
	};
}
