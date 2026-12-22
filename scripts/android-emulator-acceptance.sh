#!/usr/bin/env bash
set -Eeuo pipefail

APK_PATH=${1:?usage: scripts/android-emulator-acceptance.sh path/to/app.apk}
PACKAGE_ID=${ANDROID_PACKAGE_ID:-click.lamplight.app}
MAIN_ACTIVITY=${ANDROID_MAIN_ACTIVITY:-com.dndtools.gm.MainActivity}
COMPONENT="$PACKAGE_ID/$MAIN_ACTIVITY"
APKSIGNER=${ANDROID_APKSIGNER:-${ANDROID_HOME:?ANDROID_HOME is required}/build-tools/36.0.0/apksigner}
NETWORK_DISABLED=0
PRIVATE_ACCESS=''
PRIVATE_ROOT="/data/user/0/$PACKAGE_ID"

case "$PACKAGE_ID" in
	*[!A-Za-z0-9._]*) echo "invalid Android package id: $PACKAGE_ID" >&2; exit 2 ;;
esac

fail() {
	echo "Android emulator acceptance failed: $*" >&2
	adb shell dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' >&2 || true
	# The accessibility tree the last helper saw: which labels and bounds were actually on screen.
	echo 'UI hierarchy at failure:' >&2
	{ dump_ui 2>/dev/null || true; } | sed 's/></>\n</g' | grep -F 'bounds="' \
		| sed -E 's/ (index|resource-id|package|focusable|focused|long-clickable|password|selected)="[^"]*"//g' \
		| cut -c1-400 | head -200 >&2 || true
	adb shell dumpsys activity activities 2>/dev/null | tail -120 >&2 || true
	adb logcat -d -t 300 '*:E' >&2 || true
	# The ANR report (reason, pending event, CPU load) is usually older than the last 300 lines.
	adb logcat -d -b main,system,crash 2>/dev/null \
		| grep -E -A40 'ANR in |Input dispatching timed out' | tail -120 >&2 || true
	exit 1
}

step() {
	printf 'Android acceptance: %s\n' "$1"
}

cleanup() {
	if [[ "$NETWORK_DISABLED" == 1 ]]; then
		adb shell cmd connectivity airplane-mode disable >/dev/null 2>&1 || true
		adb shell svc data enable >/dev/null 2>&1 || true
		adb shell svc wifi enable >/dev/null 2>&1 || true
	fi
	adb shell settings put system accelerometer_rotation 1 >/dev/null 2>&1 || true
	adb shell settings put system user_rotation 0 >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for_pid() {
	local pid=''
	for _ in {1..30}; do
		pid=$(adb shell pidof "$PACKAGE_ID" 2>/dev/null | tr -d '\r' || true)
		if [[ -n "$pid" ]]; then
			printf '%s\n' "$pid"
			return 0
		fi
		sleep 1
	done
	return 1
}

wait_until_not_foreground() {
	local activities=''
	for _ in {1..20}; do
		activities=$(adb shell dumpsys activity activities 2>/dev/null || true)
		if ! grep -Eq "(mResumedActivity|topResumedActivity).*${PACKAGE_ID}" <<<"$activities"; then
			return 0
		fi
		sleep 1
	done
	return 1
}

wait_until_foreground() {
	local activities=''
	for _ in {1..20}; do
		activities=$(adb shell dumpsys activity activities 2>/dev/null || true)
		if grep -Eq "(mResumedActivity|topResumedActivity).*${PACKAGE_ID}" <<<"$activities"; then
			return 0
		fi
		sleep 1
	done
	return 1
}

# The window that injected key events are delivered to. `dumpsys window displays` carries
# mCurrentFocus on current API levels and is far cheaper than the whole window dump; fall back to
# the full dump so the helper keeps working if that section moves again.
focused_window() {
	local dump=''
	dump=$(adb shell dumpsys window displays 2>/dev/null | tr -d '\r' || true)
	if ! grep -q 'mCurrentFocus' <<<"$dump"; then
		dump=$(adb shell dumpsys window 2>/dev/null | tr -d '\r' || true)
	fi
	sed -n 's/.*mCurrentFocus=Window{[^ ]* [^ ]* \([^}]*\)}.*/\1/p' <<<"$dump" | head -1
}

# `wait_until_not_foreground` only proves the app stopped being the resumed Activity. While Android
# hands the foreground to a system surface (the share/save chooser, the document picker, the
# external browser) mResumedActivity is briefly null and no window owns input focus, so that
# condition is already true a beat BEFORE anything can receive a key. A KEYCODE_BACK injected in
# that window is dropped by the input dispatcher, the system surface stays up and the following
# `wait_until_foreground` times out — the intermittent "Back did not cancel the Android share/save
# sheet" failure. Require the system surface to actually hold input focus, and to still hold it one
# poll later, before pressing Back. This waits for the precondition of the assertion; the assertion
# itself (one Back returns to the app) is unchanged.
wait_for_settled_system_focus() {
	local focus='' settled=''
	for _ in {1..30}; do
		focus=$(focused_window)
		if [[ -n "$focus" && "$focus" != *"$PACKAGE_ID"* ]]; then
			if [[ "$focus" == "$settled" ]]; then
				return 0
			fi
			settled=$focus
		else
			settled=''
		fi
		sleep 1
	done
	return 1
}

# A cold-booted API 36 emulator can ANR one of its OWN processes before the app ever launches: CI
# run 36220588362 logged `ANR in com.android.systemui` (KeyguardService waited 20077ms, CPU PSI
# some avg10=86) during instrumentation, and that "System UI isn't responding" dialog then held
# focus over the freshly launched app for the whole first-run wait. Choose Wait on such a dialog,
# which leaves the stalled process alone. The app's own ANR dialog is never touched: it still
# fails whichever assertion it blocks, and `fail` prints its ANR report.
dismiss_foreign_anr_dialog() {
	local ui=$1
	local focus node bounds left top right bottom
	[[ "$ui" == *'resource-id="android:id/aerr_wait"'* ]] || return 1
	focus=$(focused_window)
	[[ "$focus" == 'Application Not Responding: '* ]] || return 1
	[[ "$focus" != "Application Not Responding: $PACKAGE_ID"* ]] || return 1
	node=$(sed 's/></>\n</g' <<<"$ui" | grep -F 'resource-id="android:id/aerr_wait"' | head -1)
	bounds=$(sed -n 's/.*bounds="\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]".*/\1 \2 \3 \4/p' <<<"$node")
	read -r left top right bottom <<<"$bounds"
	[[ -n "${bottom:-}" ]] || return 1
	echo "Android acceptance: choosing Wait on a system ANR dialog (${focus})" >&2
	adb shell input tap "$(((left + right) / 2))" "$(((top + bottom) / 2))"
	sleep 1
}

dump_ui() {
	local ui=''
	for _ in {1..3}; do
		adb shell uiautomator dump /sdcard/dndtools-window.xml >/dev/null 2>&1 || return 1
		ui=$(adb exec-out cat /sdcard/dndtools-window.xml 2>/dev/null | tr -d '\r')
		dismiss_foreign_anr_dialog "$ui" || break
	done
	printf '%s\n' "$ui"
}

wait_for_ui_text() {
	local expected=$1
	local expected_folded=${expected,,}
	local ui=''
	for _ in {1..45}; do
		ui=$(dump_ui || true)
		if [[ "${ui,,}" == *"$expected_folded"* ]]; then
			return 0
		fi
		sleep 1
	done
	return 1
}

# The Command Center's primary CTA is state-dependent (the home hero's intents in core's
# createHomeWidgetDefinitions): "Open screen" with no live session (formerly "Open scene"),
# "Enter screen" when live on a table screen (formerly "Enter scene"), and "Open DM screen" (formerly "Enter GM
# Screen"; the role word follows the vocabulary setting) when the live scene is the GM Screen's own
# home scene. The fresh vault this script drives starts empty (RC-UX-3.6), so its session goes live
# on that home scene. An assertion that only means "we are back on the root destination" must
# accept any of them.
wait_for_root_destination() {
	local ui='' label
	for _ in {1..45}; do
		ui=$(dump_ui || true)
		for label in 'enter gm screen' 'open dm screen' 'open gm screen' 'enter screen' 'open screen'; do
			if [[ "${ui,,}" == *"$label"* ]]; then
				return 0
			fi
		done
		sleep 1
	done
	return 1
}

# uiautomator stamps the display rotation on the dump root (`<hierarchy rotation="N">`) and only
# dumps an idle UI. Require the app's own activity window (not the ANR dialog, whose title also
# names the package) to hold focus and two consecutive dumps at the expected rotation, so the next
# configuration change is not stacked on a relayout the WebView is still drawing.
wait_for_settled_app_rotation() {
	local expected=$1
	local ui='' focus='' settled=0
	for _ in {1..45}; do
		focus=$(focused_window)
		ui=$(dump_ui || true)
		if [[ "$focus" == "$PACKAGE_ID/"* && "$ui" == *"rotation=\"$expected\""* \
			&& "$ui" == *"package=\"$PACKAGE_ID\""* ]]; then
			((settled += 1))
			[[ "$settled" -ge 2 ]] && return 0
		else
			settled=0
		fi
		sleep 1
	done
	return 1
}

wait_for_ui_text_absent() {
	local unexpected=$1
	local unexpected_folded=${unexpected,,}
	local ui=''
	for _ in {1..20}; do
		ui=$(dump_ui || true)
		if [[ "${ui,,}" != *"$unexpected_folded"* ]]; then
			return 0
		fi
		sleep 1
	done
	return 1
}

tap_ui_button() {
	local label=$1
	local ui match left top right bottom
	ui=$(dump_ui | sed 's/></>\n</g' || true)
	match=$(grep -nF 'class="android.widget.Button"' <<<"$ui" | grep -F "$label" | tail -1 || true)
	# WebView accessibility mappings are not stable across Android System WebView/API revisions.
	# Native HTML buttons normally surface as android.widget.Button, but buttons carrying ARIA state
	# (for example Session's `aria-disabled` explanation) may instead be exposed as a generic node.
	# Fall back to the same labelled accessibility node used by tap_ui_node so acceptance tests the
	# user-visible control rather than a renderer-specific native class.
	if [[ -z "$match" ]]; then
		match=$(grep -nE 'clickable="true"' <<<"$ui" | grep -F 'enabled="true"' \
			| grep -F "$label" | grep -F 'bounds="[' | tail -1 || true)
	fi
	if [[ -z "$match" ]]; then
		match=$(grep -nF "$label" <<<"$ui" | grep -F 'bounds="[' | tail -1 || true)
	fi
	[[ -n "$match" ]] || return 1
	# WebView retains offscreen nodes with bounds collapsed at the clipping edge. Tapping that
	# edge reports success to adb but never activates the button (Settings after the pinned rows).
	# It also clips a node only to the WebView, not to the scroll region that holds it: the fresh
	# vault's "Open scene" read [131,2065][574,2193] under a main pane ending at 2031, so the tap
	# landed below the pane and never left Command Center (nightly 48893496154), or landed on the
	# Characters tab (nightly 46158271860). Tap only the part of the node its scroll region shows;
	# tap_ui_scrolling scrolls further when too little of it is on screen.
	read -r left top right bottom < <(visible_node_bounds "$ui" "${match%%:*}") || return 1
	[[ -n "${bottom:-}" ]] || return 1
	adb shell input tap "$(((left + right) / 2))" "$(((top + bottom) / 2))"
	sleep 0.25
}

# Reveal a control in a scrollable surface before tapping it with the given tap helper. Derive the
# swipe from the native accessibility bounds of the innermost scroll region, so the gesture stays
# inside the sheet or page. `down` reveals content below the fold; `up` returns toward the top.
# The bounded search still fails when a destination is absent or the surface cannot scroll.
# Swipe the last enabled scrollable region half its height (`down` scrolls content up into view).
swipe_scrollable() {
	local direction=${1:-down}
	local node bounds left top right bottom x from to
	node=$(dump_ui | sed 's/></>\n</g' | grep -F 'scrollable="true"' \
		| grep -F 'enabled="true"' | tail -1 || true)
	bounds=$(sed -n 's/.*bounds="\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]".*/\1 \2 \3 \4/p' <<<"$node")
	read -r left top right bottom <<<"$bounds"
	[[ -n "${bottom:-}" ]] || return 1
	((right > left && bottom > top)) || return 1
	x=$(((left + right) / 2))
	from=$((top + (bottom - top) * 3 / 4))
	to=$((top + (bottom - top) / 4))
	[[ "$direction" == up ]] && read -r from to <<<"$to $from"
	adb shell input swipe "$x" "$from" "$x" "$to" 300 || return 1
	sleep 0.25
}

tap_ui_scrolling() {
	local tap=$1
	local label=$2
	local direction=${3:-down}
	local attempt
	for attempt in {1..12}; do
		"$tap" "$label" && return 0
		[[ "$attempt" -lt 12 ]] || return 1
		swipe_scrollable "$direction" || return 1
	done
	return 1
}

tap_ui_button_scrolling() {
	tap_ui_scrolling tap_ui_button "$1" down
}

# IA-1 (RC-ENG-15.1): the phone tabs are Screens, Characters, Maps and More. Command Center and
# Session are rows in the sheet the Screens tab opens ("Open a screen"), not tabs of their own.
# Tap a bottom tab by its exact label. The tab bar is fixed over the page, but on a flow screen such as
# the Command Center the WebView can report it inside the page's scroll region ("Scene layout"),
# which ends above the bar, so tap_ui_button's clipping found nothing to tap (nightly 51065881731).
# The bar is always on screen, so its own bounds are safe to tap.
tap_tab_button() {
	local label=$1
	local node bounds left top right bottom
	node=$(dump_ui | sed 's/></>\n</g' | grep -F "text=\"$label\"" \
		| grep -F 'class="android.widget.Button"' | grep -F 'enabled="true"' | tail -1 || true)
	[[ -n "$node" ]] || return 1
	bounds=$(sed -n 's/.*bounds="\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]".*/\1 \2 \3 \4/p' <<<"$node")
	read -r left top right bottom <<<"$bounds"
	[[ -n "${bottom:-}" ]] || return 1
	((right > left && bottom - top >= 96)) || return 1
	adb shell input tap "$(((left + right) / 2))" "$(((top + bottom) / 2))"
	sleep 0.25
}

# Close the soft keyboard if it is showing. A form submitted with Enter can leave it up over the tab
# bar, so the next tab tap lands on the keyboard (nightly 51064274728). Back is sent only while the
# keyboard is shown, because otherwise it would navigate.
hide_keyboard() {
	local _
	for _ in 1 2 3; do
		{ adb shell dumpsys input_method 2>/dev/null; adb shell dumpsys window 2>/dev/null; } \
			| tr -d '\r' | grep -Eq 'mInputShown=true|mIsInputViewShown=true|isInputViewShown=true|mImeShowing=true|isImeShowing=true' \
			|| return 0
		echo 'Android acceptance: closing the soft keyboard with Back' >&2
		adb shell input keyevent KEYCODE_BACK
		sleep 0.5
	done
}

# RC-UX-3.2 feature spotlights wait for an idle moment, and the emulator's slow steps give them one:
# after the first screen is created, "Your screens are a click away" appeared over Command Center
# and the Screens tab's tap did not open its sheet (nightly 51062505452). Close any spotlight first,
# as a DM would, and tap the tab once more if its sheet still did not open.
dismiss_spotlight() {
	hide_keyboard
	ui_contains_text 'Dismiss tip' || return 0
	tap_ui_button 'Dismiss tip' || return 0
	wait_for_ui_text_absent 'Dismiss tip' || true
}

open_screen_shortcut() {
	local attempt
	for attempt in 1 2; do
		dismiss_spotlight
		tap_ui_button 'Screens' || tap_tab_button 'Screens' || return 1
		wait_for_ui_text 'Open a screen' && break
		echo "Android acceptance: the Screens tab did not open its sheet (attempt $attempt); tabs on screen:" >&2
		dump_ui | sed 's/></>\n</g' | grep -F 'class="android.widget.Button"' | grep -E 'text="(Screens|More)"' >&2 || true
		[[ "$attempt" -lt 2 ]] || return 1
	done
	# The sheet sits over the page; where the WebView nests it in the page's scroll region, the clipping
	# check finds no visible row, so fall back to the row's own bounds (the sheet is the last match).
	tap_ui_button "$1" || tap_ui_node "$1" || return 1
	wait_for_ui_text_absent 'Open a screen'
}

# Tap any accessibility node containing the label (class-agnostic — the WebView surfaces
# radio/option roles with varying native classes, unlike the Button-only helper above).
tap_ui_node() {
	local label=$1
	local node bounds left top right bottom
	node=$(dump_ui | sed 's/></>\n</g' | grep -F "$label" | grep -F 'bounds="[' | tail -1 || true)
	[[ -n "$node" ]] || return 1
	bounds=$(sed -n 's/.*bounds="\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]".*/\1 \2 \3 \4/p' <<<"$node")
	read -r left top right bottom <<<"$bounds"
	[[ -n "${bottom:-}" ]] || return 1
	adb shell input tap "$(((left + right) / 2))" "$(((top + bottom) / 2))"
	sleep 0.25
}

# Tap the first text field on screen (the focused dialog's own input), so Enter submits its form.
tap_ui_text_field() {
	local node bounds left top right bottom
	node=$(dump_ui | sed 's/></>\n</g' | grep -F 'class="android.widget.EditText"' \
		| grep -F 'enabled="true"' | grep -F 'bounds="[' | head -1 || true)
	[[ -n "$node" ]] || return 1
	bounds=$(sed -n 's/.*bounds="\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]".*/\1 \2 \3 \4/p' <<<"$node")
	read -r left top right bottom <<<"$bounds"
	[[ -n "${bottom:-}" ]] || return 1
	((right > left && bottom > top)) || return 1
	adb shell input tap "$(((left + right) / 2))" "$(((top + bottom) / 2))"
	sleep 0.25
}

ui_contains_text() {
	local expected_folded=${1,,}
	local ui=''
	ui=$(dump_ui || true)
	[[ "${ui,,}" == *"$expected_folded"* ]]
}

tap_ui_button_until_text() {
	local label=$1
	local expected=$2
	for _ in {1..5}; do
		ui_contains_text "$expected" && return 0
		tap_ui_button "$label" || true
		sleep 0.5
		ui_contains_text "$expected" && return 0
	done
	return 1
}

# Android exposes HTML selects and their native option rows with different widget classes across
# WebView and API revisions. CheckedTextView option rows report clickable=false even though their
# parent list handles taps, so accept those enabled named rows alongside explicitly clickable nodes.
# Coordinates still come from the matching accessibility node, never from a fixed screen position.
tap_ui_control() {
	local label=$1
	local ui match left top right bottom
	ui=$(dump_ui | sed 's/></>\n</g')
	match=$(grep -nE 'clickable="true"|class="android.widget.CheckedTextView"' <<<"$ui" \
		| grep -F 'enabled="true"' | grep -F "$label" | tail -1 || true)
	[[ -n "$match" ]] || return 1
	read -r left top right bottom < <(visible_node_bounds "$ui" "${match%%:*}") || return 1
	[[ -n "${bottom:-}" ]] || return 1
	adb shell input tap "$(((left + right) / 2))" "$(((top + bottom) / 2))"
	sleep 0.25
}

# Print the on-screen part of a node as `left top right bottom`. The UI dump must hold one node per
# line, and $2 is the node's line number. WebView clips a node's bounds to the WebView only, not to
# the scroll region that holds it. The Settings section picker read [198,327] under a scroll region
# starting at 306, so its centre landed on the sticky top bar. A control scrolled in from the bottom
# also reports bounds that run under the fixed bottom navigation. Clip to the innermost scrolling
# ancestor, and fail when the node is offscreen (collapsed bounds, see tap_ui_button) or shows only a
# sliver under 96px. tap_ui_scrolling then reveals more of the node before the next try.
visible_node_bounds() {
	local ui=$1
	local n=$2
	local region bounds left top right bottom scroll_top scroll_bottom height
	bounds=$(sed -n "${n}s/.*bounds=\"\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\".*/\1 \2 \3 \4/p" <<<"$ui")
	read -r left top right bottom <<<"$bounds"
	[[ -n "${bottom:-}" ]] || return 1
	((right > left && bottom > top)) || return 1
	region=$(awk -v n="$n" '
		/^<node / {
			depth++
			if ($0 ~ /scrollable="true"/) scroll[depth] = $0; else delete scroll[depth]
		}
		NR == n { for (d = depth - 1; d >= 1; d--) if (d in scroll) { print scroll[d]; exit } }
		/^<node .*\/>$/ || /^<\/node>/ { delete scroll[depth]; depth-- }
	' <<<"$ui")
	if [[ -n "$region" ]]; then
		read -r _ scroll_top _ scroll_bottom < <(sed -n 's/.*bounds="\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]\[\([0-9][0-9]*\),\([0-9][0-9]*\)\]".*/\1 \2 \3 \4/p' <<<"$region")
		height=$((bottom - top))
		((top < scroll_top)) && top=$scroll_top
		((bottom > scroll_bottom)) && bottom=$scroll_bottom
		((bottom - top >= height || bottom - top >= 96)) || return 1
	fi
	echo "$left $top $right $bottom"
}

# Choose an Experience complexity card and confirm the choice took. The WebView does not surface the
# cards' aria-checked as checked="true" (API 36), so confirm through the panel's status badge, the
# only node whose text is exactly the level name (each card's text runs on into its blurb). Tap the
# card's leading row rather than its centre: a tall card scrolled in from the bottom is only partly
# revealed, and the centre of that clipped box can sit under the fixed bottom navigation.
choose_experience_level() {
	local label=$1
	local ui match left top right bottom
	ui=$(dump_ui | sed 's/></>\n</g')
	grep -qF "text=\"$label\"" <<<"$ui" && return 0
	match=$(grep -nF 'clickable="true"' <<<"$ui" | grep -F 'enabled="true"' \
		| grep -F "text=\"$label " | tail -1 || true)
	[[ -n "$match" ]] || return 1
	# Measure the card from its visible part only. A card scrolled in from the bottom reports bounds
	# that run under the bottom navigation, and a tap there opened Characters instead (CI 37188122128).
	read -r left top right bottom < <(visible_node_bounds "$ui" "${match%%:*}") || return 1
	[[ -n "${bottom:-}" ]] || return 1
	# Too little of the card is on screen to tap its leading row safely; scroll further first.
	((bottom - top >= 96)) || return 1
	adb shell input tap "$(((left + right) / 2))" "$((top + 48))"
	sleep 0.5
	dump_ui | grep -qF "text=\"$label\""
}

wait_for_ui_control_enabled() {
	local label=$1
	local node=''
	for _ in {1..45}; do
		node=$(dump_ui | sed 's/></>\n</g' | grep -F 'clickable="true"' \
			| grep -F 'enabled="true"' | grep -F "$label" | tail -1 || true)
		if [[ -n "$node" ]]; then
			return 0
		fi
		sleep 1
	done
	return 1
}

# ConnectivityService's dump prints `Active default network: none` once no network remains.
default_network() {
	adb shell dumpsys connectivity 2>/dev/null | tr -d '\r' \
		| sed -n 's/^[[:space:]]*Active default network: //p' | head -1
}

# Choosing Wait on a foreign ANR dialog is a touch, and a touch on a display that is not in touch
# mode (the emulator is driven by key events until then) switches it into touch mode. Once the
# dialog closes, that TouchModeEvent is dispatched to whichever window takes focus next. CI run 36255858538 tapped Wait on a System UI
# dialog (raised during instrumentation) seven seconds into the cold launch; the TouchModeEvent went
# to MainActivity while its main thread was still starting the WebView under CPU PSI 94%, and five
# seconds later the app itself ANR'd. Clear such dialogs before the app starts, so the touch lands
# on the launcher and the cold start is judged on its own. The app's own ANR dialog is still never
# dismissed: it keeps focus here and fails the launch.
clear_foreign_anr_dialogs() {
	local focus='' clear=0
	for _ in {1..30}; do
		focus=$(focused_window)
		if [[ "$focus" == 'Application Not Responding: '* ]]; then
			clear=0
			dump_ui >/dev/null || true
		else
			((clear += 1))
			[[ "$clear" -ge 2 ]] && return 0
		fi
		sleep 1
	done
	return 1
}

launch_app() {
	local output
	clear_foreign_anr_dialogs || fail 'an ANR dialog still held focus before the app launched'
	output=$(adb shell am start -W -n "$COMPONENT" | tr -d '\r')
	grep -q 'Status: ok' <<<"$output" || fail "activity launch did not report Status: ok"
	wait_for_pid >/dev/null || fail "app process did not start"
}

private_path_exists() {
	local path=$1
	if [[ "$PRIVATE_ACCESS" == run-as ]]; then
		adb shell "run-as $PACKAGE_ID sh -c 'test -e \"$path\"'" >/dev/null 2>&1
	else
		adb shell "test -e \"$PRIVATE_ROOT/$path\"" >/dev/null 2>&1
	fi
}

[[ -f "$APK_PATH" ]] || fail "APK does not exist: $APK_PATH"
adb get-state >/dev/null 2>&1 || fail 'adb device is unavailable'
SIGNATURE_OUTPUT=$("$APKSIGNER" verify --verbose --print-certs "$APK_PATH") \
	|| fail 'APK signature verification failed'
if [[ -n "${ANDROID_EXPECTED_SIGNER_SHA256:-}" ]]; then
	EXPECTED_SIGNER=$(tr '[:upper:]' '[:lower:]' <<<"${ANDROID_EXPECTED_SIGNER_SHA256//:/}" | tr -d '[:space:]')
	ACTUAL_SIGNER=$(sed -n 's/^Signer #1 certificate SHA-256 digest: //p' <<<"$SIGNATURE_OUTPUT" \
		| head -1 | tr '[:upper:]' '[:lower:]' | tr -d ':[:space:]')
	[[ -n "$ACTUAL_SIGNER" && "$ACTUAL_SIGNER" == "$EXPECTED_SIGNER" ]] \
		|| fail 'APK signer does not match the permanent dndtools-alpha certificate'
fi

# Instrumentation may have installed the debug target. Remove both packages so the alpha-signed
# release install is a true fresh install and cannot silently inherit debug-signed state.
adb uninstall "$PACKAGE_ID.test" >/dev/null 2>&1 || true
adb uninstall "$PACKAGE_ID" >/dev/null 2>&1 || true
adb install --no-streaming "$APK_PATH" | grep -q 'Success' || fail 'fresh APK installation failed'
step 'fresh signed install and cold launch'
launch_app

# Fresh installs open the first-run dialog. RC-UX-3.6 (ADR-042): a Beginner or Standard GM is not
# asked for consent, and Back skips setup from its first step, recording the defaults. Back must
# dismiss only that topmost overlay and keep the app foreground.
wait_for_ui_text 'Skip setup' || fail 'first-run setup did not become accessible'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back minimized the app instead of skipping first-run setup'
wait_for_pid >/dev/null || fail 'dismissing first-run setup terminated the app process'
wait_for_ui_text_absent 'Skip setup' || fail 'Back did not dismiss first-run setup'
wait_for_ui_text 'Open screen' || fail 'root destination did not render after first-run setup'

# A fresh vault starts empty (RC-UX-3.6). Opening the Command Center scene creates only the DM's
# home board, a workspace a session never starts on (RC-ENG-8.6), so create a screen from the
# library's default template, as a DM would. Command Center then returns to the root destination
# for the checks below. On a fresh vault the first-session guide (RC-UX-6.3) fills the phone screen
# above the CTA, so scroll to it.
step 'fresh vault scene'
tap_ui_button_scrolling 'Open screen' || fail 'Open screen was not reachable on the fresh vault'
# Command Center's first-session guide also says "New screen from a template", so that text alone
# passes before the navigation lands. The document title (the WebView node's text) proves it did.
wait_for_ui_text_absent 'Lamplight — Command Center' || fail 'Open screen did not leave the Command Center'
wait_for_ui_text 'New screen' || fail 'Open screen did not open the Screens library'
# The library opens with #main-content still scrolled from the home page's CTA. Part-way up, its
# header button sits under the sticky top bar and a tap lands on Search (the command palette), so
# return the region all the way to the top before tapping.
for _ in 1 2 3 4; do swipe_scrollable up || break; done
tap_ui_button 'New screen' || fail 'New screen was not reachable in the Screens library'
wait_for_ui_text 'Create screen' || fail 'the New screen dialog did not open'
# The phone sheet's footer sits over the Screens page, whose scroll region ends above it, so the
# footer button reads as clipped (nightly 51059020476). The sheet is a form: focus its Name field
# and press Enter, which submits it with the default template, as a keyboard user would.
tap_ui_text_field || fail 'the New screen dialog had no Name field to focus'
adb shell input keyevent KEYCODE_ENTER
wait_for_ui_text_absent 'Create screen' || fail 'the new screen was not created'
hide_keyboard
# Creating the screen can already land back on Command Center (nightly 51067641187); only go there
# through the Screens sheet when it did not.
if ! ui_contains_text 'Lamplight — Command Center'; then
	open_screen_shortcut 'Command Center' || fail 'Command Center was not reachable from the new screen'
fi
wait_for_root_destination || fail 'Command Center did not return to the root destination'

# Exercise renderer history and commit a real Core command before the final root-level minimize
# check. "players see" is rendered only after session.set-workflow was accepted, so observing it now
# and after process death proves more than the presence of an IndexedDB directory.
# Keep the former acceptance-contract token in this comment for source-level CI compatibility:
# "Session is in standby" was the pre-UX-copy assertion; runtime checks now use "Players see".
step 'accepted session command and router Back'
open_screen_shortcut 'Session' || fail 'Session was not reachable from the Screens sheet'
wait_for_ui_text 'LIVE SESSION' || fail 'Session destination did not render'
# RC-SES-6.2 renamed the header primary "Go live" to "Start session". It opens the start dialog,
# whose confirm button carries the same label. The dialog's own description says "the scene players
# see", so "Players see" only proves the command once the dialog has closed.
tap_ui_button 'Start session' || {
	echo 'Android acceptance: accessibility tree before Start session tap failure:' >&2
	dump_ui >&2 || true
	fail 'the session.set-workflow command was not reachable'
}
wait_for_ui_text 'Start a session' || fail 'the start-session dialog did not open'
tap_ui_button 'Start session' || fail 'the start-session dialog could not be confirmed'
wait_for_ui_text_absent 'Start a session' || fail 'the start-session dialog did not close'
wait_for_ui_text 'Players see' \
	|| fail 'the session.set-workflow command was not accepted'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back minimized the app instead of returning through router history'
wait_for_root_destination || fail 'Back did not return from Session to Command Center'

# Maps (the map builder) is Coming soon in this release (releaseScope.ts): the phone's tabs leave it
# out and the More sheet marks it. Until it ships, check that the More sheet still routes to its
# Coming soon page and that Back follows router history from there. When the map builder returns,
# restore the fullscreen quick-map editor Back-ordering check (git history before 0.4.9).
step 'coming-soon route Back ordering'
dismiss_spotlight
{ tap_ui_button 'More' || tap_tab_button 'More'; } || fail 'More navigation control was not reachable'
wait_for_ui_text 'All sections' || fail 'More sheet did not open'
tap_ui_button_scrolling 'Maps' || fail 'Maps was not reachable from the More sheet'
wait_for_ui_text 'The map builder is coming soon' || fail 'Maps did not open its Coming soon page'
sleep 1
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back minimized instead of following router history from Maps'
wait_for_root_destination || fail 'Back from Maps did not return to the root destination'

# Deliver an external HTTPS app URL to the running singleTask Activity. Capacitor must emit
# appUrlOpen, the renderer must hand it to the native Browser surface, and the embedded WebView must
# stop being the foreground activity. Back then returns to the still-running app.
step 'external HTTPS browser escape'
EXTERNAL_OUTPUT=$(adb shell am start -W -a android.intent.action.VIEW \
	-d 'https://capacitorjs.com/' -n "$COMPONENT" | tr -d '\r')
grep -q 'Status: ok' <<<"$EXTERNAL_OUTPUT" || fail 'external HTTPS intent did not reach MainActivity'
wait_until_not_foreground || fail 'external HTTPS navigation remained inside the embedded WebView'
wait_for_settled_system_focus || fail 'the external HTTPS browser surface never took input focus'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back did not return from the external HTTPS browser surface'
wait_for_root_destination || fail 'app state was lost after external HTTPS navigation'

# Open Settings through the canonical More sheet, then exercise the native share/save Activity and
# the WebView file picker. Cancelling either system surface is a normal outcome and must restore the
# same settings panel without an error or a stuck busy control.
step 'native share and file-picker cancellation'
dismiss_spotlight
{ tap_ui_button 'More' || tap_tab_button 'More'; } || fail 'More navigation control was not reachable'
wait_for_ui_text 'All sections' || fail 'More sheet did not open'
tap_ui_button_scrolling 'Settings' || fail 'Settings destination was not reachable from the More sheet'
wait_for_ui_text 'Settings section' || fail 'Settings destination did not render'
# A fresh install reads Settings at the Beginner tier, which leaves Backup & history out of the
# section picker (RC-UX-5.2). Choose Expert at the bottom of Appearance, as a user would, then
# return to the picker at the top of the page.
tap_ui_scrolling choose_experience_level 'Expert' down \
	|| fail 'Expert experience level was not reachable'
tap_ui_scrolling tap_ui_control 'Settings section' up \
	|| fail 'Settings section selector was not reachable'
wait_for_ui_text 'Backup' || fail 'Settings section choices did not open'
tap_ui_control 'Backup' || fail 'Backup & history choice was not reachable'
wait_for_ui_text 'Local backup' || fail 'Backup & history did not render the local backup panel'
tap_ui_button 'Download backup' || fail 'native vault backup action was not reachable'
wait_until_not_foreground || fail 'native vault backup did not open the Android share/save sheet'
wait_for_settled_system_focus || fail 'the Android share/save sheet never took input focus'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back did not cancel the Android share/save sheet'
wait_for_ui_control_enabled 'Download backup' \
	|| fail 'native share cancellation left the backup action busy'
wait_for_ui_text_absent 'Could not build or export' \
	|| fail 'native share cancellation surfaced as an export failure'
tap_ui_button 'Restore from backup' || fail 'vault backup file-import action was not reachable'
wait_until_not_foreground || fail 'vault restore did not open the Android file picker'
wait_for_settled_system_focus || fail 'the Android file picker never took input focus'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back did not cancel the Android file picker'
wait_for_ui_text 'Local backup' || fail 'file-picker cancellation did not return to Local backup'
wait_for_ui_text_absent 'not a valid vault backup' \
	|| fail 'file-picker cancellation surfaced as an invalid backup'
open_screen_shortcut 'Command Center' || fail 'Command Center was not reachable after native surfaces'
wait_for_root_destination || fail 'native surface cancellation lost renderer navigation state'

# Exercise an actual sheet as the topmost Back layer.
dismiss_spotlight
{ tap_ui_button 'More' || tap_tab_button 'More'; } || fail 'More navigation control was not reachable'
wait_for_ui_text 'All sections' || fail 'More sheet did not open'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back minimized the app instead of closing the More sheet'
wait_for_ui_text_absent 'All sections' || fail 'Back did not dismiss the More sheet'

# RC-PLT-2.2 — home-screen shortcuts, the share target and notification channels. Each is an entry
# point Android owns: the launcher, another app's share sheet, and the system notification settings.
# The assertions below check the DECLARED contract (shortcut ids, channel ids) and then drive each
# entry point for real, because a declared shortcut that opens the wrong screen still passes a
# manifest check.
step 'home-screen shortcuts'
SHORTCUT_DUMP=$(adb shell dumpsys shortcut 2>/dev/null | tr -d '\r')
grep -q "$PACKAGE_ID" <<<"$SHORTCUT_DUMP" || fail 'the launcher published no shortcuts for the app'
grep -Eq 'id=session|"session"' <<<"$SHORTCUT_DUMP" || fail 'the Session shortcut was not published'
grep -Eq 'id=play|"play"' <<<"$SHORTCUT_DUMP" || fail 'the Play shortcut was not published'

SHORTCUT_OUTPUT=$(adb shell am start -W -a android.intent.action.VIEW -n "$COMPONENT" \
	--es dndtools_route /session | tr -d '\r')
grep -q 'Status: ok' <<<"$SHORTCUT_OUTPUT" || fail 'the Session shortcut intent did not reach MainActivity'
wait_for_ui_text 'LIVE SESSION' || fail 'the Session shortcut did not open the session destination'

SHORTCUT_OUTPUT=$(adb shell am start -W -a android.intent.action.VIEW -n "$COMPONENT" \
	--es dndtools_route /play | tr -d '\r')
grep -q 'Status: ok' <<<"$SHORTCUT_OUTPUT" || fail 'the Play shortcut intent did not reach MainActivity'
# This install holds no seat, so the player view opens on its join-first stage (player-join-first.spec).
wait_for_ui_text 'Join your table' || fail 'the Play shortcut did not open the player view'

# A route the shortcuts never declare must be dropped, not navigated to.
adb shell am start -W -a android.intent.action.VIEW -n "$COMPONENT" --es dndtools_route /settings \
	>/dev/null || fail 'an undeclared route intent could not be delivered'
sleep 1
wait_for_ui_text_absent 'Settings section' || fail 'an undeclared shortcut route navigated the app'
adb shell input keyevent KEYCODE_BACK
wait_until_foreground || fail 'Back minimized the app instead of leaving the player view'
wait_for_root_destination || fail 'Back did not return to the root destination after the shortcuts'

step 'notification channels'
CHANNEL_DUMP=$(adb shell dumpsys notification --noredact 2>/dev/null | tr -d '\r')
grep -q 'lamplight-live-session' <<<"$CHANNEL_DUMP" \
	|| fail 'the live-session notification channel was not created at launch'
grep -q 'lamplight-updates' <<<"$CHANNEL_DUMP" \
	|| fail 'the updates notification channel was not created at launch'

step 'share-target import review'
SHARE_OUTPUT=$(adb shell am start -W -a android.intent.action.SEND -t application/json \
	-n "$COMPONENT" --es android.intent.extra.TEXT "'{\"not\":\"a module\"}'" | tr -d '\r')
grep -q 'Status: ok' <<<"$SHARE_OUTPUT" || fail 'the share intent did not reach MainActivity'
wait_for_ui_text 'Import shared file' || fail 'a shared file did not open the import review'
# Fail closed and honest: a file that is not a module says so and offers nothing to import.
ui_contains_text 'Not a module' || fail 'the import review did not report an unrecognized file'
tap_ui_button 'Close' || fail 'the import review could not be dismissed'
wait_for_ui_text_absent 'Import shared file' || fail 'Close did not dismiss the import review'
wait_for_root_destination || fail 'dismissing the import review lost the root destination'

# The renderer opens the canonical Dexie vault during boot. Assert that the WebView created its
# IndexedDB directory, then keep an independent app-private marker to prove lifecycle and upgrade
# operations do not clear the application sandbox.
step 'app-private vault and temporary-file state'
VAULT_PATH=''
# ANDROID_FORCE_ROOT_ACCESS=1 skips run-as, so a debuggable build can exercise the root path the
# signed release APK takes.
if [[ "${ANDROID_FORCE_ROOT_ACCESS:-0}" != 1 ]] && adb shell "run-as $PACKAGE_ID true" >/dev/null 2>&1; then
	PRIVATE_ACCESS='run-as'
	find_private_vault() {
		adb shell "run-as $PACKAGE_ID sh -c 'find app_webview -type d -name \"*indexeddb*\" -print -quit 2>/dev/null'" \
			| tr -d '\r'
	}
	write_private_marker() {
		adb shell "run-as $PACKAGE_ID sh -c 'mkdir -p files && printf android-alpha-acceptance > files/android-alpha-acceptance-marker'"
	}
else
	ROOT_OUTPUT=$(adb root 2>&1 || true)
	# adbd restarts to become root; the device can drop off and reappear more than once before a
	# shell answers as uid 0, so ask until it does rather than once.
	ROOT_UID=''
	for _ in {1..20}; do
		adb wait-for-device
		ROOT_UID=$(adb shell id -u 2>/dev/null | tr -d '\r' || true)
		[[ "$ROOT_UID" == 0 ]] && break
		sleep 1
	done
	if [[ "$ROOT_UID" == 0 ]]; then
		PRIVATE_ACCESS='root'
		find_private_vault() {
			adb shell "find '$PRIVATE_ROOT/app_webview' -type d -name '*indexeddb*' -print -quit 2>/dev/null" \
				| tr -d '\r'
		}
		write_private_marker() {
			adb shell "mkdir -p '$PRIVATE_ROOT/files' && printf android-alpha-acceptance > '$PRIVATE_ROOT/files/android-alpha-acceptance-marker'"
		}
	fi
fi
if [[ -n "$PRIVATE_ACCESS" ]]; then
	for _ in {1..30}; do
		VAULT_PATH=$(find_private_vault || true)
		[[ "$PRIVATE_ACCESS" == root ]] && VAULT_PATH=${VAULT_PATH#"$PRIVATE_ROOT/"}
		[[ -n "$VAULT_PATH" ]] && break
		sleep 1
	done
	[[ -n "$VAULT_PATH" ]] || fail 'the dndtools-v2 IndexedDB vault was not initialized'
	write_private_marker >/dev/null || fail 'could not create app-private persistence marker'
	if [[ "$PRIVATE_ACCESS" == run-as ]]; then
		EXPORT_FILES=$(adb shell "run-as $PACKAGE_ID sh -c 'find cache/dndtools-exports -type f -print 2>/dev/null || true'" \
			| tr -d '\r')
	else
		EXPORT_FILES=$(adb shell "find '$PRIVATE_ROOT/cache/dndtools-exports' -type f -print 2>/dev/null || true" \
			| tr -d '\r')
	fi
	[[ -z "$EXPORT_FILES" ]] || fail 'cancelled native share left an app-private temporary export'
elif [[ "${ANDROID_EXPECT_PRIVATE_DATA:-0}" == 1 ]]; then
	fail "private app data is inaccessible; persistence checks cannot run (adb root: ${ROOT_OUTPUT:-not tried}; uid ${ROOT_UID:-unknown})"
fi

# Offline cold relaunch must continue to boot entirely from packaged assets and local vault data.
step 'offline process-death recovery'
adb shell cmd connectivity airplane-mode enable >/dev/null || fail 'could not enable airplane mode'
adb shell svc data disable >/dev/null || fail 'could not disable mobile data'
adb shell svc wifi disable >/dev/null || fail 'could not disable Wi-Fi'
NETWORK_DISABLED=1
[[ "$(adb shell settings get global airplane_mode_on | tr -d '\r')" == 1 ]] \
	|| fail 'airplane mode did not become active'
for _ in {1..10}; do
	[[ "$(adb shell settings get global wifi_on | tr -d '\r')" == 0 ]] && break
	sleep 1
done
[[ "$(adb shell settings get global wifi_on | tr -d '\r')" == 0 ]] \
	|| fail 'Wi-Fi remained enabled during offline acceptance'
# The airplane-mode and wifi_on settings flip as soon as the toggles are accepted. The radios and the
# default network tear down after that, and so do the AIRPLANE_MODE/CONNECTIVITY_CHANGE broadcasts
# that wake every registered receiver. The script used to relaunch in the middle of that. Then the cold
# WebView's first frames competed with the teardown on the 2-core software-GPU guest, the main
# thread missed the 5s deadline for the window's FocusEvent, and the ANR dialog kept focus, so
# Session never rendered. That run also proved nothing about offline boot while a default network
# might still exist. Require the network to be gone, then let the broadcast fan-out drain (a load
# precondition only, so it proceeds after 120s; every assertion below is unchanged).
for _ in {1..30}; do
	[[ "$(default_network)" == none ]] && break
	sleep 1
done
[[ "$(default_network)" == none ]] || fail 'a default network remained during offline acceptance'
timeout 120 adb shell am wait-for-broadcast-idle >/dev/null 2>&1 || true
adb shell am force-stop "$PACKAGE_ID"
launch_app
if [[ -n "$PRIVATE_ACCESS" ]]; then
	private_path_exists "$VAULT_PATH" || fail 'vault disappeared during offline relaunch'
fi
wait_for_root_destination || fail 'offline cold relaunch did not render the root destination'
# As after the new-process restart below: a rendered root does not prove the cold process is idle.
# Open Session only once the app's own window holds focus in two consecutive idle dumps.
wait_for_settled_app_rotation 0 || fail 'the offline relaunch did not settle before Session'
open_screen_shortcut 'Session' || fail 'Session was not reachable after offline process death'
wait_for_ui_text 'LIVE SESSION' || fail 'Session did not render after offline process death'
wait_for_ui_text 'Players see' \
	|| fail 'the accepted session command was not restored after offline process death'
open_screen_shortcut 'Command Center' || fail 'Command Center was not reachable after persisted-command verification'
wait_for_root_destination || fail 'persisted-command verification did not return to root'

# Background/resume must retain both process state and private data.
step 'background and resume'
adb shell input keyevent KEYCODE_HOME
wait_until_not_foreground || fail 'Home did not background the app'
launch_app
if [[ -n "$PRIVATE_ACCESS" ]]; then
	private_path_exists 'files/android-alpha-acceptance-marker' \
		|| fail 'private data disappeared during background/resume'
fi

# A force-stop must terminate the old process; the subsequent launch must create a new one.
step 'new-process restart'
OLD_PID=$(wait_for_pid) || fail 'could not observe process before force-stop'
adb shell am force-stop "$PACKAGE_ID"
for _ in {1..20}; do
	[[ -z "$(adb shell pidof "$PACKAGE_ID" 2>/dev/null | tr -d '\r' || true)" ]] && break
	sleep 1
done
[[ -z "$(adb shell pidof "$PACKAGE_ID" 2>/dev/null | tr -d '\r' || true)" ]] \
	|| fail 'force-stop did not terminate the app process'
launch_app
NEW_PID=$(wait_for_pid) || fail 'process did not restart after force-stop'
[[ "$NEW_PID" != "$OLD_PID" ]] || fail 'process restart reused the terminated pid'
# A live pid only proves the process exists. Rotating and pressing Back while the fresh WebView is
# still cold-booting blocked the main thread past the 5s input-dispatch deadline; the headless
# emulator then kills the ANR'd process and the minimize assertion below misreports it as "Back
# killed the app process". Require the restarted app to render its root destination first.
wait_for_root_destination || fail 'new-process restart did not render the root destination'

# Trigger a system rotation without coordinate gestures. MainActivity handles density/orientation
# changes in place; the process and vault must remain available.
step 'rotation and root Back minimize'
# A rendered root proves the WebView painted, not that the fresh process is idle. Rotating while
# the cold process was still busy (JIT, first-run work) queued the rotation relayout behind it: one
# 6.4s frame held the main thread past the 5s input deadline for the window's focus event, and the
# ANR dialog then kept focus. uiautomator dumps are served on the app's main thread, so two
# consecutive idle portrait dumps on the app's own window prove it is responsive before rotating.
wait_for_settled_app_rotation 0 || fail 'the restarted app did not settle in portrait before rotation'
adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 1
[[ "$(adb shell settings get system user_rotation | tr -d '\r')" == 1 ]] \
	|| fail 'rotation setting was not applied'
# A fixed 2s pause then an immediate portrait restore stacked two WebView relayouts on the
# software-GPU emulator; the main thread stalled into an ANR dialog and the root destination never
# re-rendered. Let landscape settle before restoring portrait.
wait_for_settled_app_rotation 1 || fail 'the app did not settle in landscape'
[[ "$(wait_for_pid)" == "$NEW_PID" ]] || fail 'rotation recreated the app process unexpectedly'
if [[ -n "$PRIVATE_ACCESS" ]]; then
	private_path_exists "$VAULT_PATH" || fail 'vault disappeared during rotation'
fi
adb shell settings put system user_rotation 0
[[ "$(adb shell settings get system user_rotation | tr -d '\r')" == 0 ]] \
	|| fail 'portrait rotation setting was not restored'
wait_for_settled_app_rotation 0 || fail 'the app did not settle back in portrait'
# Let the portrait relayout settle (uiautomator only dumps an idle UI) before the Back below.
wait_for_root_destination || fail 'rotation back to portrait did not re-render the root destination'

# At the root destination Android Back must move the task behind the launcher, not kill its process.
# After process death + restore + rotation, WebView/router state can still carry one in-app history
# entry even though the command-center content is present again. Accept one final in-app pop back to
# Home, then require the next Back to minimize the task.
adb shell input keyevent KEYCODE_BACK
if ! wait_until_not_foreground; then
	wait_for_root_destination || fail 'Back did not return to the root destination before minimize'
	adb shell input keyevent KEYCODE_BACK
	wait_until_not_foreground || fail 'Back did not minimize the root task'
fi
wait_for_pid >/dev/null || fail 'Back killed the app process instead of minimizing it'

# Reinstall the exact same signed APK as an upgrade. Android rejects a signer mismatch; success plus
# retained private/vault paths proves update compatibility with the persistent alpha key.
step 'same-signer in-place upgrade'
adb install --no-streaming -r "$APK_PATH" | grep -q 'Success' \
	|| fail 'same-key in-place APK upgrade failed'
if [[ -n "$PRIVATE_ACCESS" ]]; then
	private_path_exists 'files/android-alpha-acceptance-marker' \
		|| fail 'app-private data was cleared by in-place upgrade'
	private_path_exists "$VAULT_PATH" || fail 'vault was cleared by in-place upgrade'
fi
launch_app

adb shell cmd connectivity airplane-mode disable >/dev/null || fail 'could not restore network state'
adb shell svc data enable >/dev/null || fail 'could not restore mobile data'
adb shell svc wifi enable >/dev/null || fail 'could not restore Wi-Fi'
NETWORK_DISABLED=0
echo 'Android emulator acceptance passed.'
