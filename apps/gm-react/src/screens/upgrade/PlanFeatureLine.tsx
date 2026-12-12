import type { CSSProperties } from 'react';
import { Badge, Icon } from '../../ds';
import { T } from '../../app/screen-kit';
import { useI18n } from '../../i18n';
import type { PlanFeatureItem } from './usePlanCards';

/**
 * One line of a plan card. A line whose area this build still gates (`app/releaseScope.ts`) keeps
 * its place on the card (the plan includes it once it ships) but shows an hourglass instead of a
 * check and the shared `comingSoon.badge`, so no card sells something a buyer can't use today.
 */
export function PlanFeatureLine({
	item,
	iconSize,
	iconColor,
	iconStyle,
	style,
}: {
	item: PlanFeatureItem;
	iconSize: number;
	iconColor: string;
	iconStyle?: CSSProperties;
	style: CSSProperties;
}) {
	const { t } = useI18n();
	return (
		<span data-coming-soon={item.comingSoon ? 'true' : undefined} style={style}>
			<span style={iconStyle}>
				<Icon
					name={item.comingSoon ? 'hourglass' : 'check'}
					size={iconSize}
					color={item.comingSoon ? T.ter : iconColor}
				/>
			</span>
			<span>
				{item.label}
				{item.comingSoon && (
					<>
						{' '}
						<Badge status="neutral">{t('comingSoon.badge')}</Badge>
					</>
				)}
			</span>
		</span>
	);
}
