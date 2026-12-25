import { button, el } from '../../reader/ui.mjs';
import { save } from './vault.mjs';

// Distances are measured in screen pixels, not fractions of a tall paragraph.
export function hits(points, x, y, w, h, radius) {
  return points.some(([u,v], i) => {
    const [a,b] = points[i-1] ?? points[i];
    const dx = (u-a)*w, dy = (v-b)*h;
    const px = x-a*w, py = y-b*h;
    const t = Math.max(0, Math.min(1, (px*dx+py*dy)/(dx*dx+dy*dy || 1)));
    return Math.hypot(px-t*dx,py-t*dy) <= radius;
  });
}

function draw(ctx, stroke, first = 0) {
  const { points, color, width, marker } = stroke;
  const { width:w, height:h } = ctx.canvas;
  ctx.strokeStyle = color; ctx.lineCap = 'round';
  for (let i = first; i < points.length; i++) {
    const [x,y,p] = points[i], [a,b,q] = points[i-1] ?? points[i];
    ctx.lineWidth = width * w * (marker ? 1 : .4 + (p+q)*.6);
    ctx.beginPath(); ctx.moveTo(a*w,b*h); ctx.lineTo(x*w,y*h); ctx.stroke();
  }
}

export function createInk(host, key, strokes, say) {
  const bar = el('div','penbar'), undo = [], redo = [];
  const tools = new Map(), colors = ['#1662dd','#222426','#cd384b','#17815d'];
  let tool = 'pen', active, palmUntil = 0, touch;
  const previous = button('撤销', () => move(undo, redo));
  const next = button('重做', () => move(redo, undo));
  const color = el('select'), width = el('select');
  color.setAttribute('aria-label','笔色'); width.setAttribute('aria-label','粗细');
  ['蓝色','墨黑','朱红','松绿'].forEach((name,i)=>color.add(new Option(name,colors[i])));
  [1.5, 2.5, 4].forEach((size,i)=>width.add(new Option(['细','中','粗'][i],size,i===1,i===1)));
  function select(value) {
    finish(); tool = value;
    host.classList.toggle('writing', value !== 'read');
    for (const [name, b] of tools) b.setAttribute('aria-pressed',String(name === value));
  }
  for (const [name, title] of Object.entries({read:'浏览', pen:'钢笔', marker:'荧光笔', erase:'橡皮'})) {
    const b = button(title, () => select(name)); tools.set(name,b); bar.append(b);
  }
  bar.append(color,width,previous,next);
  function update() {
    previous.disabled = !undo.length;
    next.disabled = !redo.length;
  }
  function paint(node) {
    const list = strokes[node.dataset.anchor] ?? [];
    let layer = node.querySelector(':scope > canvas.ink');
    if (!list.length && active?.node !== node) { layer?.remove(); return; }
    if (!layer) { layer = el('canvas','ink'); node.append(layer); }
    const {width:w, height:h} = node.getBoundingClientRect();
    const scale = Math.min(devicePixelRatio, 4096 / Math.max(w,h,1));
    layer.width = Math.max(1,Math.round(w*scale)); layer.height = Math.max(1,Math.round(h*scale));
    const ctx = layer.getContext('2d');
    for (const item of list) draw(ctx,item);
    return ctx;
  }
  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) if (target !== active?.node) paint(target);
  });
  function refresh() {
    finish(); resize.disconnect();
    for (const n of host.querySelectorAll('[data-anchor]')) resize.observe(n);
  }
  function commit(anchor, list) {
    if (list.length) strokes[anchor] = list;
    else delete strokes[anchor];
    update();
    // Save each completed gesture, not a debounced write on application exit.
    save(key, strokes).catch(() => say('批注保存失败，请检查平板存储空间',true));
  }
  function move(from,to) {
    finish(); const step = from.pop(); if (!step) return;
    const { anchor, before } = step;
    to.push({ anchor, before:strokes[anchor] ?? [] });
    commit(anchor, before);
    for (const node of host.querySelectorAll('[data-anchor]')) if (node.dataset.anchor === anchor) paint(node);
  }
  function finish() {
    if (!active) return;
    const { node, before, stroke } = active;
    const anchor = node.dataset.anchor;
    active = null; palmUntil = performance.now() + 240;
    if (stroke || before !== strokes[anchor] && before.length) {
      undo.push({ anchor, before }); if (undo.length > 60) undo.shift();
      redo.length = 0;
      commit(anchor, stroke ? [...before,stroke] : strokes[anchor]);
    }
    paint(node);
  }
  function sample(event) {
    const { node, stroke, rect, ctx } = active;
    const {left,top,width:w,height:h} = rect;
    const x = event.clientX-left, y = event.clientY-top;
    if (stroke) {
      const index = stroke.points.length;
      stroke.points.push([x/w,y/h,event.pressure || .5]);
      draw(ctx,stroke,index);
    } else {
      const id = node.dataset.anchor, list = strokes[id];
      if (!list?.length) return;
      const keep = list.filter(s => !hits(s.points,x,y,w,h,10+s.width*w/2));
      if (keep.length !== list.length) { strokes[id] = keep; paint(node); }
    }
  }
  host.onpointerdown = e => {
    if (tool === 'read' || active) return;
    if (e.pointerType === 'touch') {
      if (performance.now() > palmUntil && e.isPrimary) touch = { id:e.pointerId, y:e.clientY };
      return;
    }
    if (e.pointerType !== 'pen') return;
    const node = e.target.closest('[data-anchor]'); if (!node) return;
    touch = null; e.preventDefault(); host.setPointerCapture(e.pointerId);
    const rect = node.getBoundingClientRect(), marker = tool === 'marker';
    const stroke = tool === 'erase' || e.button === 5 || (e.buttons & 32) ? null : {
      marker, color:marker ? '#ffcb1266' : color.value, width:Number(width.value)*(marker ? 6 : 1)/rect.width, points:[]
    };
    active = { id:e.pointerId, node, stroke, rect, before:strokes[node.dataset.anchor] ?? [] };
    active.ctx = paint(node);
    sample(e);
  };
  host.onpointermove = e => {
    if (touch?.id === e.pointerId && !active && tool !== 'read') {
      host.scrollTop += touch.y - e.clientY; touch.y = e.clientY;
    }
    if (active?.id !== e.pointerId) return;
    const points = e.getCoalescedEvents?.();
    if (points?.length) points.forEach(sample); else sample(e);
  };
  host.onpointerup = host.onpointercancel = host.onlostpointercapture = e => {
    if (e.pointerId === active?.id) finish();
    if (e.pointerId === touch?.id) touch = null;
  };
  select(tool); update();
  return { bar, refresh, finish, close() { finish(); resize.disconnect(); } };
}
