const art = {
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  book: '<path d="M12 6c-2.5-2-5.5-2-9-1v14c3.5-1 6.5-1 9 1 2.5-2 5.5-2 9-1V5c-3.5-1-6.5-1-9 1Zm0 0v14"/>',
  scan: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3M3 12h18"/>',
  link: '<path d="M10 13.5 14 10m-6 5-1.5 1.5a3.5 3.5 0 1 0 5 5l4-4a3.5 3.5 0 0 0 0-5m.5-3.5L17.5 7a3.5 3.5 0 0 0-5-5l-4 4a3.5 3.5 0 0 0 0 5"/>',
  back: '<path d="m14 6-6 6 6 6"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5m-4-1a7 7 0 0 1 12-5l3 4M4 14l3 4a7 7 0 0 0 12-5"/>',
  chat: '<path d="M6 17H4l1.3-3A7.5 7.5 0 1 1 8 18.3L6 20v-3Zm3-6h6m-6 3h4"/>',
  send: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  more: '<path d="m8 10 4 4 4-4"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m-4-11h2m-2 4h2"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/>',
  star: '<path d="m12 3 2.8 5.7 6.3.9-4.5 4.4 1 6.3-5.6-3-5.6 3 1-6.3-4.5-4.4 6.3-.9Z"/>',
  unread: '<circle cx="12" cy="12" r="8"/>',
  done: '<circle cx="12" cy="12" r="8"/><path d="m9 12 2 2 4-4"/>',
  close: '<path d="m6 6 12 12m0-12L6 18"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.5 3.9 5.5 3.9 9s-1.3 6.5-3.9 9c-2.6-2.5-3.9-5.5-3.9-9S9.4 5.5 12 3Z"/>',
  translate: '<path d="M4 6h9M8.5 4v2m3 0c-.5 3.5-3 6.5-6.5 8m1.5-5c1 2.2 3 4 5.5 5M13 20l4-9 4 9m-6.6-2.5h5.2"/>',
  sparkle: '<path d="M12 3c.6 4.5 2.5 6.4 7 7-4.5.6-6.4 2.5-7 7-.6-4.5-2.5-6.4-7-7 4.5-.6 6.4-2.5 7-7Z"/>',
};
// Same artwork as the Android launcher icon.
export function brand(uid) {
  return `<svg class="brand" viewBox="0 0 108 108" aria-hidden="true"><defs><linearGradient id="brand-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4A8368"/><stop offset="1" stop-color="#1E4232"/></linearGradient></defs>` +
    `<rect width="108" height="108" rx="27" fill="url(#brand-${uid})"/>` +
    '<path fill="#0F281C" fill-opacity=".28" d="M24.5 42.5C35 39 47 40 54 44.5 61 40 73 39 83.5 42.5v34C72 73.1 61 74.1 54 78.9 47 74.1 36 73.1 24.5 76.5Z"/>' +
    '<path fill="#A8CDB4" d="M24.5 39C35 35.5 47 36.5 54 41 61 36.5 73 35.5 83.5 39v34C72 69.6 61 70.6 54 75.4 47 70.6 36 69.6 24.5 73Z"/>' +
    '<path fill="#F6FAF1" d="M53.3 41C47 36.6 37 35.4 27 38.6V69C37 65.8 47 67 53.3 71.4Z"/>' +
    '<path fill="#E1EDDC" d="M54.7 41C61 36.6 71 35.4 81 38.6V69C71 65.8 61 67 54.7 71.4Z"/>' +
    '<path fill="none" stroke="#3A6B52" stroke-opacity=".5" stroke-width="1.6" stroke-linecap="round" d="M32 46H47M32 51H49M32 56H46.5M32 61H48M60 51.5H76M60 56.5H72M60 61.5H76"/>' +
    '<path fill="none" stroke="#E5A93C" stroke-width="2.2" stroke-linecap="round" d="M60 46H73"/>' +
    '<path fill="#F2BE55" d="M74 25Q74.8 29.2 79 30Q74.8 30.8 74 35Q73.2 30.8 69 30Q73.2 29.2 74 25Z"/></svg>';
}
export function icon(name) { return `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${art[name]}</svg>`; }
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
export function button(label, click, { graphic, style } = {}) {
  const b = el('button', style, graphic ? null : label);
  b.type = 'button';
  if (graphic) { b.setAttribute('aria-label', label); b.title = label; b.innerHTML = icon(graphic); }
  b.addEventListener('click', click);
  return b;
}
export function header(title, controls = [], back) {
  const bar = el('header', 'topbar');
  if (back) bar.append(button('返回文库', back, { graphic: 'back', style: 'icon-button' }));
  bar.append(el('h1', 'bar-title', title), ...controls);
  return bar;
}
