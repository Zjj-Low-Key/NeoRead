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

export async function sync() {
  const m = json(await request('/manifest'));
  if (m.version !== 1 || !/^[a-f0-9]{32}$/.test(m.libraryId) || !Array.isArray(m.papers) || !Array.isArray(m.studies ?? [])) {
    throw new Error('不兼容的书库版本');
  }
  const ids = new Set(m.entries.map(e => e.id));
  if (!m.papers.every(p => /^[a-f0-9]{32}$/.test(p.id) && ids.delete(p.id)) || ids.size) throw new Error('书库清单不一致');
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
    const end = base === '/study' ? bytes : Math.min(start + 2097152, bytes);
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
