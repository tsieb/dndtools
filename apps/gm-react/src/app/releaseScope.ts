// Release scope: the areas that ship behind a "Coming soon" page in release builds.
//
// The first store release focuses on running the table (screens, session, characters, story,
// notes, the player companion and paid cloud backup). The areas listed here are unfinished or
// depend on services that are not switched on yet, so a release build shows an honest
// "Coming soon" page in their place instead of a half-built surface:
//
//   - `atlas`      — the map builder (Maps). Map tiles on screens are not gated.
//   - `community`  — Community: marketplace discovery, scene packages and wiki publishing.
//   - `publicWiki` — the public wiki reader at `/wiki`.
//
// The routes, state and code all stay in place; only what a release build renders changes. The
// dev server (and therefore every unit and e2e suite) keeps the full app, so work on these areas
// continues as before. Build flags:
//
//   - `VITE_SHOW_UNFINISHED=1` turns the gate off in any build (e.g. an internal test build).
//   - `VITE_COMING_SOON=1` turns the gate on in a dev build, to see what a release shows.
//
// To ship an area, remove it from `COMING_SOON_AREAS`.

export type ComingSoonArea = 'atlas' | 'community' | 'publicWiki';

export const COMING_SOON_AREAS: readonly ComingSoonArea[] = ['atlas', 'community', 'publicWiki'];

/** The subset of Vite's env this module reads, so tests can pass their own. */
export interface ComingSoonEnv {
	PROD?: boolean;
	VITE_SHOW_UNFINISHED?: string;
	VITE_COMING_SOON?: string;
}

/** Whether this build hides the coming-soon areas at all. */
export function comingSoonEnabled(env: ComingSoonEnv = import.meta.env): boolean {
	if (env.VITE_SHOW_UNFINISHED === '1') return false;
	if (env.VITE_COMING_SOON === '1') return true;
	return env.PROD === true;
}

/** True when this build shows the "Coming soon" page in place of `area`. */
export function isComingSoon(area: string, env: ComingSoonEnv = import.meta.env): boolean {
	return comingSoonEnabled(env) && (COMING_SOON_AREAS as readonly string[]).includes(area);
}

/** The route each coming-soon area renders at (App.tsx). */
const AREA_ROUTES: Record<ComingSoonArea, string> = {
	atlas: '/atlas',
	community: '/community',
	publicWiki: '/wiki',
};

/**
 * True when following `path` (an in-app route, query and hash allowed) lands on a "Coming soon"
 * page in this build. Links, launchers and guides in released areas use it to leave out a
 * destination the release cannot open, instead of sending a new GM to a page that says "not yet".
 */
export function isRouteComingSoon(path: string, env: ComingSoonEnv = import.meta.env): boolean {
	const pathname = path.split(/[?#]/)[0] ?? '';
	return COMING_SOON_AREAS.some((area) => {
		const root = AREA_ROUTES[area];
		return (pathname === root || pathname.startsWith(`${root}/`)) && isComingSoon(area, env);
	});
}

/** True when a nav section (by its `NavSection.id`) leads to a coming-soon area. */
export function isSectionComingSoon(
	sectionId: string,
	env: ComingSoonEnv = import.meta.env,
): boolean {
	return isComingSoon(sectionId, env);
}
