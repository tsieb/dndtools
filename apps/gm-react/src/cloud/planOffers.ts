import { platformCapabilities } from '../platform/capabilities';

/**
 * Whether this surface shows plan offers at all: prices, plan cards, the Plans & cloud screen and
 * the prompts that lead to it. The Android build ships through Google Play as a consumption-only app
 * (ADR-027 "mobile informs only"): a web subscription works there through the shared account, but
 * the app sells nothing, prices nothing and invites no purchase, so it shows the account's plan and
 * its status read-only. Web and desktop keep the full Plans & cloud surface.
 */
export function billingShowsPlanOffers(): boolean {
	return platformCapabilities.runtimeKind !== 'android';
}
