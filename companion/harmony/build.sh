#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
lib=entry/libs/tsnet-ohos-0.5.0.har
mkdir -p entry/libs
if [ ! -f "$lib" ]; then
  curl --proto '=https' --proto-redir '=https' -fsSL "https://github.com/lifecoder1988/tsnet-ohos/releases/download/v0.5.0/${lib##*/}" -o "$lib.part"
  mv "$lib.part" "$lib"
fi
bash native/build.sh "$lib"
(cd ../.. && npx --yes pnpm@10.30.3 --filter @neoread/core install --frozen-lockfile --ignore-scripts)
npm ci --prefix .. --no-audit --no-fund
npm ci --omit=optional --ignore-scripts --no-audit --no-fund
(cd .. && npm run build:reader)
node bundle.mjs
for name in LICENSE THIRD_PARTY_LICENSES.md; do
  tar -xOf "$lib" "package/$name" > "entry/src/main/resources/rawfile/licenses/tsnet-$name.txt"
done
ohpm install
hvigorw --mode module -p product=default -p module=entry@default assembleHap --no-daemon
