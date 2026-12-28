import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBridge, loadState } from '../desktop/bridge.mjs';
import { neoRead } from '../desktop/neoread.mjs';
import { DatabaseSync } from 'node:sqlite';
import { studyExport } from '../desktop/studies.mjs';

const host = '100.92.1.2', port = 18429, id = 'a'.repeat(32), other = 'c'.repeat(32), libraryId = 'b'.repeat(32);
const prefix = '/api/companion/offline', route = '/v1/offline';
const token = 'synthetic-loopback-token';
const pdf = Buffer.from('%PDF-1.7\n synthetic payload');
const reading = Buffer.from('{"blocks":[],"annotations":[],"note":"saved"}');
const image = Buffer.from([137, 80, 78, 71, 1]);
const info = value => ({ hash: createHash('sha256').update(value).digest('hex'), bytes: value.length });
const entry = { id, pdf: info(pdf), reading: info(reading), images: [{ id: 'p1-b1', ...info(image) }] };
const asset = (kind, hash) => `/papers/${id}/${kind}/${hash}`;
const reply = (res, value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));

async function listen(t, handle) {
  const server = createServer(handle).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}
function phone(localPort, path, { bearer, body, range, method = body ? 'POST' : 'GET', binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: localPort, path, method, agent: false, headers: {
      Host: `${host}:${port}`, ...(bearer && { Authorization: `Bearer ${bearer}` }), ...(body && { 'Content-Type': 'application/json' }),
      ...(range && { Range: range }),
      ...(binary && { 'Content-Type':'application/pdf', 'X-Paper-Title':encodeURIComponent('论文') }),
    } }, resolve);
    req.on('error', reject);
    req.end(binary ? body : body && JSON.stringify(body));
  });
}
async function full(res) {
  const buffers = [];
  for await (const buffer of res) buffers.push(buffer);
  const body = Buffer.concat(buffers);
  return { status: res.statusCode, type: res.headers['content-type'], length: res.headers['content-length'], body,
    ...(res.headers['content-type']?.startsWith('application/json') && { json: JSON.parse(body) }) };
}

async function fixture(t, local, embedded = true, studies, ownerLibrary, approvePositions, approveStatus) {
  const dir = await mkdtemp(join(tmpdir(), 'neoread-offline-bridge-'));
  t.after(() => rm(dir, { recursive: true }));
  const upstream = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    local(req.url, res, req);
  });
  let now = 1_700_000_000_000, discoveryCount = 0;
  const start = () => createBridge({ host, port, fingerprint: 'f'.repeat(64), state: loadState(join(dir, 'devices.json')),
    studies, ownerLibrary, approvePositions, approveStatus,
    neo: neoRead(() => { discoveryCount++; return { port: upstream, token }; }), clock: () => now,
    ...(embedded && { embeddedHost: () => host }) });
  let bridge = start();
  const localPort = await listen(t, (req, res) => bridge.handle(req, res));
  return {
    current: () => bridge, restart: () => { bridge = start(); }, advance: ms => { now += ms; }, discoveries: () => discoveryCount,
    open: (path, options) => phone(localPort, path, options),
    hit: async (path, options) => full(await phone(localPort, path, options)),
    pair: (offline) => JSON.parse(bridge.invite(undefined, offline)).code,
  };
}

test('one-paper updates are scoped and public; status grants cannot edit other fields', async t => {
  let allowed=false, grants=0;
  const changes=[];
  const f=await fixture(t,async(path,res,req)=>{
    if (path===`${prefix}/identity` || path===`${prefix}/member/${id}`) return reply(res,{libraryId});
    if (path===`${prefix}/snapshot/${id}`) return reply(res,{libraryId,entry,document:{id,type:'pdf',library:'papers',
      metadata:{abstract:'abstract',remark:'private'},progress:{type:'pdf',page:2,private:true}}});
    if (path===`/api/documents/${id}/assistance`) return reply(res,{phase:'learning',status:'running',pagesDone:2,pagesTotal:6,error:'private'});
    if (path===`${prefix}/status`) {
      changes.push(await new Response(req).json());
      return reply(res,{ok:true});
    }
    assert.fail(path);
  },true,undefined,libraryId,async()=>true,async()=>{grants++;return allowed;});
  const pair=async offline=>(await f.hit('/v1/pair',{body:{code:f.pair(offline)}})).json.token;
  const bearer=await pair(true),legacy=await pair(false);
  for (const path of ['jobs','snapshot']) {
    const url=`${route}/${path}/${libraryId}/${id}`;
    assert.equal((await f.hit(url,{bearer:legacy})).status,403);
    assert.equal((await f.hit(url.replace(libraryId,other),{bearer})).status,409);
    const r=await f.hit(url,{bearer});
    assert.equal(r.status,200);
    assert.ok(!r.body.includes('private'));
    if (path==='jobs') assert.equal(r.json.pagesDone,2);
    else assert.equal(r.json.paper.abstract,'abstract');
  }
  const post=change=>f.hit('/v1/tablet/status',{bearer,body:{libraryId,id,...change}});
  assert.equal((await post({favorite:true})).status,403);
  allowed=true;
  assert.equal((await post({readingStatus:'other',expected:'reading'})).status,400);
  assert.equal((await post({favorite:true,title:'overwrite'})).status,200);
  f.restart();
  assert.equal((await post({readingStatus:'done',expected:'unread'})).status,200);
  assert.equal(grants,2);
  assert.deepEqual(changes,[{libraryId,id,favorite:true},{libraryId,id,readingStatus:'done',expected:'unread'}]);
});

test('tablet reference and resume require separate grants, scoped to the paired library', async t => {
  let allow=false, grants=0, resolves=0, starts=0;
  const imports=[], positions=[];
  const refs=['1706.03762','10.1000/example','https://example.org/article','https://example.org/paper.pdf','Attention Is All You Need'];
  const f=await fixture(t,async (path,res,req)=>{
    if (path===`${prefix}/identity`) return reply(res,{libraryId});
    if (path==='/api/documents/resolve') {
      const body=await new Response(req).json();
      imports.push(body); resolves++;
      return reply(res,{library:'papers',type:'pdf',id},201);
    }
    if (path===`/api/documents/${id}/assistance`) {
      starts++;return reply(res,{status:'running',phase:'translating'});
    }
    if (path===`${prefix}/positions`) {
      positions.push(await new Response(req).json());
      return reply(res,{applied:{[id]:'stamp'}});
    }
    if (path===`${prefix}/manifest`) return reply(res,{libraryId,version:1,entries:[entry]});
    if (path==='/api/preferences/library') return reply(res,{});
    if (path==='/api/documents') return reply(res,[{id,type:'pdf',library:'papers',progress:{type:'pdf',page:4,private:'secret'}}]);
    assert.fail(path);
  },true,undefined,libraryId,async ()=>{grants++;return allow;});
  const pair=async offline=>(await f.hit('/v1/pair',{body:{code:f.pair(offline)}})).json.token;
  const bearer=await pair(true), legacy=await pair(false);
  const post=(body,token=bearer)=>f.hit('/v1/tablet/'+(body.items?'positions':'reference'),{bearer:token,body});
  const reference={libraryId,ref:refs[0],folder:'AI/论文'};
  const batch={libraryId,items:[{id,page:3,expected:'',hash:entry.pdf.hash}]};
  for (const body of [reference,batch]) {
    assert.equal((await post(body,legacy)).status,403);
    assert.equal((await post({...body,libraryId:other})).status,409);
    assert.equal((await post(body)).status,403);
  }
  assert.equal(resolves+starts+positions.length,0);
  allow=true;
  const key=createHash('sha256').update(bearer).digest('hex');
  assert.throws(()=>f.current().setDirectImport(createHash('sha256').update(legacy).digest('hex'),true));
  f.current().setDirectImport(key,true);
  f.restart();
  assert.equal((await post(reference,await pair(true))).status,403);
  for (const ref of refs) {
    assert.deepEqual((await post({...reference,ref,library:'books',allowLarge:true})).json,{id,status:'running'});
    assert.deepEqual(imports.at(-1),{ref,library:'papers',folder:'AI/论文'});
  }
  assert.equal(resolves,refs.length);
  assert.equal(starts,refs.length);
  assert.equal((await post({...reference,ref:'x\nwrong'})).status,400);
  assert.equal((await post({...batch,items:[]})).status,400);
  f.current().setDirectImport(key,false);
  assert.equal((await post(reference)).status,403);
  assert.equal(resolves,refs.length);
  const queued={libraryId,items:[{...batch.items[0],opened:'local queue timestamp'}]};
  assert.deepEqual((await post(queued)).json.applied,{[id]:'stamp'});
  f.restart();
  assert.equal((await post(batch)).status,200);
  assert.equal(grants,2);
  assert.deepEqual(positions,[batch,batch]);
  const paper=(await f.hit(route+'/manifest',{bearer})).json.papers[0];
  assert.equal(paper.page,4);
  assert.equal(paper.progress,undefined);
});

test('direct tablet upload requires a device grant through the last chunk and a matching complete PDF', async t => {
  let uploads=0, starts=0;
  const hash=info(pdf).hash, paperId=hash.slice(0,32);
  const base=`/v1/tablet/${libraryId}/${hash}/`;
  const f=await fixture(t, async (path,res,req)=>{
    if (path===`${prefix}/identity`) return reply(res,{libraryId});
    if (path==='/api/documents' && req.method==='GET') return reply(res,[]);
    if (path==='/api/documents' && req.method==='POST') {
      const data=await new Response(req,{headers:req.headers}).formData();
      assert.equal(data.get('library'),'papers');
      assert.deepEqual(Buffer.from(await data.get('file').arrayBuffer()),pdf);
      uploads++; return reply(res,{id:paperId,library:'papers'},201);
    }
    if (path===`/api/documents/${paperId}/assistance`) {
      starts++; return reply(res,{status:'running',phase:'translating'});
    }
    assert.fail(path);
  },true,undefined,libraryId);
  const pair=async offline=>(await f.hit('/v1/pair',{body:{code:f.pair(offline)}})).json.token;
  const post=(bearer,offset,body)=>f.hit(`${base}${offset}/${pdf.length}`,{bearer,body,binary:true});
  assert.equal((await post(await pair(false),0,pdf)).status,403);
  const bearer=await pair(true);
  assert.equal((await post(bearer,0,pdf)).status,403);
  const key=createHash('sha256').update(bearer).digest('hex');
  f.current().setDirectImport(key,true);
  assert.equal((await f.hit(`${base.replace(libraryId,other)}0/${pdf.length}`,{bearer,body:pdf,binary:true})).status,409);
  assert.equal((await post(bearer,0,pdf.subarray(0,9))).json.received,9);
  f.current().setDirectImport(key,false);
  assert.equal((await post(bearer,9,pdf.subarray(9))).status,403);
  f.current().setDirectImport(key,true);
  assert.equal((await post(bearer,9,pdf.subarray(9))).status,409);
  assert.equal((await post(bearer,1,pdf.subarray(1))).status,409);
  assert.equal((await post(bearer,0,Buffer.from(pdf.toString().replace('payload','corrupt')))).status,400);
  assert.equal((await post(bearer,0,pdf.subarray(0,9))).json.received,9);
  assert.equal(uploads,0);
  assert.equal((await post(bearer,9,pdf.subarray(9))).json.id,paperId);
  assert.equal(uploads,1); assert.equal(starts,1);
  f.current().revoke(key);
  assert.equal((await post(bearer,0,pdf)).status,401);
  assert.equal(uploads,1);
});

test('embedded offline scope is opt-in, expires, survives restart, and uses only read-only routes', { timeout: 5000 }, async t => {
  let papers = [{ id, type: 'pdf', library: 'papers', title: 'Paper', metadata: { translatedTitle: '论文', password: 'private' }, sourcePath: '/private' },
    { id: other, type: 'pdf', library: 'books' }, { id: 'd'.repeat(32), library: 'papers', type: 'pdf', deletedAt: 'yesterday' }];
  let entries = [{ ...entry, internal: '/private' }];
  const f = await fixture(t, (path, res) => {
    if (path === `${prefix}/manifest`) return reply(res, { version: 1, libraryId, entries, private: 'not for export' });
    if (path === `${prefix}/identity`) return reply(res, { libraryId, extra: 'not for export' });
    if (path === '/api/documents') return reply(res, papers);
    if (path === '/api/preferences/library') return reply(res, { papers: { categories: ['Reading'], subcategoryItems: false, hidden: ['secret'] } });
    for (const [suffix, type, body] of [
      [asset('pdf', entry.pdf.hash), 'application/pdf', pdf], [asset('reading', entry.reading.hash), 'application/json', reading],
      [asset('images/p1-b1', entry.images[0].hash), 'image/png', image],
    ]) if (path === prefix + suffix) return res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'X-Private': token }).end(body);
    if (path === prefix + asset('pdf', 'f'.repeat(64))) return reply(res, { error: '/private/auth-secret' }, 409);
    if (path === prefix + asset('pdf', '0'.repeat(64))) return reply(res, { error: 'no longer shared' }, 404);
    if (path === prefix + asset('pdf', 'e'.repeat(64))) return res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': (2 * 1024 ** 3) + 1 }).end();
    assert.fail(`unexpected upstream path: ${path}`);
  });
  const pair = code => f.hit('/v1/pair', { body: { code } });
  assert.equal((await f.hit(`${route}/manifest`)).status, 401);
  const { json: { token: legacy } } = await pair(f.pair(false));
  const denied = await f.hit(`${route}/manifest`, { bearer: legacy });
  assert.equal(denied.status, 403);
  assert.match(denied.json.error, /重新配对/);
  assert.equal(f.discoveries(), 0);
  const expired = f.pair(true);
  f.advance(120_000);
  assert.equal((await pair(expired)).status, 401);
  const code = f.pair(true);
  const results = await Promise.all([pair(code), pair(code)]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 401]);
  const bearer = results.find(result => result.status === 201).json.token;
  f.restart();
  const options = { bearer };
  assert.equal((await f.hit(`${route}/identity`, { bearer: legacy })).status, 403);
  assert.deepEqual((await f.hit(`${route}/identity`, options)).json, { libraryId });
  assert.equal((await f.hit(`${route}/manifest/`, options)).status, 404);
  assert.equal((await f.hit(`${route}/manifest`, { ...options, method: 'POST' })).status, 404);
  assert.equal((await f.hit(`${route}${asset('images/p0-b1', entry.images[0].hash)}`, options)).status, 404);
  assert.equal((await f.hit(`${route}/manifest?admin=1`, options)).status, 403);
  const before = f.discoveries();
  const manifest = await f.hit(`${route}/manifest`, options);
  assert.equal(f.discoveries() - before, 1, 'Go server is pinned across metadata reads');
  assert.deepEqual(manifest.json, { version: 1, libraryId, entries: [entry],
    papers: [{ id, title: 'Paper', translatedTitle: '论文', folders: [], tags: [], favorite: false }], categories: ['Reading'], includeChildren: false });
  for (const [kind, type, original] of [
    ['pdf', 'application/pdf', pdf], ['reading', 'application/json', reading], ['images/p1-b1', 'image/png', image],
  ]) {
    const response = await f.open(route + asset(kind, info(original).hash), options);
    assert.equal(response.headers['x-private'], undefined);
    const downloaded = await full(response);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.type, type);
    assert.equal(downloaded.length, String(original.length));
    assert.deepEqual(downloaded.body, original);
  }
  const changed = await f.hit(route + asset('pdf', 'f'.repeat(64)), options);
  assert.equal((await f.hit(route + asset('pdf', '0'.repeat(64)), options)).status, 409);
  assert.equal(changed.status, 409);
  assert.doesNotMatch(changed.json.error, /private|secret/);
  assert.equal((await f.hit(route + asset('pdf', 'e'.repeat(64)), options)).status, 502);
  papers = [...papers, { id: other, type: 'pdf', library: 'papers' }];
  assert.equal((await f.hit(`${route}/manifest`, options)).status, 409);
  papers = [];
  assert.equal((await f.hit(`${route}/manifest`, options)).status, 409);
  entries = [];
  assert.deepEqual((await f.hit(`${route}/manifest`, options)).json.entries, []);
});

test('a non-embedded transport cannot create or inherit an offline scope', { timeout: 5000 }, async t => {
  const f = await fixture(t, () => assert.fail('non-embedded must not call NeoRead'), false);
  assert.throws(() => f.pair(true), /requires Embedded/);
  const { json: { token: bearer } } = await f.hit('/v1/pair', { body: { code: f.pair(false) } });
  // Even if a state file from an embedded bridge were copied in, reject the route.
  Object.assign(f.current().devices()[0][1], { offline: true });
  assert.equal((await f.hit(`${route}/manifest`, { bearer })).status, 404);
});

test('offline assets relay only verified single ranges and allow legacy full responses', { timeout: 5000 }, async t => {
  let mode = 'range';
  const etag = `"${entry.pdf.hash}"`, path = `${route}${asset('pdf', entry.pdf.hash)}`;
  const f = await fixture(t, (pathname, res, req) => {
    assert.equal(pathname, prefix + asset('pdf', entry.pdf.hash));
    assert.equal(req.headers['if-range'], etag);
    if (mode === 'legacy') return res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length }).end(pdf);
    if (mode === 'stale') return reply(res, { error: 'private details' }, 409);
    if (mode === 'outside') {
      assert.equal(req.headers.range, `bytes=${pdf.length}-`);
      return res.writeHead(416, { 'Content-Range': `bytes */${pdf.length}` }).end('private details');
    }
    assert.equal(req.headers.range, 'bytes=5-');
    const part = pdf.subarray(mode === 'wrong-offset' ? 6 : 5);
    res.writeHead(206, {
      'Content-Type': 'application/pdf', 'Content-Length': part.length, 'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${pdf.length - part.length}-${pdf.length - 1}/${pdf.length}`,
      ETag: mode === 'wrong-tag' ? '"other"' : etag, 'X-Private': token,
    }).end(part);
  });
  const { json: { token: bearer } } = await f.hit('/v1/pair', { body: { code: f.pair(true) } });
  const options = { bearer, range: 'bytes=5-' };
  const resume = await f.open(path, options);
  assert.equal(resume.headers.etag, etag);
  assert.equal(resume.headers['accept-ranges'], 'bytes');
  assert.equal(resume.headers['content-range'], `bytes 5-${pdf.length - 1}/${pdf.length}`);
  assert.equal(resume.headers['x-private'], undefined);
  const tail = await full(resume);
  assert.equal(tail.status, 206);
  assert.deepEqual(tail.body, pdf.subarray(5));
  assert.equal((await f.hit(path, { ...options, range: 'bytes=0-1,5-' })).status, 400);
  for (mode of ['wrong-offset', 'wrong-tag']) assert.equal((await f.hit(path, options)).status, 502);
  mode = 'outside';
  const outside = await f.open(path, { ...options, range: `bytes=${pdf.length}-` });
  assert.equal(outside.headers['content-range'], `bytes */${pdf.length}`);
  assert.equal((await full(outside)).status, 416);
  mode = 'stale';
  const stale = await f.hit(path, options);
  assert.equal(stale.status, 409);
  assert.doesNotMatch(stale.json.error, /private/);
  mode = 'legacy';
  const legacy = await f.hit(path, options);
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body, pdf);
});

test('removing a device aborts its simultaneous partial PDFs at the phone and at Go', { timeout: 5000 }, async t => {
  const upstreamClosed = Promise.withResolvers();
  const length = 1024, offset = 5;
  let remaining = 2;
  const f = await fixture(t, (_path, res) => {
    res.once('close', () => { if (!--remaining) upstreamClosed.resolve(); });
    res.writeHead(206, { 'Content-Type': 'application/pdf', 'Content-Length': length - offset,
      'Content-Range': `bytes ${offset}-${length - 1}/${length}`, ETag: `"${entry.pdf.hash}"` });
    res.write(pdf.subarray(offset)); // Wait for revoke instead of finishing either file.
  });
  const { json: { token: bearer } } = await f.hit('/v1/pair', { body: { code: f.pair(true) } });
  const open = () => f.open(route + asset('pdf', entry.pdf.hash), { bearer, range: `bytes=${offset}-` });
  const responses = await Promise.all([open(), open()]);
  const incomplete = await Promise.all(responses.map(async res => {
    const [first] = await once(res, 'data');
    assert.deepEqual(first, pdf.subarray(offset, offset + first.length));
    return { check: assert.rejects(full(res)) };
  }));
  f.current().revoke(f.current().devices()[0][0]);
  await Promise.all([...incomplete.map(({ check }) => check), upstreamClosed.promise]);
  assert.equal((await f.hit(`${route}/manifest`, { bearer })).status, 401);
});

test('only offline-granted devices can fetch the advertised checksum of a published study', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'study-snapshot-'));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'notes.sqlite'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('CREATE TABLE study_notes(kind,date,id,position,data); CREATE TABLE media(ref,mime,data);');
  const ref = '/paper-media/example.png';
  const note = {title:'Study', sections:[['Section','Example']], internal:'not shared', media:[{src:ref}]};
  db.prepare('INSERT INTO study_notes VALUES(?,?,?,?,?)').run('math','2026-12-10','one',0,JSON.stringify(note));
  db.prepare('INSERT INTO media VALUES(?,?,?)').run(ref, 'image/png', image);
  const f = await fixture(t, (path,res) => reply(res, path === `${prefix}/manifest` ? {version:1,libraryId,entries:[]} : path === '/api/documents' ? [] : {}), true, studyExport(path));
  const auth = async offline => ({bearer:(await f.hit('/v1/pair',{body:{code:f.pair(offline)}})).json.token});
  const allowed = await auth(true), online = await auth(false);
  const manifest = (await f.hit(`${route}/manifest`, allowed)).json;
  const [row] = manifest.studies;
  const url = `${route}/study/${row.hash}`;
  assert.equal((await f.hit(url,online)).status,403);
  assert.equal((await f.hit(url)).status,401);
  const received = await f.hit(url,allowed);
  assert.deepEqual(info(received.body),{hash:row.hash,bytes:row.bytes});
  assert.equal(received.json.internal,undefined);
  assert.equal(received.json.media[0].image,`data:image/png;base64,${image.toString('base64')}`);
  db.exec('DELETE FROM study_notes');
  assert.equal((await f.hit(url,allowed)).status,409);
  assert.deepEqual((await f.hit(`${route}/manifest`, allowed)).json.studies,[]);
});
