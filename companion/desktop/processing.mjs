import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Failure, readPaperResults } from './neoread.mjs';
import { confirmTranslation, translationCoverage } from '../reader/translation-state.mjs';

const working = job => job.status === 'queued' || job.status === 'running';
const workingTranslation = item => item.status === 'pending' || item.status === 'running';
const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
const afterLayout = job => working(job) && (job.phase === 'learning' || job.retranslating === true);
const sameJob = (a, b) => ['phase', 'status', 'enabled', 'manualTranslation', 'layoutRevision', 'retranslating',
  'translationsDone', 'translationsTotal', 'startedAt', 'completedAt'].every(key => a[key] === b[key]);

async function readJob(neo, base, signal, body) {
  const job = await neo.json(`${base}/assistance`, signal, body);
  // The aggregate can describe completed layout work rather than translation.
  // An explicit pause still wins over a leftover lane status.
  const lane = job.translating?.status;
  if (job.status === 'complete' && ['queued', 'running', 'waiting', 'paused', 'failed'].includes(lane)) {
    return { ...job, phase: 'translating', status: lane };
  }
  return job;
}

function publicJob(job) {
  return {
    phase: ['learning', 'translating', 'ready'].includes(job.phase) ? job.phase : 'unknown',
    status: ['queued', 'running', 'paused', 'failed', 'waiting', 'complete', 'incomplete'].includes(job.status) ? job.status : 'unknown',
    manual: job.manualTranslation === true,
    pagesDone: count(job.pagesDone), pagesTotal: count(job.pagesTotal),
    translationsDone: count(job.translationsDone), translationsTotal: count(job.translationsTotal),
    revision: /^[a-f0-9]{32}$/.test(job.layoutRevision) ? job.layoutRevision : '',
  };
}

async function* jobChanges(neo, base, signal, finished, id) {
  const controller = new AbortController();
  const watching = AbortSignal.any([signal, controller.signal]);
  let dirty = true, wake, failure;
  const changed = () => { dirty = true; wake?.(); };
  const failed = e => { failure = e; changed(); };
  watching.addEventListener('abort', changed, { once: true });
  finished?.on(id, changed);
  try {
    await neo.changes(changed, failed, watching);
    let first = true;
    while (!watching.aborted) {
      if (!dirty) await new Promise(resolve => { wake = resolve; });
      wake = undefined;
      if (watching.aborted) return;
      // Coalesce bursts and let an in-flight SQLite commit become visible.
      if (!first) await delay(300, undefined, { signal: watching });
      first = false;
      if (failure) throw failure;
      dirty = false;
      yield await readJob(neo, base, watching);
    }
  } finally { watching.removeEventListener('abort', changed); finished?.off(id, changed); controller.abort(); }
}

export function paperProcessing(neo) {
  const plans = new Map();
  const finished = new EventEmitter().setMaxListeners(0);
  const text = (base, signal) => neo.json(`${base}/text?from=1&to=1`, signal);

  async function verifyComplete(base, job, signal) {
    for (let attempt = 0; job.status === 'complete'; attempt++) {
      const { parsed } = await text(base, signal);
      const paper = parsed === true ? await readPaperResults(neo, base, signal) : null;
      // A worker may have started or replaced the layout while an old snapshot was in flight.
      const current = await readJob(neo, base, signal);
      if (current.status !== 'complete') return current;
      const stable = sameJob(current, job);
      const result = stable && paper && current.phase === 'ready'
        ? confirmTranslation(current, translationCoverage(paper.blocks)) : { ...current, status: 'incomplete' };
      if (result.status === 'complete' || attempt > 0 || (stable && !paper?.translations.some(workingTranslation))) return result;
      // Give an in-flight save one bounded chance to appear. A genuinely empty,
      // idle or failed result is not a reason to keep a finished stream open.
      await delay(650, undefined, { signal });
      job = current;
    }
    return job;
  }

  async function advance(base, job, retry, signal) {
    if (working(job)) return { job, afterLayout: afterLayout(job) };
    if (job.status === 'waiting' || (job.status === 'failed' && !retry) ||
        (job.status === 'paused' && job.phase !== 'learning' && !job.manualTranslation && !retry)) return { job };
    if (!['paused', 'failed', 'complete'].includes(job.status) || !['learning', 'translating', 'ready'].includes(job.phase)) {
      throw new Failure(502, '无法识别电脑端处理状态，请检查 NeoRead 版本');
    }
    const { parsed, units } = await text(base, signal);
    const { blocks, translations: items } = parsed === true ? await readPaperResults(neo, base, signal) : { blocks: [], translations: [] };
    const saved = parsed === true ? translationCoverage(blocks) : null;
    // Start/Resume may stop an existing worker. Do not act on a job captured
    // before we read its source and translations, including early no-op paths.
    const current = await readJob(neo, base, signal);
    if (!sameJob(current, job)) {
      const observed = await verifyComplete(base, current, signal);
      return { job: observed, afterLayout: afterLayout(observed) || (observed.status === 'paused' && observed.manualTranslation === true) };
    }
    if (saved && !job.retranslating) {
      const candidate = confirmTranslation({ ...job, phase: 'ready', status: 'complete' }, saved);
      if (candidate.status === 'complete') return { job: candidate };
    }
    if (!retry && items.some(item => item.status === 'failed')) return { job: { ...job, status: 'failed' } };
    if (!parsed && job.phase !== 'learning' && !job.retranslating) {
      // Retry must not replace a missing/corrupt layout that previously held saved work.
      if (job.pagesDone || job.layoutRevision) throw new Failure(409, '电脑端已有的版面不可读，请先在 NeoRead 检查或重新解析');
      return { job: await neo.json(`${base}/reparse`, signal, {}), afterLayout: true };
    }
    if (parsed && !job.retranslating && items.some(item => item.status === 'idle')) {
      // Native Start does not queue idle units after a reparse. Request the
      // whole known layout without force; the range API preserves completed units.
      if (!count(units)) throw new Failure(502, '无法读取电脑端 PDF 页数');
      await neo.json(`${base}/translations/range`, signal, { fromPage: 1, toPage: units });
      return { job: await verifyComplete(base, await readJob(neo, base, signal), signal) };
    }
    const action = job.status === 'failed' || job.startedAt && !job.manualTranslation ? 'resume' : 'start';
    const submitted = await readJob(neo, base, signal, { action });
    return { job: await verifyComplete(base, submitted, signal), afterLayout: !parsed || job.retranslating === true || afterLayout(submitted) };
  }

  async function begin(id, retry) {
    const base = `/api/documents/${id}`;
    let plan = plans.get(id);
    if (!plan) {
      if (plans.size >= 12) throw new Failure(429, '伴侣正在接续其他论文，请稍后重试');
      // No request/phone cancellation signal here: an accepted paper request
      // must finish the parse-to-translation handoff even if the reader closes.
      plan = (async () => {
        const signal = AbortSignal.timeout(30_000);
        return advance(base, await readJob(neo, base, signal), retry, signal);
      })();
      plans.set(id, plan);
      void plan.then(async ({ afterLayout }) => {
        if (!afterLayout) return;
        const controller = new AbortController();
        try {
          for await (const job of jobChanges(neo, base, controller.signal)) {
            if (working(job)) continue;
            // A desktop user may pause, move or remove the paper while parsing.
            if (job.status === 'paused' && job.manualTranslation && (await neo.papers()).some(p => p.id === id)) {
              await advance(base, job, false, AbortSignal.timeout(30_000));
            }
            break;
          }
        } finally { controller.abort(); }
      }, () => {}).catch(e => {
        console.error('未能接续桌面论文处理：', e.code || e.name);
      }).finally(() => { plans.delete(id); finished.emit(id); });
    }
    const { job, afterLayout } = await plan;
    return { ...publicJob(job), continuing: !!afterLayout && plans.has(id) && job.status === 'paused' && job.manualTranslation === true };
  }

  // ArkWeb buffers responses, so wait on the same SQLite notifications as
  // the phone's SSE stream and return one changed state or a bounded heartbeat.
  async function nextJob(id, cursor, signal) {
    const base = `/api/documents/${id}`;
    const describe = async observed => {
      const job = await verifyComplete(base, observed, signal);
      const continuing = job.status === 'paused' && job.manualTranslation === true && plans.has(id);
      const state = { ...publicJob(job), continuing };
      const next = createHash('sha256').update(JSON.stringify(state)).digest('hex');
      return { ...state, cursor:next };
    };
    if (!cursor) return describe(await readJob(neo, base, signal));
    const deadline = AbortSignal.timeout(24000);
    let last;
    try {
      for await (const job of jobChanges(neo, base, AbortSignal.any([signal, deadline]), finished, id)) {
        last = await describe(job);
        if (last.cursor !== cursor) return last;
      }
    } catch (error) {
      if (!deadline.aborted || signal.aborted || !last) throw error;
    }
    signal.throwIfAborted();
    return last ?? describe(await readJob(neo, base, signal));
  }

  async function events(id, res, signal) {
    const base = `/api/documents/${id}`;
    let last;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const heartbeat = setInterval(() => { if (!res.writableNeedDrain) res.write(': keepalive\n\n'); }, 12_000);
    try {
      for await (const observed of jobChanges(neo, base, signal, finished, id)) {
        const job = await verifyComplete(base, observed, signal);
        const continuing = job.status === 'paused' && job.manualTranslation === true && plans.has(id);
        const next = JSON.stringify({ ...publicJob(job), continuing });
        if (next !== last) {
          last = next;
          if (!res.write(`event: processing\ndata: ${next}\n\n`)) await once(res, 'drain', { signal });
        }
        if (!working(job) && !continuing) break;
      }
    } catch {
      if (!signal.aborted) res.write('event: error\ndata: {"error":"电脑端进度连接中断，请同步状态"}\n\n');
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }
  return { begin, events, nextJob };
}
