import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { manifestLimit, platforms, verifyEnvelope } from './channel.mjs';
import { githubReleases } from './github.mjs';

export const updatePath = () => join(homedir(), 'Library', 'Application Support', 'NeoRead Companion', 'Updates');
const filename = a => `${a.sha256}-${a.name}`;

async function readEnvelope(path, verify) {
  const file = await open(path, 'r');
  try {
    const data = Buffer.alloc(manifestLimit + 1);
    const { bytesRead } = await file.read(data);
    if (bytesRead === 0 || bytesRead > manifestLimit) throw new Error('Invalid local update');
    const envelope = JSON.parse(data.subarray(0, bytesRead));
    return { envelope, manifest: verify(envelope) };
  } finally { await file.close(); }
}

async function verifiedFile(path, a) {
  const info = await stat(path);
  if (!info.isFile() || info.size !== a.size) throw new Error('Update size mismatch');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== a.sha256) throw new Error('Update checksum mismatch');
}

async function atomicJSON(path, data) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

async function storeAsset(root, expected, body, signal) {
  const path = join(root, filename(expected));
  const tmp = `${path}.${randomUUID()}.tmp`;
  const hash = createHash('sha256');
  let size = 0;
  try {
    await pipeline(body, new Transform({ transform(chunk, _, next) {
      size += chunk.length;
      if (size > expected.size) return next(new Error('Update exceeds signed size'));
      hash.update(chunk);
      next(null, chunk);
    } }), createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { signal });
    if (size !== expected.size || hash.digest('hex') !== expected.sha256) throw new Error('Update checksum mismatch');
    await rename(tmp, path);
    return path;
  } finally { await rm(tmp, { force: true }); }
}

export async function seedPublished(root, envelope, installers) {
  const m = verifyEnvelope(envelope);
  await mkdir(root, { mode: 0o700, recursive: true });
  const published = join(root, 'published.json');
  const previous = await readEnvelope(published, verifyEnvelope).catch(() => undefined);
  if (previous && previous.manifest.build > m.build) throw new Error('Refusing to replace a newer local publication');
  for (const platform of platforms) {
    const a = m.assets[platform];
    await storeAsset(root, a, createReadStream(installers[platform]));
  }
  await atomicJSON(published, envelope);
}

export function updateService({ root = updatePath(), github = githubReleases(), verify = verifyEnvelope, clock = Date.now } = {}) {
  const downloads = new Map();
  let pending, checkedAt = -Infinity, remote, state = 'unavailable';
  const cache = name => join(root, name);
  async function record(name) { try { return await readEnvelope(cache(name), verify); } catch { return undefined; } }
  async function refresh() {
    try {
      const source = await github.latest(AbortSignal.timeout(25_000));
      const manifest = verify(source.envelope);
      if (source.tag !== `v${manifest.version}`) throw new Error('Release tag mismatch');
      const previous = await record('latest.json');
      if (!previous || manifest.build >= previous.manifest.build) {
        await mkdir(root, { mode: 0o700, recursive: true });
        await atomicJSON(cache('latest.json'), source.envelope);
      }
      remote = { ...source, manifest };
      state = 'online';
    } catch (e) {
      state = e.message === 'credentials' || e.message === 'access' ? e.message : 'unavailable';
      if (state !== 'unavailable') remote = undefined;
    } finally { checkedAt = clock(); }
  }
  async function latest(force = false) {
    if (!pending && clock() - checkedAt >= (force ? 30_000 : 10 * 60_000)) {
      pending = refresh().finally(() => { pending = undefined; });
    }
    if (pending) await pending;
    const candidates = [remote, await record('latest.json'), await record('published.json')].filter(Boolean);
    const entry = candidates.sort((a, b) => b.manifest.build - a.manifest.build)[0];
    return { envelope: entry?.envelope || null, state: entry && (state !== 'online' || entry !== remote) ? 'cached' : state, entry };
  }
  async function acquire(platform, build) {
    const { entry } = await latest();
    const expected = entry?.manifest.build === build && entry.manifest.assets[platform];
    if (!expected || !['mac', 'android'].includes(platform)) throw new Error('changed');
    const path = cache(filename(expected));
    try { await verifiedFile(path, expected); return { path, expected, manifest: entry.manifest }; } catch { /* re-fetch if available */ }
    if (!remote || remote.manifest.build !== build || remote.manifest.assets[platform].sha256 !== expected.sha256) throw new Error('unavailable');
    if (!downloads.has(path)) {
      const download = (async () => {
        const signal = AbortSignal.timeout(15 * 60_000);
        const body = await remote.download(expected, signal);
        await storeAsset(root, expected, body, signal);
      })().finally(() => downloads.delete(path));
      downloads.set(path, download);
    }
    await downloads.get(path);
    return { path, expected, manifest: entry.manifest };
  }
  return { latest, acquire };
}
