import type { CSSProperties, ReactNode } from 'react';
import { createContext, useContext, useEffect, useRef } from 'react';
import { useListDetailSplit, useViewport } from './useViewport';

// The list/detail split (RC-UX-4.3): ListDetail, the pane context its subtrees read, and the focus
// handling that moves into and out of the detail pane. Re-exported from screen-kit.

/** Which pane of a split list/detail screen a subtree renders in; `null` = an ordinary full page. */
const PaneContext = createContext<'list' | 'detail' | null>(null);

/**
 * True when screen content should lay out as ONE column: on a phone, or inside a split list/detail
 * pane (RC-UX-4.3), which is phone-width by construction. Detail views branch on this rather than on
 * the viewport — at 820px the viewport says `rail`, but a character sheet in its ~480px detail pane
 * would otherwise lay out two ~200px columns and overflow them, exactly as it once did on a phone.
 */
export function useSingleColumn(): boolean {
	const viewport = useViewport();
	const pane = useContext(PaneContext);
	return viewport === 'phone' || pane !== null;
}

/** Which pane the nearest ListDetail puts this subtree in; `null` outside a split. */
export function useListDetailPane(): 'list' | 'detail' | null {
	return useContext(PaneContext);
}

/** The list pane's width once a detail is open: room for one ~230px card, never more than 360px. */
const LIST_PANE_WIDTH = 'clamp(280px, 34%, 360px)';

const paneScroll: CSSProperties = {
	minWidth: 0,
	minHeight: 0,
	overflowY: 'auto',
	overflowX: 'hidden',
	overscrollBehavior: 'contain',
};

/**
 * The rule between the panes: screen-kit's `T.bd` border token, written out so this module imports
 * nothing from screen-kit (which re-exports it).
 */
const PANE_DIVIDER = '1px solid var(--color-border)';

/** A wrapper that is only there to hold a React position: it generates no box of its own. */
export const CONTENTS: CSSProperties = { display: 'contents' };

/**
 * ListDetail — RC-UX-4.3's right detail panel contract for the list/detail screens (Characters,
 * Knowledge, Campaign, Atlas).
 *
 * Split (`useListDetailSplit`: the rail tier at ≥768px): the list keeps a column on the left and the
 * open detail takes a RIGHT panel beside it, so a tablet user moves between items without losing the
 * list. Both panes fill `<main>` (`height:100%`, the same bounded-pane contract as `/board`) and
 * scroll on their own; `<main>` itself never scrolls. The detail pane is a labelled region, and the
 * list stays mounted across open / close / switch, so its filters, scroll position and roving tab
 * stop survive. Content inside either pane reads `useSingleColumn()` as true. The detail brings its
 * own close affordance (a BackBar, a Cancel); closing it gives the list the full width back.
 *
 * With `detailKey` — the detail is something the user OPENED (a route id, an editor) — opening or
 * switching moves focus into the pane and scrolls it to the top, and closing returns focus to the
 * control that opened it. The pane is the landing spot so a screen reader announces the opened
 * item's name (the region's label) before anything inside it; an editor's autoFocused field does not
 * override that (the quest and faction editors). `keepDetailFocus` is the one opt-out: a detail that
 * exists to be typed into at once (a NEW note's body, FRICTIONLESS M5) keeps the focus it moved into
 * the pane itself.
 * Omit it for a detail that is always shown (Atlas's selected map), where following the selection
 * would pull focus out of the list on every pick.
 *
 * Not split (desktop, phone, a narrow rail window): the open detail replaces the list as a full page,
 * exactly as these screens always behaved — the wrappers below collapse to `display:contents`, so the
 * page lays out as a direct child of `<main>` the way it did before this component existed.
 *
 * BOTH modes render the same two slots in the same order. Returning a bare fragment when not split
 * made the open detail a DIFFERENT position in the tree, so crossing the split width — a tablet
 * rotating from 820×1180 to 1180×820 — unmounted the whole detail and silently threw away whatever
 * was in it: a half-typed quest, an unsaved sheet edit. Keeping the slots means a rotation only
 * re-styles the panes.
 */
export function ListDetail({
	list,
	detail,
	detailLabel,
	detailKey,
	keepDetailFocus = false,
}: {
	list: ReactNode;
	/** The open detail, or null/false when nothing is open. */
	detail: ReactNode;
	/** Accessible name of the detail region — the open item's own name. */
	detailLabel: string;
	detailKey?: string | null;
	/**
	 * Leave focus on a field the opened detail focused itself, instead of moving it to the pane. Only
	 * for a detail the user opened to type into straight away (Knowledge's new note).
	 */
	keepDetailFocus?: boolean;
}) {
	const split = useListDetailSplit();
	const open = detail !== null && detail !== undefined && detail !== false;
	const detailRef = useRef<HTMLElement>(null);
	const openerRef = useRef<HTMLElement | null>(null);
	const shownKey = useRef(detailKey ?? null);
	// Focus when this detail was asked for, read in render: by the effect, a field may have autoFocused.
	const renderedKey = useRef(detailKey ?? null);
	const focusAtOpen = useRef<Element | null>(null);
	if (renderedKey.current !== (detailKey ?? null)) {
		renderedKey.current = detailKey ?? null;
		focusAtOpen.current = typeof document === 'undefined' ? null : document.activeElement;
	}

	useEffect(() => {
		if (detailKey === undefined) return;
		const previous = shownKey.current;
		shownKey.current = detailKey;
		if (!split || previous === detailKey) return;
		const pane = detailRef.current;
		if (detailKey !== null) {
			const active = document.activeElement;
			// FRICTIONLESS M5: keep a focus the detail itself moved into the pane (a new note's body),
			// not a pane control that was already focused when the switch was asked for.
			const claimed =
				keepDetailFocus &&
				!!pane &&
				active !== pane &&
				pane.contains(active) &&
				active !== focusAtOpen.current;
			// Remember the list control that opened it — but not a link followed from INSIDE the pane
			// (a backlink), which should hand focus back to the original opener on close. When focus is
			// already inside the pane (a field the detail autoFocused), the opener is where focus was
			// when the detail was asked for.
			const opener = pane?.contains(active) ? focusAtOpen.current : active;
			if (opener instanceof HTMLElement && opener !== document.body && !pane?.contains(opener)) {
				openerRef.current = opener;
			}
			if (pane && !claimed) {
				pane.scrollTop = 0;
				pane.focus({ preventScroll: true });
			}
			return;
		}
		const opener = openerRef.current;
		openerRef.current = null;
		// Only when closing left focus nowhere (the pane's own BackBar / Cancel unmounted with it) —
		// never pull focus back from somewhere the user has since moved it.
		const active = document.activeElement;
		if (opener?.isConnected && (active === null || active === document.body)) opener.focus();
	}, [split, detailKey, keepDetailFocus]);

	return (
		<div
			data-list-detail={split ? '' : undefined}
			style={
				split
					? {
							display: 'grid',
							gridTemplateColumns: open ? `${LIST_PANE_WIDTH} minmax(0,1fr)` : 'minmax(0,1fr)',
							height: '100%',
							minHeight: 0,
						}
					: CONTENTS
			}
		>
			{/* Not split, with the detail open, the list is not rendered at all — the detail IS the page,
			    as it has always been on desktop and on a phone. */}
			{(split || !open) && (
				<div
					data-pane={split ? 'list' : undefined}
					style={
						split ? { ...paneScroll, borderInlineEnd: open ? PANE_DIVIDER : 'none' } : CONTENTS
					}
				>
					<PaneContext.Provider value={split && open ? 'list' : null}>{list}</PaneContext.Provider>
				</div>
			)}
			{open && (
				// Nameless and not focusable off the split tier: a bare <section> is generic, so the full
				// page keeps the accessibility tree it had before.
				<section
					ref={detailRef}
					tabIndex={split ? -1 : undefined}
					aria-label={(split && detailLabel) || undefined}
					data-pane={split ? 'detail' : undefined}
					style={split ? { ...paneScroll, outlineOffset: '-3px' } : CONTENTS}
				>
					<PaneContext.Provider value={split ? 'detail' : null}>{detail}</PaneContext.Provider>
				</section>
			)}
		</div>
	);
}
