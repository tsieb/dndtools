import { describe, expect, it } from 'vitest';
import { en, type MessageKey } from '../../i18n/messages/en';
import { es } from '../../i18n/messages/es';
import { OFFLINE_FALLBACK_MATRIX, PLAN_CARDS } from '../../cloud/entitlements';
import { COMING_SOON_AREAS, isComingSoon, type ComingSoonArea } from '../../app/releaseScope';
import {
	MATRIX_ROW_AREA,
	PLAN_COPY_SOURCES,
	PLAN_FEATURE_AREA,
	matrixRowSoonNote,
	planCardView,
	plansWithNothingUsableToday,
} from './usePlanCards';

// The plan cards are a sales surface: in a release build (where `app/releaseScope.ts` shows the
// map builder, Community and public wikis as "Coming soon") no card may sell one of those areas
// as if a buyer could use it today. Such a line stays on the card, marked, instead.
const release = (area: ComingSoonArea) => isComingSoon(area, { PROD: true });
const devServer = (area: ComingSoonArea) => isComingSoon(area, { PROD: false });
const t = (key: MessageKey) => en[key];
const card = (id: string) => {
	const plan = PLAN_CARDS.find((p) => p.id === id);
	if (!plan) throw new Error(`no plan ${id}`);
	return plan;
};
const soonLabels = (id: string, soon = release) =>
	planCardView(card(id), t, soon)
		.items.filter((item) => item.comingSoon)
		.map((item) => item.label);

// Words that mean a line sells one of the coming-soon areas. A new line that uses one of them
// must be mapped in PLAN_FEATURE_AREA (or MATRIX_ROW_AREA), or this suite fails.
const AREA_WORDS: Record<ComingSoonArea, RegExp> = {
	atlas: /\bmap|\bfog\b|atlas/i,
	community: /communit|marketplace/i,
	publicWiki: /wiki|publishing/i,
};

describe('plan cards in a release build', () => {
	it('mark the coming-soon areas on each card instead of selling them', () => {
		expect(soonLabels('hearth')).toEqual(['Map builder & fog of war', 'Browse community modules']);
		expect(soonLabels('lantern')).toEqual([]);
		expect(soonLabels('beacon')).toEqual([
			'Publish public campaign wikis',
			'Campaign publishing controls',
		]);
	});

	it('keep every line on the card, so no plan looks emptier than it is', () => {
		for (const plan of PLAN_CARDS) {
			const view = planCardView(plan, t, release);
			expect(view.items).toHaveLength(plan.features.length);
			expect(view.features).toEqual(view.items.map((item) => item.label));
		}
	});

	it('do not lead a tagline with a coming-soon area', () => {
		expect(planCardView(card('beacon'), t, release).tagline).toBe(
			'More Co-{gm} seats; publishing coming soon',
		);
		expect(planCardView(card('beacon'), t, devServer).tagline).toBe(
			'Publishing and more Co-{gm} seats',
		);
	});

	it('leave every paid plan at least one line a buyer can use today', () => {
		expect(plansWithNothingUsableToday(release)).toEqual([]);
		// Beacon's only usable line over Lantern today is its co-DM seats.
		const beaconUsable = planCardView(card('beacon'), t, release)
			.items.filter((item) => !item.comingSoon && !item.label.startsWith('Everything in'))
			.map((item) => item.label);
		expect(beaconUsable).toEqual(['3 Co-{gm} seats']);
	});

	it('map every line that names a coming-soon area', () => {
		for (const plan of PLAN_CARDS) {
			for (const line of plan.features) {
				for (const area of COMING_SOON_AREAS) {
					if (AREA_WORDS[area].test(line))
						expect(PLAN_FEATURE_AREA[line], `${plan.id}: "${line}" sells ${area}`).toBe(area);
				}
			}
			// A tagline is swapped whole: in a release build it may name an area only as coming soon.
			const tagline = planCardView(plan, t, release).tagline;
			for (const area of COMING_SOON_AREAS) {
				if (AREA_WORDS[area].test(tagline))
					expect(tagline, `${plan.id} tagline sells ${area}`).toMatch(/coming soon/i);
			}
		}
		for (const group of OFFLINE_FALLBACK_MATRIX) {
			for (const row of group.rows) {
				for (const area of COMING_SOON_AREAS) {
					if (!AREA_WORDS[area].test(row.label)) continue;
					expect(MATRIX_ROW_AREA[row.label]?.area, `matrix "${row.label}" sells ${area}`).toBe(
						area,
					);
				}
			}
		}
	});
});

describe('plan cards on the dev server', () => {
	it('mark nothing, since every area is available there', () => {
		for (const plan of PLAN_CARDS) expect(soonLabels(plan.id, devServer)).toEqual([]);
		for (const group of OFFLINE_FALLBACK_MATRIX)
			for (const row of group.rows) expect(matrixRowSoonNote(row.label, devServer)).toBeNull();
	});
});

describe('plan comparison matrix in a release build', () => {
	it('marks the coming-soon rows, with a narrower note where only part of a row is', () => {
		expect(matrixRowSoonNote('Browse community modules', release)).toBe('comingSoon.badge');
		expect(matrixRowSoonNote('Publish community modules', release)).toBe('comingSoon.badge');
		expect(matrixRowSoonNote('Public campaign wikis', release)).toBe('comingSoon.badge');
		expect(matrixRowSoonNote('Core widgets, maps & fog', release)).toBe(
			'upgrade.planCopy.mapBuilderSoon',
		);
		expect(matrixRowSoonNote('Encrypted off-device backup', release)).toBeNull();
		expect(matrixRowSoonNote('Co-DM seats', release)).toBeNull();
	});
});

describe('plan copy', () => {
	it('translates every plan-card string, in English and Spanish', () => {
		for (const plan of PLAN_CARDS)
			for (const line of [plan.tagline, ...plan.features])
				expect(PLAN_COPY_SOURCES, `untranslated plan line "${line}"`).toContain(line);
		const keys = Object.keys(en).filter((key) => key.startsWith('upgrade.planCopy.'));
		for (const key of keys) expect(es[key as MessageKey], key).toBeTruthy();
	});

	it('changes no plan id, price or cloud flag', () => {
		expect(PLAN_CARDS.map(({ id, price, cloud }) => ({ id, price, cloud }))).toEqual([
			{ id: 'hearth', price: 0, cloud: false },
			{ id: 'lantern', price: 7, cloud: true },
			{ id: 'beacon', price: 15, cloud: true },
		]);
		for (const plan of PLAN_CARDS) {
			const view = planCardView(plan, t, release);
			expect([view.id, view.price, view.cloud, view.name]).toEqual([
				plan.id,
				plan.price,
				plan.cloud,
				plan.name,
			]);
		}
	});
});
