import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createBridge } from '../desktop/bridge.mjs';
import { assetName, manifestName, verifyEnvelope } from '../updates/channel.mjs';
import { githubReleases, permittedAssetRedirect } from '../updates/github.mjs';
import { rangeDownload } from '../updates/range-download.mjs';
import { updateService } from '../updates/service.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const verify = value => verifyEnvelope(value, publicKey);
const android = Buffer.from('synthetic installer bytes');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const asset = (platform, version, bytes = android) => ({ name: assetName(platform, version), size: bytes.length, sha256: sha256(bytes) });
const m = { schema: 1, version: '0.7.0', build: 13, assets: { mac: asset('mac', '0.7.0'), android: asset('android', '0.7.0') } };
const wrap = data => {
  const payload = Buffer.from(JSON.stringify(data));
  return { payload: payload.toString('base64'), signature: sign('sha256', payload, privateKey).toString('base64') };
};
const envelope = wrap(m);

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'neoread-update-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('update manifest binds version, exact filenames, sizes and digests to the release key', () => {
  assert.deepEqual(verify(envelope), m);
  assert.throws(() => verifyEnvelope(envelope), /signature/);
  assert.throws(() => verify({ ...envelope, payload: wrap({ ...m, build: 99 }).payload }), /signature/);
  const unsafe = wrap({ ...m, assets: { ...m.assets, android: { ...m.assets.android, name: '../../unsafe.apk' } } });
  assert.throws(() => verify(unsafe), /asset/);
});

test('private GitHub downloads use asset IDs and never send authorization to the CDN', async () => {
  const token = 'test-service-credential';
  const called = [];
  const fake = (statusCode, body, headers = {}) => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
  const source = githubReleases({ credential: async () => token, transport: async (url, _, headers) => {
    called.push(url.hostname);
    if (url.hostname !== 'api.github.com') {
      assert.equal(headers.Authorization, undefined);
      assert.equal(headers.Range, `bytes=0-${android.length - 1}`);
      return fake(206, android, { 'content-range': `bytes 0-${android.length - 1}/${android.length}` });
    }
    assert.equal(headers.Authorization, `Bearer ${token}`);
    if (url.pathname.endsWith('/latest')) return fake(200, JSON.stringify({ tag_name: 'v0.7.0', draft: false, prerelease: false, assets: [
      { id: 1, name: manifestName, state: 'uploaded' },
      { id: 2, name: m.assets.android.name, state: 'uploaded', size: android.length, digest: `sha256:${m.assets.android.sha256}` },
    ] }));
    assert.equal(headers.Accept, 'application/octet-stream');
    return url.pathname.endsWith('/1') ? fake(200, JSON.stringify(envelope)) :
      fake(302, '', { location: 'https://release-assets.githubusercontent.com/release/test?signature=test' });
  } });
  const release = await source.latest();
  assert.equal(release.tag, 'v0.7.0');
  assert.deepEqual(verify(release.envelope), m);
  const response = await release.download(m.assets.android);
  for await (const bytes of response) assert.deepEqual(bytes, android);
  assert.deepEqual(called, ['api.github.com', 'api.github.com', 'api.github.com', 'release-assets.githubusercontent.com']);
  for (const url of ['http://release-assets.githubusercontent.com/file', 'https://api.github.com/file',
    'https://release-assets.githubusercontent.com.bad.invalid/file', 'https://release-assets.githubusercontent.com:444/file']) {
    assert.throws(() => permittedAssetRedirect(url));
  }
  await assert.rejects(() => release.download({ ...m.assets.android, size: 2 }));
});

test('a disconnected CDN range resumes at the retained offset and later ranges keep file order', async () => {
  const part = 1024 * 1024;
  const file = Buffer.concat([Buffer.alloc(part, 1), Buffer.alloc(part, 2), Buffer.alloc(237, 3)]);
  const requests = [];
  const data = await rangeDownload(new URL('https://release-assets.githubusercontent.com/test'), file.length,
    AbortSignal.timeout(5_000), {}, async (_, signal, headers) => {
      signal.throwIfAborted();
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range).map(Number);
      requests.push([start, end]);
      const body = Readable.from((async function* () {
        if (start === 0) { yield file.subarray(0, 73); throw new Error('fixture network disconnected'); }
        yield file.subarray(start, end + 1);
      })());
      return Object.assign(body, { statusCode: 206, headers: { 'content-range': `bytes ${start}-${end}/${file.length}` } });
    });
  const pieces = [];
  for await (const piece of data) pieces.push(piece);
  assert.deepEqual(Buffer.concat(pieces), file);
  assert.deepEqual(requests, [[0, part - 1], [73, part - 1], [part, 2 * part - 1], [2 * part, file.length - 1]]);
});

test('a wrong range is rejected and a non-ranging CDN uses the bounded whole response', async () => {
  const url = new URL('https://release-assets.githubusercontent.com/test');
  const signal = AbortSignal.timeout(5_000);
  let calls = 0;
  await assert.rejects(rangeDownload(url, 3, signal, {}, async () => {
    calls++;
    return Object.assign(Readable.from([Buffer.from('ABC')]), { statusCode: 206, headers: { 'content-range': 'bytes 0-2/4' } });
  }), /Invalid release asset range/);
  assert.equal(calls, 1);
  const stream = await rangeDownload(url, 3, signal, {}, async (_, s, headers) => {
    assert.equal(++calls === 2, Boolean(headers.Range));
    if (!headers.Range) assert.equal(s, signal);
    return Object.assign(Readable.from([Buffer.from('ABC')]), { statusCode: 200, headers: {} });
  });
  for await (const chunk of stream) assert.equal(chunk.toString(), 'ABC');
  assert.equal(calls, 3);
});

test('a verified installer is downloaded once and remains usable when GitHub is unreachable', async t => {
  const root = await directory(t);
  let fetches = 0, calls = 0;
  const service = updateService({ root, verify, github: { async latest() {
    calls++;
    return { envelope, tag: 'v0.7.0', async download() { fetches++; return Readable.from([android]); } };
  } } });
  const [a, b] = await Promise.all([service.acquire('android', m.build), service.acquire('android', m.build)]);
  assert.equal(fetches, 1);
  assert.equal(calls, 1);
  assert.equal(a.path, b.path);
  assert.deepEqual(await readFile(a.path), android);
  const offline = updateService({ root, verify, github: { latest: async () => { throw new Error('offline'); } } });
  assert.equal((await offline.latest()).state, 'cached');
  assert.equal((await offline.acquire('android', m.build)).path, a.path);
  await writeFile(a.path, Buffer.alloc(android.length));
  await assert.rejects(offline.acquire('android', m.build), /unavailable/);
  await assert.rejects(offline.acquire('android', 12), /changed/);
});

test('incorrect release tags and corrupted downloads do not enter the verified cache', async t => {
  const root = await directory(t);
  const wrong = updateService({ root, verify, github: { latest: async () => ({ envelope, tag: 'v0.7.1' }) } });
  assert.equal((await wrong.latest()).envelope, null);
  const bad = updateService({ root, verify, github: { latest: async () => ({ envelope, tag: 'v0.7.0',
    download: async () => Readable.from([Buffer.alloc(android.length)]),
  }) } });
  await assert.rejects(bad.acquire('android', m.build), /checksum/);
  assert.deepEqual(await readdir(root), ['latest.json']);
});

test('only a paired device can read signed update metadata or download the selected APK', async t => {
  const root = await directory(t);
  const path = join(root, 'synthetic.apk');
  await writeFile(path, android);
  const updates = { latest: async () => ({ envelope, state: 'online', entry: { hidden: 'not sent' } }),
    acquire: async (platform, build) => { assert.equal(platform, 'android'); assert.equal(build, 13); return { path, expected: m.assets.android }; } };
  const server = createServer((req, res) => bridge.handle(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const bridge = createBridge({ fingerprint: 'f'.repeat(64), host: '127.0.0.1', port,
    state: { data: { devices: {} }, save() {} }, neo: {}, updates });
  const origin = `http://127.0.0.1:${port}`;
  const hit = (path, token, body) => fetch(origin + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(5_000), headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) } });
  assert.equal((await hit('/v1/update/latest')).status, 401);
  assert.equal((await hit('/v1/update/android/13')).status, 401);
  const paired = await hit('/v1/pair', null, { code: JSON.parse(bridge.invite()).code });
  assert.equal(paired.status, 201);
  const { token } = await paired.json();
  assert.deepEqual(await (await hit('/v1/update/latest', token)).json(), { envelope, state: 'online' });
  assert.equal((await hit('/v1/update/mac/13', token)).status, 404);
  const result = await hit('/v1/update/android/13', token);
  assert.equal(result.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), android);
  bridge.revoke(bridge.devices()[0][0]);
  assert.equal((await hit('/v1/update/android/13', token)).status, 401);
});
