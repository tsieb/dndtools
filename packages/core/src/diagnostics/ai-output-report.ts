/**
 * The in-app report of an AI response (Google Play's AI-generated content policy: users must be
 * able to report or flag offensive AI output without leaving the app).
 *
 * One shape, shared by both ends of the wire: the client builds a report with it and the app-api
 * re-validates what arrives with the same parser, so the vocabulary and the limits cannot drift.
 *
 * What a report carries, and nothing else: which AI feature produced the response, a reason from a
 * closed list, an optional note the DM typed, the response itself (cut to `AI_OUTPUT_REPORT_TEXT_LIMIT`),
 * the provider and model names when known, the app version and the platform. No account id, no
 * device id, no prompt, no API key: the server stores the report without the caller's identity.
 * Bearer tokens and JWT-shaped strings in the free text are replaced before it is kept, in case a
 * response or a note quotes one.
 */
import { redactSecretsInText } from './redaction';

/** The AI features whose responses can be reported. */
export const AI_OUTPUT_REPORT_FEATURES = ['assistant'] as const;
export type AiOutputReportFeature = (typeof AI_OUTPUT_REPORT_FEATURES)[number];

/** Why the response is reported: a closed list, so a report can be counted without reading it. */
export const AI_OUTPUT_REPORT_REASONS = ['offensive', 'sexual', 'harmful', 'other'] as const;
export type AiOutputReportReason = (typeof AI_OUTPUT_REPORT_REASONS)[number];

/** Where the app was running. Coarse on purpose: a cohort, never a device. */
export const AI_OUTPUT_REPORT_PLATFORMS = ['web', 'desktop', 'android', 'ios'] as const;
export type AiOutputReportPlatform = (typeof AI_OUTPUT_REPORT_PLATFORMS)[number];

/** The most characters of a response a report carries (longer text is cut, not refused). */
export const AI_OUTPUT_REPORT_TEXT_LIMIT = 1500;
/** The most characters of the DM's own note. */
export const AI_OUTPUT_REPORT_NOTE_LIMIT = 500;
/** The most characters of a provider or model name. */
export const AI_OUTPUT_REPORT_MODEL_LIMIT = 100;

const APP_VERSION_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,4}(?:[-+][A-Za-z0-9.-]{1,40})?$/;
// Provider and model ids are identifiers (`anthropic`, `gpt-4.1-mini`, `llama3:8b`), not prose.
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;

/** A validated report, as it is sent and as it is stored. */
export interface AiOutputReportInput {
	readonly feature: AiOutputReportFeature;
	readonly reason: AiOutputReportReason;
	/** The DM's note; '' when they wrote none. */
	readonly note: string;
	/** The reported response, cut to `AI_OUTPUT_REPORT_TEXT_LIMIT` characters. */
	readonly text: string;
	/** True when `text` was cut. */
	readonly truncated: boolean;
	/** The provider name, or '' when unknown. */
	readonly provider: string;
	/** The model name, or '' when unknown. */
	readonly model: string;
	readonly appVersion: string;
	readonly platform: AiOutputReportPlatform;
}

export type AiOutputReportParse =
	| { readonly ok: true; readonly report: AiOutputReportInput }
	| { readonly ok: false; readonly error: string };

/** Cut text to `limit` characters, marking the cut with an ellipsis. */
export function clipAiOutputReportText(
	text: string,
	limit: number = AI_OUTPUT_REPORT_TEXT_LIMIT,
): string {
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (list as readonly string[]).includes(value);
}

/** True when `value` can ride in a report as a provider or model name (an identifier, not prose). */
export function isAiOutputReportName(value: string): boolean {
	return value.length <= AI_OUTPUT_REPORT_MODEL_LIMIT && MODEL_PATTERN.test(value);
}

function optionalName(value: unknown): string | null {
	if (value === undefined || value === null || value === '') return '';
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (trimmed && !isAiOutputReportName(trimmed)) return null;
	return trimmed;
}

/**
 * Validate a report. The server's entry point, and the client's last check before sending. Every
 * field outside the list above is refused rather than ignored, so nothing extra can ride along.
 */
export function parseAiOutputReport(value: unknown): AiOutputReportParse {
	const fail = (error: string): AiOutputReportParse => ({ ok: false, error });
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return fail('report must be a JSON object');
	const raw = value as Record<string, unknown>;
	const allowed = new Set([
		'feature',
		'reason',
		'note',
		'text',
		'provider',
		'model',
		'appVersion',
		'platform',
	]);
	const extra = Object.keys(raw).find((key) => !allowed.has(key));
	if (extra) return fail(`unknown field ${extra}`);
	if (!oneOf(AI_OUTPUT_REPORT_FEATURES, raw.feature)) return fail('feature is not recognised');
	if (!oneOf(AI_OUTPUT_REPORT_REASONS, raw.reason)) return fail('reason is not recognised');
	if (!oneOf(AI_OUTPUT_REPORT_PLATFORMS, raw.platform)) return fail('platform is not recognised');
	if (typeof raw.appVersion !== 'string' || !APP_VERSION_PATTERN.test(raw.appVersion))
		return fail('appVersion is not a version');
	if (typeof raw.text !== 'string' || !raw.text.trim()) return fail('text is required');
	let note = '';
	if (raw.note !== undefined && raw.note !== null) {
		if (typeof raw.note !== 'string') return fail('note must be a string');
		note = raw.note.trim();
		if (note.length > AI_OUTPUT_REPORT_NOTE_LIMIT)
			return fail(`note must be at most ${AI_OUTPUT_REPORT_NOTE_LIMIT} characters`);
	}
	const provider = optionalName(raw.provider);
	if (provider === null) return fail('provider is not a provider name');
	const model = optionalName(raw.model);
	if (model === null) return fail('model is not a model name');
	const text = raw.text.trim();
	return {
		ok: true,
		report: {
			feature: raw.feature,
			reason: raw.reason,
			note: redactSecretsInText(note),
			text: redactSecretsInText(clipAiOutputReportText(text)),
			truncated: text.length > AI_OUTPUT_REPORT_TEXT_LIMIT,
			provider,
			model,
			appVersion: raw.appVersion,
			platform: raw.platform,
		},
	};
}
