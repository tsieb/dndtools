# Android: Build, Sign, Install, Accept

The tracked Capacitor project is `apps/gm-react/android` (application id `click.lamplight.app`; the Java namespace stays `com.dndtools.gm`). Google Play is the
store target (RC-PLT-2.3; the owner's steps are in RC_ROADMAP §24, and the Google Play build is §6);
iOS is out of scope ([ADR-038](../adr/038-ios-platform-strategy.md)). Design and boundaries:
[`../architecture/PLATFORMS.md`](../architecture/PLATFORMS.md).

## 1. Toolchain

| Setting               | Value                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Version name / code   | derived by `app/build.gradle` from `apps/gm-react/package.json` (`major×1,000,000 + minor×1,000 + patch`); `pnpm check:android` asserts it |
| Minimum / target API  | 24 / 36                                                                                                                                    |
| Capacitor             | 8, exact plugin versions in `apps/gm-react/package.json`                                                                                   |
| Android Gradle Plugin | 8.13.0 (Gradle 9 drops an API AGP 8 needs; Dependabot ignores wrapper bumps past 9.5)                                                      |
| Gradle wrapper        | 8.14.3                                                                                                                                     |
| Java                  | JDK 21 with both `java` and `javac`                                                                                                        |

Install a JDK 21 (Temurin: `sudo dnf install temurin-21-jdk` or `sudo apt install temurin-21-jdk`
after adding the Adoptium repository), set `JAVA_HOME` to it, and confirm `java -version` and
`javac -version` both report 21. Install the SDK packages and point `ANDROID_HOME` at them:

```bash
yes | sdkmanager --licenses
sdkmanager 'platform-tools' 'platforms;android-36' 'build-tools;36.0.0' 'emulator' \
  'system-images;android-36;google_apis;x86_64'
```

Keep the generated `android/local.properties` untracked.

## 2. Build and install a debug APK

```bash
pnpm install --frozen-lockfile
pnpm check:android                                  # static preflight, no Java needed
pnpm --filter @dndtools/gm-react android:sync       # Vite build + cap sync android
cd apps/gm-react/android
./gradlew --no-daemon testDebugUnitTest lintDebug assembleDebug
adb install --replace app/build/outputs/apk/debug/app-debug.apk
adb shell am start -W -n click.lamplight.app/com.dndtools.gm.MainActivity
```

`android:open` opens the project in Android Studio; `android:run` uses Capacitor's run flow. Never
edit generated files under `android/app/src/main/assets/public`. A debug APK cannot upgrade an alpha
signed with the release key. To check an old tree with the current checker, export it with
`git archive` and run `pnpm check:android /path/to/export`.

Sideloading without adb: download the APK and `SHA256SUMS.txt` from the same prerelease, verify the
checksum, open the APK from the file manager, allow "Install unknown apps" for that app only, then
revoke it. For an upgrade, export a vault first and install over the existing app; a
signature-conflict warning is a key problem, never a reason to uninstall.

## 3. The permanent alpha key

Every APK/AAB for `click.lamplight.app` (and the earlier `com.dndtools.gm` alphas) is signed with the same 4096-bit RSA key, alias
`dndtools-alpha`. Android accepts an in-place upgrade only when the signing identity matches, so the
key is permanent release infrastructure. The recovery copy lives outside git at
`~/.config/dndtools/signing/android-alpha/` (directory `0700`, files `0600`), with a second
encrypted copy elsewhere and the certificate SHA-256 fingerprint recorded separately. Create it
interactively if it does not exist:

```bash
keytool -genkeypair -keystore ~/.config/dndtools/signing/android-alpha/dndtools-alpha.jks \
  -storetype JKS -alias dndtools-alpha -keyalg RSA -keysize 4096 -validity 10000
```

The repository needs the encrypted Actions secrets `ANDROID_ALPHA_KEYSTORE_BASE64`,
`ANDROID_ALPHA_KEYSTORE_PASSWORD`, `ANDROID_ALPHA_KEY_ALIAS`, `ANDROID_ALPHA_KEY_PASSWORD`, set with
`gh secret set` without echoing them. The release workflow materializes a `0600` runner copy and fails
if any input is missing. A local signed build supplies the same four values through
`ANDROID_ALPHA_KEYSTORE_PATH` and the environment, then:

```bash
./gradlew --no-daemon testReleaseUnitTest lintRelease assembleRelease bundleRelease
"$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --verbose --print-certs app/build/outputs/apk/release/app-release.apk
jarsigner -verify app/build/outputs/bundle/release/app-release.aab
```

## 4. Backup, restore, upgrade

Accepted commands persist immediately through the serialized runtime and one Dexie transaction, but
app-private storage is not an external backup. Before every install or upgrade: export a full vault
from Settings, save it to durable storage outside the app through the share sheet (32 MiB cap;
larger vaults export from desktop), keep a second copy, and remember that cloud backup carries no
device-local media. Restore validates the whole backup before replacing state, history, and assets in
one transaction; on any interruption reopen the app, verify the prior vault, and retry. Never clear
storage or uninstall as a recovery step.

Upgrade in place with `adb install --replace`. `INSTALL_FAILED_UPDATE_INCOMPATIBLE` means the
signing identities differ; stop and check the fingerprint.

Android system backup is off and is not the recovery contract. The manifest sets
`android:allowBackup="false"`, and because Android 12+ still runs device-to-device transfer with that
flag, `res/xml/data_extraction_rules.xml` (cloud backup and device transfer) and
`res/xml/backup_rules.xml` (Android 11 and older) exclude every storage domain. The WebView IndexedDB
vault, the ADR-035 player-private store, databases, and Keystore-encrypted preferences leave the
device only through the E2EE cloud backup and explicit exports. A new phone restored from Google
backup or a transfer cable starts empty: import the vault export, sign in again, and re-enter AI
credentials. Never add an `<include>`, narrow an exclude, or declare a backup agent;
`tests/unit/android-backup-rules.test.ts` fails if WebView or database storage becomes backable.

## 5. Alpha behaviour and limits

The full IA is available (bottom tabs plus the More sheet on phones, the rail on wider screens).
Maps always open in Quick Map mode: pan, pinch, zoom controls, selection, token and POI placement,
fog, layers, undo, projection, import and export, and generator presets, with editing explicitly
armed and precision authoring desktop-only. Manual and cloud session codes work; mDNS discovery,
native windowing, and local Ollama are desktop-only; hosted HTTPS AI providers work. Shared
`application/json` or `application/octet-stream` files open an import review (8 MiB cap). Two
home-screen shortcuts (Session, Play) and two notification channels (`lamplight-live-session`,
`lamplight-updates`) exist from first launch; posting needs the explicit Android 13+ opt-in.
Notifications are posted now, never scheduled, so the manifest requests only `INTERNET` and
`POST_NOTIFICATIONS` and removes the exact-alarm, boot and wake-lock permissions that
`@capacitor/local-notifications` merges in; `tests/unit/android-manifest-permissions.test.ts` fails if
a plugin update adds another. Without
trusted cloud coordinates the account, backup, and relay controls fail closed and local play works
offline.

## 6. The Google Play build (production cloud)

The Play build is the same APK/AAB built with the trusted production cloud coordinates, so it has
sign-in, E2EE cloud backup and online play for accounts with a plan, and the production legal
identity in Settings > About (no `[LEGAL ...]` placeholders). It sells nothing: plans are bought on
the web, and the Android build names no outside purchase.

**Build it.** Dispatch `release.yml` for an existing tag with either channel `production` (also
signs the desktop installers, so it needs every `desktop-release` signing secret) or channel
`preview`/`rc` with **android_cloud** ticked (desktop installers stay unsigned and local-first).
Tag pushes never build a cloud Android package. Either dispatch runs the
`production-cloud-config` job in the protected `production` environment, so it waits for that
approval as well as the `desktop-release` one. The job assumes `AWS_PROD_DEPLOY_ROLE_ARN` (the role
`promote-production.yml` uses; its trust is the `production` environment, so nothing new is
needed), reads only the `/dndtools/prod/*` SSM coordinates with `pull-cloud-env.mjs prod`,
validates them, and hands them to the Android build as a one-day artifact. The Android build then
requires `VITE_CLOUD_STAGE=prod`, builds and syncs Capacitor, checks that the bundle carries exactly
those cloud origins, and runs `check-legal-placeholders.mjs` on both `dist` and the synced
`android/app/src/main/assets/public`; any failure stops the release. Promote production
(`promote-production.yml`) with a tag that has the CORS change below before shipping a cloud build.

Locally: `node apps/gm-react/scripts/pull-cloud-env.mjs prod` (needs the `dndtools` profile with
read access to production SSM), then `pnpm --filter @dndtools/gm-react android:sync` and the signed
build in §3. Delete `apps/gm-react/.env.local` afterwards so later local builds stay local-first.

**Why cloud calls work from the WebView.** Capacitor serves the renderer from `https://localhost`
(`androidScheme: 'https'`, default hostname), and the WebView enforces CORS like any browser. The
sync API and app API therefore list `https://localhost` in `AllowOrigins` in every stage
(`infra/sync-api/template.yaml`, `infra/app-api/template.yaml`; pinned by
`tests/unit/cloud-cors-origins.test.ts`). This grants nothing to other local pages: both APIs take
a bearer token in the `Authorization` header, never a cookie, and credentials are never allowed.
Sign-in needs no change: the app talks to Cognito directly with SRP (Cognito answers CORS for any
origin), and the hosted UI and its callback URLs are not used. Signaling is a WebSocket, which CORS
does not cover. Two things must not change: the Capacitor hostname (the IndexedDB vault is keyed to
`https://localhost`, so a new hostname orphans every installed vault) and native HTTP
(`CapacitorHttp` would reroute every `fetch`, AI streaming included, around the WebView). The
packaged desktop renderer (`dndtools://app`) cannot be listed because API Gateway rejects
custom-scheme origins; its main process answers CORS for exactly the two API origins in the build
instead (`apps/gm-react/electron/cloud-cors.cjs`).

**Check a cloud build on a device before the closed test.** After a production promotion that
includes the CORS change: install the cloud APK, sign in with a test account that has a plan, make
a change, run a backup, restore it on a second device or the web, create and redeem an invite, and
host and join an online session. In `chrome://inspect` (debug build only) a CORS failure shows as
`blocked by CORS policy` on the sync or app API.

## 7. API 36 acceptance

Before publishing, run the signed APK on a clean API 36 emulator and keep the logs. Cover: fresh,
cold, and offline launch and every primary route; compact portrait, short landscape, tablet, split
screen, rotation, 200% text, reduced motion, forced colors, and a keyboard-reduced viewport;
background, resume, and process restart with persistence; Back ordering (overlay, editor, router
history, minimize); secure sign-in persistence, notification opt-in, share and export, file import,
external links; both shortcuts, a dropped undeclared shortcut route, both channels, and a shared
file opening the import review (`scripts/android-emulator-acceptance.sh` covers those four); the
Quick Map matrix including byte-preservation of desktop geometry; interrupted restore and low-storage
recovery; and an upgrade over the previous APK signed with the same key. The release workflow
additionally runs the Gradle tasks, verifies both signatures, and installs and cold-launches on API 36. Browser E2E and axe remain mandatory because Android runs the same renderer.

Release artifacts and the publish procedure: [`../development/RELEASING.md`](../development/RELEASING.md).
