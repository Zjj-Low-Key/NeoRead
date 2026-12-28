import { asset, cached, json, nextJob, paperSnapshot } from './vault.mjs';
import { confirmTranslation, translationCoverage } from '../../reader/translation-state.mjs';

function describe(job) {
  const parsing = job.phase === 'learning';
  const phase = parsing ? '解析' : '翻译';
  const done = parsing ? job.pagesDone : job.translationsDone;
  const total = parsing ? job.pagesTotal : job.translationsTotal;
  const count = total ? ` ${done} / ${total} ${parsing ? '页' : '段'}` : '';
  const prefix = {queued:'排队中 · ', paused:'已暂停 · ', waiting:'等待 Mac · ', failed:'失败 · ', incomplete:'译文不完整 · '};
  return { text:job.continuing ? '解析完成，准备翻译' : (prefix[job.status] || '') + phase + count,
    fraction:total ? done / total : null };
}

// Only persist acknowledged IDs. Reopening or reconnecting must never submit
// the original upload again or authorize a new paid translation.
export function trackImports(render, merge, completed) {
  let library;
  const tasks = new Map();
  const key = () => 'imports:' + library;
  const active = task => tasks.get(task.id) === task;
  function persist() {
    localStorage.setItem(key(),JSON.stringify(Array.from(tasks.values(),({id,title})=>({id,title}))));
  }
  function update(task, state) {
    if (!active(task)) return;
    Object.assign(task,state);
    render();
  }
  function remove(task) {
    clearTimeout(task.timer);
    tasks.delete(task.id);
    persist(); render();
  }
  async function receive(task, final) {
    const data = await paperSnapshot(library,task.id);
    if (!active(task)) return;
    const {paper,entry} = data;
    task.title = paper.title;
    if (!final) await merge(data);
    const base = `/papers/${task.id}`;
    if (task.pdf !== entry.pdf.hash) {
      if (!await cached(entry.pdf.hash)) {
        await asset(base+'/pdf',entry.pdf,fraction=>update(task,{text:`接收原文 ${Math.round(fraction*100)}%`,fraction}));
      }
      task.pdf = entry.pdf.hash;
    }
    if (!final || !active(task)) return;
    const raw = await asset(base+'/reading',entry.reading,fraction=>update(task,{text:'接收译文',fraction}));
    if (!active(task)) return;
    const snapshot = json(raw);
    if (snapshot.paper?.id !== task.id || snapshot.layoutPdfVersion === 'stale' || !snapshot.blocks?.length ||
        confirmTranslation(final,translationCoverage(snapshot.blocks)).status !== 'complete') {
      throw new Error('等待 Mac 保存完整译文');
    }
    await merge(data);
    if (!active(task)) return;
    remove(task);
    completed(data);
  }
  async function follow(task) {
    if (task.busy || document.hidden || !active(task)) return;
    clearTimeout(task.timer);
    task.busy = true;
    update(task,{text:'连接 Mac',fraction:null,error:false});
    try {
      let cursor;
      while (active(task) && !document.hidden) {
        const job = await nextJob(library,task.id,cursor);
        if (!active(task)) return;
        if (job.status === 'complete') {
          update(task,{text:'接收译文',fraction:null});
          await receive(task,job);
          return;
        }
        if (!task.pdf) {
          update(task,describe(job));
          await receive(task);
        }
        if (!active(task)) return;
        if (cursor !== job.cursor) update(task,describe(job));
        cursor = job.cursor;
        task.failures = 0;
        if (['failed','incomplete','unknown'].includes(job.status)) {
          update(task,{error:true,text:task.text+' · 请在 Mac 检查任务'});
          return;
        }
      }
    } catch (error) {
      if (!active(task)) return;
      const delay = Math.min(60000, 3000 * 2 ** Math.min(task.failures++,5));
      update(task,{text:error.message+' · 自动重连中',fraction:null,error:true});
      task.timer = setTimeout(()=>follow(task),delay);
    } finally { task.busy = false; }
  }
  function add(id,title) {
    if (!tasks.has(id)) tasks.set(id,{id,title,failures:0,text:'已入库'});
    persist(); render(); void follow(tasks.get(id));
  }
  function resume() {
    if (!document.hidden) for (const task of tasks.values()) void follow(task);
  }
  function switchLibrary(id) {
    if (library === id) { resume(); return; }
    for (const task of tasks.values()) clearTimeout(task.timer);
    tasks.clear(); library = id;
    if (id) for (const item of JSON.parse(localStorage.getItem(key()) || '[]')) {
      tasks.set(item.id,{...item,failures:0,text:'等待连接'});
    }
    render(); resume();
  }
  document.addEventListener('visibilitychange',resume);
  window.addEventListener('online',resume);
  return {tasks,add,switchLibrary,retry:follow,remove};
}
