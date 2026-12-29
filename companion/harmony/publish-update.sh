#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tag=${1:?Usage: bash publish-update.sh RELEASE_TAG}
[[ $tag =~ ^(harmony-)?v[0-9]+\.[0-9]+\.[0-9]+$ ]]
repo=Zjj-Low-Key/NeoRead
channel=matepad-updates
name=neoread-matepad.json
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Require both anonymous downloads to work before moving the stable pointer.
for file in "$name" neoread-matepad.bin neoread-matepad.zlib; do
  curl --proto '=https' --proto-redir '=https' --max-filesize 8388608 --retry 2 -fsSL "https://github.com/$repo/releases/download/$tag/$file" -o "$tmp/$file"
done
if gh release view "$channel" -R "$repo" --json databaseId >/dev/null 2>&1; then
  gh release download "$channel" -R "$repo" -p "$name" -O "$tmp/previous.json"
fi
node --input-type=module - "$tmp" "$tag" <<'JS'
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { releaseKey } from '../updates/channel.mjs';
const [, , dir, tag] = process.argv;
function read(file) {
  const envelope = JSON.parse(readFileSync(`${dir}/${file}`));
  const bytes = Buffer.from(envelope.payload, 'base64');
  const key = createPublicKey({key:Buffer.from(releaseKey,'base64'),type:'spki',format:'der'});
  if (!verify('sha256',bytes,key,Buffer.from(envelope.signature,'base64'))) throw Error('Invalid MatePad signature');
  const m = JSON.parse(bytes);
  if (m.target !== 'app.neoread.matepad' || m.schema !== 1 || !Number.isSafeInteger(m.build)) throw Error('Invalid MatePad target');
  return m;
}
const m = read('neoread-matepad.json');
const data = readFileSync(`${dir}/neoread-matepad.bin`);
if (m.tag !== tag || m.sha256 !== createHash('sha256').update(data).digest('hex')) throw Error('Wrong release or payload');
const compressed = readFileSync(`${dir}/neoread-matepad.zlib`);
if (m.compressedSize !== compressed.length || m.compressedHash !== createHash('sha256').update(compressed).digest('hex') ||
    !inflateSync(compressed, { maxOutputLength: data.length }).equals(data)) throw Error('Wrong compressed payload');
if (existsSync(`${dir}/previous.json`)) {
  const prev = read('previous.json');
  if (m.build < prev.build || (m.build === prev.build && m.sha256 !== prev.sha256)) throw Error('Increase the MatePad version code');
}
JS
if [[ -e "$tmp/previous.json" ]]; then
  if ! cmp -s "$tmp/previous.json" "$tmp/$name"; then gh release upload "$channel" -R "$repo" "$tmp/$name" --clobber; fi
else
  gh release create "$channel" -R "$repo" --prerelease --target "$(gh api "repos/$repo/commits/$tag" --jq .sha)" --title 'MatePad 阅读器更新通道' --notes '由平板书库的「检查更新」自动读取，无需手动下载。' "$tmp/$name"
fi
gh release download "$channel" -R "$repo" -p "$name" -O "$tmp/published.json"
cmp "$tmp/$name" "$tmp/published.json"
