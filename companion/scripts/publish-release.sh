#!/usr/bin/env bash
# Run locally on the signing Mac. Ordinary branch pushes never publish installers.
set -euo pipefail
[[ $# == 2 ]] || { echo 'Usage: publish-release.sh <installer directory> <release notes file>' >&2; exit 2; }
installers=$(cd "$1" && pwd -P)
notes=$(realpath "$2")
cd "$(dirname "$0")/../.."
repo=Zjj-Low-Key/NeoRead
branch=feature/reading-workspace
version=$(node -p "require('./apps/desktop/package.json').version")
mobile=$(node -p "require('./companion/package.json').version")
build=$(node -p "require('./apps/desktop/workspace-product.json').update.build")
tag=v$version
[[ $(git status --porcelain) == '' && $(gh api "repos/$repo" --jq .private) == false ]]
case $(git remote get-url --push origin) in "https://github.com/$repo.git"|"git@github.com:$repo.git") ;; *) echo 'Unexpected push remote' >&2; exit 1;; esac
RELEASE_TAG="$tag" node scripts/release-source.mjs
: "${APK_BUILD_TOOLS:?Set Android SDK build-tools path}" "${JAVA_HOME:?Set build JDK}"
apk="NeoRead-Companion-$mobile-test.apk"; helper="NeoRead-Companion-$mobile-arm64.dmg"; dmg="NeoRead-$version-mac-arm64.dmg"
for name in "$apk" "$helper" "$dmg"; do [[ -s "$installers/$name" ]]; done
sig=$("$APK_BUILD_TOOLS/apksigner" verify --print-certs "$installers/$apk" | awk '/certificate SHA-256 digest/{print $NF}')
[[ $sig == 782e38c90b6fa032371c8f12da8cbbc3d8b3ace07897d68c7556f3477d52db89 ]]
"$APK_BUILD_TOOLS/aapt" dump badging "$installers/$apk" | awk -v v="versionName='$mobile'" 'NR==1{ok=index($0,v)>0 && index($0,"app.neoread.companion")>0} END{exit !ok}'
"$APK_BUILD_TOOLS/zipalign" -c -P 16 4 "$installers/$apk"
hdiutil verify -quiet "$installers/$dmg"; hdiutil verify -quiet "$installers/$helper"
metadata=neoread-update.json
if [[ ! -f "$installers/$metadata" ]]; then node companion/scripts/prepare-release.mjs sign "$installers"; fi
node companion/scripts/prepare-release.mjs verify "$installers"
app="${NEOREAD_RELEASE_APP:-$PWD/release/workspace/mac-arm64/NeoRead.app}"
pack="$installers/update-$tag"; zip="NeoRead-Workspace-macos-arm64-build-$build.zip"; envelope=neoread-workspace-macos-arm64.json
if [[ ! -d "$pack" ]]; then node scripts/prepare-workspace-release.mjs "$tag" "$app" "$pack" "$notes"; fi
node --input-type=module - "$pack" "$tag" "$version" "$build" "$envelope" <<'JS'
import {verifyWorkspaceManifest} from './apps/desktop/main/workspace-update-channel.ts';
import {createReadStream,readFileSync} from 'node:fs';import {createHash} from 'node:crypto';
const [dir,tag,v,b,file]=process.argv.slice(2);const m=verifyWorkspaceManifest(JSON.parse(readFileSync(`${dir}/${file}`)),{tag,arch:'arm64'});
const h=createHash('sha256');let n=0;for await(const c of createReadStream(`${dir}/${m.archive.name}`)){n+=c.length;h.update(c);}
if(m.version!==v||m.build!==Number(b)||m.archive.size!==n||m.archive.sha256!==h.digest('hex'))throw Error('Signed desktop payload mismatch');
JS
(cd "$installers"; shasum -a 256 "$dmg" "$apk" "$helper" > SHA256SUMS.txt)
head=$(git rev-parse HEAD)
if ! git show-ref --verify --quiet "refs/tags/$tag"; then git tag -a "$tag" -m "NeoRead $version"; fi
[[ $(git rev-parse "$tag^{commit}") == "$head" ]]
git push --atomic origin "HEAD:refs/heads/$branch" "refs/tags/$tag"
[[ $(gh api "repos/$repo/commits/$tag" --jq .sha) == "$head" ]]
if ! gh release view "$tag" -R "$repo" --json databaseId >/dev/null 2>&1; then
  gh release create "$tag" -R "$repo" --verify-tag --draft --title "NeoRead $version" --notes-file "$notes"
fi
files=("$installers/$dmg" "$installers/$apk" "$installers/$helper" "$installers/$metadata" "$pack/$zip" "$pack/$envelope" "$installers/SHA256SUMS.txt")
if [[ -f "$installers/neoread-matepad.json" ]]; then
  files+=("$installers/neoread-matepad.json" "$installers/neoread-matepad.bin" "$installers/neoread-matepad.zlib")
fi
existing=$(gh release view "$tag" -R "$repo" --json assets,isDraft)
missing=()
for f in "${files[@]}"; do
  if ! jq -e --arg n "${f##*/}" '.assets|any(.name==$n)' <<<"$existing" >/dev/null; then missing+=("$f"); fi
done
if (( ${#missing[@]} )); then
  [[ $(jq -r .isDraft <<<"$existing") == true ]]
  gh release upload "$tag" -R "$repo" "${missing[@]}"
fi
listing=$(gh release view "$tag" -R "$repo" --json assets)
for f in "${files[@]}"; do
  sum=$(shasum -a 256 "$f" | awk '{print $1}')
  jq -e --arg n "${f##*/}" --arg h "sha256:$sum" '.assets|any(.name==$n and .digest==$h and .state=="uploaded")' <<<"$listing" >/dev/null || { echo "Remote digest mismatch: ${f##*/}" >&2; exit 1; }
done
if [[ $(jq -r .isDraft <<<"$existing") == true ]]; then gh release edit "$tag" -R "$repo" --draft=false --latest; fi
if [[ -f "$installers/neoread-matepad.json" ]]; then bash companion/harmony/publish-update.sh "$tag"; fi
gh release view "$tag" -R "$repo" --json url --jq .url
