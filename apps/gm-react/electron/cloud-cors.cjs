// @ts-check
'use strict';

/**
 * CORS answers for the packaged renderer's own cloud APIs.
 *
 * The packaged renderer runs at `dndtools://app` and Chromium enforces CORS on its `fetch` calls like
 * any browser. The sync and app APIs allow only exact HTTPS origins, and API Gateway refuses a
 * custom-scheme origin in its CORS list ("Invalid format for origin"), so the server can never name
 * this renderer. The main process therefore answers CORS for these two APIs itself, and only for
 * them: the exact HTTPS origins compiled into this build (`electron-network-policy.json`), never a
 * wildcard, never Cognito (which answers CORS itself) and never any other host.
 *
 * This grants no ambient authority. Both APIs authenticate with a bearer token in the Authorization
 * header and no cookie, credentials are never allowed, and the only documents in this session are the
 * app (origin `dndtools://app`) and the widget sandbox (opaque origin, `connect-src 'none'`), so the
 * granted origin matches the app alone. Mirror the header and method lists in
 * infra/sync-api/template.yaml and infra/app-api/template.yaml.
 */

const CLOUD_CORS_ALLOW_HEADERS = 'authorization, content-type, x-wiki-password';
const CLOUD_CORS_ALLOW_METHODS = 'GET, POST, PUT, DELETE, OPTIONS';
const CLOUD_CORS_MAX_AGE_SECONDS = '600';

const COGNITO_HOST = /^cognito-idp\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com$/;

/**
 * The HTTPS API origins from a packaged network policy that need a main-process CORS answer.
 * @param {Iterable<unknown>} cloudOrigins
 * @returns {Set<string>}
 */
function cloudApiCorsOrigins(cloudOrigins) {
	const origins = new Set();
	for (const value of cloudOrigins) {
		if (typeof value !== 'string' || value.length > 2048) continue;
		let url;
		try {
			url = new URL(value);
		} catch {
			continue;
		}
		if (url.protocol !== 'https:' || url.origin !== value) continue;
		if (COGNITO_HOST.test(url.hostname)) continue;
		origins.add(value);
	}
	return origins;
}

const REPLACED_HEADERS = new Set([
	'access-control-allow-origin',
	'access-control-allow-credentials',
	'access-control-allow-methods',
	'access-control-allow-headers',
	'access-control-max-age',
]);

/**
 * Response headers that let `appOrigin` read a response from one of `apiOrigins`, or null when the
 * response is not from one of them and must pass through untouched.
 * @param {{ url: string, method?: string, responseHeaders?: Record<string, string[] | string> }} details
 * @param {Set<string>} apiOrigins
 * @param {string} appOrigin
 * @returns {Record<string, string[]> | null}
 */
function withCloudCorsHeaders(details, apiOrigins, appOrigin) {
	let url;
	try {
		url = new URL(details.url);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || !apiOrigins.has(url.origin)) return null;

	/** @type {Record<string, string[]>} */
	const headers = {};
	/** @type {string[]} */
	let vary = [];
	for (const [name, value] of Object.entries(details.responseHeaders ?? {})) {
		const lower = name.toLowerCase();
		const values = Array.isArray(value) ? value : [value];
		if (REPLACED_HEADERS.has(lower)) continue;
		if (lower === 'vary') {
			vary = vary.concat(values);
			continue;
		}
		headers[name] = values;
	}
	const varyTokens = vary
		.flatMap((entry) => String(entry).split(','))
		.map((token) => token.trim())
		.filter(Boolean);
	if (!varyTokens.some((token) => token.toLowerCase() === 'origin')) varyTokens.push('Origin');
	headers.Vary = [varyTokens.join(', ')];
	headers['Access-Control-Allow-Origin'] = [appOrigin];
	if ((details.method ?? '').toUpperCase() === 'OPTIONS') {
		headers['Access-Control-Allow-Methods'] = [CLOUD_CORS_ALLOW_METHODS];
		headers['Access-Control-Allow-Headers'] = [CLOUD_CORS_ALLOW_HEADERS];
		headers['Access-Control-Max-Age'] = [CLOUD_CORS_MAX_AGE_SECONDS];
	}
	return headers;
}

module.exports = {
	CLOUD_CORS_ALLOW_HEADERS,
	CLOUD_CORS_ALLOW_METHODS,
	cloudApiCorsOrigins,
	withCloudCorsHeaders,
};
