import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryIndex } from '../reader/library-model.mjs';
import { navigationItems } from '../reader/navigation.mjs';
import { createTransport } from '../reader/transport.mjs';
import { lineRects } from '../harmony/reader/lines.mjs';

test('a justified sentence fills word gaps and leading but not the next column or line tail', () => {
  const word = (left, right, top) => ({ left, right, top, bottom:top+20 });
  const sentence = lineRects([word(10,80,0), word(103,190,0), word(0,108,24)],1.35);
  const lines = lineRects([...sentence,word(132,210,24)]);
  assert.deepEqual(lines.map(r=>[r.left,r.right,r.top,r.bottom]),[[10,190,0,22],[0,108,22,44],[132,210,24,44]]);
});

test('one library snapshot serves normalized multi-field search without modifying desktop metadata or order', () => {
  const papers = [
    { id: 'a', title: 'Grid', author: 'Ada', translatedTitle: '网格', tags: ['Optics'], folders: ['Lab/A', 'LAB/B', 'lab'], createdAt: '2026-01-04' },
    { id: 'b', title: 'Optics', author: 'Ada', folders: ['Lab/B'], lastOpenedAt: '2026-03-04', readingStatus: 'reading' },
    { id: 'c', title: 'Grid', author: 'Ada', folders: [] },
  ];
  const original = structuredClone(papers), index = createLibraryIndex({ papers, categories: ['Lab/B', 'Empty'] });
  assert.deepEqual(index.search('all').map(p => p.id), ['b', 'a', 'c']);
  assert.deepEqual(index.search('folder:Lab', 'ＡＤＡ  oPtIcS').map(p => p.id), ['b', 'a']);
  assert.deepEqual(index.search('all', '网格 OPTICS').map(p => p.id), ['a']);
  assert.equal(index.count('folder:Lab'), 2); // Three assigned paths on one paper count only once.
  assert.equal(index.folder('folder:empty').title, 'Empty'); assert.equal(index.count('folder:empty'), 0);
  assert.deepEqual(papers, original);
});

test('unavailable status is distinct from a genuine empty filter and never carried over to a new library', () => {
  const before = createLibraryIndex({ papers: [{ id: 'one' }] });
  const after = createLibraryIndex({ papers: [{ id: 'two', readingStatus: 'done' }] });
  assert.equal(before.count('unread'), 0); assert.equal(before.missingStatus('unread'), true);
  assert.equal(before.missingStatus('starred'), false); assert.equal(after.missingStatus('reading'), false);
  assert.equal(createLibraryIndex({ papers: [] }).missingStatus('reading'), false);
  assert.deepEqual(after.search('all').map(p => p.id), ['two']);
});

test('outline follows current reflow order, sparse original pages and available heading translations', () => {
  const blocks = [
    { id: 'p1-b1', label: 'doc_title', page: 1, text: 'Paper title' },
    { id: 'p1-b2', label: 'paragraph_title', page: 1, text: '# 1. Setup' },
    { id: 'p3-b1', label: 'text', page: 3, text: '# Not a section' },
    { id: 'p3-b2', label: 'paragraph_title', page: 3, text: '## Results', translation: { status: 'complete', sentences: [{ target: '## 结果' }] } },
    { id: 'p3-b3', label: 'paragraph_title', page: 3, text: '  ' },
  ];
  const both = navigationItems(blocks);
  assert.deepEqual([...both.pages], [[1, { page: 1, id: 'p1-b1' }], [3, { page: 3, id: 'p3-b1' }]]);
  assert.deepEqual(both.sections.map(s => [s.title, s.index, s.id]), [['1. Setup', 1, 'p1-b2'], ['结果', 3, 'p3-b2']]);
  assert.equal(navigationItems(blocks, 'source').sections[1].title, 'Results');
  assert.equal(navigationItems(blocks.slice(0, 1)).sections.length, 0);
  assert.equal(navigationItems([]).pages.size, 0);
});

function fakeBridge() {
  const calls = [];
  const port = { postMessage: msg => calls.push(JSON.parse(msg)) };
  const deliver = msg => port.onmessage({ data: JSON.stringify(msg) });
  return { transport: createTransport(port), calls, deliver };
}

test('native operations correlate out-of-order responses and keep HTTP error status', async () => {
  const { transport, calls, deliver } = fakeBridge();
  const first = transport.native('state'), second = transport.post('/v1/papers/example/processing', {});
  assert.deepEqual(calls.map(c => c.op), ['state', 'post']);
  deliver({ id: calls[1].id, status: 409, body: { error: '已有任务' } });
  deliver({ id: calls[0].id, status: 200, body: { paired: true } });
  await assert.rejects(second, { status: 409, message: '已有任务' }); assert.deepEqual(await first, { paired: true });
});

test('split UTF-8 processing events survive transport; leaving the reader detaches just that stream', async () => {
  const { transport, calls, deliver } = fakeBridge();
  const controller = new AbortController(), changes = [];
  const stream = transport.events('/v1/papers/example/processing/events', controller.signal, (k, v) => changes.push([k, v]));
  const bytes = Buffer.from('event: processing\ndata: {"stage":"翻译"}\n\n');
  const cut = bytes.indexOf(Buffer.from('翻')) + 1;
  for (const part of [bytes.subarray(0, cut), bytes.subarray(cut)]) deliver({ id: calls[0].id, chunk: part.toString('base64') });
  assert.deepEqual(changes, [['processing', { stage: '翻译' }]]);
  controller.abort(new Error('离开阅读页'));
  await assert.rejects(stream, /离开阅读页/);
  assert.deepEqual(calls, [{ id: 1, op: 'events', path: '/v1/papers/example/processing/events' }, { id: 2, op: 'stopEvents', stream: 1 }]);
  deliver({ id: 1, chunk: bytes.toString('base64') }); deliver({ id: 2, status: 200, body: {} });
  assert.equal(changes.length, 1);
});

test('read-only transport passes abort signal and never requests a cached paper', async () => {
  const { signal } = new AbortController();
  const transport = createTransport(null, async (path, opts) => {
    assert.equal(path, '/v1/library'); assert.deepEqual(opts, { cache: 'no-store', signal });
    return Response.json({ error: '电脑未连接' }, { status: 503 });
  });
  await assert.rejects(transport.get('/v1/library', signal), { status: 503, message: '电脑未连接' });
  await assert.rejects(transport.native('scan'), /安卓应用/);
});
