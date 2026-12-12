import { openDesktopFeedback } from './desktopFeedback';
import { App, type AppState, type BackButtonListenerEvent } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import {
	Capacitor,
	registerPlugin,
	SystemBars,
	SystemBarsStyle,
	type PluginListenerHandle,
} from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';

/**
 * The renderer runtime. Layout and features branch on this value, never on native globals.
 *
 * `ios` means iPhone or iPad. Per ADR-038 there is no Capacitor iOS shell: iOS reach is the
 * installable web app, so this kind is always WebKit today and carries no native plugins. It is
 * still its own kind because iOS constrains the renderer in ways a generic browser does not
 * (notifications only once installed to the Home Screen, no Keystore-equivalent secret store),
 * and because a future shell must map onto an existing kind rather than a new branch everywhere.
 */
export type RuntimeKind = 'web' | 'electron' | 'android' | 'ios';

export interface CapabilityAvailability {
	available: boolean;
	/** User-facing fallback when the native integration is unavailable. */
	unavailableMessage: string | null;
}

export interface PlatformCapabilities {
	runtimeKind: RuntimeKind;
	/** False only for the DEV browser override used by deterministic responsive E2E tests. */
	nativeBridgeAvailable: boolean;
	secureStorage: CapabilityAvailability;
	fileExport: CapabilityAvailability & { nativeShareSheet: boolean };
	localDiscovery: CapabilityAvailability;
	notifications: CapabilityAvailability;
	pushNotifications: CapabilityAvailability;
	windowManagement: CapabilityAvailability;
	secondScreen: CapabilityAvailability;
	externalLinks: CapabilityAvailability;
	/** Android deliberately uses the touch-first, preservation-safe map workspace. */
	quickMapMode: boolean;
	/** Android WebViews never admit cleartext provider destinations, including loopback. */
	allowHttpLoopbackAi: boolean;
}

export interface RuntimeSignals {
	capacitorNative: boolean;
	capacitorPlatform: string;
	electronSecureStore: boolean;
	electronWindow: boolean;
	electronDiscovery: boolean;
	notifications: boolean;
	/** iPhone/iPad WebKit, detected once at startup; see `detectIosWebKit`. */
	iosWebKit: boolean;
}

/**
 * The one user-agent test in the app. There is no feature probe for "this is iOS", and the
 * capability differences that matter here (Home-Screen-gated notifications, no durable secret
 * store) are platform facts rather than testable APIs. iPadOS 13+ reports a desktop Mac agent, so
 * a touch-capable "Macintosh" is an iPad; Electron on macOS reports no touch points and stays
 * `electron` regardless, because bridge detection wins.
 */
export function detectIosWebKit(): boolean {
	const nav = (globalThis as typeof globalThis & { navigator?: Navigator }).navigator;
	if (!nav) return false;
	const agent = nav.userAgent ?? '';
	const iPadOnDesktopAgent = agent.includes('Macintosh') && (nav.maxTouchPoints ?? 0) > 1;
	return /iPhone|iPad|iPod/.test(agent) || iPadOnDesktopAgent;
}

function readRuntimeSignals(): RuntimeSignals {
	const bridges = globalThis as typeof globalThis & {
		dndtoolsSecureStore?: unknown;
		dndtoolsWindow?: unknown;
		dndtoolsDiscovery?: unknown;
	};
	return {
		capacitorNative: Capacitor.isNativePlatform(),
		capacitorPlatform: Capacitor.getPlatform(),
		electronSecureStore: bridges.dndtoolsSecureStore !== undefined,
		electronWindow: bridges.dndtoolsWindow !== undefined,
		electronDiscovery: bridges.dndtoolsDiscovery !== undefined,
		notifications: typeof globalThis.Notification !== 'undefined',
		iosWebKit: detectIosWebKit(),
	};
}

/**
 * The core's widget-package profile ids (`PlatformProfileId`). Declared structurally rather than
 * imported so this module stays free of core types; `widgetProfileForRuntime` is the single place
 * that maps our renderer runtime onto them, so no screen has to hard-code `'desktop'` and quietly
 * offer widgets that cannot run where the DM actually is (CMD-005 AC2).
 */
export type WidgetPlatformProfileId = 'desktop' | 'tablet' | 'mobile' | 'web';

export function widgetProfileForRuntime(
	runtimeKind: RuntimeKind = platformCapabilities.runtimeKind,
): WidgetPlatformProfileId {
	if (runtimeKind === 'android' || runtimeKind === 'ios') return 'mobile';
	if (runtimeKind === 'electron') return 'desktop';
	return 'web';
}

/** Pure runtime detection seam used by startup and deterministic tests. */
export function detectRuntimeKind(signals: RuntimeSignals = readRuntimeSignals()): RuntimeKind {
	if (signals.capacitorNative && signals.capacitorPlatform === 'android') return 'android';
	// No iOS shell ships today (ADR-038); this arm exists so one would report its own kind rather
	// than falling through to `web` the day it does.
	if (signals.capacitorNative && signals.capacitorPlatform === 'ios') return 'ios';
	if (signals.electronSecureStore || signals.electronWindow || signals.electronDiscovery) {
		return 'electron';
	}
	if (signals.iosWebKit) return 'ios';
	return 'web';
}

/** Resolve every platform decision in one place so components never probe globals. */
export function capabilitiesForRuntime(
	runtimeKind: RuntimeKind,
	signals: RuntimeSignals = readRuntimeSignals(),
): PlatformCapabilities {
	const android = runtimeKind === 'android';
	const ios = runtimeKind === 'ios';
	const nativeAndroid =
		android && signals.capacitorNative && signals.capacitorPlatform === 'android';
	const electron = runtimeKind === 'electron';
	const secureStorageAvailable = nativeAndroid || (electron && signals.electronSecureStore);
	const discoveryAvailable = electron && signals.electronDiscovery;
	const windowManagementAvailable = electron && signals.electronWindow;
	const notificationsAvailable = nativeAndroid || signals.notifications;
	return {
		runtimeKind,
		nativeBridgeAvailable: nativeAndroid,
		secureStorage: {
			available: secureStorageAvailable,
			unavailableMessage: secureStorageAvailable
				? null
				: 'Encrypted credential persistence is unavailable; secrets last only for this session.',
		},
		fileExport: {
			available: true,
			nativeShareSheet: nativeAndroid,
			unavailableMessage: null,
		},
		localDiscovery: {
			available: discoveryAvailable,
			unavailableMessage: discoveryAvailable
				? null
				: android
					? 'Automatic nearby-table discovery is desktop-only. Use a manual or cloud session code on Android.'
					: 'Automatic nearby-table discovery needs the desktop app. Manual and cloud session codes still work.',
		},
		notifications: {
			available: notificationsAvailable,
			unavailableMessage: notificationsAvailable
				? null
				: ios
					? 'Notifications on iPhone and iPad need Lamplight added to the Home Screen.'
					: 'Notifications are unavailable in this browser.',
		},
		pushNotifications: {
			available: false,
			unavailableMessage:
				'Push reminders are not delivered on this build. Opt-in queues a local preview only; delivery will require a separate permission when available.',
		},
		windowManagement: {
			available: windowManagementAvailable,
			unavailableMessage: windowManagementAvailable
				? null
				: 'Native window controls are available in the desktop app.',
		},
		secondScreen: {
			available: !android,
			unavailableMessage: android
				? 'Opening a separate player display is desktop-only on Android. Player projection remains available from a browser or desktop app.'
				: null,
		},
		externalLinks: { available: true, unavailableMessage: null },
		quickMapMode: android,
		allowHttpLoopbackAi: !android,
	};
}

const startupSignals = readRuntimeSignals();
// Deterministic e2e can force a runtime kind that the test browser has no real bridge for — Android
// (`android-quick-map.spec.ts`, `responsive.spec.ts`) and, as of RC-AI-3.3, Electron, so a desktop-
// only surface (Settings › AI › Local models) can be exercised without a real Electron host.
const TEST_RUNTIME_OVERRIDES: readonly RuntimeKind[] = ['android', 'electron'];
const devRuntimeOverride: RuntimeKind | null =
	// `import.meta.env` is injected by Vite. Optional so this module also loads under a plain Node
	// runner (`scripts/ai-agent-smoke.ts` imports the AI bridge, which reaches here transitively).
	import.meta.env?.DEV &&
	TEST_RUNTIME_OVERRIDES.includes(
		(globalThis as typeof globalThis & { __DNDTOOLS_TEST_RUNTIME_KIND__?: unknown })
			.__DNDTOOLS_TEST_RUNTIME_KIND__ as RuntimeKind,
	)
		? ((globalThis as typeof globalThis & { __DNDTOOLS_TEST_RUNTIME_KIND__?: unknown })
				.__DNDTOOLS_TEST_RUNTIME_KIND__ as RuntimeKind)
		: null;

export const platformCapabilities = capabilitiesForRuntime(
	devRuntimeOverride ?? detectRuntimeKind(startupSignals),
	startupSignals,
);

export function getPlatformCapabilities(): PlatformCapabilities {
	return platformCapabilities;
}

/** Stable hook-shaped accessor; the runtime cannot change without recreating the WebView. */
export function usePlatformCapabilities(): PlatformCapabilities {
	return platformCapabilities;
}

/**
 * Validate an application-controlled network destination for the current runtime. Android's
 * embedded WebView is deliberately stricter than browsers and Electron: it may contact only
 * encrypted HTTPS/WSS endpoints, including when a legacy vault contains a cleartext URL.
 */
export function isNetworkDestinationAllowed(
	value: string,
	runtimeKind: RuntimeKind = platformCapabilities.runtimeKind,
): boolean {
	let destination: URL;
	try {
		destination = new URL(value);
	} catch {
		return false;
	}
	return (
		runtimeKind !== 'android' ||
		destination.protocol === 'https:' ||
		destination.protocol === 'wss:'
	);
}

function electronBridge<T>(name: string): T | null {
	if (platformCapabilities.runtimeKind !== 'electron') return null;
	return (
		((globalThis as typeof globalThis & Record<string, unknown>)[name] as T | null | undefined) ??
		null
	);
}

/** Typed Electron preload access stays centralized beside the capability decision. */
export const getElectronSecureStoreBridge = <T>(): T | null =>
	electronBridge<T>('dndtoolsSecureStore');
export const getElectronDiscoveryBridge = <T>(): T | null => electronBridge<T>('dndtoolsDiscovery');
export const getElectronWindowBridge = <T>(): T | null => electronBridge<T>('dndtoolsWindow');
export const getElectronNetworkPolicyBridge = <T>(): T | null =>
	electronBridge<T>('dndtoolsNetworkPolicy');

export interface NativeSecureStorePlugin {
	get(input: { key: string }): Promise<{ value: string | null }>;
	set(input: { key: string; value: string }): Promise<{ ok: boolean }>;
	delete(input: { key: string }): Promise<{ ok: boolean }>;
	clear(): Promise<{ ok: boolean }>;
	keys(): Promise<{ keys: string[] }>;
}

export interface NativeFileExportPlugin {
	exportFile(input: {
		filename: string;
		mimeType: string;
		base64: string;
		title: string;
	}): Promise<{ status: 'exported' | 'cancelled' }>;
}

/**
 * RC-PLT-2.2 — the Android SHARE TARGET and home-screen SHORTCUTS arrive as one native intent.
 * A share carries a single text file the DM sent to Lamplight from another app; a shortcut carries
 * a route from `res/xml/shortcuts.xml`. Both are UNTRUSTED: the renderer re-validates the route
 * against an allow-list and the payload against the core's own parsers before anything is applied.
 */
export interface SharedImportPayload {
	filename: string;
	mimeType: string;
	text: string;
}

export interface NativeAppIntent {
	share: SharedImportPayload | null;
	route: string | null;
}

interface NativeAppIntentPlugin {
	/** Returns the intent that launched or resumed the app, exactly once. */
	consumePendingIntent(): Promise<NativeAppIntent>;
	addListener(
		eventName: 'appIntent',
		listener: (intent: NativeAppIntent) => void,
	): Promise<PluginListenerHandle>;
}

/** Typed custom-plugin seams. Registration is inert in web/Electron builds. */
export const DndtoolsSecureStore = registerPlugin<NativeSecureStorePlugin>('DndtoolsSecureStore');
export const DndtoolsFileExport = registerPlugin<NativeFileExportPlugin>('DndtoolsFileExport');
export const DndtoolsAppIntent = registerPlugin<NativeAppIntentPlugin>('DndtoolsAppIntent');

/**
 * The only routes a home-screen shortcut may open. `res/xml/shortcuts.xml` declares the same two;
 * this allow-list is what actually decides, so a malformed or hostile intent extra can never
 * navigate the app somewhere the shortcut contract does not name.
 */
export const SHORTCUT_ROUTES = ['/session', '/play'] as const;
export type ShortcutRoute = (typeof SHORTCUT_ROUTES)[number];

export function shortcutRouteFor(value: string | null | undefined): ShortcutRoute | null {
	if (typeof value !== 'string') return null;
	const route = value.trim();
	return (SHORTCUT_ROUTES as readonly string[]).includes(route) ? (route as ShortcutRoute) : null;
}

/** A shared payload is only usable if it actually carries text under the import size ceiling. */
export const MAX_SHARED_IMPORT_BYTES = 8 * 1024 * 1024;

export function sharedImportFor(share: unknown): SharedImportPayload | null {
	if (typeof share !== 'object' || share === null) return null;
	const { filename, mimeType, text } = share as Record<string, unknown>;
	if (typeof text !== 'string' || text.trim() === '') return null;
	if (text.length > MAX_SHARED_IMPORT_BYTES) return null;
	return {
		filename:
			typeof filename === 'string' && filename.trim() !== '' ? filename.trim() : 'Shared file',
		mimeType: typeof mimeType === 'string' ? mimeType : '',
		text,
	};
}

export interface AppIntentHandlers {
	onShare(share: SharedImportPayload): void | Promise<void>;
	onShortcut(route: ShortcutRoute): void | Promise<void>;
}

/**
 * Bind the native share/shortcut intent stream once. Inert off Android, so the caller never has to
 * branch. The launch intent is consumed only AFTER the listener is attached, so an intent that
 * arrives during binding is delivered exactly once rather than lost or applied twice.
 */
export async function bindAppIntents(
	handlers: AppIntentHandlers,
	plugin: NativeAppIntentPlugin = DndtoolsAppIntent,
	capabilities: Pick<PlatformCapabilities, 'nativeBridgeAvailable'> = platformCapabilities,
): Promise<() => Promise<void>> {
	if (!capabilities.nativeBridgeAvailable) return async () => {};
	const deliver = (intent: NativeAppIntent) => {
		const route = shortcutRouteFor(intent.route);
		if (route) void Promise.resolve(handlers.onShortcut(route)).catch(() => undefined);
		const share = sharedImportFor(intent.share);
		if (share) void Promise.resolve(handlers.onShare(share)).catch(() => undefined);
	};
	let listener: PluginListenerHandle | null = null;
	try {
		listener = await plugin.addListener('appIntent', deliver);
		deliver(await plugin.consumePendingIntent());
	} catch {
		// A build without the native plugin simply has no intents to deliver.
	}
	return async () => {
		await listener?.remove();
	};
}

export async function setAndroidSystemBarStyle(style: 'LIGHT' | 'DARK'): Promise<boolean> {
	if (!platformCapabilities.nativeBridgeAvailable) return false;
	try {
		await SystemBars.setStyle({
			style: style === 'LIGHT' ? SystemBarsStyle.Light : SystemBarsStyle.Dark,
		});
		return true;
	} catch {
		return false;
	}
}

export type PlatformNotificationPermission = 'granted' | 'denied' | 'prompt';

/**
 * RC-PLT-2.2 — Android notification CHANNELS. The ids are created natively at first launch
 * (`NotificationChannels.java`) so the DM can tune or silence each kind from Android settings
 * before Lamplight has ever posted anything. `liveSession` is the ongoing "a session is live"
 * status; `updates` is everything one-shot, including finished assistant runs.
 */
export const PLATFORM_NOTIFICATION_CHANNELS = {
	liveSession: 'lamplight-live-session',
	updates: 'lamplight-updates',
} as const;
export type PlatformNotificationChannel = keyof typeof PLATFORM_NOTIFICATION_CHANNELS;

/** One stable id, so going live twice replaces the status rather than stacking notifications. */
export const LIVE_SESSION_NOTIFICATION_ID = 1;

/**
 * Every notification Lamplight posts is shown now, never at a future time, so none needs an exact
 * alarm. The plugin defaults `isExactNotification` to true and, on Android 12+ without the
 * exact-alarm grant (denied by default on Android 14+), opens the "Alarms & reminders" settings
 * screen before posting. The manifest also removes SCHEDULE_EXACT_ALARM, so that screen could
 * never grant it.
 */
const POST_NOW = { isExactNotification: false } as const;

interface PlatformNotificationNativeAdapter {
	checkPermissions(): Promise<{ display: string }>;
	requestPermissions(): Promise<{ display: string }>;
	schedule(input: {
		notifications: Array<{
			id: number;
			title: string;
			body: string;
			channelId?: string;
			ongoing?: boolean;
			autoCancel?: boolean;
			isExactNotification?: boolean;
		}>;
	}): Promise<unknown>;
	cancel(input: { notifications: Array<{ id: number }> }): Promise<unknown>;
}

interface PlatformNotificationWebAdapter {
	permission(): NotificationPermission | null;
	requestPermission(): Promise<NotificationPermission>;
	notify(title: string, body: string): void;
}

const webNotifications: PlatformNotificationWebAdapter = {
	permission: () =>
		typeof globalThis.Notification === 'undefined' ? null : globalThis.Notification.permission,
	requestPermission: async () =>
		typeof globalThis.Notification === 'undefined'
			? 'denied'
			: globalThis.Notification.requestPermission(),
	notify: (title, body) => {
		new globalThis.Notification(title, { body });
	},
};

export interface PlatformNotificationAdapter {
	available(): boolean;
	permission(): Promise<PlatformNotificationPermission>;
	requestPermission(): Promise<PlatformNotificationPermission>;
	notify(title: string, body: string, channel?: PlatformNotificationChannel): Promise<boolean>;
	/**
	 * Post or clear the ongoing live-session status. Android only — a browser has no ongoing
	 * notification — and it never prompts: a DM who has not granted notifications simply gets
	 * `false` rather than a permission dialog in the middle of going live.
	 */
	setLiveSession(status: { title: string; body: string } | null): Promise<boolean>;
}

/** Injectable adapter proves that only explicit opt-in calls the permission prompt. */
export function createPlatformNotificationAdapter(
	capabilities: Pick<
		PlatformCapabilities,
		'runtimeKind' | 'nativeBridgeAvailable' | 'notifications'
	>,
	native: PlatformNotificationNativeAdapter = LocalNotifications,
	web: PlatformNotificationWebAdapter = webNotifications,
): PlatformNotificationAdapter {
	const permission = async (): Promise<PlatformNotificationPermission> => {
		if (capabilities.runtimeKind === 'android' && capabilities.nativeBridgeAvailable) {
			const result = await native.checkPermissions();
			return result.display === 'granted'
				? 'granted'
				: result.display === 'prompt' || result.display === 'prompt-with-rationale'
					? 'prompt'
					: 'denied';
		}
		const result = web.permission();
		return result === null || result === 'denied'
			? 'denied'
			: result === 'default'
				? 'prompt'
				: 'granted';
	};
	return {
		available: () => capabilities.notifications.available,
		permission,
		/** Called only from an explicit opt-in action. Startup never prompts. */
		async requestPermission(): Promise<PlatformNotificationPermission> {
			if (capabilities.runtimeKind === 'android' && capabilities.nativeBridgeAvailable) {
				const result = await native.requestPermissions();
				return result.display === 'granted' ? 'granted' : 'denied';
			}
			const result = await web.requestPermission();
			return result === 'default' ? 'prompt' : result;
		},
		async notify(
			title: string,
			body: string,
			channel: PlatformNotificationChannel = 'updates',
		): Promise<boolean> {
			if ((await permission()) !== 'granted') return false;
			if (capabilities.runtimeKind === 'android' && capabilities.nativeBridgeAvailable) {
				await native.schedule({
					notifications: [
						{
							id: Date.now() & 0x7fffffff,
							title,
							body,
							channelId: PLATFORM_NOTIFICATION_CHANNELS[channel],
							...POST_NOW,
						},
					],
				});
				return true;
			}
			try {
				web.notify(title, body);
				return true;
			} catch {
				return false;
			}
		},
		async setLiveSession(status): Promise<boolean> {
			if (capabilities.runtimeKind !== 'android' || !capabilities.nativeBridgeAvailable) {
				return false;
			}
			try {
				if (status === null) {
					await native.cancel({ notifications: [{ id: LIVE_SESSION_NOTIFICATION_ID }] });
					return true;
				}
				if ((await permission()) !== 'granted') return false;
				await native.schedule({
					notifications: [
						{
							id: LIVE_SESSION_NOTIFICATION_ID,
							title: status.title,
							body: status.body,
							channelId: PLATFORM_NOTIFICATION_CHANNELS.liveSession,
							ongoing: true,
							autoCancel: false,
							...POST_NOW,
						},
					],
				});
				return true;
			} catch {
				return false;
			}
		},
	};
}

export const platformNotifications = createPlatformNotificationAdapter(platformCapabilities);

/** Open HTTPS externally; Electron admits only its fixed feedback destination. */
export async function openExternalUrl(url: string): Promise<boolean> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== 'https:') return false;
	if (platformCapabilities.runtimeKind === 'electron') return openDesktopFeedback(url);
	if (
		platformCapabilities.runtimeKind === 'android' &&
		platformCapabilities.nativeBridgeAvailable
	) {
		await Browser.open({ url: parsed.toString(), presentationStyle: 'popover' });
		return true;
	}
	const opened = globalThis.open(parsed.toString(), '_blank', 'noopener,noreferrer');
	return opened !== null;
}

/**
 * Whether this runtime can hand a `mailto:` draft to the device's mail app. The desktop shell
 * refuses every navigation away from the app document (no generic external-link permission), so
 * there a caller offers to copy the draft instead.
 */
export function canOpenMailDraft(
	runtimeKind: RuntimeKind = platformCapabilities.runtimeKind,
): boolean {
	return runtimeKind !== 'electron';
}

/**
 * Open a `mailto:` draft in the device's mail app. The draft only opens; the person reads it and
 * sends it (or not) from their mail app, so nothing leaves the device here. A browser and the
 * Android shell both hand a `mailto:` navigation to the system's mail handler.
 */
export function openMailDraft(
	href: string,
	runtimeKind: RuntimeKind = platformCapabilities.runtimeKind,
	assign: (url: string) => void = (url) => globalThis.location.assign(url),
): boolean {
	if (!href.startsWith('mailto:') || !canOpenMailDraft(runtimeKind)) return false;
	try {
		assign(href);
		return true;
	} catch {
		return false;
	}
}

export interface PlatformLifecycleHandlers {
	onBack(event: BackButtonListenerEvent): void | Promise<void>;
	onStateChange?(state: AppState): void | Promise<void>;
	onResume?(): void | Promise<void>;
	onAppUrl?(url: string): void | Promise<void>;
}

/** Bind native lifecycle events once; web/Electron builds receive a no-op disposer. */
export async function bindPlatformLifecycle(
	handlers: PlatformLifecycleHandlers,
): Promise<() => Promise<void>> {
	if (!platformCapabilities.nativeBridgeAvailable) return async () => {};
	const listeners: PluginListenerHandle[] = [];
	const safely = (handler: () => void | Promise<void>) => {
		void Promise.resolve()
			.then(handler)
			.catch(() => undefined);
	};
	listeners.push(
		await App.addListener('backButton', (event) => safely(() => handlers.onBack(event))),
	);
	if (handlers.onStateChange) {
		listeners.push(
			await App.addListener('appStateChange', (state) =>
				safely(() => handlers.onStateChange?.(state)),
			),
		);
	}
	if (handlers.onResume) {
		listeners.push(await App.addListener('resume', () => safely(() => handlers.onResume?.())));
	}
	if (handlers.onAppUrl) {
		listeners.push(
			await App.addListener('appUrlOpen', ({ url }) => {
				safely(() => handlers.onAppUrl?.(url));
			}),
		);
	}
	return async () => {
		await Promise.all(listeners.map((listener) => listener.remove()));
	};
}

export async function minimizeAndroidApp(): Promise<void> {
	if (platformCapabilities.nativeBridgeAvailable) await App.minimizeApp();
}
