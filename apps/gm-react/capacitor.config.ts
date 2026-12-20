import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
	// `appId` is the Play Store package identity and can never change once Play has a build. It
	// became click.lamplight.app before the first Play upload (0.4.8); the Java code keeps the
	// original `com.dndtools.gm` namespace, so components are named `com.dndtools.gm.MainActivity`.
	// `appName` is what the launcher and task switcher actually show.
	appId: 'click.lamplight.app',
	appName: 'Lamplight',
	webDir: 'dist',
	loggingBehavior: 'none',
	android: {
		allowMixedContent: false,
		// --color-bg, so the native window matches the first frame the webview paints.
		backgroundColor: '#14100b',
		captureInput: true,
		webContentsDebuggingEnabled: false,
	},
	server: {
		androidScheme: 'https',
		cleartext: false,
	},
	plugins: {
		SystemBars: {
			insetsHandling: 'css',
			style: 'DARK',
		},
		SplashScreen: {
			launchAutoHide: true,
			launchFadeOutDuration: 240,
			backgroundColor: '#14100bff',
			androidScaleType: 'CENTER_CROP',
			showSpinner: false,
		},
		LocalNotifications: {
			smallIcon: 'ic_stat_lamplight',
			iconColor: '#e0b06f',
		},
	},
};

export default config;
