// Types for stripe-catalogue.mjs, so TypeScript tests can import it.
export declare const PRODUCT_TAX_CODE: string;
export declare const PLANS: Record<
	'lantern' | 'beacon',
	{ name: string; description: string; month: number; year: number }
>;
export declare const INTERVALS: readonly string[];
