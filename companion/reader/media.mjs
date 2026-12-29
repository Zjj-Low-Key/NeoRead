const assets = '.formula-body, .katex-display, table, img, .inline-math';

export function fitMedia(article, openImage) {
  const inlines = [];
  // A numbered formula or table owns its contents, including any nested math.
  for (const node of article.querySelectorAll(assets)) {
    if (node.parentElement.closest(assets)) continue;
    const inline = node.matches('.inline-math');
    const raster = node.matches('img, .formula-body:has(> img)');
    const tag = inline || node.parentElement.matches('p') ? 'span' : 'div';
    const frame = document.createElement(tag);
    frame.className = `media-frame${inline ? ' media-inline' : ''}${raster ? ' media-image' : ''}`;
    const scroll = document.createElement(tag);
    scroll.className = 'media-scroll';
    const object = document.createElement(tag);
    object.className = 'media-object';
    const row = node.closest('.reflow-block');
    const title = node.matches('img') ? (row?.dataset.label === 'table' ? '表格' : '图片')
      : node.matches('table') ? '表格' : '公式';
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'media-open';
    const number = node.closest('.formula')?.querySelector('.formula-number')?.textContent;
    const detail = raster && openImage;
    const label = inline ? '放大行内公式' : `放大${title}`;
    trigger.setAttribute('aria-label', label);
    if (!detail) trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.title = label;
    trigger.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8.5" cy="8.5" r="4.5"/><path d="m12 12 4.5 4.5M6 8.5h5m-2.5-2.5v5"/></svg>';
    let opening = false;
    const open = async () => {
      if (opening) return;
      let notice = raster ? '未能确认高清图表的位置，当前显示缩略图。' : '';
      if (detail) {
        opening = true;
        try { await detail(row.id); return; }
        catch (e) { notice = `${e.message} 当前显示缩略图。`; }
        finally { opening = false; }
      }
      if (trigger.isConnected) preview(object, title, number, trigger, raster, notice);
    };
    trigger.addEventListener('click', open);
    if (raster) scroll.addEventListener('click', open);
    node.replaceWith(frame);
    object.append(node);
    scroll.append(object);
    frame.append(scroll, trigger);
    if (inline) {
      const column = frame.closest('li, p, blockquote, h2, h3, h4, h5, h6') || row;
      inlines.push({ object, frame, column });
    } else if (!raster) scroll.tabIndex = 0;
  }
  if (!inlines.length) return () => {};
  function fitInline() {
    const widths = new Map();
    const wide = inlines.map(({ object, column }) => {
      let width = widths.get(column);
      if (width === undefined) {
        const style = getComputedStyle(column);
        width = column.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        widths.set(column, width);
      }
      return object.getBoundingClientRect().width > width;
    });
    inlines.forEach(({ frame }, i) => {
      frame.classList.toggle('media-wide', wide[i]);
      frame.firstElementChild.tabIndex = wide[i] ? 0 : -1;
    });
  }
  fitInline();
  const observer = new ResizeObserver(fitInline);
  observer.observe(article);
  for (const { object } of inlines) observer.observe(object);
  return () => observer.disconnect();
}

const clamp = (v, low, high) => Math.max(low, Math.min(high, v));

function preview(object, title, number, trigger, raster, notice) {
  const dialog = document.createElement('dialog');
  dialog.className = 'media-preview';
  dialog.setAttribute('aria-labelledby', 'media-title');
  dialog.innerHTML = `<div class="preview-toolbar">
    <button type="button" class="preview-close" autofocus>关闭</button><h2 id="media-title"></h2>
    <button type="button" class="preview-out" aria-label="缩小">−</button>
    <button type="button" class="preview-reset" aria-label="适应屏幕">适应</button>
    <button type="button" class="preview-in" aria-label="放大">＋</button>
  </div><div class="preview-stage" tabindex="0" aria-label="双指缩放、拖动，或用方向键移动预览"></div>`;
  dialog.querySelector('h2').textContent = `${title}${number ? ` ${number}` : ''}${raster ? '缩略图' : '预览'}`;
  if (notice) {
    const status = document.createElement('p');
    status.className = 'preview-notice';
    status.textContent = notice;
    dialog.querySelector('.preview-toolbar').after(status);
  }
  const stage = dialog.querySelector('.preview-stage');
  const content = object.cloneNode(true);
  for (const formula of content.querySelectorAll('.inline-math')) {
    formula.replaceWith(...formula.childNodes);
  }
  const image = content.querySelector('img');
  if (image) { image.loading = 'eager'; image.draggable = false; }
  stage.append(content);
  const minus = dialog.querySelector('.preview-out');
  const plus = dialog.querySelector('.preview-in');
  const points = new Map();
  const maximum = raster ? 1 : 8;
  let width, height, vw, vh, scale = 1, minimum = 1, x = 0, y = 0;
  const bound = (p, size, view) => size <= view ? (view - size) / 2 : clamp(p, view - size, 0);
  function paint() {
    x = bound(x, width * scale, vw);
    y = bound(y, height * scale, vh);
    content.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    minus.disabled = scale <= minimum;
    plus.disabled = scale >= maximum;
  }
  function fit() {
    width = Math.max(1, content.offsetWidth, content.scrollWidth);
    height = Math.max(1, content.offsetHeight, content.scrollHeight);
    vw = stage.clientWidth; vh = stage.clientHeight;
    minimum = Math.min(1, Math.max(1, vw - 24) / width, Math.max(1, vh - 24) / height);
    scale = minimum; x = y = 0;
    paint();
  }
  function zoom(next, from, to = from) {
    next = clamp(next, minimum, maximum);
    const ratio = next / scale;
    x = to.x - (from.x - x) * ratio;
    y = to.y - (from.y - y) * ratio;
    scale = next;
    paint();
  }
  const center = () => ({ x: vw / 2, y: vh / 2 });
  const point = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const gesture = () => {
    const [a, b] = points.values();
    return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) }
      : { ...a, distance: 1 };
  };
  stage.addEventListener('pointerdown', e => {
    if (e.button !== 0 || points.size === 2) return;
    stage.setPointerCapture(e.pointerId);
    points.set(e.pointerId, point(e));
  });
  stage.addEventListener('pointermove', e => {
    if (!points.has(e.pointerId)) return;
    const before = gesture();
    points.set(e.pointerId, point(e));
    const after = gesture();
    zoom(scale * after.distance / before.distance, before, after);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(event, e => points.delete(e.pointerId));
  }
  stage.addEventListener('keydown', e => {
    switch (e.key) {
      case 'ArrowLeft': x += 40; break;
      case 'ArrowRight': x -= 40; break;
      case 'ArrowUp': y += 40; break;
      case 'ArrowDown': y -= 40; break;
      default: return;
    }
    e.preventDefault(); paint();
  });
  minus.onclick = () => zoom(scale / 1.6, center());
  plus.onclick = () => zoom(scale * 1.6, center());
  dialog.querySelector('.preview-reset').onclick = fit;
  dialog.querySelector('.preview-close').onclick = () => dialog.close();
  const observer = new ResizeObserver(fit);
  dialog.addEventListener('close', () => {
    observer.disconnect(); dialog.remove();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }, { once: true });
  document.querySelector('#app').append(dialog);
  dialog.showModal();
  fit();
  observer.observe(stage);
  observer.observe(content);
}
