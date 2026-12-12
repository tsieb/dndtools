import { describe, expect, it } from 'vitest';
import { INTERVALS, PLANS, PRODUCT_TAX_CODE } from '../../scripts/stripe-catalogue.mjs';
import { PAID_PLANS } from './runtime';

// The Stripe catalogue that `scripts/stripe-bootstrap.mjs` creates. Its product descriptions show
// on Checkout, invoices and the customer portal, so they are sales copy too: a feature that a
// release build still shows as "Coming soon" (map builder, Community, public wikis — see
// apps/gm-react/src/app/releaseScope.ts) may be named only as coming soon.
describe('Stripe catalogue', () => {
	it('keeps the launch prices of the plan cards (USD cents; a year is ten months)', () => {
		expect(Object.keys(PLANS).sort()).toEqual([...PAID_PLANS].sort());
		expect(PLANS.lantern).toMatchObject({ month: 700, year: 7000 });
		expect(PLANS.beacon).toMatchObject({ month: 1500, year: 15000 });
		expect([...INTERVALS]).toEqual(['month', 'year']);
		expect(PRODUCT_TAX_CODE).toMatch(/^txcd_\d{8}$/);
	});

	it('sells no coming-soon feature as available', () => {
		const comingSoon = /wiki|publish|communit|marketplace|map builder|\bmaps?\b|\bfog\b|atlas/i;
		for (const [id, plan] of Object.entries(PLANS)) {
			for (const sentence of plan.description.split(/(?<=\.)\s+/)) {
				if (comingSoon.test(sentence))
					expect(sentence, `${id}: "${sentence}"`).toMatch(/coming soon/i);
			}
		}
	});

	it('still names what each plan gives today', () => {
		expect(PLANS.lantern.description).toMatch(/backup/i);
		expect(PLANS.lantern.description).toMatch(/remote play/i);
		expect(PLANS.lantern.description).toMatch(/1 co-DM seat/);
		expect(PLANS.beacon.description).toMatch(/3 co-DM seats/);
	});
});
