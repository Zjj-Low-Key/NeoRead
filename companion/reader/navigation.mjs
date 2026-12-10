import { button, el } from './ui.mjs';

// Use the actual reflow order, not PDF page totals (a partially parsed PDF may have gaps).
export function navigationItems(blocks, mode = 'both') {
  const pages = new Map(), sections = [];
  const clean = value => (value || '').trim().replace(/^#{1,6}\s+/, '').replace(/\s+/gu, ' ');
  blocks.forEach((b, index) => {
    if (!Number.isSafeInteger(b.page) || b.page < 1 || !b.id) return;
    if (!pages.has(b.page)) pages.set(b.page, { page: b.page, id: b.id });
    if (b.label !== 'paragraph_title') return;
    const source = clean(b.text);
    const t = b.translation;
    const target = mode !== 'source' && ['complete', 'failed'].includes(t?.status) ?
      t.sentences?.map(s => clean(s.target)).filter(Boolean).join(' ') : '';
    const title = target || source;
    if (title) sections.push({ id: b.id, page: b.page, index, title });
  });
  return { pages, sections };
}

export function readingNavigator(flow, locate) {
  let blocks = [], mode, dialog, draw;
  const control = button('打开阅读导航', open, { graphic: 'list', style: 'icon-button' });
  control.setAttribute('aria-haspopup', 'dialog');
  function open() {
    if (dialog || !blocks.length) return;
    dialog = el('dialog', 'reading-nav'); dialog.setAttribute('aria-labelledby', 'nav-title');
    const title = el('h2', '', '阅读导航'); title.id = 'nav-title';
    const close = button('关闭阅读导航', () => dialog.close(), { graphic: 'close', style: 'icon-button' }); close.autofocus = true;
    const head = el('header', 'nav-head'); head.append(title, close);
    const page = el('select'); page.setAttribute('aria-label', '选择原文页码');
    const jump = button('跳转', () => go(page.value));
    const pageRow = el('div', 'page-jump'); pageRow.append(el('span', '', '原文页码'), page, jump);
    const summary = el('p', 'nav-summary');
    const list = el('nav', 'section-list'); list.setAttribute('aria-label', '正文章节');
    const body = el('div', 'nav-body'); body.append(summary, pageRow, el('h3', '', '章节'), list);
    dialog.append(head, body);
    let destination, oldItems;
    function go(id) {
      const target = document.getElementById(id);
      if (target && flow.contains(target)) { destination = id; dialog.close(); }
    }
    draw = () => {
      const { pages, sections } = navigationItems(blocks, mode), here = locate();
      const current = blocks.findIndex(b => b.id === here?.blockId);
      const active = sections.filter(item => item.index <= current).at(-1);
      summary.textContent = `当前第 ${here?.page || pages.keys().next().value} 页 · 已载入 ${pages.size} 页正文`;
      const items = JSON.stringify([[...pages.values()], sections, active?.id]);
      if (items === oldItems) return;
      const chosen = page.value;
      const focused = document.activeElement?.dataset.section;
      page.replaceChildren(...[...pages.values()].map(p => new Option(`第 ${p.page} 页`, p.id, false, p.page === here?.page)));
      if (oldItems && [...page.options].some(o => o.value === chosen)) page.value = chosen;
      list.replaceChildren(...sections.map(s => {
        const row = button('', () => go(s.id), { style: 'section-row' }); row.dataset.section = s.id;
        if (active === s) row.setAttribute('aria-current', 'location');
        row.append(el('span', 'section-title', s.title), el('span', 'section-page', `第 ${s.page} 页`)); return row;
      }));
      if (!sections.length) list.append(el('p', 'nav-empty', '已载入的正文没有章节标题，可以按页跳转。'));
      if (focused) [...list.children].find(row => row.dataset.section === focused)?.focus({ preventScroll: true });
      oldItems = items;
    };
    dialog.addEventListener('close', () => {
      dialog.remove(); dialog = draw = null;
      if (!control.isConnected) return;
      const row = destination && document.getElementById(destination);
      if (row && flow.contains(row)) {
        row.tabIndex = -1; row.focus({ preventScroll: true });
        flow.scrollTop += row.getBoundingClientRect().top - flow.getBoundingClientRect().top - 8;
      } else control.focus({ preventScroll: true });
    }, { once: true });
    draw(); flow.parentNode.append(dialog); dialog.showModal();
  }
  return { control, refresh(next, nextMode) {
    blocks = next; mode = nextMode; control.disabled = !blocks.length;
    if (dialog?.open) { if (blocks.length) draw(); else dialog.close(); }
  } };
}
