import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBridge, loadState } from '../desktop/bridge.mjs';

test('embedded mode accepts only its active Tailnet address and restores an existing pairing', async t => {
  let host, notifications = 0;
  const dir = await mkdtemp(join(tmpdir(), 'neoread-embedded-test-'));
  const path = join(dir, 'authorized.json');
  const fingerprint = 'a'.repeat(64);
  const neo = { papers: async () => [{ id: 'b'.repeat(32) }], json: async () => ({ papers: {} }) };
  const start = () => createBridge({ fingerprint, embeddedHost: () => host, state: loadState(path), neo,
    onDevicesChanged: () => { notifications++; } });
  let bridge = start();
  const web = createServer((req, res) => bridge.handle(req, res)).listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(async () => { await new Promise(resolve => web.close(resolve)); await rm(dir, { recursive: true }); });

  function hit(route, { authority = `${host}:18429`, body, token } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: web.address().port, path: route, method: body ? 'POST' : 'GET',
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
});
