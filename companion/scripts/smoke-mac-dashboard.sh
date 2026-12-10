#!/usr/bin/env bash
# bash scripts/smoke-mac-dashboard.sh [screenshot-directory] [built-app]
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
work="$root/build/mac-ui-check"
mkdir -p "$work"
sdk=$(xcrun --sdk macosx --show-sdk-path)
xcrun swiftc -warnings-as-errors -parse-as-library -target arm64-apple-macosx13.5 -sdk "$sdk" -framework AppKit \
  -o "$work/dashboard-smoke" "$root/mac/DashboardState.swift" "$root/mac/DashboardStyle.swift" \
  "$root/mac/CompanionDashboard.swift" "$root/scripts/smoke-mac-dashboard.swift"
icon=''; version=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$root/mac/Info.plist")
if [[ -n ${2:-} ]]; then icon="$2/Contents/Resources/Companion.icns"; [[ -f "$icon" ]]; fi
args=("$icon" "$version"); if [[ -n ${1:-} ]]; then args+=("$1"); fi
"$work/dashboard-smoke" "${args[@]}"
