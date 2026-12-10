export function sseParser(onEvent) {
  let buffer = '', name = '', data = [];
  return chunk => {
    buffer += chunk;
    let offset = 0, end;
    while ((end = buffer.indexOf('\n', offset)) !== -1) {
      const line = buffer.slice(offset, end).replace(/\r$/, '');
      offset = end + 1;
      if (!line) {
        if (data.length) onEvent(name, JSON.parse(data.join('\n')));
        name = ''; data = [];
      } else if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    buffer = buffer.slice(offset);
    if (buffer.length + data.reduce((n, line) => n + line.length, 0) > 2_100_000) throw new Error('回答片段过大');
  };
}

// One request registry per WebView. Cancelling an event stream detaches the observer, not the Mac task.
export function createTransport(nativeBridge, request = globalThis.fetch) {
  let sequence = 0;
  const pending = new Map();
  function error(status, message) { return Object.assign(new Error(message), { status }); }
  if (nativeBridge) nativeBridge.onmessage = ({ data }) => {
    const { id, status, body, chunk, progress } = JSON.parse(data);
    const settle = pending.get(id);
    if (!settle) return;
    if (progress) { settle.onProgress?.(progress); return; }
    if (typeof chunk === 'string') {
      try { settle.onChunk?.(chunk); } catch (e) { settle.stop(e); }
      return;
    }
    if (status >= 200 && status < 300) settle.finish(true, body);
    else settle.finish(false, error(status, body?.error || '操作未完成'));
  };
  function native(op, body = {}, { signal, onChunk, onProgress } = {}) {
    if (!nativeBridge) return Promise.reject(new Error('扫码与连接请使用安卓应用'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const stop = reason => {
        if (!pending.has(id)) return;
        finish(false, reason);
        void native('stopEvents', { stream: id }).catch(() => {});
      };
      const abort = () => stop(signal.reason);
      const finish = (ok, value) => {
        pending.delete(id);
        signal?.removeEventListener('abort', abort);
        (ok ? resolve : reject)(value);
      };
      pending.set(id, { finish, onChunk, onProgress, stop });
      signal?.addEventListener('abort', abort, { once: true });
      try { nativeBridge.postMessage(JSON.stringify({ id, op, ...body })); }
      catch (e) { finish(false, e); }
    });
  }
  async function remote(path, signal) {
    const r = await request(path, { cache: 'no-store', signal });
    if (!r.ok) throw error(r.status, (await r.json().catch(() => null))?.error || '连接电脑失败');
    return r;
  }
  const get = async (path, signal) => (await remote(path, signal)).json();
  const post = (path, body) => native('post', { path, body });
  function events(path, signal, onEvent) {
    const parse = sseParser(onEvent), decoder = new TextDecoder();
    return native('events', { path }, { signal, onChunk: chunk => {
      parse(decoder.decode(Uint8Array.from(atob(chunk), c => c.charCodeAt(0)), { stream: true }));
    } });
  }
  return { native, get, post, events };
}
