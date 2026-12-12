import './play.css';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
	canShowSceneToTable,
	companionViewerFor,
	getDiceHistoryForActor,
	isPreviewActorId,
	permissionsWithPreviewActors,
	type ActorId,
	type CoreCommand,
	type CoreStateSlice,
	type DiceRollView,
} from '@dndtools/core';
import { Avatar, BottomTabBar, Button, Icon } from '../../ds';
import { T, eb, metaSize } from '../../app/screen-kit';
import { usePreviewActions, type CompanionPreviewState } from '../../app/ViewAsControl';
import { registerBackHandler } from '../../platform/backNavigation';
import { useRuntime } from '../../runtime/RuntimeContext';
import { useSession } from '../../net/SessionContext';
import { buildPlayerData, NO_SHEET_WRITES } from '../../net/viewModels';
import type { CommandRequest } from '../../net/messages';
import { JoinModal, JoinSessionButton } from '../../net/SessionPanel';
import { useViewport } from '../../app/useViewport';
import { useI18n } from '../../i18n';
import {
	ElevatedLocked,
	PvPage,
	SectionHead,
	NAV,
	NAV_ELEVATED,
	PLAYER_ACTOR_ID,
	TIER_META,
	useToasts,
	type LiveData,
} from './shared';
import { isDemoLocalVault } from '../../platform/storage/coreStore';
import { JoinFirstStage, StageSection } from './Home';
import { SceneBanner } from './SceneBanner';
import { PlayerToasts } from './Toasts';
import { PlayerNavRow } from './Navigation';
import { useNavigationInset } from './useNavigationInset';
import { SheetSection } from './Sheet';
import { critOf, DiceSection } from './Dice';
import { PartySection } from './Presence';
import { HandoutsSection } from './Handouts';
import { JournalSection } from './Journal';
import { InboxSection } from './Inbox';
import { AssistSection, AtlasSection, BestiarySection } from './Elevated';

/** Standalone actor-filtered player companion; all table writes retain core authority. */
export function PlayerView() {
	const runtime = useRuntime();
	const session = useSession();
	const [joining, setJoining] = useState(false);
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			const departingPreview = runtime.preview;
			// Route departure (including browser Back) ends this companion's preview. Defer through
			// StrictMode's cleanup/setup probe, and never clear a newer preview entered elsewhere.
			queueMicrotask(() => {
				if (!mounted.current && departingPreview && runtime.preview === departingPreview) {
					runtime.exitPreview();
				}
			});
		};
	}, [runtime]);
	// A local seed is a preview, never the identity of a fresh player device.
	const joined = session.role === 'joined' && session.client?.data != null;
	const preview = runtime.preview !== null || isDemoLocalVault();
	return (
		<>
			{joined || preview ? (
				<PlayerCompanion onJoin={() => setJoining(true)} />
			) : (
				<JoinFirstStage onJoin={() => setJoining(true)} />
			)}
			{joining && <JoinModal onClose={() => setJoining(false)} />}
		</>
	);
}

/**
 * RC-ENG-8.18 — the state a generic preview ("Any player", "Observer") reads. The reserved zero-grant
 * actor is not in the stored permissions, so every actor-scoped query would answer `unknown-actor`;
 * and the table view is copied only to participants seated when it was set (or who join later, via
 * the core's `inheritTableView`). The preview stands for a participant joining now, so it gets the
 * preview actors and, while a shareable scene is on the table, the table view as its own assignment.
 */
function genericPreviewState(state: CoreStateSlice, viewer: ActorId): CoreStateSlice {
	const permissions = permissionsWithPreviewActors(state.permissions);
	const table = state.session.tableView ?? null;
	const assignments = state.session.playerViewAssignments;
	if (
		!table ||
		assignments[viewer] ||
		!canShowSceneToTable(state.scenes.scenes[table.target.sceneId])
	)
		return { ...state, permissions };
	return {
		...state,
		permissions,
		session: {
			...state.session,
			playerViewAssignments: {
				...assignments,
				[viewer]: {
					id: `preview-table-${table.revision}`,
					playerActorId: viewer,
					target: table.target,
					deliveryStatus: 'delivered',
					deliveryReason: 'connected',
					createdBy: table.setBy,
					createdAt: table.setAt,
					updatedAt: table.setAt,
					revision: table.revision,
				},
			},
		},
	};
}

function PlayerCompanion({ onJoin }: { onJoin: () => void }) {
	const { t } = useI18n();
	const navigationRef = useNavigationInset();
	const runtime = useRuntime();
	const viewport = useViewport();
	const session = useSession();
	const { toasts, toast } = useToasts();
	const [section, setSection] = useState('stage');

	// Two data sources, one shape (PlayerData):
	//  - JOINED over P2P → the host's replicated, player-safe snapshot (never the local vault),
	//  - explicit preview or demo vault → computed locally from the
	//    actor-filtered Core, exactly as before.
	const joined = session.role === 'joined' && session.client?.data != null;
	const remoteData = session.client?.data ?? null;
	// RC-CHR-6.5 — when NOT joined, the viewer is the previewed actor: a specific player is that player
	// (their PC, their scene assignment), and generic previews use their resolved zero-grant actor.
	const viewer = joined
		? (session.client?.identity?.actorId ?? PLAYER_ACTOR_ID)
		: companionViewerFor(runtime.state.permissions, runtime.preview, PLAYER_ACTOR_ID);

	const rawState = runtime.state;
	const state = useMemo(
		() => (!joined && isPreviewActorId(viewer) ? genericPreviewState(rawState, viewer) : rawState),
		[joined, rawState, viewer],
	);
	const localData = useMemo<LiveData>(() => {
		const previewData = buildPlayerData(state, viewer, new Date().toISOString());
		return {
			...previewData,
			partyVitals: previewData.partyVitals.map((member) => ({ ...member, isSelf: false })),
		};
	}, [state, viewer]);
	const data: LiveData = joined && remoteData ? remoteData : localData;

	const role = data.role;
	// Tier index: observer 0, player 1, co-DM 2 (the elevated seat — unlocks NAV_ELEVATED). The
	// `co-dm` core role maps to the `codm` tier metadata key.
	const r = role === 'observer' ? 0 : role === 'co-dm' ? 2 : 1;
	const meta = TIER_META[role === 'co-dm' ? 'codm' : role];

	// Dice write. JOINED → send a command REQUEST to the host (which stamps our authenticated identity,
	// dispatches, and replicates the updated log back in the next snapshot); a rejection surfaces as a
	// toast. SOLO/preview → the original local dispatch, which also returns the recorded roll for crit
	// detection. Either way the roll lands in the shared, durable session log at the table.
	const rollDice = async (expression: string, label: string): Promise<DiceRollView | null> => {
		if (joined) {
			const ack = await session.requestCommand({
				type: 'dice.roll',
				payload: { expression, label },
			});
			if (!ack.ok) toast(ack.message ?? t('play.polish.rollDeclined'), 'error', 'hidden');
			return null; // the recorded roll arrives via the next replicated snapshot
		}
		const result = await runtime.dispatch({
			type: 'dice.roll',
			actorId: viewer,
			payload: { expression, label },
		});
		if (result.status === 'rejected') {
			toast(result.rejection.message, 'error', 'hidden');
			return null;
		}
		const after = getDiceHistoryForActor(runtime.state.session, runtime.state.permissions, viewer);
		const recorded = after.rolls.length > 0 ? after.rolls[after.rolls.length - 1] : null;
		const crit = recorded ? critOf(recorded) : undefined;
		if (crit === 'success') toast(t('play.polish.criticalHit'), 'success', 'sparkle');
		else if (crit === 'fail') toast(t('play.polish.criticalMiss'), 'warning', 'close');
		return recorded;
	};
	/**
	 * RC-SES-2.2 — a pressed `[[roll:...]]` inside a handout body, recorded as this player's own
	 * inline roll. Rolled from the SEED the control already drew, so the chip the presser sees and
	 * the shared log carry the same number. Returns whether it was recorded; on standby the Core
	 * refuses (no live session) and the chip says so rather than claiming the table saw it.
	 */
	const logInlineRoll = async (roll: {
		expression: string;
		seed: number;
		label?: string;
	}): Promise<boolean> => {
		const payload = {
			expression: roll.expression,
			inline: true,
			seed: roll.seed,
			...(roll.label ? { label: roll.label } : {}),
		};
		if (joined) {
			const ack = await session.requestCommand({ type: 'dice.roll', payload });
			return ack.ok;
		}
		const result = await runtime.dispatch({ type: 'dice.roll', actorId: viewer, payload });
		return result.status === 'accepted';
	};

	/**
	 * RC-SES-5.1 — roll for the DM's initiative call. The request rides the SAME path as a dice roll:
	 * JOINED → a command REQUEST the host stamps with our authenticated identity, so the DM's runtime is
	 * the authority (and refuses a character we do not hold); SOLO → the local dispatch as the viewer.
	 * Either way the core rolls the d20 — this device only declares the modifier off its sheet.
	 */
	const rollInitiative = async (): Promise<void> => {
		const call = data.initiativeCall;
		if (!call?.combatantId) return;
		const combatantId = call.combatantId;
		const payload = { combatantId, kind: 'initiative', roll: { modifier: call.modifier } };
		if (joined) {
			const ack = await session.requestCommand({ type: 'combat.apply-resource', payload });
			if (ack.ok) toast(t('play.initiative.sent'), 'success', 'dice');
			else toast(ack.message ?? t('play.initiative.declined'), 'error', 'hidden');
			return;
		}
		const result = await runtime.dispatch({
			type: 'combat.apply-resource',
			actorId: viewer,
			payload,
		});
		if (result.status === 'rejected') {
			toast(result.rejection.message, 'error', 'hidden');
			return;
		}
		const total = runtime.state.session.combat.combatants[combatantId]?.statBlock.initiative;
		toast(
			total === undefined ? t('play.initiative.sent') : t('play.initiative.rolledToast', { total }),
			'success',
			'dice',
		);
	};

	/**
	 * RC-CHR-6.1 — a write from the Sheet section. JOINED → a command REQUEST: the host stamps our
	 * authenticated identity and the core's owner authority decides. PREVIEW → a local dispatch as the
	 * viewer. Either way a refusal says why in a toast; the Sheet then leaves its numbers alone.
	 */
	const writeSheet = async (command: CommandRequest): Promise<boolean> => {
		if (joined) {
			const ack = await session.requestCommand(command);
			if (!ack.ok) toast(ack.message ?? t('play.sheet.writeDeclined'), 'error', 'hidden');
			return ack.ok;
		}
		const result = await runtime.dispatch({ ...command, actorId: viewer } as CoreCommand);
		if (result.status === 'rejected') {
			toast(result.rejection.message, 'error', 'hidden');
			return false;
		}
		return true;
	};
	// What the Sheet may offer: the core's answer for this viewer, except that a read-only preview takes
	// every write (RC-CHR-4.3), so it offers none. A host that predates the field offers none either.
	const sheetWrites =
		!joined && runtime.readOnly ? NO_SHEET_WRITES : (data.sheetWrites ?? NO_SHEET_WRITES);

	// Resolve a roller's display name. Joined devices have no full roster, so map self → t('play.polish.you') and fall
	// back to the presence roster / the roll's own attribution; solo reads the local actor roster.
	const actorName = (id: string): string => {
		if (joined && id === viewer) return t('play.polish.you');
		if (joined) {
			const entry = session.client?.presence.find((p) => p.actorId === id);
			return entry?.displayName ?? t('play.polish.player');
		}
		return runtime.state.permissions.actors[id]?.displayName ?? t('play.polish.player');
	};

	// Presence wiring. Shared only over a LIVE joined transport; the beat is a dedicated side-channel
	// message (never a command request). The host's `presence` broadcast echoes our own entry back —
	// that echo is the table-visible truth StageSection reconciles its optimistic state from.
	const presenceShared = joined && session.client?.status === 'live';
	const selfPresence = presenceShared
		? (session.client?.presence.find((p) => p.actorId === viewer) ?? null)
		: null;
	const sendPresence = (hand: boolean, ready: boolean) => {
		if (!presenceShared) return;
		session.sendPresenceBeat({ status: 'online', hand, ready });
	};

	const allItems = [...NAV, ...NAV_ELEVATED];
	const allowedIds = allItems.filter((n) => r >= n.min).map((n) => n.id);
	const current = section === 'more' || allowedIds.includes(section) ? section : 'stage';
	const selectSection = (id: string) => {
		const item = allItems.find((item) => item.id === id);
		if (item && r < item.min) {
			toast(
				t('play.nav.lockedPermissionToast', {
					section: t(item.label),
					tier: t(TIER_META.player.label),
				}),
				'info',
				'hidden',
			);
			return;
		}
		setSection(id);
		document.getElementById('player-main')?.focus();
	};

	let body: ReactNode;
	if (current === 'more')
		body = (
			<PvPage>
				<SectionHead title={t('play.nav.more')} />
				<div className="player-view-more">
					{NAV.slice(4).map((n) => (
						<PlayerNavRow
							key={n.id}
							n={n}
							locked={r < n.min}
							current={current}
							setSection={selectSection}
							toast={toast}
						/>
					))}
					<h2>{t('play.nav.elevated')}</h2>
					{NAV_ELEVATED.map((n) => (
						<PlayerNavRow
							key={n.id}
							n={n}
							locked={r < n.min}
							current={current}
							setSection={selectSection}
							toast={toast}
						/>
					))}
				</div>
			</PvPage>
		);
	else if (current === 'stage')
		body = (
			<StageSection
				data={data}
				r={r}
				toast={toast}
				presenceShared={presenceShared}
				selfPresence={selfPresence}
				onPresence={sendPresence}
				onRollInitiative={rollInitiative}
			/>
		);
	else if (current === 'sheet')
		body = <SheetSection data={data} writes={sheetWrites} actorId={viewer} onWrite={writeSheet} />;
	else if (current === 'dice')
		body = (
			<DiceSection
				rolls={data.diceRolls}
				sessionActive={data.sessionActive}
				viewer={joined ? viewer : ''}
				actorName={actorName}
				onRoll={rollDice}
				initiativeCall={data.initiativeCall}
				onRollInitiative={rollInitiative}
			/>
		);
	else if (current === 'party') body = <PartySection data={data} />;
	else if (current === 'handouts')
		body = <HandoutsSection data={data} onInlineRoll={logInlineRoll} />;
	else if (current === 'journal') body = <JournalSection data={data} />;
	else if (current === 'inbox') body = <InboxSection data={data} />;
	// ELEVATED (Co-DM tier) — real DM-grade panels, fed by `data.elevated` (present only for a co-DM).
	else if (current === 'atlas') body = <AtlasSection data={data} />;
	else if (current === 'bestiary') body = <BestiarySection data={data} />;
	else if (current === 'assist') body = <AssistSection data={data} />;
	else {
		const lockedItem = NAV_ELEVATED.find((n) => n.id === current);
		body = <ElevatedLocked label={lockedItem ? t(lockedItem.label) : t('play.locked.badge')} />;
	}

	return (
		<div
			className="player-view-shell"
			style={{
				width: '100%',
				minWidth: 0,
				minHeight: '100%',
				display: 'flex',
				background:
					'radial-gradient(140% 100% at 50% -10%, color-mix(in srgb, var(--color-accent) 6%, var(--color-bg)) 0%, var(--color-bg) 60%)',
				color: T.ink,
				font: `14px ${T.sans}`,
			}}
		>
			{/* main column */}
			<div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
				<header
					className="player-view-toolbar"
					style={{
						display: 'flex',
						alignItems: 'center',
						flexWrap: 'wrap',
						gap: T.space.three,
						padding:
							viewport === 'phone'
								? `${T.space.three} ${T.space.four}`
								: `${T.space.three} ${T.space.eight}`,
						borderBottom: `1px solid ${T.bd}`,
						background: 'color-mix(in srgb, var(--color-surface) 55%, transparent)',
					}}
				>
					<a
						href="#player-main"
						data-skip-link="true"
						// HashRouter: the hash IS the route, so following this href would rewrite `#/play`.
						// Move focus ourselves, exactly as AppShell's skip link does.
						onClick={(e) => {
							e.preventDefault();
							document.getElementById('player-main')?.focus();
						}}
						style={{
							position: 'fixed',
							left: 8,
							top: -48,
							zIndex: 100,
							padding: `${T.space.two} ${T.space.three}`,
							borderRadius: T.radius.md,
							background: 'var(--color-accent)',
							color: 'var(--color-accent-foreground)',
							font: `600 13px ${T.sans}`,
							textDecoration: 'none',
							transition: 'top var(--duration-fast) var(--easing-standard)',
						}}
						onFocus={(e) => (e.currentTarget.style.top = '8px')}
						onBlur={(e) => (e.currentTarget.style.top = '-48px')}
					>
						{t('shell.skipToContent')}
					</a>
					<span
						style={{
							display: 'inline-flex',
							alignItems: 'center',
							gap: T.space.two,
							padding: `${T.space.oneHalf} ${T.space.three}`,
							borderRadius: T.radius.xl,
							background: T.accSub,
							border: `1px solid ${T.accBd}`,
						}}
					>
						<Icon name={meta.icon} size={15} color={T.acc} />
						<span style={{ font: `600 12.5px ${T.sans}`, color: T.acc }}>
							{joined ? t(meta.label) : t('play.join.preview', { name: data.displayName })}
						</span>
					</span>
					<span style={{ font: `12.5px ${T.sans}`, color: T.sub, flex: 1, minWidth: 0 }}>
						{t(meta.blurb)}
					</span>
					<JoinSessionButton onOpen={onJoin} />
					<span style={{ display: 'inline-flex', alignItems: 'center', gap: T.space.oneHalf }}>
						<span
							style={{
								width: 8,
								height: 8,
								borderRadius: T.radius.full,
								background: presenceShared ? 'var(--color-status-success-text)' : T.ter,
							}}
						/>
						<span style={{ font: `12px ${T.sans}`, color: T.ter }}>
							{presenceShared
								? t('play.polish.connected')
								: !joined && data.live
									? t('play.polish.localLive')
									: t('play.polish.disconnected')}
						</span>
					</span>
				</header>
				{!joined && runtime.preview && <PreviewExitBanner label={runtime.preview.label} />}
				<SceneBanner card={data.activeSceneCard} />
				<main id="player-main" tabIndex={-1} style={{ flex: 1, minWidth: 0 }}>
					{body}
				</main>
			</div>

			{/* sidebar */}
			<aside
				ref={navigationRef}
				className="player-view-sidebar"
				style={{
					order: -1,
					width: 248,
					flex: '0 0 auto',
					display: 'flex',
					flexDirection: 'column',
					borderRight: `1px solid ${T.bd}`,
					background: 'color-mix(in srgb, var(--color-surface) 60%, transparent)',
					backdropFilter: 'blur(4px)',
					position: 'sticky',
					top: 'var(--native-titlebar-height)',
					height: 'var(--app-viewport-height)',
				}}
			>
				<div className="player-view-bottom-tabs">
					<BottomTabBar
						aria-label={t('play.nav.label')}
						items={[
							...NAV.slice(0, 4).map((n) => ({
								key: n.id,
								icon: n.icon,
								label: t(n.id === 'sheet' ? 'play.nav.sheetTab' : n.label),
							})),
							{ key: 'more', icon: 'more', label: t('play.nav.more') },
						]}
						active={NAV.slice(0, 4).some((n) => n.id === current) ? current : 'more'}
						onSelect={selectSection}
					/>
				</div>
				<div className="player-view-desktop-nav">
					<div
						className="player-view-brand"
						style={{
							padding: `${T.space.four} ${T.space.four} ${T.space.three}`,
							borderBottom: `1px solid ${T.bd}`,
						}}
					>
						<div style={{ display: 'flex', alignItems: 'center', gap: T.space.two }}>
							<div
								style={{
									width: 34,
									height: 34,
									borderRadius: T.radius.lg,
									background: T.acc,
									color: T.accFg,
									display: 'flex',
									alignItems: 'center',
									justifyContent: 'center',
									font: `700 16px ${T.sans}`,
								}}
							>
								P
							</div>
							<div className="player-view-brand-copy" style={{ minWidth: 0 }}>
								<div style={{ font: `700 14px ${T.sans}`, color: T.ink, lineHeight: 1.1 }}>
									{t('play.brand')}
								</div>
								<div style={{ font: `${metaSize(11)} ${T.sans}`, color: T.ter }}>
									{t(data.live ? 'play.sessionLive' : 'play.standby')}
								</div>
							</div>
						</div>
					</div>
					<nav
						className="player-view-nav"
						aria-label={t('play.nav.label')}
						style={{
							flex: 1,
							overflow: 'auto',
							padding: `${T.space.three} ${T.space.two}`,
							display: 'flex',
							flexDirection: 'column',
							gap: T.space.half,
						}}
					>
						{NAV.map((n) => (
							<PlayerNavRow
								key={n.id}
								n={n}
								locked={r < n.min}
								current={current}
								setSection={setSection}
								toast={toast}
							/>
						))}
						<div
							className="player-view-elevated-label"
							style={{
								...eb,
								padding: `${T.space.three} ${T.space.three} ${T.space.oneHalf}`,
								display: 'flex',
								alignItems: 'center',
								gap: T.space.oneHalf,
							}}
						>
							<span>{t('play.nav.elevated')}</span>
							<span style={{ flex: 1, height: 1, background: T.bd }} />
							{r < 2 && <Icon name="hidden" size={13} color={T.ter} />}
						</div>
						{NAV_ELEVATED.map((n) => (
							<PlayerNavRow
								key={n.id}
								n={n}
								locked={r < n.min}
								current={current}
								setSection={setSection}
								toast={toast}
							/>
						))}
					</nav>
					<div
						className="player-view-footer"
						style={{ padding: T.space.three, borderTop: `1px solid ${T.bd}` }}
					>
						<div
							style={{
								display: 'flex',
								alignItems: 'center',
								gap: T.space.two,
								padding: T.space.three,
								borderRadius: T.radius.lg,
								background: T.alt,
								border: `1px solid ${T.bd}`,
							}}
						>
							<Avatar name={data.displayName} size="sm" ring="none" />
							<div style={{ flex: 1, minWidth: 0 }}>
								<div
									style={{
										font: `600 12.5px ${T.sans}`,
										color: T.ink,
										overflow: 'hidden',
										textOverflow: 'ellipsis',
										whiteSpace: 'nowrap',
									}}
								>
									{data.displayName}
								</div>
								<div style={{ font: `${metaSize(11)} ${T.sans}`, color: T.ter }}>
									{t(meta.role)}
								</div>
							</div>
						</div>
					</div>
				</div>
			</aside>

			<PlayerToasts toasts={toasts} />
		</div>
	);
}

/**
 * RC-CHR-6.5 — the GM's way out of a companion preview. It names who is previewed and ends the preview
 * from its button, Escape or Android Back, returning to the shell route the preview was opened from.
 * It sits after the header so the companion's own reading and Tab order are the player's.
 */
function PreviewExitBanner({ label }: { label: string }) {
	const { t } = useI18n();
	const actions = usePreviewActions();
	const navigate = useNavigate();
	const location = useLocation();
	const from = (location.state as Partial<CompanionPreviewState> | null)?.previewFrom;
	// The listeners below are bound once; they read the latest exit through this ref.
	const exitRef = useRef(() => {});
	exitRef.current = () => {
		actions.exit();
		if (from) navigate(from, { replace: true });
	};
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
			// A dialog or sheet open on top owns this Escape; closing it must not also end preview.
			if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
			e.preventDefault();
			exitRef.current();
		};
		window.addEventListener('keydown', onKey);
		const unregister = registerBackHandler('overlay', () => {
			exitRef.current();
			return true;
		});
		return () => {
			window.removeEventListener('keydown', onKey);
			unregister();
		};
	}, []);
	const title = t('viewAs.previewingAs', { label });
	return (
		<section
			aria-label={title}
			data-testid="companion-preview-banner"
			style={{
				display: 'flex',
				alignItems: 'center',
				flexWrap: 'wrap',
				gap: T.space.three,
				padding: `${T.space.two} ${T.space.four}`,
				background: T.accSub,
				borderBottom: `1px solid ${T.accBd}`,
			}}
		>
			<Icon name="visibility-players" size="sm" color={T.acc} />
			<div style={{ flex: '1 1 14rem', minWidth: 0 }}>
				<p style={{ margin: 'var(--space-0)', font: `600 var(--text-sm) ${T.sans}`, color: T.ink }}>
					{title}
				</p>
				<p style={{ margin: 'var(--space-0)', font: `var(--text-xs) ${T.sans}`, color: T.sub }}>
					{t('viewAs.companionNote')}
				</p>
			</div>
			<Button
				variant="secondary"
				size="sm"
				icon="close"
				aria-keyshortcuts="Escape"
				onClick={() => exitRef.current()}
				style={{ minHeight: 'var(--space-12)', minWidth: 'var(--space-12)' }}
			>
				{t('viewAs.exit')}
			</Button>
		</section>
	);
}
