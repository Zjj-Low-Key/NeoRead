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
  return m;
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
    if (start === total) return result.status;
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
