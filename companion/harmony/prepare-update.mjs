import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { join } from 'node:path';
import { releaseKey } from '../updates/channel.mjs';

const [, , output, tag] = process.argv;
if (!output || !/^(harmony-)?v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Usage: node prepare-update.mjs OUTPUT RELEASE_TAG');
const raw = new URL('entry/src/main/resources/rawfile/', import.meta.url);
const { app } = JSON.parse(await readFile(new URL('AppScope/app.json5', import.meta.url)));
const { version, build, shell, publicKey } = JSON.parse(await readFile(new URL('reader-version.json', raw)));
if (version !== app.versionName || build !== app.versionCode || publicKey !== releaseKey) throw new Error('Rebuild the MatePad reader before signing');
const files = await Promise.all(['index.html', 'pad.js', 'pad.css', 'reader.css', 'note-editor.css'].map(name => readFile(new URL(name, raw))));
const data = Buffer.concat(files);
if (files.some(file => !file.length) || data.length > 8 * 1024 * 1024) throw new Error('Invalid reader size');
const compressed = deflateSync(data, { level: 9 });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.from(JSON.stringify({ target: app.bundleName, schema: 1, shell, version, build, tag,
  sizes: files.map(file => file.length), sha256: sha256(data),
  compressedSize: compressed.length, compressedHash: sha256(compressed) }));
const path = join(homedir(), 'Library', 'Application Support', 'NeoRead Companion Publisher', 'update-signing.pem');
const info = await lstat(path);
if (!info.isFile() || (info.mode & 0o077)) throw new Error('Use an owner-only signing key');
const signature = sign('sha256', payload, createPrivateKey(await readFile(path)));
const key = createPublicKey({ key: Buffer.from(releaseKey, 'base64'), format: 'der', type: 'spki' });
if (!verify('sha256', payload, key, signature)) throw new Error('Wrong signing key');
await writeFile(join(output, 'neoread-matepad.bin'), data, { flag: 'wx' });
await writeFile(join(output, 'neoread-matepad.zlib'), compressed, { flag: 'wx' });
await writeFile(join(output, 'neoread-matepad.json'), JSON.stringify({
  payload: payload.toString('base64'), signature: signature.toString('base64')
}), { flag: 'wx' });
console.log(`Signed MatePad reader ${version} (${build}) for ${tag}`);
