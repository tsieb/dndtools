import { useRuntime } from '../../runtime/RuntimeContext';
import { useState, type CSSProperties } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BottomTabBar } from '../../ds';
import { useI18n } from '../../i18n';
import { routeOwner } from '../nav';
import { T } from '../screen-kit';
import { PHONE_TABS, sectionPath } from './sections';
import { MoreSheet } from './MoreSheet';
import { ScreensSheet } from './ScreensSheet';
import { useSessionPosture } from './session-posture';

/** Phone (≤640px, IA-1): Screens, Characters, Maps + "More". Screens and More each open a sheet;
 * Characters and Maps navigate.
 *
 * Help is NOT here. It used to sit in its own always-on row above the tab bar (RC-UX-3.4), which cost
 * a phone ~45px of every screen; it now has the same top-bar place as on every other tier
 * (`TopBar.tsx`), still the same location on every screen (WCAG 3.2.6) and still worded "Help". */
export function Footer() {
	const runtime = useRuntime();
	const { t } = useI18n();
	const navigate = useNavigate();
	const location = useLocation();
	const [moreOpen, setMoreOpen] = useState(false);
	const [screensOpen, setScreensOpen] = useState(false);
	const owner = routeOwner(location.pathname);
	const hotIds = new Set(PHONE_TABS.map((s) => s.id));
	// RC-SES-1.1 — the phone's posture: a 20px accent strip directly above the tab bar carrying the
	// elapsed time at the 12px readable floor (it was 16px tall with 10px text). The phone has no room for a top-bar chip and no right rail, so this strip is the
	// one place it can say "the table is live" without costing a destination.
	const posture = useSessionPosture();
	return (
		<>
			{posture.live && (
				// A named complementary landmark: a bare div sat outside every landmark, so a screen-reader
				// user moving by landmark never met the "live" signal (axe `region`, FRICTIONLESS L12).
				<aside
					data-testid="phone-session-strip"
					aria-label={t('shell.sessionLive')}
					style={{
						flex: '0 0 auto',
						height: 'var(--space-5)',
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						gap: 'var(--space-1-5)',
						background: T.acc,
						color: T.accFg,
						font: `600 var(--text-floor) ${T.sans}`,
						letterSpacing: '.04em',
						paddingLeft: 'var(--safe-area-left, 0px)',
						paddingRight: 'var(--safe-area-right, 0px)',
					}}
				>
					{posture.elapsed
						? t('shell.sessionLiveElapsed', { elapsed: posture.elapsed })
						: t('shell.sessionLive')}
				</aside>
			)}
			<BottomTabBar
				style={{ '--color-text-tertiary': T.sub } as CSSProperties}
				items={[
					...PHONE_TABS.map((s) => ({
						key: s.id,
						icon: s.icon,
						label: t(s.labelKey),
						badge: s.liveBadge === true && posture.live ? '•' : undefined,
						...(s.id === 'screens'
							? { 'aria-haspopup': 'dialog' as const, 'aria-expanded': screensOpen }
							: {}),
					})),
					{
						key: 'more',
						icon: 'chevron-up',
						label: t('shell.more'),
						'aria-haspopup': 'dialog',
						'aria-expanded': moreOpen,
					},
				]}
				active={owner && hotIds.has(owner) ? owner : 'more'}
				onSelect={(id: string) => {
					if (id === 'more') {
						setMoreOpen(true);
						return;
					}
					if (id === 'screens') {
						setScreensOpen(true);
						return;
					}
					navigate(sectionPath(id, runtime.state, runtime.defaultActorId));
				}}
			/>
			<ScreensSheet open={screensOpen} onClose={() => setScreensOpen(false)} />
			<MoreSheet open={moreOpen} onClose={() => setMoreOpen(false)} />
		</>
	);
}
