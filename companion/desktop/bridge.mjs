import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { bytes, Failure, documentId, blockId, paperSummary, readPaperResults, limit } from './neoread.mjs';
import { paperProcessing } from './processing.mjs';
import { tabletImports } from './tablet-import.mjs';
import { isQuickHost } from './quick-tunnel.mjs';
import { isTailnet, tailnetPort } from './tailnet.mjs';

const hex = (n) => randomBytes(n).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');
const agent = /^[a-z][a-z0-9-]{0,31}$/;
const digest = /^[a-f0-9]{64}$/;
const offlineRoot = '/api/companion/offline';
const offlineManifestLimit = 32 * 1024 * 1024;
const offlineAssets = {
  pdf: ['application/pdf', 2 * 1024 ** 3],
  reading: ['application/json', 128 * 1024 * 1024],
  images: ['image/png', 16 * 1024 * 1024],
};
const offlineAssetRoute = /^\/v1\/offline\/papers\/[a-f0-9]{32}\/(?:(pdf|reading)|(images)\/p[1-9]\d{0,6}-b[1-9]\d{0,6})\/[a-f0-9]{64}$/;
const tabletRead = /^\/v1\/offline\/(jobs|snapshot)\/([a-f0-9]{32})\/([a-f0-9]{32})(?:\/([a-f0-9]{64}))?$/;
const offlineChanged = () => new Failure(409, '电脑书库在同步期间有变动，请重新获取书库后再同步');
const invalidOffline = () => new Failure(502, '电脑端返回的离线数据无效，请检查 NeoRead 版本');

function assetInfo(asset, kind) {
  if (typeof asset?.hash !== 'string' || !digest.test(asset.hash) ||
      !Number.isSafeInteger(asset.bytes) || asset.bytes < 1 || asset.bytes > offlineAssets[kind][1]) throw invalidOffline();
  return { hash: asset.hash, bytes: asset.bytes };
}
function publicEntry(entry) {
  if (typeof entry?.id !== 'string' || !documentId.test(entry.id) || !Array.isArray(entry.images)) throw invalidOffline();
  const seen = new Set();
  const images = entry.images.map(image => {
    if (typeof image?.id !== 'string' || !blockId.test(image.id) || seen.has(image.id)) throw invalidOffline();
    seen.add(image.id);
    return { id:image.id, ...assetInfo(image, 'images') };
  });
  return { id:entry.id, pdf:assetInfo(entry.pdf, 'pdf'), reading:assetInfo(entry.reading, 'reading'), images };
}

async function offlineManifest(neo, signal) {
  // Do not re-discover a different library between metadata and the Go snapshot.
  const local = await neo.scoped();
  const manifest = await local.json(`${offlineRoot}/manifest`, signal, undefined, offlineManifestLimit);
  if (manifest?.version !== 1 || typeof manifest.libraryId !== 'string' || !documentId.test(manifest.libraryId) ||
      !Array.isArray(manifest.entries)) throw invalidOffline();
  const preferences = await local.json('/api/preferences/library', signal);
  // Sample membership last, so a change during prefs or asset preparation is
  // detected before sharing a manifest instead of silently dropping a paper.
  const papers = await local.papers(signal, offlineManifestLimit);
  const membership = new Set(papers.map(paper => paper.id));
  const entries = manifest.entries.map(entry => {
    const checked = publicEntry(entry);
    if (!membership.delete(checked.id)) throw offlineChanged();
    return checked;
  });
  if (membership.size || papers.length !== entries.length) throw offlineChanged();
  const prefs = preferences?.papers;
  return { version: 1, libraryId: manifest.libraryId, entries, papers,
    categories: Array.isArray(prefs?.categories) ? prefs.categories.filter(category => typeof category === 'string') : [],
    includeChildren: prefs?.subcategoryItems !== false };
}
function offlineRange(value, maximum) {
  if (value === undefined) return;
  const match = /^bytes=(\d{0,10})-(\d{0,10})$/.exec(value);
  const first = match?.[1] ? Number(match[1]) : null, last = match?.[2] ? Number(match[2]) : null;
  if (!match || (first === null && !last) || (first !== null && last !== null && first > last)) {
    throw new Failure(400, '离线下载只接受一个有效的字节范围。');
  }
  return {
    value,
    bounds(size) {
      if (first !== null && first >= size) return null;
      return first === null ? [Math.max(0, size - last), size - 1] : [first, Math.min(last ?? size - 1, size - 1)];
    },
    size(value) {
      const size = Number(value);
      if (!Number.isSafeInteger(size) || size < 1 || size > maximum) throw invalidOffline();
      return size;
    },
  };
}

async function offlineAsset(neo, route, kind, requested, res, signal) {
  const [mime, maximum] = offlineAssets[kind];
  const range = offlineRange(requested, maximum);
  const etag = `"${route.slice(-64)}"`;
  const up = await neo.request(`/api/companion${route.slice(3)}`, signal, undefined, range && { value: range.value, etag });
  try {
    if (signal.aborted) return;
    const { 'content-range': contentRange, 'content-type': type, 'content-encoding': encoding,
      'accept-ranges': acceptRanges, etag: upstreamTag } = up.headers;
    if (up.statusCode === 416 && range) {
      const size = range.size(/^bytes \*\/(\d{1,10})$/.exec(contentRange)?.[1]);
      if (range.bounds(size)) throw invalidOffline();
      res.setHeader('Content-Range', `bytes */${size}`);
      send(res, 416, { error: '下载断点超出当前文件范围，请重新同步。' });
      return;
    }
    const length = Number(up.headers['content-length']);
    if (type?.split(';')[0] !== mime || !Number.isSafeInteger(length) || length < 1 || length > maximum ||
        encoding || (upstreamTag !== undefined && upstreamTag !== etag)) throw invalidOffline();
    const headers = { 'Content-Type': mime, 'Content-Length': length, ...(upstreamTag && { ETag: etag }),
      ...(acceptRanges === 'bytes' && { 'Accept-Ranges': 'bytes' }) };
    if (up.statusCode === 206 && range) {
      const size = range.size(/^bytes \d{1,10}-\d{1,10}\/(\d{1,10})$/.exec(contentRange)?.[1]);
      const bounds = range.bounds(size);
      if (!bounds || upstreamTag !== etag) throw invalidOffline();
      const [start, end] = bounds;
      if (contentRange !== `bytes ${start}-${end}/${size}` || length !== end - start + 1) throw invalidOffline();
      headers['Content-Range'] = contentRange;
    } else if (up.statusCode !== 200 || contentRange !== undefined) {
      throw invalidOffline();
    }
    res.writeHead(up.statusCode, headers);
    await pipeline(up, res, { signal });
  } finally {
    if (!up.readableEnded) up.destroy();
  }
}
export const isLAN = host => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host || '') &&
  /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(host || '') && host.split('.').every(n => +n < 256);
export function loadState(path) {
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; data = { devices: {} }; }
  if (!data?.devices || typeof data.devices !== 'object' || Array.isArray(data.devices)) throw new Error('Invalid bridge state');
  return { data, save() {
    const tmp = `${path}.${hex(8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } };
}
function send(res, status, value, maximum = limit) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > maximum) throw new Failure(413, '数据超过可传输大小');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}
async function payload(req, maximum = 24_000) {
  if (req.headers['content-type'] !== 'application/json') throw new Failure(415, '请求格式不正确');
  if (Number(req.headers['content-length']) > maximum) throw new Failure(413, '请求内容过大');
  let value;
  try { value = JSON.parse(await bytes(req, maximum)); }
  catch (e) { if (e instanceof Failure) throw e; throw new Failure(400, '无法读取请求'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Failure(400, '无法读取请求');
  return value;
}
function cleanRun(run) {
  return run && documentId.test(run.id) ? { id: run.id, status: run.status, userMessageId: run.userMessageId } : null;
}
async function relayEvents(upstream, res, signal) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  // Keep only the published answer events. Never proxy arbitrary provider diagnostics or tool arguments.
  const lines = createInterface({ input: Readable.from(eventBytes(upstream)), crlfDelay: Infinity });
  const keep = new Set(['status', 'delta', 'draft', 'done', 'error']);
  let name, data, terminal = false;
  async function write(frame) { if (!res.write(frame)) await once(res, 'drain', { signal }); }
  try {
    for await (const line of lines) {
      if (line.startsWith(':')) { await write(': keepalive\n\n'); continue; }
      if (line.startsWith('event: ')) { name = line.slice(7); data = undefined; }
      else if (line.startsWith('data: ') && keep.has(name)) data = JSON.parse(line.slice(6));
      else if (!line && name) {
        if (data && keep.has(name)) {
          const value = name === 'error' ? { error: '电脑端 Agent 未能完成回答；详情请在 NeoRead 查看' }
            : name === 'done' ? (data.ok === true ? { ok: true } : null)
            : name === 'status' ? {} : { text: typeof data.text === 'string' ? data.text : '', reset: data.reset === true };
          if (value) await write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
          if ((name === 'done' && value) || name === 'error') { terminal = true; break; }
        }
        name = data = undefined;
      }
    }
    if (!terminal && !signal.aborted) await write('event: disconnected\ndata: {}\n\n');
    res.end();
  } finally { lines.close(); upstream.destroy(); }
}
async function* eventBytes(stream) {
  let lineLength = 0;
  for await (const chunk of stream) {
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 10) lineLength = 0;
      else if (++lineLength > 2 * 1024 * 1024) throw new Failure(502, 'Agent 事件数据过大');
    }
    yield chunk;
  }
}

export function createBridge({ host, port, fingerprint, state, neo, updates, studies, ownerLibrary, approvePositions, approveStatus, clock = Date.now, embeddedHost, onDevicesChanged = () => {} }) {
  let pending;
  const processing = paperProcessing(neo);
  const imports = embeddedHost && typeof ownerLibrary === 'string' && documentId.test(ownerLibrary) && tabletImports(neo, processing, ownerLibrary);
  const transfers = new Map();
  function canImport(key) {
    const device = state.data.devices[key];
    return !!imports && device?.offline === true && device.importLibrary === ownerLibrary;
  }
  function cancelImports(key) {
    transfers.get(key)?.abort();
    transfers.delete(key);
    if (imports) void imports.discard(key);
  }
  // Only the owning desktop's private control pipe can change this grant.
  // Names and other pairing metadata supplied by the client confer no trust.
  function setDirectImport(key, enabled) {
    const device = state.data.devices[key];
    if (!imports || !Object.hasOwn(state.data.devices, key) || device.offline !== true || typeof enabled !== 'boolean') {
      throw new Error('此设备未获得离线书库权限');
    }
    const previous = device.importLibrary;
    if (enabled) device.importLibrary = ownerLibrary;
    else delete device.importLibrary;
    try { state.save(); } catch (error) { device.importLibrary = previous; throw error; }
    if (!enabled) cancelImports(key);
    onDevicesChanged();
  }
  function importSignal(key, signal) {
    if (!canImport(key)) throw new Failure(403, '此设备未开启直接导入');
    if (!transfers.has(key)) transfers.set(key, new AbortController());
    return AbortSignal.any([signal, transfers.get(key).signal]);
  }
  const active = new Map(), sending = new Set();
  const pairAvailable = () => !!pending && pending.expires > clock();
  function invite(publicHost, offline = false) {
    if (publicHost !== undefined && !isQuickHost(publicHost)) throw new Error('Invalid Quick Tunnel hostname');
    const privateHost = embeddedHost?.();
    if (embeddedHost && (!isTailnet(privateHost) || publicHost)) throw new Error('Embedded Tailnet unavailable');
    if (offline && !embeddedHost) throw new Error('Offline pairing requires Embedded Tailnet');
    pending = { code: hex(24), expires: clock() + 120_000, offline };
    return JSON.stringify({ n: 'neoread-companion', v: embeddedHost ? 3 : publicHost ? 2 : 1, host: privateHost || publicHost || host,
      port: embeddedHost ? tailnetPort : publicHost ? 443 : port, pin: fingerprint, code: pending.code });
  }
  function revoke(key) {
    if (!Object.hasOwn(state.data.devices, key)) return;
    const old = state.data.devices[key];
    delete state.data.devices[key];
    try { state.save(); } catch (e) { state.data.devices[key] = old; throw e; }
    active.get(key)?.forEach(cancel => cancel());
    cancelImports(key);
    onDevicesChanged();
  }
  const allowedHost = `${host}:${port}`;
  function handleLocal(req, res, authority) {
    const read = req.method === 'GET' && (req.url === '/v1/connection' || req.url === '/v1/offline/manifest' ||
      offlineAssetRoute.test(req.url) || tabletRead.test(req.url) || /^\/v1\/papers\/[a-f0-9]{32}\/cover$/.test(req.url));
    const upload = imports && req.method === 'POST' && req.url.startsWith('/v1/tablet/');
    if (!embeddedHost || !authority || (!read && !upload)) return send(res, 403, { error: '不接受该连接' });
    return handle(req, res, authority);
  }
  async function handle(req, res, localAuthority) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const privateHost = embeddedHost?.();
    const expectedHost = localAuthority || (embeddedHost ? (isTailnet(privateHost) && `${privateHost}:${tailnetPort}`) : allowedHost);
    if (!expectedHost || req.headers.host !== expectedHost || req.headers.origin || req.url.includes('?') || req.url.length > 200) {
      return send(res, 403, { error: '不接受该连接' });
    }
    const signaler = new AbortController();
    const signal = signaler.signal;
    const close = () => signaler.abort();
    let key;
    res.once('close', () => { if (!res.writableFinished) close(); });
    try {
      if (req.method === 'POST' && req.url === '/v1/pair') {
        const { code, name } = await payload(req, 1024);
        if (!pairAvailable() || typeof code !== 'string' || !/^[0-9a-f]{48}$/.test(code) ||
          !timingSafeEqual(Buffer.from(code), Buffer.from(pending.code))) throw new Failure(401, '配对码已过期或已使用，请在电脑端重新生成');
        if (Object.keys(state.data.devices).length >= 16) throw new Failure(409, '配对设备已满，请先在电脑端移除旧设备');
        const offline = pending.offline;
        pending = undefined;
        const token = hex(32);
        const entry = hash(token);
        state.data.devices[entry] = { name: (typeof name === 'string' ? name : 'Android').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) || 'Android',
          pairedAt: new Date(clock()).toISOString(), sessions: {}, ...(offline && { offline: true }) };
        try { state.save(); } catch (e) { delete state.data.devices[entry]; throw e; }
        onDevicesChanged();
        return send(res, 201, { token });
      }
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
      key = token && hash(token);
      if (!key || !Object.hasOwn(state.data.devices, key)) throw new Failure(401, '此手机未配对或已被电脑移除');
      if (localAuthority && !state.data.devices[key].offline) throw new Failure(403, '请使用离线配对码');
      if (!active.has(key)) active.set(key, new Set());
      const requests = active.get(key);
      if (requests.size >= 32) { key = undefined; throw new Failure(429, '连接较多，请稍后再试'); }
      const abort = () => { close(); res.destroy(); };
      requests.add(abort);
      res.once('close', () => { requests.delete(abort); if (!requests.size) active.delete(key); });
      let status = 200, result;
      if (req.method === 'GET' && req.url === '/v1/connection') {
        result = { ok: true };
      } else if (updates && req.method === 'GET' && /^\/v1\/update\/(?:latest|check)$/.test(req.url)) {
        const { envelope, state } = await updates.latest(req.url.endsWith('/check'));
        result = { envelope, state };
      } else if (updates && req.method === 'GET' && /^\/v1\/update\/android\/[1-9]\d{0,7}$/.test(req.url)) {
        const build = Number(req.url.split('/').pop());
        // Mac verifies the complete GitHub download before serving any bytes to the phone.
        res.setTimeout(16 * 60_000);
        let download;
        try { download = await updates.acquire('android', build); }
        catch (e) { throw new Failure(e.message === 'changed' ? 409 : 503, e.message === 'changed'
          ? '发布版本已变化，请重新检查更新' : 'Mac 暂时无法取得通过校验的安装包，请稍后重试'); }
        if (signal.aborted) return;
        res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': download.expected.size });
        return await pipeline(createReadStream(download.path), res, { signal });
      } else if (imports && req.method === 'POST' && req.url.startsWith('/v1/tablet/')) {
        if (state.data.devices[key].offline !== true) throw new Failure(403, '请使用离线配对码');
        res.setTimeout(120000);
        if (['/v1/tablet/reference','/v1/tablet/positions','/v1/tablet/status'].includes(req.url)) {
          const device = state.data.devices[key];
          const job = `tablet:${key}`;
          if (sending.has(job)) throw new Failure(429, '正在处理平板请求');
          sending.add(job);
          try {
            const reference = req.url.endsWith('/reference');
            const body = await payload(req, reference ? 8192 : 48 * 1024);
            const { libraryId, items } = body;
            const local = await neo.scoped();
            if (typeof libraryId !== 'string' || !documentId.test(libraryId) ||
                (await local.json(`${offlineRoot}/identity`, signal)).libraryId !== libraryId) throw offlineChanged();
            if (reference) {
              if (libraryId !== ownerLibrary) throw offlineChanged();
              result = await imports.reference(local, body, importSignal(key, signal));
            } else if (req.url.endsWith('/status')) {
              const { id, favorite, readingStatus, expected } = body;
              const statuses = ['unread','reading','done'];
              const star = typeof favorite === 'boolean' && readingStatus === undefined && expected === undefined;
              const mark = favorite === undefined && statuses.includes(readingStatus) && statuses.includes(expected);
              if (!approveStatus || typeof id !== 'string' || !documentId.test(id) || (!star && !mark)) {
                throw new Failure(400, '论文状态无效');
              }
              if (device.statusLibrary !== libraryId) {
                if (!await approveStatus(device.name, signal)) throw new Failure(403, '未授权同步论文状态');
                signal.throwIfAborted();
                device.statusLibrary = libraryId;
                try { state.save(); } catch (error) { delete device.statusLibrary; throw error; }
              }
              result = await local.json(`${offlineRoot}/status`, signal,
                star ? {libraryId,id,favorite} : {libraryId,id,readingStatus,expected});
            } else {
              if (!approvePositions || !Array.isArray(items) || !items.length || items.length > 128 ||
                  items.some(p => typeof p?.id !== 'string' || !documentId.test(p.id) || typeof p.hash !== 'string' ||
                    !digest.test(p.hash) || !Number.isSafeInteger(p.page) || p.page < 1 ||
                    typeof p.expected !== 'string' || p.expected.length > 64)) throw new Failure(400, '阅读位置无效');
              if (device.positions !== libraryId) {
                if (!await approvePositions(device.name, signal)) throw new Failure(403, '未授权同步阅读进度');
                signal.throwIfAborted();
                device.positions = libraryId;
                try { state.save(); } catch (error) { delete device.positions; throw error; }
              }
              // Keep local queue metadata out of the strict desktop API.
              result = await local.json(`${offlineRoot}/positions`, signal, {
                libraryId, items:items.map(({ id, hash, page, expected }) => ({ id, hash, page, expected })),
              });
            }
          } finally { sending.delete(job); }
        } else result = await imports.receive(req, key, importSignal(key, signal));
      } else if (req.url.startsWith('/v1/offline/')) {
        const asset = offlineAssetRoute.exec(req.url);
        const tablet = tabletRead.exec(req.url);
        const manifest = req.url === '/v1/offline/manifest';
        const identity = req.url === '/v1/offline/identity';
        const study = studies && /^\/v1\/offline\/study\/([a-f0-9]{64})$/.exec(req.url);
        if (req.method !== 'GET' || !embeddedHost || (!manifest && !identity && !asset && !study && !tablet)) throw new Failure(404, '不支持此操作');
        if (state.data.devices[key].offline !== true) throw new Failure(403, '此设备尚未获得离线书库权限，请在电脑上生成离线配对码后重新配对');
        res.setTimeout(15 * 60_000);
        if (tablet) {
          const [,kind,library,id,cursor] = tablet;
          const local = await neo.scoped();
          if (kind === 'jobs') {
            const member = async () => {
              if ((await local.json(`${offlineRoot}/member/${id}`, signal)).libraryId !== library) throw offlineChanged();
            };
            await member();
            const job = await processing.nextJob(id, cursor, signal);
            await member();
            if (!signal.aborted) send(res, 200, job);
          } else {
            if (cursor) throw new Failure(400, '无效的单篇请求');
            const { libraryId, document:d, entry } = await local.json(`${offlineRoot}/snapshot/${id}`, signal);
            if (libraryId !== library || d?.id !== id || entry?.id !== id || d.library !== 'papers' || d.type !== 'pdf' || d.deletedAt) throw offlineChanged();
            const paper = { ...paperSummary(d), abstract:d.metadata?.abstract };
            if (!signal.aborted) send(res, 200, { libraryId, paper, entry:publicEntry(entry) });
          }
          return;
        }
        try {
          if (manifest) {
            const value = await offlineManifest(neo, signal);
            if (!localAuthority && studies && req.headers['x-neoread-content'] !== 'papers') value.studies = studies.manifest();
            if (!signal.aborted) send(res, 200, value, offlineManifestLimit);
          } else if (study) {
            const body = studies.fetch(study[1]);
            // A full 200 also restarts a partial download safely on older Android clients.
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
            res.end(body);
          } else if (identity) {
            const { libraryId } = await neo.json(`${offlineRoot}/identity`, signal);
            if (typeof libraryId !== 'string' || !documentId.test(libraryId)) throw invalidOffline();
            if (!signal.aborted) send(res, 200, { libraryId });
          } else {
            await offlineAsset(neo, req.url, asset[1] || asset[2], req.headers.range, res, signal);
          }
          return;
        } catch (e) {
          if (e instanceof Failure) {
            if (e.status === 409 || (e.status === 404 && asset)) throw offlineChanged();
            if (e.status === 404) throw new Failure(404, '当前 NeoRead 版本尚不支持离线书库');
            if (e.status === 413) throw new Failure(413, '离线数据超过可传输大小');
            if (e.status === 503) throw new Failure(503, '暂时无法读取电脑书库，请确认 NeoRead 正在运行后重试');
          }
          throw e;
        }
      } else if (req.method === 'GET' && req.url === '/v1/library') {
        const [papers, prefs] = await Promise.all([neo.papers(), neo.json('/api/preferences/library', signal)]);
        const { papers: p = {} } = prefs || {};
        result = { papers, categories: Array.isArray(p.categories) ? p.categories : [], includeChildren: p.subcategoryItems !== false };
      } else {
        const match = /^\/v1\/papers\/([a-f0-9]{32})(?:\/(edition|images|assistant|processing|cover)(?:\/([a-z0-9-]+)(?:\/(events|cancel))?)?)?$/.exec(req.url);
        if (!match) throw new Failure(404, '不支持此操作');
        const [, id, action, item, operation] = match;
        const peer = action === 'edition' ? await neo.scoped() : neo;
        const paper = (await peer.papers()).find(d => d.id === id);
        if (!paper || signal.aborted) throw new Failure(404, '论文不在当前书库中');
        const base = `/api/documents/${id}`;
        if (action === 'cover' && !item && req.method === 'GET' && embeddedHost && state.data.devices[key].offline) {
          const source = await peer.request(token => `/pub/${token}/${id}/neoread-cover`, signal);
          const cover = await bytes(source, 2 * 1024 ** 2);
          if (cover[0] !== 255 || cover[1] !== 216) throw new Failure(404, '无封面');
          res.writeHead(200, { 'Content-Type':'image/jpeg', 'Content-Length':cover.length });
          return res.end(cover);
        } else if ((!action || action === 'edition') && !item && req.method === 'GET') {
          const { blocks } = await readPaperResults(peer, base, signal);
          result = { paper, blocks };
          if (action === 'edition') {
            const original = await peer.json(`${base}/original-integrity`, signal).catch(error => {
              signal.throwIfAborted();
              if (!(error instanceof Failure)) throw error;
              return null;
            });
            if (typeof original?.changed === 'boolean') result.originalChanged = original.changed;
          }
        } else if (action === 'processing' && !operation) {
          if (!item && req.method === 'POST') {
            const body = await payload(req, 256);
            if (Object.keys(body).some(k => k !== 'retry') || ('retry' in body && typeof body.retry !== 'boolean')) throw new Failure(400, '无效的处理请求');
            signal.throwIfAborted();
            result = await processing.begin(id, body.retry === true);
          } else if (item === 'events' && req.method === 'GET') {
            return await processing.events(id, res, signal);
          } else throw new Failure(404, '不支持此处理操作');
        } else if (action === 'images' && blockId.test(item || '') && !operation && req.method === 'GET') {
          const up = await neo.request(token => `/pub/${token}/${id}/assets/${item}.png`, signal);
          if (up.headers['content-type']?.split(';')[0] !== 'image/png') { up.destroy(); throw new Failure(502, '图片格式无效'); }
          const image = await bytes(up, 12 * 1024 * 1024);
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': image.length });
          return res.end(image);
        } else if (action === 'assistant') {
          const sessions = `${base}/chat-sessions`;
          const deviceSessions = state.data.devices[key]?.sessions;
          if (!deviceSessions || signal.aborted) return;
          let session = deviceSessions[id];
          if (!item && req.method === 'GET') {
            result = { messages: [], run: null };
            if (documentId.test(session || '')) {
              const list = await neo.json(sessions, signal);
              const current = list.find(s => s.id === session);
              if (current) {
                const messages = await neo.json(`${sessions}/${session}/messages`, signal);
                result = { messages: messages.map(m => ({ id: m.id, role: m.role, content: m.content })), run: cleanRun(current.latestRun) };
              }
            }
          } else if (!item && req.method === 'POST') {
            const { prompt, userMessageId, location } = await payload(req);
            if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 16_000 || typeof userMessageId !== 'string' || !documentId.test(userMessageId)) throw new Failure(400, '请输入有效的问题');
            const readingLocation = location && Number.isSafeInteger(location.page) && typeof location.blockId === 'string' && blockId.test(location.blockId) && Number(location.blockId.split('-')[0].slice(1)) === location.page ?
              { type: 'pdf', page: location.page, reflowBlockId: location.blockId, reflowPosition: { page: location.page, blockId: location.blockId } } : undefined;
            const submission = `${key}:${id}`;
            if (sending.has(submission)) throw new Failure(409, '问题正在提交，请稍候');
            sending.add(submission);
            try {
              const { primary } = await neo.json('/api/ai/config', signal);
              if (typeof primary !== 'string' || !agent.test(primary)) throw new Failure(409, '请先在电脑的 NeoRead 中选择并配置 Agent');
              if (!session || !(await neo.json(sessions, signal)).some(s => s.id === session)) {
                const created = await neo.json(sessions, signal, { title: '手机阅读', provider: primary });
                if (!documentId.test(created.id)) throw new Failure(502, 'NeoRead 返回的会话无效');
                session = created.id;
                if (signal.aborted) return;
                deviceSessions[id] = session;
                try { state.save(); } catch (e) { delete deviceSessions[id]; throw e; }
              }
              const run = await neo.json(`${sessions}/${session}/chat`, signal, { prompt, userMessageId, provider: primary, webSearch: false, context: '', readingLocation });
              result = cleanRun(run);
              if (!result) throw new Failure(502, '无法确认问题已提交；请同步会话，不要重复发送');
              status = 202;
            } finally { sending.delete(submission); }
          } else if (documentId.test(session || '') && documentId.test(item || '') && operation === 'events' && req.method === 'GET') {
            return await relayEvents(await neo.request(`${sessions}/${session}/runs/${item}/events`, signal), res, signal);
          } else if (documentId.test(session || '') && documentId.test(item || '') && operation === 'cancel' && req.method === 'POST') {
            await neo.json(`${sessions}/${session}/runs/${item}/cancel`, signal, {});
            result = { ok: true };
          } else throw new Failure(404, '不支持此会话操作');
        } else throw new Failure(404, '不支持此操作');
      }
      if (!signal.aborted) send(res, status, result);
    } catch (e) {
      if (signal.aborted) return;
      if (res.headersSent) { res.destroy(); return; }
      if (!(e instanceof Failure)) console.error('伴侣请求异常：', e.code || e.name); // Do not log addresses, tokens or document text.
      send(res, e instanceof Failure ? e.status : 500, { error: e instanceof Failure ? e.message : '伴侣暂时无法处理请求' });
    }
  }
  return { invite, pairAvailable, cancelInvite: () => { pending = undefined; }, revoke, canImport, setDirectImport,
    handle, handleLocal, devices: () => Object.entries(state.data.devices) };
}
