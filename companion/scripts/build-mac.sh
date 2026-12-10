#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd -- "$root"
node_dist=${NODE_MAC_DIST:?Set NODE_MAC_DIST to the unpacked official Node.js Darwin arm64 archive}
[[ $(uname -m) == arm64 && -x "$node_dist/bin/node" && -f "$node_dist/LICENSE" ]]
arch=$(/usr/bin/lipo -archs "$node_dist/bin/node")
[[ $arch == arm64 ]]
bash scripts/build-tailnet.sh mac
work=$(mktemp -d "$root/build/mac.XXXXXXXX")
app="$work/NeoRead 伴侣.app"
resources="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$resources/runtime" "$resources/licenses" "$work/Companion.iconset"
cp mac/Info.plist "$app/Contents/Info.plist"
cp "$node_dist/bin/node" "$resources/runtime/node"
cp "$node_dist/LICENSE" "$resources/licenses/Node.js.txt"
cp build/tailnet/neoread-tailnet "$resources/runtime/"
cp -R build/tailnet/mac-licenses "$resources/licenses/tailnet"
./node_modules/.bin/esbuild desktop/embedded.mjs --bundle --platform=node --format=cjs --target=node22 --legal-comments=external --outfile="$resources/bridge.cjs"
for size in 16 32 128 256 512; do
  magick -background none mac/Companion.svg -resize "${size}x${size}" "$work/Companion.iconset/icon_${size}x${size}.png"
  double=$((size * 2))
  magick -background none mac/Companion.svg -resize "${double}x${double}" "$work/Companion.iconset/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$work/Companion.iconset" -o "$resources/Companion.icns"
sdk=$(xcrun --sdk macosx --show-sdk-path)
xcrun swiftc -parse-as-library -target arm64-apple-macosx13.5 -sdk "$sdk" -O -framework AppKit -framework IOKit \
  -o "$app/Contents/MacOS/NeoReadCompanion" mac/App.swift mac/CompanionDashboard.swift mac/DashboardState.swift mac/DashboardStyle.swift mac/UpdateInstaller.swift
for bin in "$resources/runtime/node" "$resources/runtime/neoread-tailnet"; do
  codesign --force --sign - "$bin"
done
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
printf '%s\n' "$app"
