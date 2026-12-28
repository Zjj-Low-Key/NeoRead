const db = new Promise((resolve, reject) => {
  const request = indexedDB.open('neoread-pad', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('library');
  request.onerror = () => reject(request.error);
  request.onsuccess = () => resolve(request.result);
});

async function transaction(write, operation) {
  const tx = (await db).transaction('library', write ? 'readwrite' : 'readonly');
  const result = operation(tx.objectStore('library'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(result?.result);
    tx.onabort = () => reject(tx.error || new Error('本机空间不足，写入未完成'));
  });
}
export const load = key => transaction(false, store => store.get(key));
export const cachedKeys = async () => new Set(await transaction(false, store => store.getAllKeys()));
export const cached = hash => transaction(false, store => store.getKey(hash));
export const save = (key, value) => transaction(true, store => store.put(value, key));
export const json = data => JSON.parse(new TextDecoder().decode(data));
export async function sha(data) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(bytes, v => v.toString(16).padStart(2, '0')).join('');
}

async function request(path, start = 0, end = 0) {
  const result = await fetch(`/offline${path}?${start}-${end}`, { cache: 'no-store' });
  if (!result.ok) throw new Error((await result.text()).slice(0, 100) || '请连接 Mac 后再同步');
  return result.arrayBuffer();
}

async function sendJSON(path, body) {
  const encoded = new TextEncoder().encode(JSON.stringify(body));
  const result = await send(path, '', btoa(String.fromCharCode(...encoded)));
  if (!result.startsWith('{')) throw new Error(result || 'Mac 未响应');
  return JSON.parse(result);
}

export async function importReference(libraryId, ref, folder) {
  if (!libraryId) throw new Error('请先连接 Mac 并同步书库目录');
  const result = await sendJSON('/reference', { libraryId, ref, folder });
  if (!/^[a-f0-9]{32}$/.test(result.id)) throw new Error('无法确认导入结果，请检查 Mac 书库');
  return result;
}

export async function changeStatus(libraryId, paper, change) {
  const result = await sendJSON('/status', {libraryId, id:paper.id, ...change,
    expected:change.readingStatus ? paper.readingStatus : undefined});
  if (!result.ok) throw new Error('Mac 未确认修改');
}

export async function paperSnapshot(library, id) {
  const data = json(await request(`/snapshot/${library}/${id}`));
  if (data.libraryId !== library || data.paper?.id !== id || data.entry?.id !== id) throw new Error('论文不属于当前书库');
  return data;
}

export async function nextJob(library, id, cursor) {
  const job = json(await request(`/jobs/${library}/${id}${cursor ? '/'+cursor : ''}`));
  if (!/^[a-f0-9]{64}$/.test(job.cursor)) throw new Error('无法识别 Mac 处理进度');
  return job;
}

const positionKey = (library, hash) => `position:${library}:${hash}`;
export async function resumePage(hash, paper, library) {
  if (!paper.local) {
    const pending = await load(positionKey(library, hash));
    if (pending) return pending.page;
    if (paper.page) return paper.page;
  }
  return load('page:'+hash);
}

export async function savePage(hash, page, paper, library) {
  const opened = new Date().toISOString();
  if (paper.local) return save('page:'+hash, page);
  const key = positionKey(library, hash);
  await transaction(true, store => {
    const old = store.get(key);
    old.onsuccess = () => store.put({ id:paper.id, hash, page, expected:old.result?.expected ?? paper.lastOpenedAt, opened }, key);
  });
}

async function syncPositions(m, progress) {
  const prefix = positionKey(m.libraryId, '');
  const pending = await transaction(false, store => store.getAll(IDBKeyRange.bound(prefix,prefix+'\uffff')));
  if (!pending.length) return '';
  const papers = new Map(m.papers.map(p => [p.id,p]));
  const hashes = new Map(m.entries.map(e => [e.id,e.pdf.hash]));
  const valid = pending.filter(p => hashes.get(p.id) === p.hash);
  let conflicts = 0, applied = 0;
  for (let start=0; start<valid.length; start+=128) {
    const batch = valid.slice(start,start+128);
    const items = batch.filter(p => p.expected === papers.get(p.id).lastOpenedAt && p.page !== papers.get(p.id).page);
    let stamps = {};
    if (items.length) {
      progress('同步阅读进度 · 首次请在 Mac 上允许');
      try {
        const result = await sendJSON('/positions', {libraryId:m.libraryId, items});
        if (!result.applied) throw new Error('Mac 未确认阅读进度');
        stamps = result.applied;
      } catch (error) { return ` · 页码留在本机：${error.message}`; }
    }
    const resolved = [];
    for (const p of batch) {
      const paper = papers.get(p.id);
      if (stamps[p.id]) {
        paper.page = p.page;
        paper.lastOpenedAt = stamps[p.id];
        if (paper.readingStatus === 'unread') paper.readingStatus = 'reading';
        applied++;
      } else if (paper.page !== p.page) {
        conflicts++;
        // A concurrent desktop edit after the manifest read needs a fresh
        // snapshot. Keep the unsent page until we know the winning location.
        if (p.expected === paper.lastOpenedAt) continue;
      }
      resolved.push(p);
    }
    await transaction(true, store => {
      store.put(m, 'catalog');
      for (const p of resolved) {
        const key = positionKey(m.libraryId,p.hash);
        const current = store.get(key);
        current.onsuccess = () => {
          if (current.result?.opened === p.opened) store.delete(key);
        };
      }
    });
  }
  return (applied ? ` · 回传 ${applied} 篇页码` : '') + (conflicts ? ` · ${conflicts} 篇进度有冲突，保留 Mac 位置` : '');
}

export async function sync(progress) {
  progress('连接 Mac，读取书库目录');
  const m = json(await request('/manifest'));
  delete m.studies;
  if (m.version !== 1 || !/^[a-f0-9]{32}$/.test(m.libraryId) || !Array.isArray(m.papers) || !Array.isArray(m.entries)) {
    throw new Error('不兼容的书库版本');
  }
  const ids = new Set(m.entries.map(e => e.id));
  if (!m.papers.every(p => /^[a-f0-9]{32}$/.test(p.id) && ids.delete(p.id)) || ids.size) throw new Error('书库清单不一致');
  progress(`保存 ${m.papers.length} 篇论文的目录和分类`);
  await save('catalog', m);
  const positions = await syncPositions(m,progress);
  return { catalog:m, positions };
}

export async function asset(base, item, progress) {
  const { bytes, hash } = item;
  if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 256 * 1024 ** 2) {
    throw new Error('资源无效或单个文件超过平板阅读上限 256 MB');
  }
  const cached = await load(hash);
  if (cached) return cached;
  const path = `${base}/${hash}`;
  const data = new Uint8Array(bytes);
  for (let start = 0; start < bytes;) {
    const end = Math.min(start + 2097152, bytes);
    const chunk = await request(path, start, end - 1);
    if (chunk.byteLength !== end - start) throw new Error('下载不完整，请重新同步');
    data.set(new Uint8Array(chunk), start);
    start = end;
    progress?.(start / bytes);
  }
  if (await sha(data) !== hash) throw new Error('内容校验失败，请重新同步');
  await save(hash, data.buffer);
  return data.buffer;
}

export async function cover(item) {
  const data = await request(`/papers/${item.id}/cover`);
  return new Blob([data], { type:'image/jpeg' });
}

async function send(path, title, data) {
  window.tabletSlice = [path, title, data];
  try {
    const response = await fetch('/tablet'+path, { method:'POST', cache:'no-store' });
    return await response.text();
  } finally {
    delete window.tabletSlice;
  }
}

export async function submit(paper, library, progress) {
  if (!library) throw new Error('请先连接 Mac 并同步书库目录');
  const file = await load(paper.id);
  const total = file.byteLength;
  const name = encodeURIComponent(Array.from(paper.title).slice(0,72).join('') || 'MatePad');
  for (let start = 0; start < total;) {
    const end = Math.min(start + 512 * 1024, total);
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([new Uint8Array(file, start, end-start)]));
    });
    progress(start ? '发送 PDF' : '请在 Mac 上确认导入并翻译', start / total);
    const response = await send(`/${library}/${paper.id}/${start}/${total}`, name, data);
    if (!response?.startsWith('{')) throw new Error(response || 'Mac 未确认接收');
    const result = JSON.parse(response);
    if (result.received !== end || (end === total && result.id !== paper.id.slice(0,32))) throw new Error('Mac 接收不完整，请重新发送');
    start = end;
    if (start === total) return result;
  }
}

export async function importPdf(file) {
  if (file.size > 256 * 1024 ** 2) throw new Error('请选择不超过 256 MB 的 PDF');
  const data = await file.arrayBuffer();
  if (!new TextDecoder().decode(data.slice(0, 1024)).includes('%PDF-')) throw new Error('请选择 PDF 文档');
  const hash = await sha(data);
  const paper = { id: hash, title: file.name.replace(/\.pdf$/i, ''), createdAt: new Date().toISOString(), local: true };
  await transaction(true, store => {
    store.put(data, hash);
    const old = store.get('local');
    old.onsuccess = () => store.put([paper, ...(old.result ?? []).filter(p => p.id !== hash)], 'local');
  });
  return paper;
}
