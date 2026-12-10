import { brand, button, el, header, icon } from './ui.mjs';
import { readingLabels } from './library-model.mjs';

const batch = 40;
export const freshLibraryState = () => ({ view: 'all', query: '', limit: batch, top: 0, focusId: null, expanded: new Set() });
const views = new Map([['all', ['全部论文', 'book']], ['starred', ['星标', 'star']], ['reading', ['在读', 'book']],
  ['unread', ['未读', 'unread']], ['done', ['已读', 'done']], ['unfiled', ['未分类', 'folder']]]);

function paperCard(p, open) {
  const card = button('', () => open(p), { style: 'paper-card' });
  const title = p.title?.trim() || '无标题论文';
  card.dataset.paper = p.id;
  card.append(el('span', 'paper-title', title));
  if (p.translatedTitle?.trim() && p.translatedTitle.trim() !== title) card.append(el('span', 'paper-translation', p.translatedTitle));
  const foot = el('span', 'paper-foot');
  if (readingLabels.has(p.readingStatus)) foot.append(el('span', `chip chip-${p.readingStatus}`, readingLabels.get(p.readingStatus)));
  if (p.favorite) {
    const star = el('span', 'paper-star'); star.innerHTML = icon('star');
    star.setAttribute('role', 'img'); star.setAttribute('aria-label', '星标'); foot.append(star);
  }
  const meta = [p.author, p.folders?.[0]?.split('/').at(-1)].filter(Boolean).join(' · ');
  if (meta) foot.append(el('span', 'paper-meta', meta));
  if (foot.childElementCount) card.append(foot);
  return card;
}

export function renderLibrary(app, index, state, actions) {
  const notice = el('p', 'notice'); notice.setAttribute('role', 'status');
  const scroll = el('div', 'library-scroll');
  const filters = el('div', 'filters');
  const search = el('input', 'search'); search.type = 'search'; search.placeholder = '搜索标题、作者或标签';
  search.setAttribute('aria-label', search.placeholder); search.value = state.query;
  const field = el('div', 'search-field'); field.innerHTML = icon('search'); field.append(search);
  const quick = el('div', 'quick-filters'); quick.setAttribute('role', 'group'); quick.setAttribute('aria-label', '常用筛选');
  const quickButtons = new Map();
  for (const [key, label] of [['all', '全部'], ['reading', '在读'], ['starred', '星标']]) {
    const control = button(label, () => selectView(key)); quickButtons.set(key, control); quick.append(control);
  }
  filters.append(field, quick);
  const drawer = el('dialog', 'library-drawer'); drawer.id = 'library-drawer'; drawer.setAttribute('aria-labelledby', 'drawer-heading');
  const menu = button('打开论文分类', () => {
    drawNav(); drawer.showModal(); menu.setAttribute('aria-expanded', 'true');
  }, { graphic: 'sidebar', style: 'icon-button' });
  menu.setAttribute('aria-controls', drawer.id); menu.setAttribute('aria-expanded', 'false');
  drawer.addEventListener('close', () => { menu.setAttribute('aria-expanded', 'false'); if (menu.isConnected) menu.focus({ preventScroll: true }); });
  drawer.addEventListener('click', e => { if (e.target === drawer && e.clientX >= drawer.getBoundingClientRect().right) drawer.close(); });
  const close = button('收起论文分类', () => drawer.close(), { graphic: 'close', style: 'icon-button' }); close.autofocus = true;
  const title = el('h2', '', '论文库'); title.id = 'drawer-heading';
  const mark = el('div', 'drawer-brand'); mark.innerHTML = brand('drawer'); mark.append(title);
  const drawerHead = el('div', 'drawer-head'); drawerHead.append(mark, close);
  const nav = el('nav', 'drawer-nav'); nav.setAttribute('aria-label', '论文分类');
  const tools = el('div', 'drawer-tools');
  function tool(label, run) { tools.append(button(label, e => { drawer.close(); run(e.currentTarget); })); }
  if (actions.offline) {
    tool('数学知识', () => actions.study('math'));
    tool('经典论文', () => actions.study('classic'));
  }
  tool('管理 Mac 连接', actions.manage);
  drawer.append(drawerHead, nav, tools);
  const bar = header('论文库', [button(actions.offline ? '同步论文库' : '返回离线论文库', () => {
    state.top = scroll.scrollTop; (actions.offline ? actions.sync : actions.loadLocal)();
  }, { graphic: actions.offline ? 'refresh' : 'back', style: 'icon-button' })]); bar.prepend(menu);
  const summary = el('div', 'list-summary');
  const count = el('span', 'count'); count.setAttribute('role', 'status');
  summary.append(count, el('span', 'list-order', `${actions.offline ? '离线书库' : '在线书库'} · 最近打开优先`));
  const list = el('div', 'paper-list');
  const more = button('显示更多论文', () => {
    const previous = list.childElementCount; state.limit += batch;
    appendCards(previous);
    list.children[previous]?.focus({ preventScroll: true });
  }, { style: 'load-more' });
  scroll.append(summary, list, more); app.append(bar, filters, notice, scroll, drawer);
  let results = [];
  if (!views.has(state.view) && !index.folder(state.view)) Object.assign(state, { view: 'all', limit: batch, top: 0, focusId: null });

  function selectView(key) {
    if (state.view !== key) { state.view = key; resetResults(); }
    if (drawer.open) drawer.close();
  }
  function viewRow(key, label, graphic) {
    const row = button('', () => selectView(key), { style: 'drawer-row' });
    const glyph = el('span', 'drawer-icon'); glyph.innerHTML = icon(graphic);
    row.append(glyph, el('span', 'drawer-label', label), el('span', 'drawer-count', index.missingStatus(key) ? '—' : index.count(key)));
    row.setAttribute('aria-current', String(state.view === key)); return row;
  }
  function folder(node, depth) {
    const group = el('div'), line = el('div', 'drawer-folder'); line.style.setProperty('--depth', Math.min(depth, 8));
    const row = viewRow(node.key, node.title, 'folder'); row.title = node.path;
    group.append(line);
    if (node.children.length) {
      const children = el('div'); group.append(children);
      const toggle = button('', () => {
        if (!state.expanded.delete(node.key)) state.expanded.add(node.key); expand();
      }, { graphic: 'more', style: 'icon-button drawer-toggle' });
      function expand() {
        const expanded = state.expanded.has(node.key);
        children.replaceChildren(...(expanded ? node.children.map(child => folder(child, depth + 1)) : []));
        toggle.setAttribute('aria-expanded', String(expanded)); toggle.setAttribute('aria-label', `${expanded ? '收起' : '展开'}${node.title}`);
      }
      line.append(toggle, row); expand();
    } else line.append(el('span', 'drawer-spacer'), row);
    return group;
  }
  function drawNav() {
    const row = key => viewRow(key, ...views.get(key));
    nav.replaceChildren(row('all'), el('h3', '', '阅读'), row('starred'), row('reading'), row('unread'), row('done'), el('h3', '', '分类'),
      ...index.folders.map(node => folder(node, 0)));
    if (index.count('unfiled')) nav.append(row('unfiled'));
  }
  function open(p) { state.top = scroll.scrollTop; state.focusId = p.id; actions.openPaper(p); }
  function appendCards(from) {
    const end = Math.min(results.length, state.limit);
    const fragment = document.createDocumentFragment();
    for (let i = from; i < end; i++) fragment.append(paperCard(results[i], open));
    list.append(fragment); more.hidden = end >= results.length;
    more.textContent = `再显示 ${Math.min(batch, results.length - end)} 篇`;
  }
  function resetResults() { state.limit = batch; state.top = 0; state.focusId = null; render(); }
  function render() {
    const { view, query } = state;
    const label = index.folder(view)?.path.replaceAll('/', ' / ') || views.get(view)?.[0];
    bar.querySelector('h1').textContent = view === 'all' ? '论文库' : label;
    for (const [key, control] of quickButtons) control.setAttribute('aria-pressed', String(key === view));
    results = index.search(view, query);
    count.textContent = index.missingStatus(view) ? '阅读状态尚未同步' : `${results.length} 篇论文`;
    list.replaceChildren(); appendCards(0);
    if (!results.length) {
      const empty = el('section', 'shelf-empty');
      const glyph = el('span', 'empty-icon'); glyph.innerHTML = icon(query.trim() ? 'search' : 'book');
      empty.append(glyph);
      if (index.missingStatus(view)) empty.append(el('h2', '', '尚未取得阅读状态'), el('p', '', '请确认 Mac 伴侣已更新，再同步论文库。'));
      else if (query.trim()) empty.append(el('h2', '', '没有找到匹配的论文'), el('p', '', '试试较短的标题、作者名或标签。'),
        button('清除搜索', () => { state.query = search.value = ''; resetResults(); search.focus(); }));
      else if (!index.count('all')) empty.append(el('h2', '', 'Mac 论文库还没有 PDF'), el('p', '', '在 Mac 的 NeoRead 导入论文后，可以重新同步。'));
      else empty.append(el('h2', '', '这里还没有论文'), el('p', '', '分类、星标和阅读状态与 Mac 同步。'));
      if (view !== 'all') empty.append(button('查看全部论文', () => { state.query = search.value = ''; selectView('all'); }));
      list.append(empty);
    }
    scroll.scrollTop = state.top;
    if (state.focusId) [...list.children].find(node => node.dataset.paper === state.focusId)?.focus({ preventScroll: true });
  }
  search.addEventListener('input', () => { state.query = search.value; resetResults(); });
  render();
}
