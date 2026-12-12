import { type RefObject } from 'react';
import { Button } from '../../ds';
import { useI18n, type MessageKey } from '../../i18n';
import { T } from '../../app/screen-kit';
import type { BoardWidget, FlowPlacement } from '../../app/board-helpers';

/**
 * The phone's "Jump to" row on the Session screen.
 *
 * A phone stacks the Session screen's panels in one column, so the dice tray sat below the whole
 * combat tracker and the tables below that, with nothing but scrolling between them. This row
 * sticks to the top of the page on a phone and names the panels a GM reaches for during play;
 * pressing one scrolls that panel to the top and moves focus to it, so a screen reader lands
 * where the eye does. Wider tiers lay the panels out side by side and draw no row.
 *
 * Only panels that are on the screen and drawing something are offered (a GM may have removed
 * one, and a player sees only their own), and the row is left out when fewer than two remain.
 */

export interface JumpTile {
	widget: BoardWidget;
	placement: FlowPlacement | null;
}

/** The panels the row offers, in this order: what a GM reaches for during play. */
const JUMP_PANELS: readonly { key: string; label: MessageKey }[] = [
	{ key: 'combat', label: 'session.jump.combat' },
	{ key: 'dice', label: 'session.jump.dice' },
	{ key: 'session:tables', label: 'session.jump.tables' },
	{ key: 'session:handouts', label: 'session.jump.handouts' },
	{ key: 'session:party', label: 'session.jump.party' },
];

/** A part's key: its widget type, and for a Session panel the view it shows. */
function panelKey(widget: BoardWidget): string {
	const view = widget.configuration.view;
	return widget.type === 'session' && typeof view === 'string' ? `session:${view}` : widget.type;
}

export interface JumpTarget {
	id: string;
	label: MessageKey;
	/** The flow index of the grid cell that holds the panel. */
	index: number;
}

/** The row's entries for these tiles: each offered panel that is placed, first instance only. */
export function jumpTargets(tiles: readonly JumpTile[]): JumpTarget[] {
	const targets: JumpTarget[] = [];
	for (const panel of JUMP_PANELS) {
		const tile = tiles.find((entry) => entry.placement && panelKey(entry.widget) === panel.key);
		if (tile?.placement)
			targets.push({ id: tile.widget.id, label: panel.label, index: tile.placement.index });
	}
	return targets;
}

export function JumpRow({
	tiles,
	gridRef,
}: {
	tiles: readonly JumpTile[];
	gridRef: RefObject<HTMLDivElement | null>;
}) {
	const { t } = useI18n();
	const targets = jumpTargets(tiles);
	if (targets.length < 2) return null;

	function jump(target: JumpTarget, bar: HTMLElement | null) {
		const cell = [...(gridRef.current?.children ?? [])].find(
			(child) => child.getAttribute('data-flow-index') === String(target.index),
		) as HTMLElement | undefined;
		if (!cell) return;
		// The panel's own labelled region takes focus; the cell is the fallback.
		const region = cell.querySelector<HTMLElement>('[data-widget-region]') ?? cell;
		// Land below the sticky row, not under it.
		region.style.scrollMarginTop = `${(bar?.offsetHeight ?? 0) + 8}px`;
		if (!region.hasAttribute('tabindex')) region.setAttribute('tabindex', '-1');
		region.focus({ preventScroll: true });
		// An instant jump: no animated scroll to sit out, and nothing to reduce for reduced motion.
		region.scrollIntoView?.({ block: 'start' });
	}

	return (
		<nav
			aria-label={t('session.jump.label')}
			data-testid="session-jump-row"
			style={{
				position: 'sticky',
				top: T.space.zero,
				zIndex: 2,
				// Edge to edge across the phone page's gutters, flush with the top of the scroll pane.
				margin: `calc(-1 * ${T.space.four}) calc(-1 * ${T.space.three}) ${T.space.three}`,
				padding: `${T.space.two} ${T.space.three}`,
				background: T.bg,
				borderBottom: `1px solid ${T.bd}`,
			}}
		>
			<ul
				style={{
					display: 'flex',
					gap: T.space.two,
					margin: T.space.zero,
					padding: T.space.zero,
					listStyle: 'none',
					// Five short words fit a 390px phone; a larger text size scrolls sideways instead of
					// wrapping into a second row.
					overflowX: 'auto',
					whiteSpace: 'nowrap',
				}}
			>
				{targets.map((target) => (
					<li key={target.id} style={{ flex: '0 0 auto' }}>
						<Button
							variant="secondary"
							size="sm"
							data-testid={`session-jump-${target.id}`}
							onClick={(event: React.MouseEvent<HTMLElement>) =>
								jump(target, event.currentTarget.closest('nav'))
							}
						>
							{t(target.label)}
						</Button>
					</li>
				))}
			</ul>
		</nav>
	);
}
