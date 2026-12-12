import {
	Component,
	Suspense,
	lazy,
	useEffect,
	useRef,
	useState,
	type CSSProperties,
	type ReactNode,
} from 'react';
// HashRouter (not BrowserRouter): the static build is served by Electron's `dndtools://app` protocol
// as well as CloudFront/Vite. Hash routing keeps deep links inside that single static entry document
// in every runtime; the only web-visible difference is a cosmetic `#` in the URL.
import {
	HashRouter,
	Navigate,
	Route,
	Routes,
	parsePath,
	useLocation,
	useNavigate,
} from 'react-router-dom';
import { isLiveScene } from '@dndtools/core';
import { RuntimeProvider, useRuntime } from './runtime/RuntimeContext';
import { useProductAnalytics } from './cloud/useAnalytics';
import type { SceneRuntime } from './runtime/SceneRuntime';
import type { VaultBackup } from './platform/backup';
import { AuthProvider } from './cloud/AuthContext';
import { EntitlementsProvider } from './cloud/entitlements';
import { CloudSyncProvider } from './cloud/CloudSyncContext';
import { SessionProvider } from './net/SessionContext';
import { ensureAudioPlayback } from './runtime/audio-playback';
import { ensureSfxEvents } from './runtime/sfx-events';
import { ensureCombatAudioAutomation } from './runtime/combat-audio-automation';
import { AppShell } from './app/AppShell';
import { AppSystemProvider } from './app/SystemContext';
import { activeSectionId, sectionLabelKey } from './app/nav';
import { useScreenRouteName } from './screens/screen/useScreens';
import { TitleFromHeading, useDocumentTitle } from './app/screen-kit';
import { ComingSoon } from './app/ComingSoon';
import { isComingSoon } from './app/releaseScope';
import { useI18n } from './i18n';
import { ONBOARDED_KEY, REPLAY_EVENT, readStorage } from './app/onboarding/shared';
import { CommandCenter } from './screens/CommandCenter';
import { SceneDisplay } from './screens/SceneDisplay';
import { PlatformLifecycle } from './platform/PlatformLifecycle';
import { ScreenRouteAliases } from './screens/screen/routeAliases';
import { screenPath } from './screens/screen/screenModel';
import { registerBackHandler } from './platform/backNavigation';
import { followCampaignIdentity } from './platform/storage/coreStore';

// Route-level code-splitting: every section except the landing Command Center is a lazy chunk, so
// the boot bundle carries only the shell + hub and each surface loads on first visit (all behind
// the one <Suspense> below — same Boot fallback everywhere). `/play` (PlayerView) brings its OWN
// chrome, so it mounts OUTSIDE <AppShell>; `/player` is the in-shell player section.
// The first-run overlay (its steps, copy and consent screens) is loaded only for a vault that has
// not completed setup, or when Settings fires "Replay setup"; a returning DM's boot never fetches it.
const Onboarding = lazy(() => import('./app/Onboarding').then((m) => ({ default: m.Onboarding })));
const ScenesCreator = lazy(() =>
	import('./screens/ScenesCreator').then((m) => ({ default: m.ScenesCreator })),
);
const SceneCards = lazy(() =>
	import('./screens/SceneCardsPanel').then((m) => ({ default: m.SceneCardsPage })),
);
const SceneEditor = lazy(() =>
	import('./screens/sceneEditor').then((m) => ({ default: m.SceneEditor })),
);
// RC-CAN-7.3 / ADR-041 — `/screen/:id` renders any screen; `/board` resolves to the GM screen's.
const loadScreenView = () => import('./screens/screen/ScreenView');
// RC-ENG-3.2 — routes render only once the vault has loaded, so a cold open of a screen fetched its
// chunk after hydration. Start it now instead; it downloads while the vault loads. Its deepest import
// chains (board → widget bodies → map canvas) start alongside it rather than one level at a time.
if (/^#\/(?:board|screen\/)/.test(window.location.hash)) {
	void loadScreenView();
	void import('./screens/Board');
	void import('./app/widget-bodies');
	void import('./app/map/canvas/MapCanvas');
}
const ScreenView = lazy(() => loadScreenView().then((m) => ({ default: m.ScreenView })));
const BoardAlias = lazy(() => loadScreenView().then((m) => ({ default: m.BoardAlias })));
const Session = lazy(() => import('./screens/session').then((m) => ({ default: m.Session })));
const Characters = lazy(() =>
	import('./screens/characters').then((m) => ({ default: m.Characters })),
);
const Atlas = lazy(() => import('./screens/atlas').then((m) => ({ default: m.Atlas })));
const Campaign = lazy(() => import('./screens/Campaign').then((m) => ({ default: m.Campaign })));
// RC-KNW-3.1 — the calendar editor is a sub-route of Story, not a nav section of its own.
const CampaignCalendar = lazy(() =>
	import('./screens/campaign/Calendar').then((m) => ({ default: m.Calendar })),
);
// RC-KNW-3.3 — likewise the relationship editor.
const CampaignRelationships = lazy(() =>
	import('./screens/campaign/Relationships').then((m) => ({ default: m.Relationships })),
);
const Knowledge = lazy(() => import('./screens/knowledge').then((m) => ({ default: m.Knowledge })));
const Settings = lazy(() => import('./screens/settings').then((m) => ({ default: m.Settings })));
const Graph = lazy(() => import('./screens/Graph').then((m) => ({ default: m.Graph })));
const GraphRepair = lazy(() =>
	import('./screens/graph/Repair').then((m) => ({ default: m.Repair })),
);
const Audio = lazy(() => import('./screens/audio').then((m) => ({ default: m.Audio })));
const Extensions = lazy(() =>
	import('./screens/extensions').then((m) => ({ default: m.Extensions })),
);
const Community = lazy(() => import('./screens/community').then((m) => ({ default: m.Community })));
const Tools = lazy(() => import('./screens/Tools').then((m) => ({ default: m.Tools })));
const Player = lazy(() => import('./screens/player').then((m) => ({ default: m.Player })));
const Upgrade = lazy(() => import('./screens/Upgrade').then((m) => ({ default: m.Upgrade })));
const PlayerView = lazy(() => import('./screens/play').then((m) => ({ default: m.PlayerView })));
const Join = lazy(() => import('./screens/Join').then((m) => ({ default: m.Join })));
const Privacy = lazy(() => import('./screens/legal/Privacy').then((m) => ({ default: m.Privacy })));
const Terms = lazy(() => import('./screens/legal/Terms').then((m) => ({ default: m.Terms })));
const WikiReader = lazy(() =>
	import('./screens/WikiReader').then((m) => ({ default: m.WikiReader })),
);
// Like window.__rt, both the import and route must disappear from production.
const DsGallery = import.meta.env.DEV
	? lazy(() => import('./screens/DsGallery').then((m) => ({ default: m.DsGallery })))
	: null;

// RC-DSN-3.1 — the empty-state illustration gallery is a design reference, not a surface. It is
// DEV-only: `import.meta.env.DEV` is statically false in a production build, so the route and its
// chunk are tree-shaken out (the same guard as the `__rt` test seam).
const IllustrationGallery = import.meta.env.DEV
	? lazy(() =>
			import('./ds/illustrations/IllustrationGallery').then((m) => ({
				default: m.IllustrationGallery,
			})),
		)
	: null;
const CENTERED: CSSProperties = {
	display: 'flex',
	flexDirection: 'column',
	alignItems: 'center',
	justifyContent: 'center',
	gap: 16,
	height: 'var(--app-viewport-height)',
	width: '100%',
	boxSizing: 'border-box',
	overflowY: 'auto',
	padding:
		'max(24px, var(--safe-area-top, 0px)) max(24px, var(--safe-area-right, 0px)) max(24px, var(--safe-area-bottom, 0px)) max(24px, var(--safe-area-left, 0px))',
	textAlign: 'center',
	background: 'var(--color-bg)',
	color: 'var(--color-text-secondary)',
	fontFamily: 'var(--font-sans)',
	fontSize: 'var(--text-sm)',
};

/** A calm, chrome-less boot/suspense state shown until the first core load resolves (and while a
 * lazy surface is fetched) so nothing renders against an empty, un-seeded slice. */
function Boot() {
	return (
		<div
			style={{ ...CENTERED, color: 'var(--color-text-tertiary)' }}
			role="status"
			aria-live="polite"
		>
			Loading your vault…
		</div>
	);
}

/** A recoverable failure surface with a retry/reload action, used for both a thrown initial load
 * (Dexie unavailable / corrupt slice) and an uncaught render error (the ErrorBoundary fallback). */
function FailScreen({
	title,
	detail,
	actionLabel,
	onAction,
	secondaryActionLabel,
	onSecondaryAction,
	busy = false,
	extra,
}: {
	title: string;
	detail?: string | null;
	actionLabel: string;
	onAction: () => void;
	secondaryActionLabel?: string;
	onSecondaryAction?: () => void;
	busy?: boolean;
	extra?: ReactNode;
}) {
	return (
		<div style={CENTERED} role="alert">
			<div
				style={{ fontSize: 'var(--text-lg)', fontWeight: 600, color: 'var(--color-text-primary)' }}
			>
				{title}
			</div>
			{detail ? (
				<div style={{ maxWidth: 420, color: 'var(--color-text-tertiary)' }}>{detail}</div>
			) : null}
			<div
				style={{
					display: 'flex',
					flexWrap: 'wrap',
					justifyContent: 'center',
					gap: 10,
					marginTop: 4,
				}}
			>
				<button
					type="button"
					disabled={busy}
					onClick={onAction}
					style={{
						minHeight: 48,
						padding: '8px 18px',
						borderRadius: 'var(--radius-md, 6px)',
						border: '1px solid var(--color-border)',
						background: 'var(--color-accent)',
						color: 'var(--color-accent-foreground)',
						font: '600 13px var(--font-sans)',
						cursor: busy ? 'wait' : 'pointer',
					}}
				>
					{actionLabel}
				</button>
				{secondaryActionLabel && onSecondaryAction ? (
					<button
						type="button"
						disabled={busy}
						onClick={onSecondaryAction}
						style={{
							minHeight: 48,
							padding: '8px 18px',
							borderRadius: 'var(--radius-md, 6px)',
							border: '1px solid var(--color-border)',
							background: 'var(--color-surface)',
							color: 'var(--color-text-primary)',
							font: '600 13px var(--font-sans)',
							cursor: busy ? 'wait' : 'pointer',
						}}
					>
						{secondaryActionLabel}
					</button>
				) : null}
			</div>
			{extra}
		</div>
	);
}

function vaultLoadFailureDetail(error: string | null): string {
	if (/newer app version|upgrade the app/i.test(error ?? '')) {
		return 'This vault was saved by a newer Lamplight version. Update the app, then try again. Your local data was not changed.';
	}
	if (/damaged|operation history|invalid schema|migration snapshot/i.test(error ?? '')) {
		return 'Lamplight found invalid local vault data and stopped before changing it. You can restore a known-good local backup below.';
	}
	return 'Lamplight could not access local storage. Close any other app windows, check that storage is available, then try again. Your local data was not erased.';
}

/** Recovery must remain available even when the normal Settings screen cannot mount. The selected
 * file is size-bounded and validated completely before this screen offers the destructive action. */
function VaultLoadFailure({ runtime }: { runtime: SceneRuntime }) {
	const [pendingBackup, setPendingBackup] = useState<VaultBackup | null>(null);
	const [busy, setBusy] = useState(false);
	const [recoveryError, setRecoveryError] = useState<string | null>(null);
	const busyRef = useRef(busy);
	busyRef.current = busy;
	useEffect(() => {
		if (!pendingBackup) return undefined;
		return registerBackHandler('overlay', () => {
			if (!busyRef.current) setPendingBackup(null);
			return true;
		});
	}, [pendingBackup]);

	const pickBackup = async () => {
		setBusy(true);
		setRecoveryError(null);
		try {
			const [{ pickTextFile }, backupModule] = await Promise.all([
				import('./platform/filePick'),
				import('./platform/backup'),
			]);
			const file = await pickTextFile('.json', backupModule.MAX_VAULT_BACKUP_FILE_BYTES);
			if (!file) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(file.text);
			} catch {
				throw new Error('That file is not valid JSON and cannot be a Lamplight vault backup.');
			}
			setPendingBackup(backupModule.validateVaultBackup(parsed));
		} catch (error) {
			setRecoveryError(
				error instanceof Error ? error.message : 'That vault backup could not be opened.',
			);
		} finally {
			setBusy(false);
		}
	};

	const restoreBackup = async () => {
		if (!pendingBackup) return;
		setBusy(true);
		setRecoveryError(null);
		try {
			const { importFullVault } = await import('./platform/backup');
			await runtime.runExclusiveMaintenance(async () => {
				await importFullVault(pendingBackup);
				// Prove the replacement can hydrate before releasing queued commands. Without this,
				// a background command could run against the stale in-memory vault between the import
				// transaction and the page reload, overwriting the newly restored records.
				await runtime.reloadFromStorage();
			});
			window.location.reload();
		} catch (error) {
			setRecoveryError(
				error instanceof Error
					? error.message
					: 'Restore could not be completed. The selected backup is still available to retry.',
			);
			setBusy(false);
		}
	};

	if (pendingBackup) {
		return (
			<div
				style={CENTERED}
				role="alertdialog"
				aria-modal="true"
				aria-labelledby="vault-recovery-title"
				aria-describedby="vault-recovery-detail"
				aria-busy={busy}
			>
				<div
					id="vault-recovery-title"
					style={{
						fontSize: 'var(--text-lg)',
						fontWeight: 600,
						color: 'var(--color-text-primary)',
					}}
				>
					Replace this vault from backup?
				</div>
				<div
					id="vault-recovery-detail"
					style={{ maxWidth: 480, color: 'var(--color-text-tertiary)' }}
				>
					The backup was created {new Date(pendingBackup.createdAt).toLocaleString()} and includes{' '}
					{pendingBackup.assets.length} media{' '}
					{pendingBackup.assets.length === 1 ? 'asset' : 'assets'}. Restoring replaces the
					unreadable local vault only after one final validation; a failed transaction leaves it
					unchanged.
				</div>
				<div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 10 }}>
					<button
						type="button"
						autoFocus
						disabled={busy}
						onClick={() => setPendingBackup(null)}
						style={{
							minHeight: 48,
							padding: '8px 18px',
							border: '1px solid var(--color-border-strong)',
							borderRadius: 'var(--radius-md, 6px)',
							background: 'var(--color-surface-raised)',
							color: 'var(--color-text-primary)',
							font: '600 13px var(--font-sans)',
							cursor: busy ? 'wait' : 'pointer',
						}}
					>
						Cancel
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void restoreBackup()}
						style={{
							minHeight: 48,
							padding: '8px 18px',
							border: '1px solid var(--color-status-error)',
							borderRadius: 'var(--radius-md, 6px)',
							background: 'var(--color-status-error)',
							color: 'var(--color-status-error-foreground)',
							font: '600 13px var(--font-sans)',
							cursor: busy ? 'wait' : 'pointer',
						}}
					>
						{busy ? 'Restoring…' : 'Replace vault & reload'}
					</button>
				</div>
				{recoveryError ? (
					<div role="alert" style={{ maxWidth: 480, color: 'var(--color-status-error-text)' }}>
						{recoveryError}
					</div>
				) : null}
			</div>
		);
	}

	return (
		<FailScreen
			title="Couldn’t open your vault"
			detail={vaultLoadFailureDetail(runtime.lastError)}
			actionLabel="Try again"
			onAction={() => void runtime.load()}
			secondaryActionLabel={busy ? 'Opening backup…' : 'Restore local backup…'}
			onSecondaryAction={() => void pickBackup()}
			busy={busy}
			extra={
				recoveryError ? (
					<div role="alert" style={{ maxWidth: 480, color: 'var(--color-status-error-text)' }}>
						{recoveryError}
					</div>
				) : null
			}
		/>
	);
}

/** Catches a rejected lazy `import()` or any render-time throw so a single screen error (or a stale
 * chunk after a deploy) shows a recoverable reload prompt instead of unwinding the tree to a blank
 * page. `<Suspense>` alone does NOT catch these. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
	state: { error: Error | null } = { error: null };
	static getDerivedStateFromError(error: Error) {
		return { error };
	}
	render() {
		if (this.state.error) {
			return (
				<FailScreen
					title="Something went wrong"
					detail="This screen could not be displayed. Reload the app to return to your saved vault."
					actionLabel="Reload"
					onAction={() => window.location.reload()}
				/>
			);
		}
		return this.props.children;
	}
}

/** Every routed section that lives inside the DM shell (sidebar + topbar). The first-run
 * onboarding overlay mounts here (not around `/play`) so a joining player never sees DM setup;
 * it self-gates on its localStorage flag and renders null once completed or skipped. */
/** Mounts the onboarding overlay only while a first run (or a replay) needs it. The overlay keeps
 * its own open/closed state once mounted; this gate only decides whether its module is loaded. */
function OnboardingGate() {
	const [needed, setNeeded] = useState(() => readStorage(ONBOARDED_KEY) === null);
	useEffect(() => {
		const onReplay = () => setNeeded(true);
		window.addEventListener(REPLAY_EVENT, onReplay);
		return () => window.removeEventListener(REPLAY_EVENT, onReplay);
	}, []);
	if (!needed) return null;
	return (
		<Suspense fallback={null}>
			<Onboarding />
		</Suspense>
	);
}

/** RC-ENG-9.1 — the tab title for every shelled route: the top bar's <h1>, which every `Page` sits
 * under. Computed from the same section key the top bar renders, so the two cannot disagree. */
function SectionDocumentTitle() {
	const { t } = useI18n();
	const location = useLocation();
	const screenName = useScreenRouteName();
	useDocumentTitle(screenName ?? t(sectionLabelKey(activeSectionId(location.pathname))));
	return null;
}

/**
 * RC-ENG-15.3 — a `/board` bookmark keeps its query (`?edit=1`, or any other parameter) on its way to
 * the home screen, as `/scenes` and `/scene/:id` already do. It is mounted just BEFORE
 * `ScreenRouteAliases`, so its effect runs first in the same commit; once it has replaced the entry
 * the browser is off `/board`, and that alias, which only redirects while the browser's URL is still
 * on it, stands down. One replace either way. Like `ScreenRouteAliases` it runs after every commit and
 * re-renders on `popstate`, so a `/board` re-entered mid-transition is not missed. A `/board` with no
 * query is left to `ScreenRouteAliases` unchanged.
 */
function BoardQueryAlias() {
	const location = useLocation();
	const navigate = useNavigate();
	const runtime = useRuntime();
	const [, setPopCount] = useState(0);
	useEffect(() => {
		const onPop = () => setPopCount((count) => count + 1);
		window.addEventListener('popstate', onPop);
		return () => window.removeEventListener('popstate', onPop);
	}, []);
	const homeSceneId = runtime.state.commandCenter.homeSceneId;
	const home = homeSceneId ? runtime.state.scenes.scenes[homeSceneId] : undefined;
	const isDm = runtime.state.permissions.actors[runtime.defaultActorId]?.role === 'dm';
	// The same durable-home test as `ScreenRouteAliases`: a non-GM or a rolled-back write stays put.
	const target =
		runtime.loaded && isDm && homeSceneId && home && isLiveScene(home)
			? screenPath(homeSceneId)
			: null;
	useEffect(() => {
		if (location.pathname !== '/board' || !location.search || !target) return;
		if ((parsePath(window.location.hash.slice(1)).pathname || '/') !== '/board') return;
		navigate(
			{ pathname: target, search: location.search },
			{ replace: true, state: location.state },
		);
	});
	return null;
}

function ShelledRoutes() {
	return (
		<AppShell>
			<SectionDocumentTitle />
			<OnboardingGate />
			{/* Before `ScreenRouteAliases`: its effect must run first (see BoardQueryAlias). */}
			<BoardQueryAlias />
			<ScreenRouteAliases />
			<Suspense fallback={<Boot />}>
				<Routes>
					<Route path="/" element={<CommandCenter />} />
					{/* ADR-041 routes: `/screens` is the library. `/scenes` renders it too while
					    `ScreenRouteAliases` (outside this boundary) replaces the entry with `/screens`. */}
					<Route path="/screens" element={<ScenesCreator />} />
					<Route path="/scenes" element={<ScenesCreator />} />
					{/* RC-CAN-8.7 — the atmosphere scene cards, moved off the library onto their own page. */}
					<Route path="/scene-cards" element={<SceneCards />} />
					<Route path="/screen/:id" element={<ScreenView />} />
					<Route path="/scene/:id" element={<SceneEditor />} />
					<Route path="/session" element={<Session />} />
					<Route path="/board" element={<BoardAlias />} />
					{/* `:id?` — the roster and the sheet share one screen; a present id deep-links the
					    sheet so cross-links (Story cards, palette hits, note mentions) can target an
					    entity instead of dumping the user on the list. */}
					<Route path="/characters/:id?" element={<Characters />} />
					<Route
						path="/atlas"
						element={isComingSoon('atlas') ? <ComingSoon area="atlas" /> : <Atlas />}
					/>
					<Route path="/campaign" element={<Campaign />} />
					<Route path="/campaign/calendar" element={<CampaignCalendar />} />
					<Route path="/campaign/relationships" element={<CampaignRelationships />} />
					<Route path="/knowledge/:id?" element={<Knowledge />} />
					<Route path="/graph" element={<Graph />} />
					<Route path="/graph/repair" element={<GraphRepair />} />
					{/* RC-ENG-15.1 — IA-1's Tools landing; the three routes below keep their bookmarks. */}
					<Route path="/tools" element={<Tools />} />
					<Route path="/audio" element={<Audio />} />
					<Route path="/extensions" element={<Extensions />} />
					<Route
						path="/community"
						element={isComingSoon('community') ? <ComingSoon area="community" /> : <Community />}
					/>
					<Route path="/upgrade" element={<Upgrade />} />
					<Route path="/player" element={<Player />} />
					<Route path="/settings" element={<Settings />} />
					<Route path="*" element={<Navigate to="/" replace />} />
				</Routes>
			</Suspense>
		</AppShell>
	);
}

function Shell() {
	const runtime = useRuntime();
	// RC-CLD-1.4 — opt-in product analytics. Does nothing at all without recorded consent.
	useProductAnalytics();
	// The app-lifetime audio driver (idempotent per runtime): session `audioPlayback` state makes
	// sound no matter which screen is mounted — Session's now-playing and the Audio screen both
	// write the same core state this driver reconciles against a single <audio> element.
	// RC-AUD-3.2 — and the SFX event driver alongside it, so a natural 20 rolled on /session sounds
	// its cue whether or not the Audio screen is mounted.
	// RC-AUD-3.1 — and the combat-music driver, so a `combat-start`/`combat-end` automation rule fires
	// the moment combat actually starts/ends, from any screen.
	useEffect(() => {
		if (!runtime.loaded) return;
		ensureSfxEvents(runtime, ensureAudioPlayback(runtime));
		ensureCombatAudioAutomation(runtime);
	}, [runtime, runtime.loaded]);
	// RC-UX-6.2 — the vault catalog follows the campaign name, and what device storage still holds
	// for the campaign (a catalog name, the released onboarding roster) moves into it once.
	useEffect(() => {
		if (!runtime.loaded) return;
		return followCampaignIdentity(runtime);
	}, [runtime, runtime.loaded]);
	if (runtime.hasLoadError) {
		return <VaultLoadFailure runtime={runtime} />;
	}
	if (!runtime.loaded) return <Boot />;
	// `/play` is the standalone player-view app: it renders its own chrome, so it sits OUTSIDE the
	// DM AppShell. Everything else mounts inside the shell via the splat route below. With no shell
	// <h1> to name the tab, each chrome-less route is titled after its own (RC-ENG-9.1); `/wiki` and
	// the legal pages already title themselves.
	return (
		<Routes>
			<Route
				path="/play"
				element={
					<TitleFromHeading>
						<Suspense fallback={<Boot />}>
							<PlayerView />
						</Suspense>
					</TitleFromHeading>
				}
			/>
			{/* invite-redeem landing: chrome-less like /play — an invitee has no vault and must
			    never be dropped into DM onboarding. */}
			<Route
				path="/join"
				element={
					<TitleFromHeading>
						<Suspense fallback={<Boot />}>
							<Join />
						</Suspense>
					</TitleFromHeading>
				}
			/>
			{/* public campaign-wiki reader: chrome-less like /join — a reader has no vault and reads a
			    published wiki by its high-entropy id (`#/wiki?id=…`) with no account. */}
			<Route
				path="/wiki"
				element={
					isComingSoon('publicWiki') ? (
						<ComingSoon area="publicWiki" standalone />
					) : (
						<Suspense fallback={<Boot />}>
							<WikiReader />
						</Suspense>
					)
				}
			/>
			{/* public legal pages: chrome-less like /join — Stripe (account activation, the customer
			    portal, Checkout) and any visitor open these with no account and no onboarding. */}
			<Route
				path="/legal/privacy"
				element={
					<Suspense fallback={<Boot />}>
						<Privacy />
					</Suspense>
				}
			/>
			<Route
				path="/legal/terms"
				element={
					<Suspense fallback={<Boot />}>
						<Terms />
					</Suspense>
				}
			/>
			{/* I11 S11.2.2 — the second-screen scene display: chrome-less like /play, driven live by
			    the primary window over a BroadcastChannel. */}
			<Route
				path="/display"
				element={
					<TitleFromHeading>
						<Suspense fallback={<Boot />}>
							<SceneDisplay />
						</Suspense>
					</TitleFromHeading>
				}
			/>
			{/* RC-DSN-3.1 — DEV-only, chrome-less design reference (see the lazy import above). */}
			{IllustrationGallery && (
				<Route
					path="/__illustrations"
					element={
						<Suspense fallback={<Boot />}>
							<IllustrationGallery />
						</Suspense>
					}
				/>
			)}
			<Route path="/*" element={<ShelledRoutes />} />
		</Routes>
	);
}

function RoutedApp() {
	return (
		<>
			<PlatformLifecycle />
			{/* RC-SYS-2.3 — the active system package's rules content (conditions today) reaches every
			    screen from here, so no surface carries its own 5e table. */}
			<AppSystemProvider>
				<Shell />
			</AppSystemProvider>
		</>
	);
}

/**
 * App — the application root. The Processing Core is loaded once by the RuntimeProvider; until
 * the first load resolves the shell shows a calm boot state so no screen renders against an empty,
 * un-seeded slice. After load most routes render inside the shared AppShell; `/play` is the lone
 * chrome-less route (the standalone player-view app brings its own sidebar/topbar).
 *
 * Routes mirror the design package IA: `/` is the Command Center launcher hub, `/board` the spatial
 * widget board, `/scene/:id` the scene canvas editor, `/upgrade` the Plans & cloud (pricing) surface,
 * `/play` the player companion app, and the remaining sections each port their design-package screen.
 */
export function App() {
	return (
		<RuntimeProvider>
			<AuthProvider>
				<EntitlementsProvider>
					<CloudSyncProvider>
						<SessionProvider>
							<HashRouter>
								<ErrorBoundary>
									<Routes>
										{import.meta.env.DEV && DsGallery && (
											<Route
												path="/__ds"
												element={
													<Suspense fallback={<Boot />}>
														<DsGallery />
													</Suspense>
												}
											/>
										)}
										<Route path="/*" element={<RoutedApp />} />
									</Routes>
								</ErrorBoundary>
							</HashRouter>
						</SessionProvider>
					</CloudSyncProvider>
				</EntitlementsProvider>
			</AuthProvider>
		</RuntimeProvider>
	);
}
