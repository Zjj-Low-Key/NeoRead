import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBridge, loadState } from '../desktop/bridge.mjs';
import { sameNetwork } from '../desktop/local-network.mjs';

test('LAN requires a private source on the bound subnet, not just a private address', () => {
  const link = { address: '192.168.30.131', netmask: '255.255.255.128' };
  assert.equal(sameNetwork(link, '192.168.30.150'), true);
  for (const ip of ['192.168.30.2', '192.168.31.200', '100.80.0.1', '127.0.0.1', '::1', undefined])
    assert.equal(sameNetwork(link, ip), false);
  assert.equal(sameNetwork({ ...link, netmask: '0.0.0.0' }, '192.168.30.150'), false);
});

test('embedded mode accepts only its active Tailnet address and restores an existing pairing', async t => {
  let host, notifications = 0;
  const dir = await mkdtemp(join(tmpdir(), 'neoread-embedded-test-'));
  const path = join(dir, 'authorized.json');
  const fingerprint = 'a'.repeat(64);
  const neo = { papers: async () => [{ id: 'b'.repeat(32) }], json: async () => ({ papers: {} }) };
  const start = () => createBridge({ fingerprint, embeddedHost: () => host, state: loadState(path), neo,
    onDevicesChanged: () => { notifications++; } });
  let bridge = start();
  const localHost = '192.168.30.131:18431';
  const lan = createServer((req, res) => bridge.handleLocal(req, res, localHost)).listen(0, '127.0.0.1');
  await once(lan, 'listening');
  t.after(() => lan.close());
  const web = createServer((req, res) => bridge.handle(req, res)).listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(async () => { await new Promise(resolve => web.close(resolve)); await rm(dir, { recursive: true }); });

  function hit(route, { local = false, authority = local ? localHost : `${host}:18429`, body, token } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: (local ? lan : web).address().port, path: route, method: body ? 'POST' : 'GET',
        agent: false, headers: { Host: authority, ...(body && { 'Content-Type': 'application/json' }),
          ...(token && { Authorization: `Bearer ${token}` }) } }, async res => {
        try { res.setEncoding('utf8'); const parts = []; for await (const part of res) parts.push(part);
          resolve([res.statusCode, JSON.parse(parts.join(''))]); }
        catch (e) { reject(e); }
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }

  assert.throws(() => bridge.invite());
  host = '100.85.1.2';
  assert.throws(() => bridge.invite('one-example.trycloudflare.com'));
  const expired = JSON.parse(bridge.invite());
  bridge.cancelInvite();
  assert.equal((await hit('/v1/pair', { body: { code: expired.code } }))[0], 401);
  const invite = JSON.parse(bridge.invite());
  assert.deepEqual({ ...invite, code: undefined }, { n: 'neoread-companion', v: 3, host, port: 18429, pin: fingerprint, code: undefined });
  const body = { code: invite.code, name: 'Synthetic Android' };
  assert.equal((await hit('/v1/pair', { authority: '127.0.0.1:18429', body }))[0], 403);
  const [status, { token }] = await hit('/v1/pair', { body });
  assert.equal(status, 201);
  assert.equal(notifications, 1);
  assert.equal((await hit('/v1/pair', { body }))[0], 401);
  bridge = start();
  assert.equal((await hit('/v1/library'))[0], 401);
  assert.equal((await hit('/v1/library', { token }))[0], 200);
  host = undefined;
  assert.equal((await hit('/v1/library', { authority: `${invite.host}:18429`, token }))[0], 403);
  host = invite.host;
  assert.deepEqual(await hit('/v1/connection', { token }), [200, { ok: true }]);
  bridge.revoke(bridge.devices()[0][0]);
  assert.equal(notifications, 2);
  assert.equal((await hit('/v1/library', { token }))[0], 401);

  const code = JSON.parse(bridge.invite(undefined, true)).code;
  assert.equal((await hit('/v1/pair', { local: true, body: { code } }))[0], 403);
  const [, paired] = await hit('/v1/pair', { body: { code } });
  const local = { local: true, token: paired.token };
  assert.equal((await hit('/v1/connection', { token: paired.token, authority: localHost }))[0], 403);
  assert.equal((await hit('/v1/connection', { ...local, authority: `${host}:18429` }))[0], 403);
  assert.equal((await hit('/v1/connection', { local: true }))[0], 401);
  const [, online] = await hit('/v1/pair', { body: { code: JSON.parse(bridge.invite()).code } });
  assert.equal((await hit('/v1/connection', { local: true, token: online.token }))[0], 403);
  host = undefined;
  assert.deepEqual(await hit('/v1/connection', local), [200, { ok: true }]);
  for (const route of ['/v1/library', '/v1/connection?x=1', '/v1/update/latest', '/v1/offline/identity',
    '/v1/offline/study/' + 'a'.repeat(64), '/v1/papers/' + 'b'.repeat(32) + '/assistant']) {
    assert.equal((await hit(route, local))[0], 403);
  }
  bridge.revoke(bridge.devices()[0][0]);
  assert.equal((await hit('/v1/connection', local))[0], 401);
});
