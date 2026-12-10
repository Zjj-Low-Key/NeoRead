#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd -- "$root"
[[ $(uname -s) == Darwin ]]
out="$root/build/embedded-mac"
bash scripts/build-tailnet.sh mac
mkdir -p "$out/licenses/tailnet"
cp build/tailnet/neoread-tailnet "$out/"
cp -R build/tailnet/mac-licenses/. "$out/licenses/tailnet"
./node_modules/.bin/esbuild desktop/embedded.mjs --bundle --platform=node --format=cjs --target=node22 \
  --legal-comments=external --outfile="$out/bridge.cjs" --metafile="$out/bridge.meta.json"
# A bundled dependency may have a LICENSE file but no inline legal comment.
node --input-type=module - "$out" <<'JS'
import { copyFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[2];
const { inputs } = JSON.parse(readFileSync(join(out, 'bridge.meta.json'), 'utf8'));
const packages = new Set();
for (const input of Object.keys(inputs)) {
  const parts = input.split('/');
  const i = parts.lastIndexOf('node_modules');
  if (i >= 0) packages.add(parts.slice(0, i + (parts[i + 1].startsWith('@') ? 3 : 2)).join('/'));
}
for (const dir of packages) {
  const { name, version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const files = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && /^(license|notice|copying|copyright)(\b|[._-])/i.test(entry.name));
  if (!files.length) throw new Error(`No license notice found for ${name}`);
  const destination = join(out, 'licenses', 'bridge', `${name.replaceAll('/', '_')}-${version}`);
  mkdirSync(destination, { recursive: true });
  for (const { name } of files) copyFileSync(join(dir, name), join(destination, name));
}
JS
rm "$out/bridge.meta.json"
printf '%s\n' "$out"
