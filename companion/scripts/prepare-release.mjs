import { createHash, createPrivateKey, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { assetName, manifestName, maxAssetSize, platforms, verifyEnvelope } from '../updates/channel.mjs';
import { seedPublished, updatePath } from '../updates/service.mjs';

const [, , command, input] = process.argv;
if (!['sign', 'verify', 'cache'].includes(command) || !input) throw new Error('Usage: node scripts/prepare-release.mjs <sign|verify|cache> <installer directory>');
const dir = resolve(input), target = join(dir, manifestName);
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const gradle = await readFile(new URL('../android/build.gradle', import.meta.url), 'utf8');
const plist = await readFile(new URL('../mac/Info.plist', import.meta.url), 'utf8');
const version = pkg.version, build = Number(gradle.match(/\bversionCode\s+(\d+)/)?.[1]);
const releaseTag = `v${JSON.parse(await readFile(new URL('../../apps/desktop/package.json', import.meta.url), 'utf8')).version}`;
if (gradle.match(/\bversionName\s+'([^']+)'/)?.[1] !== version ||
    plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1] !== version ||
    plist.match(/<key>CFBundleVersion<\/key>\s*<string>(\d+)<\/string>/)?.[1] !== String(build)) {
  throw new Error('Reconcile the Mac and Android build and version numbers before signing');
}
const installers = Object.fromEntries(platforms.map(p => [p, join(dir, assetName(p, version))]));
async function fileMetadata(platform) {
  const path = installers[platform], info = await lstat(path), { size } = info;
  if (size < 1 || size > maxAssetSize || !info.isFile()) throw new Error(`Invalid ${platform} installer`);
  let count = 0;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) { count += chunk.length; hash.update(chunk); }
  if (count !== size) throw new Error(`Size changed while reading ${platform} installer`);
  return { name: assetName(platform, version), size, sha256: hash.digest('hex') };
}
if (command === 'sign') {
  const assets = Object.fromEntries(await Promise.all(platforms.map(async p => [p, await fileMetadata(p)])));
  const keyPath = join(homedir(), 'Library', 'Application Support', 'NeoRead Companion Publisher', 'update-signing.pem');
  const keyInfo = await lstat(keyPath);
  if (!keyInfo.isFile() || (keyInfo.mode & 0o077) !== 0) throw new Error('The local signing key must be a private, owner-only file');
  const key = createPrivateKey(await readFile(keyPath));
  const payload = Buffer.from(JSON.stringify({ schema: 1, releaseTag, version, build, assets }));
  const envelope = { payload: payload.toString('base64'), signature: sign('sha256', payload, key).toString('base64') };
  verifyEnvelope(envelope);
  await writeFile(target, JSON.stringify(envelope) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`Signed v${version} (${build}); private key remains on this Mac.`);
} else {
  const envelope = JSON.parse(await readFile(target, 'utf8'));
  const manifest = verifyEnvelope(envelope);
  if (manifest.releaseTag !== releaseTag || manifest.version !== version || manifest.build !== build) throw new Error('Manifest does not match this checkout');
  for (const platform of platforms) {
    const actual = await fileMetadata(platform), expected = manifest.assets[platform];
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw new Error(`Signed metadata does not match ${platform} installer`);
  }
  if (command === 'cache') {
    await seedPublished(updatePath(), envelope, installers);
    console.log(`Verified v${version} is available in the local update cache.`);
  } else console.log(`Verified both installers for v${version}.`);
}
