# Changelog

User-facing release notes for the GM command platform (`@dndtools/gm-react`). Entries from the retired
v1 document-editor have been removed; that application's last state is preserved at the git tag
`v1-final`.

## [Unreleased]

## [0.4.10] - 2026-12-22

### For players and GMs

- On Android the app is now called Lamplight and installs as a new app, ready for Google Play. If
  you installed an earlier Android alpha, export your campaign from it first, then import it in this
  version; the old app keeps your data until you remove it.
- Maps (the map builder), Community and public wikis show a Coming soon page in this release while
  they are being finished. The sidebar, Tools and the tablet rail mark them Coming soon, the phone's
  tabs leave them out and its More menu marks Maps as coming soon, and the Extensions marketplace
  says Coming soon.
- While Maps and Community are coming soon, the rest of the app no longer sends you there: the
  getting-started guide (its map step now reads Add a note), the Create shortcuts, the import list,
  search and Notes search (no map places), the command palette (no New map, and Go to leaves out
  coming-soon sections), map tiles (no Open in editor or Open map) and the live session's stage
  panel (it no longer says to create a map in Maps). The Command Center's Library card reads Coming
  soon for maps instead of a count, and the Graph says a map or place can't be opened yet instead
  of offering Open in Maps.
- Plan cards, checkout, the plan comparison and Settings › Subscription mark the map builder and
  fog of war, community modules and public wiki publishing as Coming soon instead of listing them as
  included, and Beacon's tagline says publishing is coming soon. Settings › Subscription also
  shows the plan cards in your language instead of English.
- On a phone, the Session screen has a "Jump to" row that stays at the top while you scroll. It
  takes you straight to Combat, Dice, Tables, Handouts or Party instead of scrolling past every
  panel. Tablets and desktops are unchanged.
- Each assistant response in Settings › AI & tools has a Report button for offensive or harmful
  output. Signed in to your Lamplight account and online, you pick a reason, add a note if you
  like, and send it from the app; it carries the response, the provider and model names, the app
  version and platform, and is stored without your account for 180 days. Otherwise (or if sending
  fails) it shows the whole email draft to our support address with the response quoted in it,
  then opens that draft in your mail app (or copies it, on desktop). The report is also saved on
  this device.
- The first setup screen now explains storage plainly: your campaign is saved on this device, a new
  campaign uses Cloud-Enhanced by default, what Cloud-Enhanced agrees to, and that in this edition
  our server can't read your campaign because cloud backup is end-to-end encrypted on your device.
- The player view with no player character now offers a next step: the GM gets a New player
  character button, and a player is told that their GM gives them a character.
- In the player companion, a shared faction or quest handout is labelled Faction or Quest, as it is
  everywhere else, instead of Story entry.
- On a phone, screen readers now treat the "Session live" strip above the tab bar as its own named
  region, so moving by region no longer skips it.
- The Command Center now says "screen" like the rest of the app: its section is Screens, and its
  buttons read New screen, Open screen and Enter screen.
- On a phone, small text such as the tab labels, the "Session live" strip and the details on
  character cards, sheets and the companion is never smaller than 12 pixels. Tablets and desktops
  are unchanged.
- On a narrow screen, a row of tabs, such as Story's or Characters', stays on one line and scrolls
  sideways instead of breaking onto two lines. The arrow keys still reach every tab, and a faded
  edge shows when there are more.
- On a phone, the Player view's character bar lines up with the rest of the page, and Short rest,
  Long rest and Inspiration sit on their own row under the name.
- When the notes list stays beside an open note, a new note lets you type straight away instead of
  waiting for a tap on its text, and closing it takes you back to where you started.
- On a touch screen such as a tablet's browser, the controls for editing a screen (Pin, details,
  Undo, Redo, resize, Flow or Canvas and the inspector's Close) and the companion's dice mode and
  modifier buttons are large enough to tap easily.
- Story's NPCs tab keeps its New NPC button once the campaign has an NPC, as Quests and Factions
  do.
- In Characters, picking Party, NPCs or Bestiary when the campaign has none of that kind now says
  so and points you back to All, instead of saying nothing matches a filter. The GM also gets a
  button there to create one.
- The Android app can sign in, back up to the cloud and play online with a cloud plan.
- The desktop app can now reach cloud backup and the other cloud features after you sign in;
  Lamplight's servers had been turning its requests away.
- The Android app no longer shows cloud plans or prices, or names another place to buy one.
  Settings › Subscription shows your plan and its status, and a plan on your account still works
  there.
- On Android, a failed renewal now just says the last renewal payment didn't go through (there is
  no Manage billing button there to point to), and the app no longer suggests trying a plan
  preview for Co-GM seats, cloud backup or wiki publishing. Desktop, which also has no billing
  button, gets the same plain status line.
- On Android 14 and newer, a notification (a finished assistant run, or the live-session status)
  no longer opens the Alarms & reminders settings screen first. The Android app also stops asking
  for the alarm, start-at-boot and keep-awake permissions it never used.
- A full refund of the current billing period, or a chargeback, now ends the paid plan it paid for
  straight away. A partial refund keeps the plan.
- When a paid plan is ending or has ended, Settings › Subscription shows the date the encrypted
  cloud copy of your vault will be deleted: 30 days after the plan ends, as the Terms say, unless
  you subscribe again. Campaigns on your devices are never affected.

## [0.4.7] - 2026-10-26

### For players and GMs

- Accounts, plans, invites and the wiki reach Lamplight's servers through a new protected address,
  behind a web firewall. Desktop and Android installs from 0.4.6 or earlier need this update for
  those features.

## [0.4.6] - 2026-10-26

### For players and GMs

- The top bar on a wide screen shows Host table, Preview as player, Start or End session and
  Account with their names. On narrower screens one Table controls button opens the same controls
  as a labelled list.
- Account opens a menu instead of signing you out on a single press.
- Settings, imports, the wiki publisher and map captions now point you to Maps, Notes and
  Notes → Sources, matching the section names, in English and Spanish.
- Old bookmarks to the board and the earlier section addresses open the right screen.
- The Privacy Policy and Terms of Service name who runs Lamplight and how to reach us:
  support@lamplight.click.

## [0.4.5] - 2026-10-25

### For players and GMs

- The app is organised into six sections on every device: Screens, Characters, Maps, Story, Notes
  and Tools. On a phone the Screens tab opens a short list with the Command Center, the DM screen,
  Session, your pinned screens and the full library.
- A new Tools page gathers audio, extensions and community in one place.
- A character finished in the builder keeps the ability scores and stats the builder showed.
- Character history now records rests, combats and level-ups.
- Starting a session picks a scene your players can see, and falls back to a private one only when
  none is shareable.
- An imported map image shows in the map editor straight away.
- Shipped game-system vocabulary is translated into Spanish, and systems you forked keep the words
  you wrote.
- Help has a way to send beta feedback.

### Security

- Updated Electron, Vite, Zod and the network libraries underneath them for seven published
  high-severity advisories.

## [0.4.4] - 2026-10-14

Same application as 0.4.3. 0.4.3's Android release check could not reach the app's private storage
on the test device, so it produced no installers and is superseded; the 0.4.3 to 0.4.0 notes below
describe this release too.

### For players and GMs

- The Android release check reaches the app's saved vault again, so it once more proves your data
  survives a restart and an update before the release is published.

## [0.4.3] - 2026-10-14

Same application as 0.4.2. 0.4.2's Android release check could not reach a button on a fresh
install, so it produced no installers and is superseded; the 0.4.2, 0.4.1 and 0.4.0 notes below
describe this release too.

### For players and GMs

- The Android release is checked again on a fresh install before it is published.

## [0.4.2] - 2026-10-14

Same application as 0.4.1. 0.4.1's Windows and macOS installers could not be built, so it produced
no installers and is superseded; the 0.4.1 and 0.4.0 notes below describe this release too.

### For players and GMs

- Windows and macOS installers build again. Two source files whose names differed only in
  capitalization confused those systems' file names.

## [0.4.1] - 2026-10-14

Same application as 0.4.0 with patched dependencies. 0.4.0's release build stopped at the
dependency check, so it produced no installers and is superseded; its notes below describe this
release too.

### For players and GMs

- Android: updated the app runtime to fix a flaw that could let remote content load as if it came
  from the app itself.

## [0.4.0] - 2026-10-14

The first release-candidate preview of Lamplight. Installers are still alpha prereleases: the
Android build is signed with the alpha key and the desktop installers are unsigned.

### For players and GMs

- Graph and Search keep up on a large campaign: the graph updates after an edit in under a third
  of the time it took, results appear as you type, and a full board opens without loading the
  editing tools until you use them.

- Preview as a player shows what that player's phone shows. Picking a player or Observer from the
  top bar's View as menu opens the player view as them, with their character and the scene you
  assigned them, and none of the GM menus. A banner says who you are previewing; Exit preview or
  Escape takes you back to the page you came from. The menu's lower rows can be clicked again on
  pages with cards under it.
- Help says Help. It opens on the guide for the screen you are on, and new guides cover Screens,
  Characters, Notes and Settings. On a phone, the guides tell you what to tap instead of which keys
  to press.
- Dice, rollable tables, combat and handouts work on the Session screen before a session starts.
  Rolls made then stay in the roll history, marked "Outside a session". The button that used to
  read "Go live" is now Start session.
- Board widgets stop repeating the GM-only badge on every tile. Shared, hidden and mixed tiles are
  still marked.
- Things have one name wherever they appear: Note, Quest, Faction, NPC, Map or Place. The Graph,
  the Notes filter, search and the link menu you open by typing two square brackets used to call a
  faction "Story entry" or "Note". The sidebar's Story line counts quests and factions instead of
  "threads", and note cards show how many links a note has. Saved searches can't yet keep Notes,
  Quests and Factions apart, so the filter says so when you pick only some of them, and a saved
  search reopens showing exactly what it finds. In the sample campaign, the Ashen Hand
  is now a faction on Story rather than a note. Vaults that already hold the sample note keep it as
  it is.
- Experience complexity now means something outside Settings. Beginner hides Extensions and
  Community from the menus, hides New widget and Permissions on the Command Center, and skips the
  widget builder's Advanced step (custom code and host access) unless the widget already uses it.
  The builder says the step is hidden and offers Switch to Standard. Each card in Settings ›
  Appearance and in setup lists what that level hides. Expert hides nothing.
- **Migration note:** Standard is now the default experience level. Before this release, a device
  that had never picked a level ran as Beginner, even though setup recommended Standard. Such a
  device now opens at Standard and shows Extensions, Community, New widget and the Standard
  Settings panels. If you picked a level yourself, Beginner included, it stays as it is. To go back,
  choose Beginner in Settings › Appearance › Experience complexity.

### Changes

- The README and landing page now show the board and atlas with the built-in sample campaign.
  Screenshots are captured from the app by a local browser suite, with source revision and image
  hashes recorded alongside them.
- System package authors can validate their packages with `pnpm systems:validate` and follow
  the authoring guide in `docs/architecture/SYSTEM_PACKAGES.md`.
- Board widgets hide repeated GM-only badges by default. Shared, hidden, and mixed visibility
  remain marked; a preference restores the GM-only labels.
- Dice, rollable tables, combat and handouts work on the Session screen before a session starts.
  Rolls made then stay in the roll history, marked "Outside a session", and are left out of the
  session log. The button that used to read "Go live" is now **Start session**: it starts the log,
  the clock and the automations.

For available installers and upgrade steps, use the [alpha install guide](apps/gm-react/INSTALL-ALPHA.md).
Export a vault backup before updating, especially on Android, where uninstalling removes local data.

## [0.3.7] - 2026-09-09

Same application code as 0.3.6, plus the three Android fixes below. 0.3.6's release build never
completed — its Android job could not compile — so it produced no installers and is superseded.

### For players and GMs

- The Android app builds again, so this release has an Android installer.
- A home-screen shortcut now opens the app with home directly beneath it: one Back from Session or
  Play takes you home, however many shortcuts you used before.

### Changes

- Fixed the Android build: a shared-file reader caught `IOException | SecurityException |
RuntimeException`, and `SecurityException` extends `RuntimeException`, which javac rejects in a
  multi-catch. No Android package could be built from 0.3.6.
- A home-screen shortcut now leaves the app root directly beneath it: one Back from Session or Play
  returns home from any depth. Shortcuts previously stacked on the history, so Back landed on
  whichever shortcut was tapped before and home was only reached after as many Backs as shortcuts
  used that session.

## [0.3.6] - 2026-09-09

The RC loop's second integration batch: 75 stories across maps, audio, knowledge, session play,
characters, cloud and the platform shells.

### For players and GMs

- Maps: combat tokens follow the fight onto every map, with range, path and area measuring tools.
  Fog you lift fades away on the players' screens.
- Audio: a free starter pack of sounds, music that starts and stops with combat, and an optional
  sound on a natural 20.
- Notes: templates, saved searches, a campaign calendar, and one-click repair for broken links.
- Session: conditions run out on their own when their rounds are up, encounters can be saved and
  placed on the map, and a break timer sits in the quick panel.
- Characters: party-wide experience and level-up, a downtime journal, a shared party stash, and
  private player notes the GM cannot read.
- Remote play: the player's phone draws the projected map with your fog and tokens, and players can
  read a recap between sessions.
- The desktop app updates itself, and Lamplight can be installed from the browser and used offline.

### Changes

- **Maps.** Combat tokens now live on the editor canvas and follow the running fight onto every map
  surface; range, path and area-of-effect measuring tools; fog the DM lifts fades off the player's
  own screen; the raster import wizard calibrates the map it imports; generation knobs re-threshold
  without hammering the generator; a breadcrumb for drilling into nested maps; and a POI can spawn a
  linked note that previews in its popover.
- **Audio.** Assets carry duration, a waveform thumbnail and tags. A bundled CC0 starter pack
  installs on demand. Scene packages link to POIs and export/import as `.dndscene`. Combat music
  fires automatically on real combat start and end, a natural 20 can make a noise (every sound effect
  has its own switch), and the assistant can set the atmosphere and suggest one in the prep digest.
- **Knowledge.** Templates and snippets, filters and saved searches each get a real screen; a saved
  search runs straight from the command palette, which itself grows actions, contextual rows, a `>`
  prefix and recents. A campaign calendar can be defined and notes dated against it, notes get typed
  relationship edges, clusters/momentum/dormant-arc surfacing, and one-click repair for broken
  wikilinks.
- **Session.** Rollable tables from the console; conditions carry a duration and run out on the round
  tick; a stat block opens from a tracker row; encounter builder v2 with counts, saved encounters,
  map placement and ambush; a continuity check after capture; and a countdown/break timer with lap
  marks in the quick panel, also operable from a widget tile.
- **Characters.** Package-driven advancement with party-wide XP and level-up (the assistant can
  propose a whole level-up and apply it atomically on approval), a downtime journal kind, a history
  timeline, party stash v2, player-private notes the DM cannot read, and highlight compilation.
- **Cloud and remote play.** Cross-device merge sync over the ciphertext op-log; connection status,
  presence and a dictated room + PIN in the host/join panel; the player companion draws the projected
  map with the DM's fog and tokens; a between-session inbox with a wiki recap feed; opt-in,
  content-free product analytics; marketplace listing kinds with a `.dndmodule` bundle format and
  creator tooling (publish checklist, license and changelog); and the Cloud-Enhanced phase-2 KMS key
  with a plaintext-upload gate.
- **Platform.** Desktop auto-update through electron-updater and GitHub Releases; Lamplight installs
  from the browser and keeps working offline; files share into the app and open from a shortcut into
  a live session; a game system shares as a module file and the shelf filters by kind. The iOS shell
  is deferred in an ADR, with iOS given its own runtime kind.
- **Canvas.** Fit / Comfortable / Detail zoom presets and scroll-natural pan on both the board and
  the scene canvas; the map tile draws the real map, the running fight and the DM's map actions.
- Fixed on the way in, all found by running the whole browser suite across the batch rather than
  story by story: a selected point of interest laid a pointer trap across the map editor, so no
  token or marker could be dragged while one was open; closing the quick-map properties sheet was
  undone the moment you picked another tool with something selected, and the sheet's scrim then ate
  the next press on the canvas; the import wizard offered SVG and then refused to let go of one,
  because it never read the file's size; the combat tile's new Next-turn button filled a phone
  tile's whole body and clipped every combatant row out of it; the map tile's DM actions sat under
  the 48dp Android touch floor; and the map tile's zoom cluster could slip under a neighbouring
  tile on a phone.
- Internal: the core suite runs in ~20s so the e2e shards are no longer blocked, five oversized
  `.tsx` files are split back under the file-size gate, and the `js-yaml` override is lifted to
  4.3.2 for GHSA-2883-xcg3-v3hh.

## [0.3.5] - 2026-09-07

- Fixed the Android release build: the Gradle wrapper is pinned back to 8.14.3, since Gradle 9.6+
  drops an internal API the Android Gradle Plugin 8.x still uses. Dependabot now ignores wrapper
  bumps past 9.5 until AGP itself moves to 9. Same application code as 0.3.4.
- The core movement-range frame budget is judged only outside coverage-instrumented runs.

## [0.3.4] - 2026-09-07

### For players and GMs

- You can set your own display name from the player roster, and the GM seat reads "Dungeon Master"
  until it is named.
- The map editor gains tokens, a prop library, lighting and line of sight, travel routes, and touch
  gestures for pinch, pan and long-press.
- Session: start and end flows, a quick panel on every screen, a one-handed hit point keypad with
  undo, and a roll log you can export.
- Characters: class resources from your game system, a rest workflow, a guided level-up, and a live
  party panel during remote play.
- A Help menu, a keyboard shortcut list, and a Pathfinder 2e sample system.

### Changes

- Fixed the sidebar account block: the presence label no longer squeezes the name column, the DM
  seat reads "Dungeon Master" until named, and clicking it opens Settings › Players. A DM (or any
  actor, for their own seat) can now set their display name from the roster; the rename is a durable
  `permission.rename-actor` command that replicates to a connected table.
- Fixed the Electron shell's permanent window scrollbar (the title-strip inset collapsed through the
  body), themed the scrollbars, and removed the sidebar's own overflow at short window heights.
- Map editor: token layer, stamp/prop library, lighting and line-of-sight, room-graph view and
  stocking editor, travel routes with distance and pace, party marker, fog brush ergonomics and
  polygon lasso, list view and screen-reader inventory, arrow-key POI navigation, and a touch gesture
  model (pinch, momentum, double-tap zoom, long-press menu). Dense static fills bake to a canvas.
- Session: start/end session flows, a session quick panel on every route, one-handed HP keypad with
  a five-second undo, tracker keyboard model, roll labels and per-die breakdown with an exportable
  roll log, inline `[[roll:…]]` in notes and handouts, end-of-session capture, and combat map
  persistence and archive. Damage prompts the concentration check and the tracker shows who is dying.
- Characters: class resources render from the active system package, a rest workflow that spends hit
  dice, a guided level-up wizard, and a live party panel over remote play.
- Systems and widgets: the System tab is a system package picker; a DM can fork a rules system and
  edit it field by field; a Pathfinder 2e sample installs from the picker; dice, turn model, chrome
  vocabulary and widget bodies read the active package; the starter library ships seven real widgets;
  the builder's Advanced step writes custom HTML and JavaScript; an assistant can propose, generate
  and iterate on a widget with a diffed re-run.
- Knowledge: one sanitized markdown renderer with callouts, tables, figures and wikilinks, and a note
  editor with a toolbar, `[[` autocomplete, `/` insert menu, preview and autosave. Scene packages
  play, show and push in one click over a Web Audio engine.
- AI: semantic diff preview and three-way conflict review for staged proposals, an audit browser
  with export, batch review, a model router with per-task backend choice, local embeddings with
  hybrid search ranking, and Ollama model management.
- UX and platform: one keyboard shortcut registry behind the handlers, the `?` overlay and Settings;
  a Help menu; maturity-signal badges; typed device preferences and a platform capability layer; RTL
  readiness; a community translation workflow; the axe gate extended to every durable workspace; a
  Settings › About › Diagnostics screen with redacted export.
- Engineering: file-size and coverage quality gates, typed `any` seams, SEC-008 regression gates,
  stage-scoped observability and cost guardrails (ADR-028), and dependency updates.

## [0.3.1] - 2026-07-28

- Fixed the incremental formatting baseline failures on `main` by formatting the dashboard and
  settings files that landed ahead of the CI baseline.
- Fixed cloud environment validation so omitted feature flags remain fail-closed as an empty flag set
  instead of breaking deploy-time validation.
- Fixed scheduled drift checks by skipping the bootstrap `foundation` stack, whose global budget and
  Cost Explorer resources do not report deterministic CloudFormation drift.
- Fixed supply-chain policy failures by normalizing GitHub Actions version annotations to the pinned
  revisions actually in use.

## [0.3.0] - 2026-07-15

### For players and GMs

- An early Android app for running the table from a phone or tablet, with a touch-first map mode.
- The assistant can work through several steps for you, and asks before it changes anything.
- Export your vault before installing or upgrading on Android: uninstalling the app removes the
  campaign stored on the device.

### Changes

- Added an alpha Android GM companion using the shared React renderer, `@dndtools/core`, Dexie vault,
  and Capacitor 8. The package is `com.dndtools.gm` (version code 3000; API 24 minimum, API 36 target).
- Added a centralized web/Electron/Android capability contract, Android lifecycle and Back handling,
  Keystore-backed encrypted credential storage, HTTPS-only native networking, notification opt-in,
  and native share/save export.
- Added Android Quick Map mode for touch-first live-session map use. Desktop-authored precision
  geometry continues to render and is preserved, while advanced drawing controls remain desktop-only.
- Added responsive and accessibility coverage for compact/landscape phones, large and folding
  layouts, safe areas, keyboards, text scaling, reduced motion, forced colors, focus, and 48px touch
  targets.
- Added staged multi-step AI assistant runs with cancellable streaming tool passes, richer guarded MCP
  write tools, guided provider setup, desktop-only local Ollama, and human approval before writes.
- Release automation now requires a permanent-alpha-key signed Android APK/AAB plus four refreshed
  unsigned desktop alpha installers, complete SHA-256/SPDX coverage, provenance attestations, and an
  API 36 install/cold-launch gate.
- Android alpha users should export a vault before every install or upgrade. Uninstalling removes the
  app-private vault and Keystore credentials; automatic LAN discovery, desktop windowing, local
  Ollama, advanced precision map authoring, iOS, and Google Play publication are not included. Native
  Android share/save exports are limited to 32 MiB; larger vaults can be exported from desktop.

- The desktop window now hides the traditional menu by default, keeps native window controls, and
  follows the selected application theme.
- Packaged pages now run from the secure `dndtools://app` origin with exact network and permission
  policies. Upgrades from v0.2.0 migrate and verify the legacy `file://` vault before opening; interrupted
  upgrades retry without deleting the source. Local folders must be reconnected once after this change.
- Cloud authentication, backup, remote play, production promotion, accessibility, and responsive layout
  paths received a broad release-hardening pass. See the release checklist for remaining operational
  prerequisites.
- Cloud backups now use account/vault/revision-bound encrypted envelopes, strict wire limits, atomic
  restore with runtime rollback, and fail-closed key custody. Existing unbound ciphertext is refreshed
  from the originating local vault and cannot be restored as-is.
- Local vault import now validates the complete backup, including content-addressed media, and replaces
  state/history/assets in one transaction. Normal command persistence is transactional as well.
- Account deletion now locks writes first, removes encrypted backup data in bounded pages, verifies a
  strongly consistent purge marker, removes public and account data, and deletes Cognito identity last.
