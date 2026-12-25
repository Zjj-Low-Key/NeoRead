#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
lib=entry/libs/tsnet-ohos-0.5.0.har
mkdir -p entry/libs
if [ ! -f "$lib" ]; then
  curl --proto '=https' --proto-redir '=https' -fsSL "https://github.com/lifecoder1988/tsnet-ohos/releases/download/v0.5.0/${lib##*/}" -o "$lib.part"
  mv "$lib.part" "$lib"
fi
printf '%s  %s\n' 956f27a45c6c2df4ff51b9dd6a19b7021e3de4020a7d092e64bbcee36d726832 "$lib" | shasum -a 256 -c -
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
