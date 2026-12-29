import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createBridge, loadState } from '../desktop/bridge.mjs';
import { neoRead } from '../desktop/neoread.mjs';

const doc = 'a'.repeat(32), excluded = 'b'.repeat(32), session = 'c'.repeat(32), run = 'd'.repeat(32), question = 'e'.repeat(32);
const localToken = 'mock-desktop-capability';
const prompt = '请说明合成样例';
const json = (res, v, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}

test('paired bridge reads only PDFs, submits to desktop Agent, streams before completion, and revokes access', { timeout: 8000 }, async t => {
  let release;
  const finish = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let submitted, cancelReceived = false, imageRequests = 0, sessionCreated = false, completed = false;
  let originalChecks = 0, originalStatus = 200;
  const unexpected = [];
  const upstream = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${localToken}`) return json(res, {}, 401);
    const base = `/api/documents/${doc}`, sessions = `${base}/chat-sessions`, runs = `${sessions}/${session}/runs/${run}`;
    if (req.url === '/api/documents') return json(res, [{ id: doc, title: '测试论文', type: 'pdf', library: 'papers', favorite: true, readingStatus: 'reading', folders: ['机器学习/视觉'], metadata: { translatedTitle: '测试', privateKey: 'not-shared' } }, { id: excluded, type: 'pdf', library: 'books' }]);
    if (req.url === '/api/preferences/library') return json(res, { papers: { categories: ['空目录', '机器学习/视觉'], subcategoryItems: false } });
    if (req.url === `${base}/blocks`) return json(res, [
      { id: 'p1-b1', page: 1, label: 'image', image: 'private/path.png', text: 'A figure' },
      { id: 'p1-b2', page: 1, label: 'text', text: 'Equation', mathText: 'Equation¹' },
      { id: 'p2-b1', page: 2, label: 'text', text: 'one.' }
    ]);
    if (req.url === `${base}/translations`) return json(res, [
      { blockId: 'p1-b1', status: 'complete', sentences: [{ source: 'A figure', target: '图一' }] },
      { blockId: 'p1-b2', status: 'complete', group: { members: ['p1-b2', 'p2-b1'], generation: 'not-shared' },
        sentences: [{ source: 'Equation one.', target: '公式一。', paragraphStart: true, parts: [
          { blockId: 'p1-b2', page: 1, start: 0, end: 8, sourceHash: 'not-shared' },
          { blockId: 'p2-b1', page: 2, start: 0, end: 4 }
        ] }] }
    ]);
    if (req.url === `${base}/original-integrity`) {
      originalChecks++;
      return json(res, { changed: true, deferred: true, hash: 'not-shared', detachedMarks: ['not-shared'] }, originalStatus);
    }
    if (req.url === `/pub/${localToken}/${doc}/assets/p1-b1.png`) { imageRequests++; res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(Buffer.from([137, 80, 78, 71])); return; }
    if (req.url === '/api/ai/config') return json(res, { primary: 'codex', api: { key: 'not-shared' } });
    if (req.url === sessions && req.method === 'POST') { sessionCreated = true; req.resume(); return json(res, { id: session }, 201); }
    if (req.url === sessions) return json(res, sessionCreated ? [{ id: session, latestRun: { id: run, status: completed ? 'completed' : 'running' } }] : []);
    if (req.url === `${sessions}/${session}/chat`) {
      let body = ''; for await (const chunk of req) body += chunk;
      submitted = JSON.parse(body); return json(res, { id: run, status: 'running', userMessageId: question }, 202);
    }
    if (req.url === `${sessions}/${session}/messages`) return json(res, [{ id: question, role: 'user', content: prompt }, ...(completed ? [{ id: run, role: 'assistant', content: '首段。末段。', reasoning: 'not-shared' }] : [])]);
    if (req.url === `${runs}/events`) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: reasoning\ndata: {"text":"not-shared"}\n\nevent: delta\ndata: {"text":"首段。"}\n\n');
      await finish; completed = true;
      res.end('event: delta\ndata: {"text":"末段。"}\n\nevent: done\ndata: {"ok":true}\n\n');
      return;
    }
    if (req.url === `${runs}/cancel`) { req.resume(); cancelReceived = true; return json(res, { ok: true }); }
    unexpected.push([req.method, req.url]); return json(res, {}, 404);
  });
  const port = await listen(t, upstream);
  const temp = await mkdtemp(join(tmpdir(), 'neoread-bridge-'));
  t.after(() => rm(temp, { recursive: true }));
  const stateFile = join(temp, 'devices.json');
  const state = loadState(stateFile);
  const site = createServer((req, res) => bridge.handle(req, res));
  const web = await listen(t, site);
  let now = Date.now();
  const bridge = createBridge({ host: '127.0.0.1', port: web, fingerprint: 'f'.repeat(64), state, neo: neoRead(async () => ({ port, token: localToken })), clock: () => now });
  const fetchVia = (path, { token, body, headers = {}, method } = {}) => fetch(`http://127.0.0.1:${web}${path}`, {
    method: method || (body ? 'POST' : 'GET'), headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const pair = qr => fetchVia('/v1/pair', { body: { code: qr.code, name: 'Android test' } });
  assert.equal((await fetchVia('/v1/library')).status, 401);
  const expired = JSON.parse(bridge.invite()); now += 120_000;
  assert.equal((await pair(expired)).status, 401);
  assert.throws(() => bridge.invite('example.trycloudflare.com.invalid'));
  const qr = JSON.parse(bridge.invite('example.trycloudflare.com'));
  assert.deepEqual({ v: qr.v, host: qr.host, port: qr.port, pin: qr.pin },
    { v: 2, host: 'example.trycloudflare.com', port: 443, pin: 'f'.repeat(64) });
  const device = await pair(qr);
  assert.equal(device.status, 201);
  const { token } = await device.json();
  assert.equal((await pair(qr)).status, 401);
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(stateFile, 'utf8')).includes(token));
  const auth = { token }, path = `/v1/papers/${doc}`;
  assert.equal((await fetchVia('/v1/library', { token, headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetchVia('/v1/connection')).status, 401);
  assert.deepEqual(await (await fetchVia('/v1/connection', auth)).json(), { ok: true });
  assert.equal((await fetchVia('/api/ai/config', auth)).status, 404);
  assert.equal((await fetchVia(path, { token, method: 'DELETE' })).status, 404);
  assert.equal((await fetchVia(`/v1/papers/${excluded}`, auth)).status, 404);
  assert.equal((await fetchVia(`${path}/processing`, { body: {} })).status, 401);
  assert.equal((await fetchVia(`/v1/papers/${excluded}/processing`, { token, body: {} })).status, 404);
  assert.equal((await fetchVia(`${path}/processing`, { token, body: { action: 'retranslate' } })).status, 400);
  assert.equal((await fetchVia(`${path}/processing/events`)).status, 401);
  const library = await (await fetchVia('/v1/library', auth)).json();
  assert.deepEqual(library.categories, ['空目录', '机器学习/视觉']);
  assert.equal(library.includeChildren, false);
  assert.deepEqual(library.papers.map(p => [p.id, p.favorite, p.readingStatus]), [[doc, true, 'reading']]);
  assert.doesNotMatch(JSON.stringify(library), /not-shared/);
  const paper = await (await fetchVia(path, auth)).json();
  assert.equal(paper.blocks[0].image, true);
  assert.equal(paper.blocks[0].translation.sentences[0].target, '图一');
  const continuation = paper.blocks[1];
  assert.equal(continuation.mathText, 'Equation¹');
  assert.deepEqual(continuation.translation.group.members, ['p1-b2', 'p2-b1']);
  assert.equal(continuation.translation.sentences[0].paragraphStart, true);
  assert.deepEqual(continuation.translation.sentences[0].parts[1], { blockId: 'p2-b1', page: 2, start: 0, end: 4 });
  assert.doesNotMatch(JSON.stringify(paper), /not-shared|private\/path/);
  assert.equal(originalChecks, 0, 'ordinary refresh must not check the original');
  assert.equal((await fetchVia(`${path}/edition`)).status, 401);
  assert.equal((await fetchVia(`/v1/papers/${excluded}/edition`, auth)).status, 404);
  assert.equal(originalChecks, 0);
  const edition = await (await fetchVia(`${path}/edition`, auth)).json();
  assert.equal(edition.originalChanged, true);
  assert.doesNotMatch(JSON.stringify(edition), /not-shared/);
  originalStatus = 404;
  const older = await (await fetchVia(`${path}/edition`, auth)).json();
  assert.equal(older.originalChanged, undefined);
  assert.deepEqual(older.blocks, paper.blocks);
  assert.doesNotMatch(JSON.stringify(paper), /private\/path/);
  assert.equal((await fetchVia(`${path}/images/p1-b1`, auth)).headers.get('content-type'), 'image/png');
  assert.equal(imageRequests, 1);
  const chat = await fetchVia(`${path}/assistant`, { token, body: { userMessageId: question, prompt, provider: 'ignored', webSearch: true, location: { page: 1, blockId: 'p1-b1' } } });
  assert.equal(chat.status, 202);
  assert.equal((await chat.json()).id, run);
  assert.equal(submitted.provider, 'codex');
  assert.equal(submitted.webSearch, false);
  assert.deepEqual(submitted.readingLocation.reflowPosition, { page: 1, blockId: 'p1-b1' });
  const events = `${path}/assistant/${run}/events`;
  const stream = (await fetchVia(events, auth)).body.getReader();
  const decode = new TextDecoder();
  const first = decode.decode((await stream.read()).value, { stream: true });
  assert.match(first, /首段/);
  assert.doesNotMatch(first, /not-shared|done/);
  assert.equal((await fetchVia(`${path}/assistant/${run}/cancel`, { token, body: {} })).status, 200);
  assert.ok(cancelReceived);
  const token2 = (await (await pair(JSON.parse(bridge.invite()))).json()).token;
  assert.deepEqual(await (await fetchVia(`${path}/assistant`, { token: token2 })).json(), { messages: [], run: null });
  assert.equal((await fetchVia(events, { token: token2 })).status, 404);
  release();
  let rest = '';
  for (;;) { const next = await stream.read(); if (next.done) break; rest += decode.decode(next.value, { stream: true }); }
  assert.match(rest, /末段/);
  assert.match(rest, /event: done/);
  const final = await (await fetchVia(`${path}/assistant`, auth)).json();
  assert.equal(final.messages.at(-1).content, '首段。末段。');
  assert.doesNotMatch(JSON.stringify(final), /not-shared/);
  bridge.revoke(bridge.devices()[0][0]);
  assert.equal((await fetchVia('/v1/library', auth)).status, 401);
  assert.equal(Object.keys(loadState(stateFile).data.devices).length, 1);
  assert.deepEqual(unexpected, []);
});
