import { el } from '../../reader/ui.mjs';
import { penTools } from './palette.mjs';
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
  if (marker || stroke.tool === 'ball') {
    ctx.lineWidth = width*w;
    const [x,y] = points[Math.max(first-1,0)];
    ctx.beginPath(); ctx.moveTo(x*w,y*h);
    for (let i=first;i<points.length;i++) ctx.lineTo(points[i][0]*w,points[i][1]*h);
    ctx.stroke(); return;
  }
  for (let i = first; i < points.length; i++) {
    const [x,y,p] = points[i], [a,b,q] = points[i-1] ?? points[i];
    const pressure = (p+q)/2;
    ctx.lineWidth = width*w*(stroke.tool==='brush' ? .12 + pressure*pressure*2.4 : .4 + pressure*1.2);
    ctx.beginPath(); ctx.moveTo(a*w,b*h); ctx.lineTo(x*w,y*h); ctx.stroke();
  }
}

export function createInk(host, key, strokes, say) {
  const bar = el('div','penbar'), undo = [], redo = [];
  let tool = 'pen', active, palmUntil = 0, touch;
  const tools = penTools(bar,select,()=>move(undo,redo),()=>move(redo,undo));
  const {previous,next}=tools;
  function select(value) {
    finish(); tool = value;
    host.classList.toggle('writing', value !== 'read');
    tools.change(value);
  }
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
  function observe(page, visible) {
    if (!visible && active && page.contains(active.node)) finish();
    for (const n of page.querySelectorAll('[data-anchor]')) {
      if (visible) resize.observe(n); else resize.unobserve(n);
    }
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
      const radius = tool==='erase' ? tools.settings().width/2 : 10;
      const keep = list.filter(s => !hits(s.points,x,y,w,h,radius+s.width*w/2));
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
      tool, marker, color:tools.settings().color+(marker?'66':''), width:tools.settings().width/rect.width, points:[]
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
  return { bar, observe, finish, close() { finish(); resize.disconnect(); } };
}
