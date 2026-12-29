import { blockHTML, formatMarkdown, readingOrder } from './reflow.mjs';
import { brand, button, el, header, icon } from './ui.mjs';
import { createTransport } from './transport.mjs';
import { createLibraryIndex } from './library-model.mjs';
import { freshLibraryState, renderLibrary } from './library-view.mjs';
import { readingNavigator } from './navigation.mjs';
import { fitMedia } from './media.mjs';
import { bindReflow } from './interactions.mjs';
import { confirmTranslation, translationCoverage } from './translation-state.mjs';
import { renderStudy } from './study.mjs';

const app = document.querySelector('#app');
const nativeBridge = window.companion;
const { native, get, post, events } = createTransport(nativeBridge);
let shelf, revision, current, screen, shelfState = freshLibraryState(), connection = {};
let studies = [];
const themes = { mint: '护眼绿', light: '浅色', warm: '暖纸', dark: '深色' };
const fonts = { serif: '衬线', sans: '无衬线' };
const modes = { both: '双语', translation: '译文', source: '原文' };
let settings = {};
try { settings = JSON.parse(localStorage.getItem('appearance') || '{}') || {}; } catch { /* optional settings */ }
const prefs = {
  theme: Object.hasOwn(themes, settings.theme) ? settings.theme : 'mint',
  font: Object.hasOwn(fonts, settings.font) ? settings.font : 'serif',
  size: Number.isInteger(settings.size) && settings.size >= 15 && settings.size <= 25 ? settings.size : 18,
  mode: Object.hasOwn(modes, settings.mode) ? settings.mode : 'both',
};
function appearance() {
  const root = document.documentElement;
  root.dataset.theme = prefs.theme;
  root.dataset.font = prefs.font;
  root.style.setProperty('--reading-size', `${prefs.size}px`);
  try { localStorage.setItem('appearance', JSON.stringify(prefs)); } catch { /* optional settings */ }
  if (nativeBridge) void native('theme', { value: prefs.theme }).catch(() => {});
}
function setScreen(name) { screen = name; app.replaceChildren(); app.className = name; }
async function scan(trigger, status) {
  trigger.disabled = true;
  status.textContent = '';
  try {
    const result = await native('scan');
    if (result.paired) {
      connection = result;
      shelf = revision = undefined; shelfState = freshLibraryState();
      await loadLocal();
    }
  } catch (e) {
    status.textContent = e.message;
    if (e.status === 428) { trigger.closest('dialog')?.close(); privateSetup(); }
  } finally { trigger.disabled = false; }
}

function updateDialog() {
  if (app.querySelector('#update-dialog')) return;
  const dialog = el('dialog', 'address'); dialog.id = 'update-dialog';
  const title = el('h2', '', 'NeoRead 伴侣更新'); title.id = 'update-heading';
  dialog.setAttribute('aria-labelledby', title.id);
  const status = el('p', 'notice'); status.setAttribute('role', 'status');
  const close = button('关闭', () => dialog.close());
  const install = button('下载并安装', async () => {
    busy(true); status.textContent = '正在从已配对的 Mac 下载并校验安装包…';
    try {
      const r = await native('installUpdate');
      if (r.permission) status.textContent = '请在刚打开的系统设置中允许「NeoRead 伴侣」安装应用，然后返回并再次点击「下载并安装」。';
      else status.textContent = '安装包已通过校验，请在系统界面确认安装。';
    } catch (e) { status.textContent = e.message; }
    finally { busy(false); }
  }, { style: 'primary' });
  function busy(value) {
    close.disabled = install.disabled = value;
    dialog.toggleAttribute('aria-busy', value);
  }
  function result(info) {
    install.hidden = !info?.version;
    if (info?.version) status.textContent = `当前 ${info.installed}，可更新到 ${info.version}。` + (info.state === 'cached' ? ' 版本信息来自 Mac 已核验的缓存。' : '');
    else status.textContent = ({ online: `已是最新版本（${info.installed}）。`, cached: 'GitHub 当前不可达，Mac 缓存中没有更高的版本。',
      access: 'Mac 无法读取公开 Release，请稍后重试。',
      unsupported: '当前 Mac 伴侣尚不支持应用内更新，请先在 Mac 安装新版。' })[info?.state] || '暂时无法检查 GitHub 更新，请稍后重试。';
  }
  install.hidden = true;
  dialog.addEventListener('cancel', e => { if (close.disabled) e.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  const actions = el('div', 'address-actions'); actions.append(close, install);
  dialog.append(title, status, actions); app.append(dialog); dialog.showModal();
  busy(true); status.textContent = '正在通过 Mac 检查公开版本…';
  void native('checkUpdate', { manual: true }).then(result).catch(e => { status.textContent = e.message; }).finally(() => busy(false));
}

function updateAddress() {
  const dialog = el('dialog', 'address');
  const title = el('h2', '', '更新公网地址'); title.id = 'address-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const label = el('label', '', '新的临时地址');
  const input = el('input', 'search');
  input.type = 'text'; input.inputMode = 'url'; input.autocomplete = 'off';
  input.autocapitalize = 'none'; input.spellcheck = false; input.maxLength = 160;
  input.placeholder = '…trycloudflare.com'; label.append(input);
  const status = el('p', 'notice'); status.setAttribute('role', 'status');
  const close = button('取消', () => dialog.close());
  const connect = button('验证并连接', async () => {
    if (connect.disabled) return;
    if (!input.value.trim()) { status.textContent = '请粘贴 Mac 上显示的当前临时地址。'; input.focus(); return; }
    connect.disabled = input.disabled = close.disabled = true;
    dialog.setAttribute('aria-busy', 'true'); status.textContent = '正在验证同一台 Mac…';
    try {
      await native('address', { address: input.value });
      dialog.close(); await openOnlineLibrary();
    } catch (e) { status.textContent = e.message; }
    finally {
      connect.disabled = input.disabled = close.disabled = false;
      dialog.removeAttribute('aria-busy');
    }
  }, { style: 'primary' });
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) connect.click(); });
  dialog.addEventListener('cancel', e => { if (connect.disabled) e.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  const actions = el('div', 'address-actions'); actions.append(close, connect);
  dialog.append(title, el('p', '', '临时隧道重启后，只需更新地址。App 会保留原来的配对。'), label, status, actions);
  app.append(dialog); dialog.showModal();
}
function privateSetup() {
  if (document.querySelector('dialog.private-setup[open]')) return;
  const modal = el('dialog', 'address private-setup');
  const heading = el('h2', '', 'Tailscale 私网'); heading.id = 'private-title';
  modal.setAttribute('aria-labelledby', heading.id);
  const status = el('p', 'notice', '正在启动内置 Tailscale…'); status.setAttribute('role', 'status');
  const controls = el('div', 'address-actions');
  const authorize = button('在浏览器授权', async () => {
    try { await native('tailnetLogin'); }
    catch (e) { status.textContent = e.message; }
  }, { style: 'primary' });
  authorize.hidden = true;
  const retry = button('重试', () => { retry.hidden = true; void watch(); }); retry.hidden = true;
  controls.append(button('关闭', () => modal.close()), retry, authorize);
  modal.append(heading, el('p', '', '只在首次使用时授权。请加入和 Mac 相同的 Tailscale 私网；之后 Tailscale 只供 NeoRead 伴侣使用，不接管手机网络。'), status, controls);
  modal.addEventListener('close', () => modal.remove(), { once: true });
  app.append(modal); modal.showModal();
  const messages = { Running: '已加入私网。首次连接请扫描电脑上的二维码。',
    NeedsLogin: '需要在 Tailscale 官方页面授权这台手机。',
    NeedsMachineAuth: '正在等待 Tailscale 管理员批准这台设备。',
    Starting: '正在连接 Tailscale…', NoState: '正在启动内置 Tailscale…',
    Stopped: 'Tailscale 已停止，请重新打开 NeoRead 伴侣。', Unavailable: 'Tailscale 暂不可用，请重试。' };
  async function watch() {
    try {
      let revision = 0;
      while (modal.isConnected && modal.open) {
        const next = await native('tailnetState', { revision });
        if (!modal.isConnected || !modal.open) break;
        revision = next.revision;
        status.textContent = messages[next.state] || '正在连接 Tailscale…';
        authorize.hidden = next.state !== 'NeedsLogin';
        authorize.textContent = next.canLogin ? '在浏览器授权' : '获取授权链接';
        if (next.state === 'Unavailable') { retry.hidden = false; break; }
        if (next.state === 'Running') { status.textContent = '已加入私网。关闭此窗口后可扫码配对或手动同步。'; break; }
      }
    } catch (e) { status.textContent = e.message; retry.hidden = false; }
  }
  void watch();
}
function welcome() {
  setScreen('welcome');
  const mark = el('div', 'welcome-mark'); mark.innerHTML = brand('welcome');
  const status = el('p', 'notice'); status.setAttribute('role', 'status');
  const start = button('扫描电脑二维码', () => scan(start, status), { style: 'primary' });
  const perks = el('ul', 'perks');
  for (const [graphic, text] of [['globe', '通过 Tailscale 私网下载，之后可离线阅读'], ['translate', '重排正文、中英对照和高清图表'], ['sparkle', '联网时可使用电脑端论文助手']]) {
    const item = el('li'); item.innerHTML = icon(graphic); item.append(el('span', '', text)); perks.append(item);
  }
  app.append(mark, el('h1', '', 'NeoRead 伴侣'), el('p', '', '在 Mac 打开 NeoRead 伴侣。首次跨网连接，请先让两端加入同一个 Tailscale 私网，再扫描 Mac 上的二维码。'), perks, button('加入 Tailscale 私网', privateSetup), start, status);
}
function pairedHome(message = '') {
  setScreen('offline');
  const initial = connection.embedded ? '已配对 Mac。下载论文库后，即使 Mac 不在线，也能阅读正文、译文和图表。'
    : '当前配对只支持在线阅读。若要下载到手机，请在 Mac App 生成允许离线下载的 Tailscale 二维码后重新扫码。';
  const status = el('p', 'notice', message || initial); status.setAttribute('role', 'status');
  app.append(header('论文库'), status);
  if (connection.embedded) app.append(button('下载论文库', syncDialog, { style: 'primary' }));
  app.append(button('管理 Mac 连接', manageConnection));
}

function setShelf(result) {
  revision = result.revision;
  studies = result.studies || [];
  shelf = createLibraryIndex(result);
  library();
}

async function loadLocal() {
  try { setShelf(await get('/offline/library')); }
  catch (e) {
    shelf = revision = undefined;
    if (connection.paired) pairedHome(e.status === 404 ? '' : e.message);
    else welcome();
  }
}

async function openOnlineLibrary() {
  setScreen('loading');
  app.append(header('在线论文库', [], loadLocal), el('p', 'notice', '正在连接 Mac 并读取论文库…'));
  const key = app.firstChild;
  try {
    const result = await get('/v1/library');
    if (app.firstChild === key) setShelf(result);
  } catch (e) {
    if (app.firstChild !== key) return;
    setScreen('offline');
    const status = el('p', 'notice', e.message); status.setAttribute('role', 'alert');
    app.append(header('在线论文库', [], loadLocal), status, button('重试在线连接', openOnlineLibrary, { style: 'primary' }),
      button('返回离线论文库', loadLocal), button('管理 Mac 连接', manageConnection));
  }
}

function library() {
  if (!shelf) { pairedHome(); return; }
  setScreen('library');
  renderLibrary(app, shelf, shelfState, { openPaper, offline: !!revision, sync: syncDialog, loadLocal, manage: manageConnection, study(kind) {
    setScreen('study');
    renderStudy(app, kind, studies, hash => get(`/offline/${revision}/study/${hash}`), library, (id, navigate) => {
      const paper = shelf.search('all').find(p => p.id === id);
      if (paper && navigate) void openPaper(paper);
      return !!paper;
    });
  } });
}

function openDialog(heading, style = '') {
  const dialog = el('dialog', `address ${style}`);
  const title = el('h2', '', heading); title.id = 'action-heading';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.append(title);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  return dialog;
}

function manageConnection() {
  const dialog = openDialog('管理 Mac 连接');
  function afterClose(action) { return () => { dialog.close(); action(); }; }
  const rescan = afterClose(() => confirmConnection('重新扫码配对',
    '重新扫码后，只能访问新配对授权的书库。旧下载在新书库完整下载前保留，但新的配对不能打开它。',
    '继续扫码', scan));
  const forget = afterClose(() => confirmConnection('移除配对',
    '将移除此手机的配对，删除手机上所有已下载的论文、图片和笔记。不会删除 Mac 上的文件。',
    '确认移除', async (_trigger, status) => {
      try {
        await native('forget');
        connection = {}; shelf = revision = undefined; shelfState = freshLibraryState(); welcome();
      } catch (e) { status.textContent = e.message; }
    }));
  const controls = el('div', 'stacked-actions');
  if (connection.embedded) controls.append(button('Tailscale 私网状态', afterClose(privateSetup)));
  if (connection.quick) controls.append(button('更新公网地址', afterClose(updateAddress)));
  controls.append(button('扫描新二维码', rescan), button('在线查看 Mac 论文库', afterClose(openOnlineLibrary)),
    button('检查应用更新', afterClose(updateDialog)), button('移除配对并清除下载', forget), button('关闭', () => dialog.close()));
  dialog.append(el('p', '', '连接、同步和检查更新仅在你主动操作时进行。'), controls);
  app.append(dialog); dialog.showModal();
}

function confirmConnection(title, message, label, run) {
  const dialog = openDialog(title);
  const status = el('p', 'notice'); status.setAttribute('role', 'status');
  const cancel = button('取消', () => dialog.close());
  const confirm = button(label, async () => {
    dialog.setAttribute('aria-busy', 'true'); confirm.disabled = cancel.disabled = true;
    try { await run(confirm, status); }
    finally { dialog.removeAttribute('aria-busy'); confirm.disabled = cancel.disabled = false; }
  }, { style: 'primary' });
  const controls = el('div', 'address-actions'); controls.append(cancel, confirm);
  dialog.addEventListener('cancel', e => { if (cancel.disabled) e.preventDefault(); });
  dialog.append(el('p', '', message), status, controls);
  app.append(dialog); dialog.showModal();
}

function syncDialog() {
  const heading = revision ? '同步论文库' : '下载论文库';
  const dialog = openDialog(heading);
  const status = el('p', 'notice', '将从 Mac 同步正文、译文和插图；高清图表使用本机保存的 PDF，相同文件不会重复下载。');
  status.setAttribute('role', 'status');
  const progress = el('progress', 'offline-progress'); progress.hidden = true; progress.setAttribute('aria-label', '论文库下载进度');
  const close = button('关闭', () => dialog.close());
  const cancel = button('取消同步', async () => {
    cancel.disabled = true;
    try {
      if ((await native('cancelSync')).cancelled && dialog.hasAttribute('aria-busy')) status.textContent = '正在取消下载…';
    } catch (e) {
      if (dialog.hasAttribute('aria-busy')) { status.textContent = e.message; cancel.disabled = false; }
    }
  });
  cancel.hidden = true;
  let confirmation, committed = false;
  const start = button(revision ? '开始同步' : '开始下载', async () => {
    const replacing = !!confirmation;
    dialog.setAttribute('aria-busy', 'true');
    status.textContent = '正在检查 Mac 书库及本机下载…';
    start.disabled = close.disabled = true;
    cancel.hidden = cancel.disabled = false;
    progress.hidden = true;
    try {
      const result = await native('sync', confirmation ? { confirmation } : {}, { onProgress: ({ done, bytes, files, total }) => {
        if (cancel.disabled) return;
        progress.hidden = !bytes;
        if (bytes) { progress.max = bytes; progress.value = done; }
        const mib = value => (value / (1024 * 1024)).toFixed(1);
        status.textContent = total ? `已校验 ${files}/${total} 个文件 · ${mib(done)}/${mib(bytes)} MiB` : '文件均已下载，正在保存书库清单…';
      } });
      if (result.replace) {
        confirmation = result.replace;
        status.textContent = 'Mac 当前的书库与之前下载的不同。只有新书库完整下载并通过校验后才会替换旧书库。要替换并下载吗？';
        start.textContent = '替换并下载';
      } else {
        committed = true;
        if (replacing) shelfState = freshLibraryState();
        status.textContent = `同步完成：新增 ${result.added} 篇，更新 ${result.changed} 篇，移除 ${result.removed} 篇。`
          + (result.settingsChanged ? ' 已同步分类设置。' : '')
          + (result.studyCount != null ? ` 离线研习笔记 ${result.studyCount} 篇。` : '');
        close.textContent = '完成';
        start.hidden = true;
      }
    } catch (e) {
      status.textContent = e.message;
      start.textContent = replacing ? '重试替换并下载' : '重试同步';
    } finally {
      progress.hidden = cancel.hidden = true;
      start.disabled = close.disabled = false;
      dialog.removeAttribute('aria-busy');
    }
  }, { style: 'primary' });
  dialog.addEventListener('cancel', e => { if (close.disabled) e.preventDefault(); });
  dialog.addEventListener('close', () => { if (committed) void loadLocal(); }, { once: true });
  const actions = el('div', 'address-actions'); actions.append(close, cancel, start);
  dialog.append(status, progress, actions); app.append(dialog); dialog.showModal();
}
function backToLibrary() {
  current?.load.abort();
  current?.watch?.abort();
  current?.stopFitting?.();
  current = null;
  library();
}
function getPaper(c) {
  if (c.localPath) return get(c.localPath, c.load.signal);
  return get(`${c.path}/edition`, c.load.signal).catch(error => {
    if (error.status !== 404) throw error;
    return get(c.path, c.load.signal);
  });
}

async function openPaper(p) {
  current?.load.abort();
  current?.stopFitting?.();
  const c = { doc: p, revision, path: `/v1/papers/${p.id}`, blocks: [], load: new AbortController(),
    messages: [], phase: 'idle', answer: '', draft: '' };
  c.localPath = revision ? `/offline/${revision}/papers/${p.id}` : null;
  current = c;
  setScreen('reader');
  app.append(header(p.translatedTitle || p.title, [], backToLibrary),
    el('p', 'notice', c.localPath ? '正在读取本机下载…' : '正在读取电脑端正文…'));
  try {
    const { blocks, layoutPdfSha256, layoutPdfVersion, originalChanged } = await getPaper(c);
    if (current !== c) return;
    c.blocks = readingOrder(blocks);
    c.layoutPdfSha256 = layoutPdfSha256;
    c.layoutPdfVersion = c.localPath ? (layoutPdfVersion || 'unknown') :
      originalChanged === true ? 'stale' : originalChanged === false ? 'current' : 'unknown';
    renderReader(c);
    showProcessing(c);
  } catch (e) {
    if (current !== c) return;
    if (c.localPath) {
      renderReader(c);
      showProcessing(c, e.message);
      return;
    }
    app.lastChild.textContent = e.message;
    app.append(button('重试', () => openPaper(p), { style: 'primary' }));
  }
}
function verifyOnline(c) {
  return c.revision ? native('onlinePaper', { revision: c.revision, paper: c.doc.id }) : Promise.resolve();
}

const processingActive = job => job && (job.continuing || ['queued', 'running'].includes(job.status));
function showProcessing(c, message = '', label, action) {
  if (current !== c) return;
  c.idleProcessing = !message;
  if (!message && c.layoutPdfVersion !== 'stale') {
    if (!c.blocks.length) message = '尚无重排正文';
    else if (prefs.mode !== 'source') {
      const { done, total } = translationCoverage(c.blocks);
      if (done < total) message = `译文已完成 ${done}/${total} 段`;
    }
    if (message) { label = '在 Mac 处理'; action = 'start'; }
  }
  c.progress.textContent = message;
  c.progressButton.textContent = label || '';
  c.progressButton.hidden = !label;
  c.progressButton.onclick = action ? () => void processPaper(c, action) : null;
  c.processingBar.hidden = !message;
}
function displayProcessing(c, job) {
  if (processingActive(job)) {
    const layout = job.phase === 'learning';
    const [done, total, unit] = layout ? [job.pagesDone, job.pagesTotal, '页'] : [job.translationsDone, job.translationsTotal, '段'];
    const label = job.continuing && job.status === 'paused' ? 'Mac 正在接续翻译' :
      `Mac ${job.status === 'queued' ? '正在排队：' : '正在'}${layout ? '解析 PDF' : '翻译论文'}`;
    showProcessing(c, `${label}${total ? ` · ${Math.min(done, total)}/${total} ${unit}` : '…'}`);
  } else if (job.status === 'waiting') {
    showProcessing(c, 'Mac 正在等待可用的翻译模型，请在 NeoRead 查看设置。', '同步状态', 'sync');
  } else if (job.status === 'incomplete') {
    showProcessing(c, '还有段落没有已保存的译文。', '补齐译文', 'retry');
  } else if (job.status === 'failed') {
    showProcessing(c, 'Mac 未能完成处理，已保存的内容仍可阅读。', '重试处理', 'retry');
  } else if (job.status === 'paused') {
    showProcessing(c, '电脑端翻译已暂停或尚未开始。', '继续处理', 'retry');
  } else if (job.status === 'complete') {
    showProcessing(c, '');
  } else showProcessing(c, '无法识别电脑端处理状态。', '同步状态', 'sync');
}
async function reloadPaper(c) {
  const { blocks } = await get(c.path, c.load.signal);
  if (current !== c) return;
  if (!blocks.length && c.blocks.length) throw new Error('Mac 暂时未返回论文内容，已保留当前页面。');
  const next = readingOrder(blocks);
  if (JSON.stringify(next) !== JSON.stringify(c.blocks)) {
    c.blocks = next;
    c.onlineContent = true;
    layOut(c);
  }
}
async function processPaper(c, action) {
  if (current !== c || c.processing) return;
  c.processing = true;
  const signal = c.load.signal;
  let job, revision, done, refreshSource = !c.blocks.length, streamError;
  let refreshPending = false, updating;
  // Progress notifications are not payloads. Coalesce saves while a read is
  // in flight; keep the current article if an interim refresh fails.
  function refreshInProgress() {
    refreshPending = true;
    if (!updating) updating = (async () => {
      while (refreshPending && current === c && !signal.aborted) {
        refreshPending = false;
        try { await reloadPaper(c); }
        catch { /* The terminal refresh below is authoritative. */ }
      }
    })().finally(() => { updating = undefined; });
  }
  async function finish() {
    showProcessing(c, '正在同步 Mac 上已保存的正文和译文…');
    await reloadPaper(c);
    if (current === c) displayProcessing(c, confirmTranslation(job, translationCoverage(c.blocks)));
  }
  showProcessing(c, action === 'sync' ? '正在同步 Mac 上的状态…' : '正在连接 Mac 处理队列…');
  try {
    await verifyOnline(c);
    if (current !== c) return;
    if (action !== 'sync') {
      job = await post(`${c.path}/processing`, action === 'retry' ? { retry: true } : {});
      if (current !== c) return;
      if (!processingActive(job)) { await finish(); return; }
      displayProcessing(c, job);
      revision = job.revision;
    }

    try {
      await events(`${c.path}/processing/events`, signal, (kind, next) => {
        if (kind === 'error') { streamError = next.error; return; }
        if (kind !== 'processing' || current !== c) return;
        job = next;
        if (!processingActive(job)) {
          showProcessing(c, '正在同步 Mac 上已保存的正文和译文…');
          return;
        }
        displayProcessing(c, job);
        if (job.phase !== 'learning' && (refreshSource || revision !== job.revision || done !== job.translationsDone)) {
          revision = job.revision;
          done = job.translationsDone;
          refreshSource = false;
          refreshInProgress();
        }
      });
    } finally {
      refreshPending = false;
      await updating;
    }
    if (current !== c) return;
    if (streamError || !job || processingActive(job)) throw new Error(streamError || '进度连接已断开。Mac 上已接收的任务不会取消。');
    await finish();
  } catch (e) {
    if (current !== c) return;
    if (e.status === 404) showProcessing(c, '无法同步处理状态。请重启 Mac 上的新版伴侣。');
    else showProcessing(c, e.message, '同步状态', 'sync');
  } finally { c.processing = false; }
}
function position(c) {
  const top = c.flow.getBoundingClientRect().top + 8;
  for (const row of c.flow.querySelectorAll('.reflow-block')) {
    if (row.getBoundingClientRect().bottom > top) return { page: Number(row.dataset.page), blockId: row.id };
  }
}

function layOut(c) {
  const anchor = position(c);
  const offset = anchor && document.getElementById(anchor.blockId)?.getBoundingClientRect().top;
  const folded = new Set(Array.from(c.flow.querySelectorAll('details[data-note]:not([open])'), node => node.dataset.note));
  const article = el('article', 'paper-body');
  article.append(el('div', 'paper-kicker', c.blocks.length && c.layoutPdfVersion === 'stale' ? '旧版重排' : '重排阅读'),
    el('h2', 'reading-title', c.doc.translatedTitle || c.doc.title));
  if (c.doc.author) article.append(el('p', 'byline', c.doc.author));
  if (!c.blocks.length) article.append(el('p', 'notice', c.localPath
    ? '这份下载中没有正文。如果 Mac 已解析，请同步论文库。' : 'Mac 暂无可阅读的重排正文。'));
  for (const b of c.blocks) {
    const row = el('section', 'reflow-block');
    row.id = b.id; row.dataset.page = b.page; row.dataset.label = b.label;
    row.innerHTML = blockHTML(b, c.doc.id, prefs.mode, c.onlineContent ? undefined : c.revision);
    if (folded.has(b.id) && row.firstElementChild?.matches('details[data-note]')) row.firstElementChild.open = false;
    article.append(row);
  }
  c.stopFitting?.();
  c.flow.replaceChildren(article);
  const localFigure = c.localPath && !c.onlineContent && c.layoutPdfVersion === 'current' && c.layoutPdfSha256;
  c.stopFitting = fitMedia(article, localFigure ? id => {
    const { page, bounds } = c.blocks.find(b => b.id === id);
    return native('openFigure', { revision: c.revision, paper: c.doc.id, page, bounds, layoutPdfSha256: c.layoutPdfSha256 });
  } : null);
  const row = anchor && document.getElementById(anchor.blockId);
  if (row && Number.isFinite(offset)) c.flow.scrollTop += row.getBoundingClientRect().top - offset;
  c.navigator.refresh(c.blocks, prefs.mode);
}
function readingSettings(c, trigger) {
  const dialog = el('dialog', 'appearance');
  const form = el('form'); form.method = 'dialog';
  const title = el('h2', '', '阅读外观'); title.id = 'appearance-title';
  dialog.setAttribute('aria-labelledby', title.id);
  form.append(title);
  function select(label, choices, field) {
    const wrapper = el('label', 'setting'); const control = el('select');
    for (const [value, name] of Object.entries(choices)) control.add(new Option(name, value, false, prefs[field] === value));
    control.addEventListener('change', () => {
      prefs[field] = control.value;
      appearance();
      if (field === 'mode') {
        layOut(c);
        if (c.idleProcessing) showProcessing(c);
      }
    });
    wrapper.append(el('span', '', label), control); form.append(wrapper);
  }
  select('背景', themes, 'theme'); select('字体', fonts, 'font'); select('阅读方式', modes, 'mode');
  const size = el('input'); size.type = 'range'; size.min = '15'; size.max = '25'; size.value = prefs.size;
  const sizeLabel = el('label', 'setting'); const sizeText = el('span', '', `字号 ${prefs.size}`);
  size.addEventListener('input', () => { prefs.size = Number(size.value); sizeText.textContent = `字号 ${prefs.size}`; appearance(); });
  sizeLabel.append(sizeText, size); form.append(sizeLabel);
  const close = el('button', 'primary', '完成'); close.type = 'submit'; form.append(close);
  dialog.append(form); app.append(dialog);
  dialog.addEventListener('close', () => { dialog.remove(); trigger.focus(); });
  dialog.showModal();
}
function renderReader(c) {
  const theme = button('Aa', () => readingSettings(c, theme), { style: 'icon-button type-button' });
  theme.setAttribute('aria-label', '调整阅读外观');
  c.flow = el('div', 'flow');
  c.load.signal.addEventListener('abort', bindReflow(c.flow), { once: true });
  c.processingBar = el('div', 'processing-bar'); c.processingBar.hidden = true;
  c.progress = el('span'); c.progress.setAttribute('role', 'status');
  c.progressButton = button('', () => {});
  c.processingBar.append(c.progress, c.progressButton);
  c.navigator = readingNavigator(c.flow, () => position(c));
  const stale = c.layoutPdfVersion === 'stale';
  let warning = '';
  if (stale) {
    warning = c.blocks.length ? '主 PDF 已更换，下方重排与译文为旧版。' : '主 PDF 已更换，尚无新稿重排。';
    warning += c.localPath ? '请在 Mac 确认并解析现稿，再同步论文库。' : '请在 Mac 确认并解析现稿。';
  } else if (!c.localPath && c.layoutPdfVersion === 'unknown') {
    warning = '未能核对原 PDF 版本；下方重排与译文可能来自旧稿。';
  }
  app.replaceChildren(header(c.doc.translatedTitle || c.doc.title, [c.navigator.control, theme], backToLibrary));
  if (warning) app.append(el('p', 'layout-version-warning', warning));
  app.append(c.processingBar, c.flow);
  layOut(c);
  const layer = el('div', 'agent-layer');
  const sheet = el('section', 'agent-sheet'); sheet.hidden = true; sheet.setAttribute('aria-label', '论文助手');
  const handle = el('div', 'sheet-handle');
  const handleButton = button('收起论文助手', () => setSheet(c, false), { graphic: 'more', style: 'icon-button' });
  const sheetTitle = el('h2', 'sheet-title', '论文助手');
  handle.append(sheetTitle, handleButton);
  let start;
  handle.addEventListener('pointerdown', e => { start = { id: e.pointerId, y: e.clientY }; });
  handle.addEventListener('pointerup', e => { if (start?.id === e.pointerId && e.clientY - start.y > 30) setSheet(c, false); start = null; });
  handle.addEventListener('pointercancel', () => { start = null; });
  c.log = el('div', 'chat-history'); c.log.setAttribute('role', 'log'); c.log.setAttribute('aria-live', 'off');
  c.status = el('p', 'chat-status'); c.status.setAttribute('role', 'status');
  c.refresh = button('同步会话', () => syncChat(c));
  c.stop = button('停止回答', async () => {
    c.stop.disabled = true;
    try { await post(`${c.path}/assistant/${c.runId}/cancel`, {}); }
    catch (e) { c.notice = e.message; updateChat(c); }
    finally { c.stop.disabled = false; }
  });
  const actions = el('div', 'chat-actions'); actions.append(c.status, c.refresh, c.stop);
  sheet.append(handle, c.log, actions);
  c.sheet = sheet;
  const form = el('form', 'composer');
  const toggle = button('打开论文助手', () => setSheet(c, c.sheet.hidden), { graphic: 'chat', style: 'icon-button' });
  c.input = el('input'); c.input.name = 'prompt'; c.input.type = 'text'; c.input.placeholder = '问问这篇论文…'; c.input.setAttribute('aria-label', '向电脑端论文助手提问'); c.input.autocomplete = 'off'; c.input.maxLength = 6000;
  c.send = el('button', 'send'); c.send.type = 'submit'; c.send.setAttribute('aria-label', '发送问题'); c.send.innerHTML = icon('send');
  form.append(toggle, c.input, c.send);
  form.addEventListener('submit', e => { e.preventDefault(); void ask(c); });
  layer.append(sheet, form); app.append(layer);
  updateChat(c);
}
function setSheet(c, open) {
  c.sheet.hidden = !open;
  if (!open) { c.input.blur(); return; }
  updateChat(c);
}
function updateChat(c) {
  if (current !== c) return;
  const working = c.phase === 'sending' || c.phase === 'running' || c.phase === 'connecting';
  c.send.disabled = working || !!c.syncing || c.phase === 'uncertain';
  c.stop.hidden = c.phase !== 'running';
  c.refresh.hidden = working || !!c.syncing;
  c.status.textContent = c.notice || (c.syncing ? '正在同步会话…' : c.phase === 'running' ? '电脑端正在回答…' :
    c.phase === 'connecting' ? '正在连接 Mac…' : c.phase === 'sending' ? '正在提交问题…' : '');
  if (c.sheet.hidden) return;
  const atEnd = c.log.scrollHeight - c.log.clientHeight - c.log.scrollTop < 70;
  const rows = c.messages.map(m => {
    const row = el('div', m.role === 'assistant' ? 'reply' : 'question');
    if (m.role === 'assistant') row.innerHTML = formatMarkdown(m.content);
    else row.textContent = m.content;
    return row;
  });
  const partial = c.answer + c.draft;
  if (partial) { const preview = el('div', 'reply'); preview.innerHTML = formatMarkdown(partial); rows.push(preview); }
  if (!rows.length && !c.syncing) rows.push(el('p', 'notice', '提问时会附上当前阅读位置。回答由电脑上的 NeoRead 生成。'));
  c.log.replaceChildren(...rows);
  if (atEnd) c.log.scrollTop = c.log.scrollHeight;
}
async function syncChat(c) {
  if (current !== c || c.syncing || c.phase === 'sending' || c.phase === 'running') return;
  c.syncing = true; c.notice = ''; updateChat(c);
  let restart;
  try {
    await verifyOnline(c);
    if (current !== c) return;
    const snapshot = await get(`${c.path}/assistant`, c.load.signal);
    if (current !== c) return;
    c.messages = snapshot.messages.filter(m => m.role === 'user' || m.role === 'assistant');
    if (c.pendingId && c.messages.some(m => m.id === c.pendingId)) c.input.value = '';
    c.pendingId = undefined; c.answer = c.draft = ''; c.synced = true; c.phase = 'idle';
    if (snapshot.run?.status === 'running') restart = snapshot.run.id;
    else if (['failed', 'cancelled', 'interrupted'].includes(snapshot.run?.status)) c.notice = '上次回答未完成。你可以继续提问。';
  } catch (e) { if (current === c) c.notice = e.message; }
  finally { c.syncing = false; updateChat(c); }
  if (restart && current === c) void watch(c, restart);
}
async function ask(c) {
  const question = c.input.value.trim();
  if (!question || c.send.disabled || current !== c) return;
  if (new TextEncoder().encode(question).length > 16_000) { c.notice = '问题过长，请缩短后发送'; c.sheet.hidden = false; updateChat(c); return; }
  const location = c.layoutPdfVersion === 'stale' || c.layoutPdfVersion === 'unknown' ? undefined : position(c);
  c.sheet.hidden = false;
  c.input.blur();
  if (!c.synced) {
    await syncChat(c);
    if (current !== c || c.phase !== 'idle' || !c.synced) return;
  } else {
    c.phase = 'connecting'; c.notice = ''; updateChat(c);
    try { await verifyOnline(c); }
    catch (e) { c.phase = 'idle'; c.notice = e.message; updateChat(c); return; }
    if (current !== c) return;
  }
  const userMessageId = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
  c.phase = 'sending'; c.notice = ''; c.answer = c.draft = ''; c.pendingId = userMessageId;
  updateChat(c);
  try {
    const run = await post(`${c.path}/assistant`, { prompt: question, location, userMessageId });
    if (current !== c) return;
    c.input.value = ''; c.pendingId = undefined;
    c.messages = [...c.messages, { role: 'user', content: question }];
    void watch(c, run.id);
  } catch (e) {
    if (current !== c) return;
    c.phase = (e.status >= 500 || e.status === 409 || !e.status) ? 'uncertain' : 'idle';
    c.notice = e.message + (c.phase === 'uncertain' ? '。先同步会话，再决定是否重发。' : '');
    updateChat(c);
  }
}
async function watch(c, id) {
  c.watch?.abort();
  const stop = new AbortController(); c.watch = stop;
  c.runId = id; c.phase = 'running'; c.answer = c.draft = ''; updateChat(c);
  let terminal = '', notice = '', paint = 0;
  const alive = () => current === c && c.watch === stop && !stop.signal.aborted;
  const onEvent = (kind, data) => {
    if (!alive() || terminal) return;
    if (kind === 'delta') { c.draft = ''; c.answer += data.text || ''; }
    if (kind === 'draft') c.draft = (data.reset ? '' : c.draft) + (data.text || '');
    if (kind === 'done' && data.ok === true) terminal = 'done';
    if (kind === 'error') { terminal = 'error'; notice = data.error; }
    if (kind === 'disconnected') terminal = 'disconnected';
    if (!paint) paint = requestAnimationFrame(() => { paint = 0; if (alive()) updateChat(c); });
  };
  try {
    await events(`${c.path}/assistant/${id}/events`, stop.signal, onEvent);
  } catch (e) { notice = e.message; }
  if (paint) cancelAnimationFrame(paint);
  if (!alive()) return;
  c.phase = 'uncertain';
  if (terminal === 'done') {
    c.notice = '回答已保存，正在同步…'; updateChat(c);
    await syncChat(c);
  } else {
    c.notice = notice || '连接中断。请同步会话查看电脑端运行状态。';
    updateChat(c);
  }
}

window.neoBack = () => {
  const dialog = document.querySelector('dialog[open]');
  if (dialog) { if (!dialog.hasAttribute('aria-busy')) dialog.close(); return true; }
  if (current?.sheet && !current.sheet.hidden) { setSheet(current, false); return true; }
  if (screen === 'reader') { backToLibrary(); return true; }
  if (screen === 'study') { library(); return true; }
  if (screen === 'loading' && connection.paired) { void loadLocal(); return true; }
  return false;
};
appearance();
if (nativeBridge) native('state').then(state => {
  connection = state;
  return state.paired ? loadLocal() : welcome();
}).catch(welcome);
else welcome();
