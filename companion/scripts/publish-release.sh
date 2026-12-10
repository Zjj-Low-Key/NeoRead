#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd -- "$root"
[[ $# == 2 ]] || { echo 'Usage: bash scripts/publish-release.sh <installer directory> <release notes file>' >&2; exit 2; }
installers=$(cd -- "$1" && pwd -P)
notes=$2
[[ -f "$notes" ]] || { echo 'Supply a release notes file.' >&2; exit 2; }
repo=Zjj-Low-Key/NeoRead-Companion
[[ $(gh api "repos/$repo" --jq .private) == true ]] || { echo 'Refusing to publish outside the private repository.' >&2; exit 1; }
version=$(node -p "require('./package.json').version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
tag="v$version"
apk="$installers/NeoRead-Companion-$version-test.apk"
dmg="$installers/NeoRead-Companion-$version-arm64.dmg"
manifest="$installers/neoread-update.json"
: "${APK_BUILD_TOOLS:?Set APK_BUILD_TOOLS to the Android SDK build-tools directory}"
: "${JAVA_HOME:?Set JAVA_HOME to the Android build JDK}"
# Never switch signing identity, including for builds from a new machine.
signer=$("$APK_BUILD_TOOLS/apksigner" verify --print-certs "$apk" | awk '/certificate SHA-256 digest/{print $NF}')
[[ "$signer" == 782e38c90b6fa032371c8f12da8cbbc3d8b3ace07897d68c7556f3477d52db89 ]]
"$APK_BUILD_TOOLS/zipalign" -c -P 16 4 "$apk"
[[ $(git status --porcelain) == '' && $(git rev-parse "$tag^{commit}") == $(git rev-parse HEAD) ]]
[[ $(gh api "repos/$repo/commits/$tag" --jq .sha) == $(git rev-parse HEAD) ]]
if [[ ! -f "$manifest" ]]; then node scripts/prepare-release.mjs sign "$installers"; fi
# Verify the local artifacts match the signed metadata before uploading or resuming.
node scripts/prepare-release.mjs verify "$installers"
if ! gh release view "$tag" --repo "$repo" --json isDraft 2>/dev/null; then
  gh release create "$tag" --repo "$repo" --verify-tag --draft --title "NeoRead 伴侣 $version" --notes-file "$notes"
fi
release=$(gh release view "$tag" --repo "$repo" --json databaseId,isDraft,assets)
release_id=$(printf '%s' "$release" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).databaseId')
[[ "$release_id" =~ ^[1-9][0-9]*$ ]]
if [[ $(printf '%s' "$release" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).isDraft') == true ]]; then
  # Never use --clobber; a partially uploaded draft can be resumed after checking its assets.
  for f in "$manifest" "$apk" "$dmg"; do
    if ! printf '%s' "$release" | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0,"utf8")).assets.some(a=>a.name===process.argv[1]) ? 0 : 1)' "${f##*/}"; then
      gh release upload "$tag" "$f" --repo "$repo"
    fi
  done
fi
# Check exact server-side SHA-256s before allowing the release to appear in the app.
gh api "repos/$repo/releases/$release_id/assets" > "$installers/.remote-assets.json"
node --input-type=module - "$installers/.remote-assets.json" "$manifest" "$apk" "$dmg" <<'JS'
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
const [, , listing, ...paths] = process.argv;
const assets = JSON.parse(await readFile(listing));
for (const path of paths) {
  const asset = assets.find(a => a.name === basename(path) && a.state === 'uploaded');
  let size = 0;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) { size += chunk.length; hash.update(chunk); }
  if (!asset || asset.size !== size || asset.digest !== `sha256:${hash.digest('hex')}`) throw new Error(`Release asset mismatch: ${basename(path)}`);
}
JS
if [[ $(printf '%s' "$release" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).isDraft') == true ]]; then
  gh release edit "$tag" --repo "$repo" --draft=false --latest
fi
node scripts/prepare-release.mjs cache "$installers"
