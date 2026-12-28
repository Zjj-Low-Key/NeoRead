import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytes, Failure } from './neoread.mjs';

// A pairing grants read access, not permission to import arbitrary documents.
// One bounded, sequential transfer per device; the Mac approves each new file.
export function tabletImports(neo, processing, approve) {
  const sessions = new Map();
  async function accepted(id) {
    try {
      const job = await processing.begin(id, false);
      return { id, status:job.status };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      // The paper is already committed. Never ask the device to upload it again.
      return { id, status:'failed' };
    }
  }
  async function discard(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    clearTimeout(session.timer);
    if (session.path) await rm(session.path, { recursive:true, force:true });
  }
  async function receive(req, key, signal) {
    const match = /^\/v1\/tablet\/([a-f0-9]{32})\/([a-f0-9]{64})\/(\d{1,9})\/(\d{1,9})$/.exec(req.url);
    if (!match || req.headers['content-type'] !== 'application/pdf') throw new Failure(400, '无效的 PDF 传输');
    const [, library, hash] = match, offset = +match[3], total = +match[4];
    if (!total || total > 256 * 1024 ** 2 || offset >= total) throw new Failure(413, '文件大小超出限制');
    let job = sessions.get(key);
    if (job?.busy) throw new Failure(429, '正在接收文件');
    if (!offset) {
      if (job) void discard(key);
      let title;
      try { title = decodeURIComponent(req.headers['x-paper-title'] || ''); } catch { throw new Failure(400, '文件名无效'); }
      title = title.replace(/[\x00-\x1f\x7f/\\"]/g, '').trim().slice(0, 72) || 'MatePad';
      job = { library, hash, total, title, next:0, digest:createHash('sha256') };
      sessions.set(key, job);
    }
    if (!job || job.next !== offset || job.hash !== hash || job.library !== library || job.total !== total) throw new Failure(409, '请重新发送完整文件');
    job.busy = true;
    clearTimeout(job.timer);
    job.timer = undefined;
    try {
      const chunk = await bytes(req, 1024 * 1024);
      if (!chunk.length || offset + chunk.length > total) throw new Failure(400, '文件分片无效');
      if (!offset) {
        if (chunk.toString('ascii', 0, 5) !== '%PDF-') throw new Failure(400, '请选择 PDF');
        job.local = await neo.scoped();
        if ((await job.local.json('/api/companion/offline/identity', signal)).libraryId !== library) throw new Failure(409, '书库已变更');
        if (!await approve(job.title, total, signal)) throw new Failure(403, 'Mac 未批准导入');
        signal.throwIfAborted();
        job.path = await mkdtemp(join(tmpdir(), 'neoread-matepad-'));
      }
      const file = join(job.path, 'paper.pdf');
      await appendFile(file, chunk, { mode:0o600, signal });
      job.digest.update(chunk);
      job.next += chunk.length;
      if (job.next < total) {
        job.timer = setTimeout(() => void discard(key), 120000).unref();
        return { received:job.next };
      }
      if (job.digest.digest('hex') !== hash) throw new Failure(400, '文件校验失败');
      const id = hash.slice(0,32);
      const existing = (await job.local.json('/api/documents',signal)).find(p => p.id === id);
      if (existing && (existing.library !== 'papers' || existing.deletedAt || existing.type !== 'pdf')) throw new Failure(409, '请检查 Mac 上的重复文件');
      if (!existing) {
        const result = await job.local.importPaper(file, job.title, total, signal);
        if (result.id !== id || result.library !== 'papers') throw new Failure(409, '导入结果与文件不匹配');
      }
      return { received:total, ...await accepted(id) };
    } finally {
      job.busy = false;
      if (!job.timer) await discard(key);
    }
  }
  async function reference(local, { ref, folder = '' }, signal) {
    const valid = value => typeof value === 'string' && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
    if (!valid(ref) || !ref.trim() || ref.length > 2048 || !valid(folder) || folder.length > 512) {
      throw new Failure(400, '论文信息无效');
    }
    ref = ref.trim();
    if (!await approve(ref, 0, signal, folder)) throw new Failure(403, 'Mac 未批准导入');
    signal.throwIfAborted();
    let doc;
    try {
      doc = await local.json('/api/documents/resolve', signal, { ref, library:'papers', folder });
    } catch (error) {
      if (error instanceof Failure && [400,404,409,413,502].includes(error.status)) {
        throw new Failure(422, '未能下载或导入论文，请在 Mac 上检查来源和文件大小');
      }
      throw error;
    }
    if (doc.library !== 'papers' || doc.type !== 'pdf' || doc.deletedAt || !/^[a-f0-9]{32}$/.test(doc.id)) {
      throw new Failure(409, '请检查 Mac 上的重复文件');
    }
    return accepted(doc.id);
  }
  return { receive, discard, reference };
}
