# Settings

Make Lamplight fit your table: how it looks, how much it shows, and where your campaign is kept.

## Find a setting

Open **Settings** and choose a section. **Appearance** holds the theme, interface density and **Experience complexity**, which decides how many tools are on screen. Start with Beginner or Standard and move up when you want more; nothing you have made is lost when tools are hidden. **Language & region** switches the app's language straight away.

<!-- keyboard -->

With a keyboard, Tab moves through the section list and the setting rows. **Accessibility** lists every keyboard shortcut, and ? shows the same list anywhere. To get here from anywhere, press Ctrl+K (⌘K on a Mac) and type Settings.

<!-- touch -->

On a phone, **Settings** is under **More** in the tab bar. Choose a section from the **Settings section** menu at the top of the page.

## Your campaign and your players

**Backup & history** exports a copy of your vault and holds the privacy mode, cloud backup and recovery-key controls; the **Privacy modes** guide explains them. **Vault connections** links a folder of notes. **Players** names the people at your table and **Permissions** decides what each of them can see and change.

## Comfort and safety

**Accessibility** turns on reduced motion and the high-contrast theme, and runs player-safety checks that confirm GM-only scenes, notes and handouts are hidden from every player view. **About & diagnostics** shows the version you are running and, in the desktop app, checks for updates.

## Reporting an assistant response

In **AI & tools**, each assistant response has a **Report** button for offensive or harmful output. If you are signed in to your Lamplight account and online, you choose a reason, can add a note, and send the report from the app. It sends the reason, your note, the response (up to 1,500 characters), the AI provider and model names, the app version and the platform. Your account, email and device are not stored with it, and it is deleted after 180 days. Otherwise the report becomes an email draft to the support address that you send yourself. Either way, the report is also saved on this device.

## Implementation references

Source review: 2026-10-04, repository baseline `9a7b675d` (app 0.3.7, RC-UX-6.6). These are
local implementation and existing test references, not a claim that device, network,
or release-installation checks were run for this guide.

- [index.tsx](../../apps/gm-react/src/screens/settings/index.tsx)
- [Appearance.tsx](../../apps/gm-react/src/screens/settings/Appearance.tsx)
- [Experience.tsx](../../apps/gm-react/src/screens/settings/Experience.tsx)
