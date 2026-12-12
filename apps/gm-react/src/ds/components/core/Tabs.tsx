import { dsCopy } from '../../copy';

export type TabItem = string | { id: string; label: string; icon?: string; disabled?: boolean };

export interface TabsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'onChange'> {
	idBase?: string;
	tabs: TabItem[];
	/** Active tab id. */
	value: string;
	onChange?: (id: string) => void;
}

import React from 'react';
import { Icon } from './Icon';

/**
 * Tabs — segmented in-surface navigation (e.g. workflow modes, scene tabs). Controlled via
 * `value` / `onChange`; the active tab carries the gold underline + primary text.
 *
 * Pass `idBase` to complete the ARIA tabs pattern: each tab then gets an `id` plus an
 * `aria-controls` pointing at its panel, and the consumer spreads `tabPanelProps(idBase, id)` onto
 * the body it renders for the active tab. Without `idBase` nothing is emitted, so a consumer that
 * has not been wired up never advertises an `aria-controls` target that does not exist.
 */

/** The width of the fade over an end of the row that hides tabs: `--space-6`. */
const FADE_PX = 24;

/**
 * Scroll a tab row sideways just far enough to show `tab` whole, clear of the end fades. Measured
 * from the two boxes, so it holds in a right-to-left row too (where `scrollLeft` counts down from 0),
 * and it never scrolls the page the way `scrollIntoView` would. At either end the browser clamps the
 * scroll, so the first and last tabs sit flush with the row's edges.
 */
export function revealTab(list: HTMLElement | null, tab: HTMLElement | null | undefined): void {
	if (!list || !tab || list.scrollWidth <= list.clientWidth) return;
	const row = list.getBoundingClientRect();
	const box = tab.getBoundingClientRect();
	if (box.left < row.left + FADE_PX) list.scrollLeft -= row.left + FADE_PX - box.left;
	else if (box.right > row.right - FADE_PX) list.scrollLeft += box.right - (row.right - FADE_PX);
}

/** Which ends of a tab row have tabs scrolled out of view, in reading order. */
function hiddenEnds(list: HTMLElement): { start: boolean; end: boolean; rtl: boolean } {
	const rtl = getComputedStyle(list).direction === 'rtl';
	const max = list.scrollWidth - list.clientWidth;
	if (max <= 1) return { start: false, end: false, rtl };
	// `scrollLeft` runs 0…max left-to-right, and 0…-max in a right-to-left row.
	const offset = Math.abs(list.scrollLeft);
	return { start: offset > 1, end: offset < max - 1, rtl };
}

/** Sanitise a tab id into an HTML id fragment (spaces/punctuation would break aria-controls). */
const idPart = (raw: string) => String(raw).replace(/[^A-Za-z0-9_-]/g, '-');

/** Props for the panel that a tab controls. Spread onto the element rendered for the active tab. */
export function tabPanelProps(idBase: string | undefined, tabId: string) {
	if (!idBase) return {};
	return {
		role: 'tabpanel' as const,
		id: `${idPart(idBase)}-panel-${idPart(tabId)}`,
		'aria-labelledby': `${idPart(idBase)}-tab-${idPart(tabId)}`,
	};
}

export function Tabs({ tabs = [], value, onChange, style, idBase, ...rest }: TabsProps) {
	const refs = React.useRef<(HTMLButtonElement | null)[]>([]);
	const listRef = React.useRef<HTMLDivElement>(null);
	// UX third pass (ux-review item 8) — a tab row that does not fit SCROLLS sideways instead of
	// wrapping into a second row under one underline (Story's and Characters' tabs did at 390px).
	// The ends that hide tabs fade out, so the row says there is more; arrow keys still reach every
	// tab, and the focused or selected tab is scrolled into view.
	const [hidden, setHidden] = React.useState({ start: false, end: false, rtl: false });
	const measure = React.useCallback(() => {
		const list = listRef.current;
		if (!list) return;
		const next = hiddenEnds(list);
		setHidden((prev) =>
			prev.start === next.start && prev.end === next.end && prev.rtl === next.rtl ? prev : next,
		);
	}, []);
	const normalized = tabs.map((tab) =>
		typeof tab === 'string' ? { id: tab, label: tab, disabled: false } : tab,
	);
	const selectedIndex = normalized.findIndex((tab) => tab.id === value && !tab.disabled);
	const tabStopIndex =
		selectedIndex >= 0 ? selectedIndex : normalized.findIndex((tab) => !tab.disabled);

	const moveFocus = (from: number, direction: number) => {
		if (normalized.length === 0) return;
		for (let offset = 1; offset <= normalized.length; offset += 1) {
			const index = (from + direction * offset + normalized.length) % normalized.length;
			if (normalized[index]?.disabled) continue;
			refs.current[index]?.focus();
			void (onChange && onChange(normalized[index].id));
			return;
		}
	};

	// The row overflows when its tabs outgrow it, not only when it shrinks: a label that changes (a
	// locale switch) or a web font that loads after mount widens the tabs inside a row whose own box
	// stays the same size. So each tab is observed as well as the row.
	const tabKey = normalized.map((tab) => tab.id).join('\u0000');
	React.useEffect(() => {
		const list = listRef.current;
		revealTab(list, refs.current[selectedIndex]);
		measure();
		if (!list || typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(measure);
		observer.observe(list);
		for (const tab of refs.current.slice(0, normalized.length)) if (tab) observer.observe(tab);
		return () => observer.disconnect();
	}, [selectedIndex, measure, normalized.length, tabKey]);

	// A fade over each end that hides tabs, running from the row's start to its end.
	const fade = (on: boolean) => (on ? 'var(--space-6)' : '0px');
	const mask =
		hidden.start || hidden.end
			? `linear-gradient(to ${hidden.rtl ? 'left' : 'right'}, transparent 0, black ${fade(hidden.start)}, black calc(100% - ${fade(hidden.end)}), transparent 100%)`
			: undefined;

	return (
		<div
			ref={listRef}
			onScroll={measure}
			role="tablist"
			// A fallback only: `{...rest}` is spread AFTER this, so every call site names its own tablist
			// (seven of them are live, and they all used to announce as an identical "Sections").
			aria-label={dsCopy['ds.tabs.sections']}
			aria-orientation="horizontal"
			style={{
				display: 'flex',
				flexWrap: 'nowrap',
				gap: 'var(--space-1)',
				maxWidth: '100%',
				minWidth: 0,
				// A scroll container's automatic minimum size is 0, so in a height-bounded column (the
				// scene editor's phone inspector) the row would shrink to a sliver and the panel below
				// would cover its tabs. It may shrink sideways and scroll, never below its own height.
				minHeight: 'max-content',
				overflowX: 'auto',
				overflowY: 'hidden',
				overscrollBehaviorX: 'contain',
				scrollbarWidth: 'thin',
				// The row's rule is an inset shadow, not a border: a scroll container clips at its
				// padding box, so the active tab's underline could no longer overlap a border below it.
				boxShadow: 'inset 0 -1px 0 var(--color-border)',
				maskImage: mask,
				WebkitMaskImage: mask,
				...style,
			}}
			{...rest}
		>
			{normalized.map((t, index) => {
				const { id, label } = t;
				const icon = t.icon;
				const active = id === value;
				return (
					<button
						key={id}
						ref={(node) => {
							refs.current[index] = node;
						}}
						role="tab"
						type="button"
						id={idBase ? `${idPart(idBase)}-tab-${idPart(id)}` : undefined}
						aria-controls={idBase ? `${idPart(idBase)}-panel-${idPart(id)}` : undefined}
						aria-selected={active}
						tabIndex={index === tabStopIndex ? 0 : -1}
						disabled={t.disabled}
						onClick={() => onChange && onChange(id)}
						onFocus={(event) => revealTab(listRef.current, event.currentTarget)}
						// The `transition: color` below promised a hover that could never happen: there is no
						// global `button:hover` rule in this app and an inline style cannot express one, so an
						// inactive tab gave no pointer feedback at all across all seven live tablists.
						onMouseEnter={(event) => {
							if (!t.disabled && !active)
								event.currentTarget.style.color = 'var(--color-text-primary)';
						}}
						onMouseLeave={(event) => {
							if (!t.disabled && !active)
								event.currentTarget.style.color = 'var(--color-text-secondary)';
						}}
						onKeyDown={(event) => {
							if (event.key === 'ArrowRight') {
								event.preventDefault();
								moveFocus(index, 1);
							} else if (event.key === 'ArrowLeft') {
								event.preventDefault();
								moveFocus(index, -1);
							} else if (event.key === 'Home' || event.key === 'End') {
								event.preventDefault();
								const target = event.key === 'Home' ? -1 : 0;
								moveFocus(target, event.key === 'Home' ? 1 : -1);
							}
						}}
						style={{
							display: 'inline-flex',
							flex: '0 0 auto',
							minWidth: 'var(--density-touch-target, 0)',
							minHeight: 'var(--density-touch-target, auto)',
							alignItems: 'center',
							gap: 'var(--space-1-5)',
							padding: 'var(--space-2) var(--space-3)',
							background: 'transparent',
							border: 'none',
							borderBottom: `2px solid ${active ? 'var(--color-accent)' : 'transparent'}`,
							// Drawn inside the tab: the scrolling row would clip a ring drawn outside it.
							outlineOffset: 'calc(-1 * (var(--focus-ring-width) + var(--focus-ring-offset)))',
							color: active ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
							fontFamily: 'var(--font-sans)',
							fontSize: 'var(--text-sm)',
							fontWeight: active ? 'var(--font-weight-semibold)' : 'var(--font-weight-medium)',
							cursor: t.disabled ? 'not-allowed' : 'pointer',
							opacity: t.disabled ? 0.45 : 1,
							transition: 'color var(--duration-fast) var(--easing-standard)',
							whiteSpace: 'nowrap',
						}}
					>
						{icon && <Icon name={icon} size="sm" />}
						{label}
					</button>
				);
			})}
		</div>
	);
}
