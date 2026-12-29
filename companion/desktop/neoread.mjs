import http from 'node:http';
import { openAsBlob, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const documentId = /^[a-f0-9]{32}$/;
export const blockId = /^p[1-9]\d{0,6}-b[1-9]\d{0,6}$/;
export const limit = 16 * 1024 * 1024;
export class Failure extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export async function bytes(stream, maximum) {
  const parts = [];
  let size = 0;
  for await (const data of stream) {
    if ((size += data.length) > maximum) throw new Failure(413, '返回或请求的数据太大');
    parts.push(data);
  }
  return Buffer.concat(parts, size);
}

async function libraryDirectory() {
  const app = join(homedir(), 'Library', 'Application Support', 'NeoRead');
  let library = process.env.NEOREAD_DATA || join(app, 'library');
  try {
    if (!process.env.NEOREAD_DATA) {
      const { path } = JSON.parse(await readFile(join(app, 'library-location.json'), 'utf8'));
      if (typeof path === 'string' && isAbsolute(path)) library = path;
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return library;
}

async function discover() {
  const { url, token } = JSON.parse(await readFile(join(await libraryDirectory(), 'server.json'), 'utf8'));
  if (typeof url !== 'string' || !/^http:\/\/(127\.0\.0\.1|localhost):[1-9]\d{0,4}\/?$/.test(url) ||
      typeof token !== 'string' || !/^[a-zA-Z0-9_-]{20,160}$/.test(token)) throw new Error('Invalid local endpoint');
  return { port: Number(new URL(url).port || 80), token };
}

// A direct WAL file watch sees commits on macOS; watching its directory alone
// sees only creation/removal. Events are only wakeups: status comes from the API.
async function watchProcessing(changed, failed, signal, library) {
  const root = library ?? await libraryDirectory();
  signal.throwIfAborted();
  const walName = 'neoread.sqlite-wal';
  let wal;
  function attach() {
    if (wal) return;
    try {
      wal = watch(join(root, walName), { signal }, event => {
        if (event === 'rename') {
          wal?.close(); wal = undefined;
          attach();
        }
        changed();
      });
      wal.on('error', e => {
        if (e.code === 'ENOENT') { wal?.close(); wal = undefined; changed(); }
        else failed(e);
      });
    } catch (e) { if (e.code !== 'ENOENT') failed(e); }
  }
  for (const name of ['neoread.sqlite', '.']) {
    const watcher = watch(join(root, name), { signal }, (_, file) => {
      if (name !== '.' || !file || [walName, 'neoread.sqlite', 'server.json'].includes(file)) {
        attach(); changed();
      }
    });
    watcher.on('error', failed);
  }
  attach();
}

export function paperSummary(d) {
  return { id:d.id, title:d.title, author:d.author, translatedTitle:d.metadata?.translatedTitle,
    folders:Array.isArray(d.folders) ? d.folders : [], tags:Array.isArray(d.tags) ? d.tags : [],
    lastOpenedAt:d.lastOpenedAt, createdAt:d.createdAt, favorite:!!d.favorite,
    venue:d.metadata?.venue, date:d.metadata?.date, doi:d.metadata?.doi, arxiv:d.metadata?.arxiv,
    percentage:Number.isFinite(d.percentage) ? d.percentage : undefined,
    page:d.progress?.type === 'pdf' && Number.isSafeInteger(d.progress.page) && d.progress.page > 0 ? d.progress.page : undefined,
    readingStatus:['reading', 'unread', 'done'].includes(d.readingStatus) ? d.readingStatus : undefined };
}

export function neoRead(connect = discover, changes = watchProcessing, library) {
  async function request(path, signal, payload, range) {
    let target;
    try { target = await connect(); }
    catch { throw new Failure(503, '电脑上的 NeoRead 未运行，或无法读取书库连接'); }
    const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
    const offline = typeof path === 'string' && path.startsWith('/api/companion/offline/');
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: target.port, agent: offline ? undefined : false,
        path: typeof path === 'function' ? path(target.token) : path, method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${target.token}`, ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }),
          ...(range && { Range: range.value, 'If-Range': range.etag, 'Accept-Encoding': 'identity' }) }, signal,
      }, res => {
        if ((res.statusCode >= 200 && res.statusCode < 300) || (range && res.statusCode === 416)) return resolve(res);
        res.destroy();
        const reasons = { 400: 'NeoRead 拒绝了请求，请检查电脑端的 Agent 配置', 404: 'NeoRead 中没有找到对应的论文、图片或会话', 409: 'NeoRead 中已有操作在运行或当前资源暂不可用', 413: '数据超过可传输大小', 429: 'NeoRead 正在处理其他问答，请稍后再试', 503: 'NeoRead 暂时无法处理请求' };
        reject(new Failure(reasons[res.statusCode] ? res.statusCode : 502, reasons[res.statusCode] || 'NeoRead 暂时无法处理请求'));
      });
      // Cold offline manifests may need to hash large originals before any headers.
      // The caller owns cancellation (including revocation and disconnected phones).
      if (!offline) req.setTimeout(40_000, () => req.destroy());
      req.on('error', () => reject(new Failure(503, '连接 NeoRead 时中断；请确认电脑应用已打开')));
      req.end(body || undefined);
    });
  }
  async function json(path, signal, body, maximum = limit) {
    const raw = await bytes(await request(path, signal, body), maximum);
    try { return JSON.parse(raw); }
    catch { throw new Failure(502, '当前 NeoRead 版本返回了无法识别的数据'); }
  }
  let papersInFlight;
  async function readPapers(signal, maximum) {
    const items = await json('/api/documents', signal, undefined, maximum);
    return items.filter(d => d.library === 'papers' && d.type === 'pdf' && !d.deletedAt && documentId.test(d.id))
      .map(paperSummary);
  }
  function papers(signal, maximum) {
    if (signal) return readPapers(signal, maximum);
    // Keep concurrent figure loads from repeating the full library read. Do not cache membership between requests.
    return papersInFlight ??= readPapers().finally(() => { papersInFlight = undefined; });
  }
  async function scoped() {
    let target;
    try { target = await connect(); }
    catch { throw new Failure(503, '电脑上的 NeoRead 未运行，或无法读取书库连接'); }
    return neoRead(() => target, changes, library);
  }
  async function importPaper(file, title, size, signal) {
    const target = await connect();
    const form = new FormData();
    form.set('library', 'papers');
    // Authorized tablet uploads already enforce the 256 MiB PDF limit.
    if (size > 100 * 1024 ** 2) form.set('allowLarge', '1');
    form.set('file', await openAsBlob(file, { type:'application/pdf' }), `${title}.pdf`);
    const response = await fetch(`http://127.0.0.1:${target.port}/api/documents`, {
      method:'POST', headers:{ Authorization:`Bearer ${target.token}` }, body:form, signal, redirect:'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Failure(422, 'Mac 未能导入 PDF');
    }
    return response.json();
  }
  return { json, request, changes: (changed, failed, signal) => changes(changed, failed, signal, library), papers, scoped, importPaper };
}

export async function readPaperResults(neo, base, signal) {
  const [blocks, translations] = await Promise.all([neo.json(`${base}/blocks`, signal), neo.json(`${base}/translations`, signal)]);
  if (!Array.isArray(blocks) || !Array.isArray(translations)) throw new Failure(502, 'Mac 返回了无法识别的正文或译文');
  return { blocks: readingBlocks(blocks, translations), translations };
}

function readingBlocks(blocks, translations) {
  const byId = new Map(translations.map(item => [item.blockId, item]));
  return blocks.filter(b => blockId.test(b.id) && Number.isSafeInteger(b.page) && b.page > 0).map(b => {
    const t = byId.get(b.id);
    // Match the offline snapshot whitelist. Source hashes, task IDs and provider diagnostics stay on the Mac.
    return { id: b.id, page: b.page, label: b.label, bounds: b.bounds, text: b.text, mathText: b.mathText,
      caption: b.caption, image: !!b.image,
      translation: t && {
        status: t.status, formulaMarkdown: t.formulaMarkdown, tableMarkdown: t.tableMarkdown,
        group: t.group && { members: t.group.members },
        sentences: (t.sentences || []).map(s => ({
          source: s.source, target: s.target, anchor: s.anchor, paragraphStart: s.paragraphStart,
          parts: s.parts?.map(({ blockId, page, start, end }) => ({ blockId, page, start, end }))
        }))
      }
    };
  });
}
