import { useI18n, type MessageKey } from '../../i18n';
import { PLAN_CARDS, type PlanCard } from '../../cloud/entitlements';
import { isComingSoon, type ComingSoonArea } from '../../app/releaseScope';

/** The English source line of each plan-card string (PLAN_CARDS) → its translation key. */
const COPY = {
	'Local-first, forever free': 'upgrade.planCopy.localFirst',
	'On-device campaign vault': 'upgrade.planCopy.vault',
	'All table tools': 'upgrade.planCopy.tableTools',
	'Map builder & fog of war': 'upgrade.planCopy.mapsFog',
	'Manual and nearby-device play': 'upgrade.planCopy.nearbyPlay',
	'Bring-your-own AI assistant': 'upgrade.planCopy.ownAssistant',
	'Browse community modules': 'upgrade.planCopy.community',
	'Encrypted off-device backup': 'upgrade.planCopy.backup',
	'Everything in Hearth': 'upgrade.planCopy.includesHearth',
	'Manual restore with the same vault key': 'upgrade.planCopy.restore',
	'Internet remote play': 'upgrade.planCopy.remotePlay',
	'1 co-DM seat': 'upgrade.planCopy.oneCoDm',
	'Publishing and more co-DM seats': 'upgrade.planCopy.publishing',
	'Everything in Lantern': 'upgrade.planCopy.includesLantern',
	'3 co-DM seats': 'upgrade.planCopy.threeCoDms',
	'Publish public campaign wikis': 'upgrade.planCopy.publicWikis',
	'Campaign publishing controls': 'upgrade.planCopy.publishControls',
} as const satisfies Record<string, MessageKey>;

/** Every English source string the plan cards translate (tests check PLAN_CARDS against it). */
export const PLAN_COPY_SOURCES: readonly string[] = Object.keys(COPY);

/**
 * Plan-card lines that sell an area a release build still gates (`app/releaseScope.ts`). Such a
 * line stays on the card — the plan still includes it — but carries the shared `comingSoon.badge`
 * so the card never sells something a buyer can't use today.
 * ("Campaign publishing controls" are the public / unlisted / password modes of a public wiki.)
 */
export const PLAN_FEATURE_AREA: Readonly<Record<string, ComingSoonArea>> = {
	'Map builder & fog of war': 'atlas',
	'Browse community modules': 'community',
	'Publish public campaign wikis': 'publicWiki',
	'Campaign publishing controls': 'publicWiki',
};

/** Taglines that lead with a release-gated area, and the honest line to show while it is. */
const TAGLINE_WHILE_SOON: Readonly<Record<string, { area: ComingSoonArea; key: MessageKey }>> = {
	'Publishing and more co-DM seats': { area: 'publicWiki', key: 'upgrade.planCopy.publishingSoon' },
};

/**
 * Rows of the server's feature-comparison matrix (labels are the server's English strings, see
 * FEATURE_MATRIX in packages/cloud-fns/src/app-api/handler.ts) that sell a release-gated area. A
 * row where only part of the line is gated (the map builder inside "Core widgets, maps & fog")
 * carries a narrower `note` instead of the plain badge.
 */
export const MATRIX_ROW_AREA: Readonly<
	Record<string, { area: ComingSoonArea; note?: MessageKey }>
> = {
	'Core widgets, maps & fog': { area: 'atlas', note: 'upgrade.planCopy.mapBuilderSoon' },
	'Browse community modules': { area: 'community' },
	'Publish community modules': { area: 'community' },
	'Public campaign wikis': { area: 'publicWiki' },
};

export interface PlanFeatureItem {
	/** The translated line. */
	label: string;
	/** True when the line's area is release-gated in this build: render it marked, not included. */
	comingSoon: boolean;
}

export interface PlanCardView extends PlanCard {
	/** The card's lines, translated and marked; `features` keeps the plain translated labels. */
	items: PlanFeatureItem[];
}

type Translate = (key: MessageKey) => string;
type SoonCheck = (area: ComingSoonArea) => boolean;

/** Pure: translate one plan card and mark its coming-soon lines. Ids and prices pass through. */
export function planCardView(plan: PlanCard, t: Translate, soon: SoonCheck): PlanCardView {
	const copy = (value: string) => {
		const key = (COPY as Record<string, MessageKey>)[value];
		return key ? t(key) : value;
	};
	const items = plan.features.map((value) => {
		const area = PLAN_FEATURE_AREA[value];
		return { label: copy(value), comingSoon: area !== undefined && soon(area) };
	});
	const soonTagline = TAGLINE_WHILE_SOON[plan.tagline];
	return {
		...plan,
		tagline: soonTagline && soon(soonTagline.area) ? t(soonTagline.key) : copy(plan.tagline),
		features: items.map((item) => item.label),
		items,
	};
}

/**
 * Pure: the paid plans whose own lines (everything past "Everything in …") are all gated, i.e.
 * a buyer would pay more for nothing usable today. A test holds this list empty.
 */
export function plansWithNothingUsableToday(soon: SoonCheck): string[] {
	return PLAN_CARDS.filter((plan) => plan.cloud)
		.filter((plan) =>
			plan.features
				.filter((f) => !f.startsWith('Everything in '))
				.every((f) => {
					const area = PLAN_FEATURE_AREA[f];
					return area !== undefined && soon(area);
				}),
		)
		.map((plan) => plan.id);
}

/** The matrix row's badge key in this build, or null when the row is usable today. */
export function matrixRowSoonNote(label: string, soon: SoonCheck): MessageKey | null {
	const row = MATRIX_ROW_AREA[label];
	if (!row || !soon(row.area)) return null;
	return row.note ?? 'comingSoon.badge';
}

/** Translate presentation copy without changing plan ids, prices or server entitlements. */
export function usePlanCards(): PlanCardView[] {
	const { t } = useI18n();
	return PLAN_CARDS.map((plan) => planCardView(plan, t, (area) => isComingSoon(area)));
}
