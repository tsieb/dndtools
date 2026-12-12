import { describe, expect, it } from 'vitest';
import {
	COMING_SOON_AREAS,
	comingSoonEnabled,
	isComingSoon,
	isRouteComingSoon,
	isSectionComingSoon,
} from './releaseScope';

describe('release scope (coming-soon areas)', () => {
	it('is on in release builds and off on the dev server', () => {
		expect(comingSoonEnabled({ PROD: true })).toBe(true);
		expect(comingSoonEnabled({ PROD: false })).toBe(false);
	});

	it('honours the two build flags', () => {
		expect(comingSoonEnabled({ PROD: true, VITE_SHOW_UNFINISHED: '1' })).toBe(false);
		expect(comingSoonEnabled({ PROD: false, VITE_COMING_SOON: '1' })).toBe(true);
		// Showing unfinished work wins when both are set.
		expect(
			comingSoonEnabled({ PROD: false, VITE_COMING_SOON: '1', VITE_SHOW_UNFINISHED: '1' }),
		).toBe(false);
	});

	it('gates exactly the listed areas', () => {
		const release = { PROD: true };
		for (const area of COMING_SOON_AREAS) expect(isComingSoon(area, release)).toBe(true);
		for (const released of ['characters', 'campaign', 'knowledge', 'screens', 'tools', 'pricing'])
			expect(isSectionComingSoon(released, release)).toBe(false);
		expect(isSectionComingSoon('atlas', release)).toBe(true);
		expect(isSectionComingSoon('community', release)).toBe(true);
	});

	it('gates nothing on the dev server, so every suite still sees the full app', () => {
		for (const area of COMING_SOON_AREAS) expect(isComingSoon(area, { PROD: false })).toBe(false);
	});

	it('says which in-app routes land on a coming-soon page', () => {
		const release = { PROD: true };
		for (const path of ['/atlas', '/atlas?map=m1', '/community', '/community/x', '/wiki?id=abc'])
			expect(isRouteComingSoon(path, release)).toBe(true);
		for (const path of ['/', '/atlasish', '/characters', '/knowledge', '/settings?tab=sync'])
			expect(isRouteComingSoon(path, release)).toBe(false);
		expect(isRouteComingSoon('/atlas', { PROD: false })).toBe(false);
	});
});
