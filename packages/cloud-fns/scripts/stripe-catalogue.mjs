// ADR-027 — the Stripe catalogue `stripe-bootstrap.mjs` makes true for a stage. Kept in its own
// module so a test can hold it to the plan cards (PLAN_CARDS in
// apps/gm-react/src/cloud/entitlements.ts) without running the bootstrap.
//
// The product descriptions show on Stripe Checkout, invoices and the customer portal, so they
// must not sell anything a buyer can't use today: a feature that a release build still shows as
// "Coming soon" (apps/gm-react/src/app/releaseScope.ts) is named only as coming soon. Re-run the
// bootstrap after changing one; it updates an existing product's description in place.

// Stripe product tax code. New Stripe accounts have "Managed Payments" on by default, which
// REFUSES a Checkout line item whose product has no tax code; Stripe Tax also keys on it.
// Note: Stripe's tax-code list names txcd_10103001 "Software as a service (SaaS) - business use";
// "personal use" (a consumer subscription, the original intent) is txcd_10103000. The difference
// only matters for US sales. Left unchanged here: switching it is the owner's tax decision
// (see the Stripe go-live notes); the bootstrap re-sets the code on existing products.
export const PRODUCT_TAX_CODE = 'txcd_10103001';

export const PLANS = {
	lantern: {
		name: 'Lamplight Lantern',
		description: 'Encrypted off-device backup, internet remote play, 1 co-DM seat.',
		month: 700,
		year: 7000,
	},
	beacon: {
		name: 'Lamplight Beacon',
		description:
			'Everything in Lantern, plus 3 co-DM seats. Public campaign wikis and publishing are coming soon.',
		month: 1500,
		year: 15000,
	},
};

export const INTERVALS = ['month', 'year'];
