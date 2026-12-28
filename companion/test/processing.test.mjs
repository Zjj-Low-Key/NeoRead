import { strict as assert } from 'node:assert';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { paperProcessing } from '../desktop/processing.mjs';
import { serveQuickTunnel } from '../desktop/quick-tunnel.mjs';
import { isTailnet } from '../desktop/tailnet.mjs';
import { sseParser } from '../reader/transport.mjs';
import { confirmTranslation, translationCoverage } from '../reader/translation-state.mjs';

const id = 'a'.repeat(32), base = `/api/documents/${id}`;
const source = i => ({ id: `p1-b${i + 1}`, page: 1, label: 'text', text: `Synthetic paragraph ${i + 1}.` });
const row = (status, i = 0) => ({ blockId: source(i).id, status, sentences: status === 'complete' ? [{ target: `已保存段落 ${i + 1}` }] : [] });
const ready = { phase: 'ready', status: 'complete', translationsDone: 0, translationsTotal: 0 };
function fixture(initial, rows, parsed = true, blocks) {
  let job = initial;
  const bus = new EventEmitter(), commands = [];
  const values = input => typeof input === 'function' ? input() : input;
  const set = value => { job = value; bus.emit('change'); };
  return { commands, set, neo: {
    papers: async () => [{ id }],
    changes: async (change, _failed, signal) => {
      bus.on('change', change);
      signal.addEventListener('abort', () => bus.off('change', change), { once: true });
      bus.emit('subscribed');
    },
    async json(path, _signal, body) {
      if (path === `${base}/assistance` && !body) return job;
      if (path === `${base}/translations`) return values(rows);
      if (path === `${base}/blocks`) return blocks ? values(blocks) : values(rows).map((_, i) => source(i));
      if (path === `${base}/text?from=1&to=1`) return { parsed: values(parsed), units: 3 };
      assert.ok([`${base}/assistance`, `${base}/translations/range`].includes(path), path);
      commands.push([path, body]);
      set({ phase: job.phase === 'learning' ? 'learning' : 'translating', status: 'queued' });
      bus.emit('submitted', body);
      return job;
    },
  }, wait: (name, signal) => once(bus, name, { signal }) };
}

test('tablet waits for a changed counter and verifies saved translations without starting work', {timeout:3000}, async () => {
  const f = fixture({phase:'learning',status:'running',pagesDone:1,pagesTotal:4}, [row('complete')]);
  const watcher = paperProcessing(f.neo);
  const signal = AbortSignal.timeout(2500);
  const first = await watcher.nextJob(id, undefined, signal);
  assert.equal(first.pagesDone,1);
  const subscribed = f.wait('subscribed',signal);
  const next = watcher.nextJob(id,first.cursor,signal);
  await subscribed;
  f.set({phase:'translating',status:'running',translationsDone:1,translationsTotal:2});
  const second = await next;
  assert.equal(second.phase,'translating');
  assert.equal(second.translationsDone,1);
  f.set({...ready, translationsTotal:2});
  assert.equal((await watcher.nextJob(id,second.cursor,signal)).status,'incomplete');
  f.set(ready);
  assert.equal((await watcher.nextJob(id,undefined,signal)).status,'complete');
  assert.deepEqual(f.commands,[]);
});

test('one Mac parse and handoff, independent of the phone; finished queue distinguishes partial results', { timeout: 2500 }, async () => {
  let layout = false;
  const f = fixture({ phase: 'learning', status: 'paused' }, () => layout ? [row('pending')] : [], () => layout);
  const p = paperProcessing(f.neo), watch = f.wait('subscribed', AbortSignal.timeout(1000));
  const [first, duplicate] = await Promise.all([p.begin(id, false), p.begin(id, false)]);
  assert.equal(first.status, 'queued'); assert.deepEqual(first, duplicate);
  assert.deepEqual(f.commands, [[`${base}/assistance`, { action: 'start' }]]);
  await watch;
  const handoff = f.wait('submitted', AbortSignal.timeout(1000));
  layout = true;
  f.set({ phase: 'translating', status: 'paused', manualTranslation: true, pagesDone: 3, pagesTotal: 3 });
  assert.deepEqual(await handoff, [{ action: 'start' }]);
  assert.equal(f.commands.length, 2);
  const out = new PassThrough(); out.writeHead = () => {}; out.flushHeaders = () => {};
  let data = ''; out.on('data', chunk => { data += chunk; });
  const wait = p.events(id, out, AbortSignal.timeout(1500));
  await once(out, 'data');
  f.set({ phase: 'ready', status: 'complete', translationsDone: 4, translationsTotal: 5, detail: 'desktop-only' });
  await wait;
  assert.match(data, /"status":"incomplete"/);
  assert.doesNotMatch(data, /desktop-only/);
});

test('already saved translations no-op, explicit pause stays paused, idle content uses non-forced native queue', async () => {
  const phase = 'translating', status = 'paused';
  const paused = fixture({ phase, status }, [row('pending')]);
  assert.equal((await paperProcessing(paused.neo).begin(id, false)).status, 'paused');
  assert.equal(paused.commands.length, 0);
  const failed = fixture({ phase: 'ready', status: 'complete', translationsDone: 1, translationsTotal: 2 }, [row('complete'), row('failed', 1)]);
  assert.equal((await paperProcessing(failed.neo).begin(id, false)).status, 'failed');
  assert.equal(failed.commands.length, 0);
  const saved = fixture({ phase, status, manualTranslation: true }, [row('complete')]);
  assert.equal((await paperProcessing(saved.neo).begin(id, false)).status, 'complete');
  assert.equal(saved.commands.length, 0);
  const mixed = fixture({ phase, status, manualTranslation: true }, [row('complete'), row('idle', 1)]);
  assert.equal((await paperProcessing(mixed.neo).begin(id, false)).status, 'queued');
  assert.deepEqual(mixed.commands, [[`${base}/translations/range`, { fromPage: 1, toPage: 3 }]]);
});

test('an unstarted paper can begin even when NeoRead generates a new fallback timestamp on each read', async () => {
  const f = fixture({ phase: 'learning', status: 'paused' }, [], false);
  const original = f.neo.json;
  let reads = 0;
  f.neo.json = async (path, signal, body) => {
    const result = await original(path, signal, body);
    return path === `${base}/assistance` && !body ? { ...result, updatedAt: String(++reads) } : result;
  };
  const p = paperProcessing(f.neo);
  const subscribed = f.wait('subscribed', AbortSignal.timeout(1000));
  assert.equal((await p.begin(id, false)).status, 'queued');
  await subscribed;
  assert.deepEqual(f.commands, [[`${base}/assistance`, { action: 'start' }]]);
  f.set({ phase: 'learning', status: 'failed' });
});

test('a stale saved snapshot never hides a Mac task that has started in the meantime', async () => {
  const f = fixture(ready, () => [row('complete')], true, [source(0)]);
  const original = f.neo.json;
  f.neo.json = async (path, signal, body) => {
    if (path === `${base}/translations`) f.set({ phase: 'translating', status: 'running' });
    return original(path, signal, body);
  };
  assert.equal((await paperProcessing(f.neo).begin(id, false)).status, 'running');
  assert.deepEqual(f.commands, []);
});

function watch(p, signal) {
  const out = new PassThrough(); out.writeHead = out.flushHeaders = () => {};
  const statuses = [];
  out.setEncoding('utf8').on('data', sseParser((kind, job) => {
    if (kind === 'processing') { statuses.push(job); out.emit('job', job); }
  }));
  const first = once(out, 'job', { signal });
  const finished = p.events(id, out, signal);
  return { statuses, first, finished, next: () => once(out, 'job', { signal }) };
}

test('read-only watch prioritizes the native translation lane and waits for the saved final result', { timeout: 3000 }, async () => {
  let translated = false;
  const f = fixture({ ...ready, translating: { status: 'running' } }, () => [row(translated ? 'complete' : 'running')]);
  const w = watch(paperProcessing(f.neo), AbortSignal.timeout(2500));
  assert.equal((await w.first)[0].status, 'running');
  const progress = w.next();
  f.set({ phase: 'translating', status: 'running', translationsDone: 0, translationsTotal: 1 });
  assert.equal((await progress)[0].status, 'running');
  translated = true;
  f.set({ ...ready, translationsDone: 1, translationsTotal: 1 });
  await w.finished;
  assert.equal(w.statuses.at(-1).status, 'complete');
  assert.equal(w.statuses.at(-1).translationsDone, 1);
  assert.deepEqual(f.commands, []);
});

test('a save arriving after the terminal flag is included before the stream ends', { timeout: 2000 }, async () => {
  let reads = 0;
  const f = fixture({ ...ready, translationsDone: 1, translationsTotal: 1 },
    () => [row(++reads === 1 ? 'running' : 'complete')], true, [source(0)]);
  const w = watch(paperProcessing(f.neo), AbortSignal.timeout(1500));
  assert.equal((await w.first)[0].status, 'complete');
  await w.finished;
  assert.equal(reads, 2);
  assert.deepEqual(f.commands, []);
});

test('0/0, missing rows, blank payloads and unparsed layouts are not finished translations', { timeout: 3000 }, async () => {
  for (const [rows, parsed, blocks, total] of [
    [[row('idle')], true, [source(0)], 0],
    [[], true, [source(0)], 0],
    [[{ ...row('complete'), sentences: [{ target: '  ' }] }], true, [source(0)], 1],
    [[], false, [], 0],
  ]) {
    const f = fixture({ ...ready, translationsDone: total, translationsTotal: total }, rows, parsed, blocks);
    const w = watch(paperProcessing(f.neo), AbortSignal.timeout(1500));
    assert.equal((await w.first)[0].status, 'incomplete');
    await w.finished;
    assert.deepEqual(f.commands, []);
  }
});

test('a full snapshot is required even when the counters only describe a subset', async () => {
  const f = fixture({ ...ready, translationsDone: 1, translationsTotal: 1 }, [row('complete')], true, [source(0), source(1)]);
  const w = watch(paperProcessing(f.neo), AbortSignal.timeout(1000));
  assert.equal((await w.first)[0].status, 'incomplete');
  await w.finished;
  assert.equal(w.statuses.at(-1).translationsTotal, 2);
});

test('the phone requires displayable saved text and formulas, but not decorations or uncaptioned figures', () => {
  const blocks = [
    { ...source(0), translation: row('complete') },
    { ...source(1), label: 'display_formula', image: true, translation: { status: 'complete', formulaMarkdown: '$$x=2$$' } },
    { ...source(2), label: 'footer' },
    { ...source(3), label: 'reference' },
    { ...source(4), label: 'image', image: true },
    { ...source(5), label: 'image', image: true, caption: 'Test figure' },
  ];
  const full = { ...ready, translationsDone: 3, translationsTotal: 3 };
  assert.deepEqual(translationCoverage(blocks), { done: 2, total: 3 });
  assert.equal(confirmTranslation(full, translationCoverage(blocks)).status, 'incomplete');
  blocks[5].translation = row('complete', 5);
  assert.equal(confirmTranslation(full, translationCoverage(blocks)).status, 'complete');
  blocks[5].translation = { ...blocks[5].translation, status: 'failed' };
  assert.equal(confirmTranslation(full, translationCoverage(blocks)).status, 'incomplete');
  assert.equal(confirmTranslation(ready, translationCoverage([blocks[2], blocks[3], blocks[4]])).status, 'complete');
});

test('remote QR endpoint accepts only the overlay IPv4 range and excludes the Tailscale service address', () => {
  for (const host of ['100.64.0.1', '100.127.255.254']) assert.equal(isTailnet(host), true);
  for (const host of ['100.63.0.1', '100.128.0.1', '100.100.100.100', '100.64.256.1', '100.64.01.2', '192.168.1.1', 'evil.test']) assert.equal(isTailnet(host), false);
});

test('quick tunnel uses HTTP/2 and retries transient startup failures before reporting ready', async () => {
  let runs = 0;
  const seenArgs = [];
  const fakeSpawn = (_cmd, args) => {
    seenArgs.push(args);
    runs += 1;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      if (runs === 1) {
        child.stderr.end('failed to parse quick Tunnel ID: invalid UUID length: 0\n');
        child.emit('exit', 1);
      } else {
        child.stderr.write('|  https://retry-works-here.trycloudflare.com  |\n');
        child.stderr.write('Registered tunnel connection\n');
      }
    });
    return child;
  };
  const host = await new Promise((resolve, reject) => serveQuickTunnel(18430, resolve, reject, fakeSpawn));
  assert.equal(host, 'retry-works-here.trycloudflare.com');
  assert.equal(runs, 2);
  assert.ok(seenArgs[0].includes('--protocol') && seenArgs[0][seenArgs[0].indexOf('--protocol') + 1] === 'http2');
});
