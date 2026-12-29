import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { el } from '../../reader/ui.mjs';
import { noteSidebar } from './notes.mjs';
import { divider, selectablePage } from './parallel.mjs';
import { sentenceFocus } from './focus.mjs';
import { readingOrder, blockHTML } from '../../reader/reflow.mjs';
import { bindReflow } from '../../reader/interactions.mjs';
import { translationCoverage } from '../../reader/translation-state.mjs';
import { asset, load, json, resumePage, savePage } from './vault.mjs';
import { createInk } from './ink.mjs';
import { linkedScrollTop, middleScroll, paperZoom } from './zoom.mjs';
import { pdfDetail } from './pdf-detail.mjs';
import { glyph, stationery } from './palette.mjs';

GlobalWorkerOptions.workerSrc = '/worker.mjs';
// ArkWeb resizes the viewport for the keyboard. Only a real screen rotation
// or a change of window width should switch the paper's reading layout.
const wide = () => innerWidth >= 760 && screen.width > screen.height;
const names = { pdf:'原文', split:'双栏对照', both:'段落对照', source:'重排', translation:'译文' };

export async function read(app, paper, entry, home, say, alive) {
  const key = entry.pdf.hash, base = `/papers/${paper.id}`;
  const change = fraction => { if (alive()) app.querySelector('.wait').textContent = `正在下载 PDF · ${Math.round(fraction*100)}%`; };
  const data = paper.local ? await load(key) : await asset(base+'/pdf',entry.pdf,change);
  if (!alive()) return;
  const job = getDocument({ data, enableHWA:true, isEvalSupported:false, cMapUrl:'/cmaps/', cMapPacked:true, standardFontDataUrl:'/standard_fonts/', wasmUrl:'/wasm/' });
  const inkKey = 'ink:'+key;
  const [pdf, notes, last] = await Promise.all([job.promise, load(inkKey), resumePage(key,paper,entry.libraryId)]).catch(error => {
    void job.destroy(); throw error;
  });
  let snapshot;
  if (entry.reading && alive()) {
    try { snapshot = json(await asset(base+'/reading',entry.reading)); }
    catch (e) { if (alive()) say(`原文可读，未能加载译文：${e.message}`); }
  }
  if (!alive()) { void job.destroy(); return; }
  const stale = snapshot?.layoutPdfVersion === 'stale' || (snapshot?.layoutPdfSha256 && snapshot.layoutPdfSha256 !== key);
  if (stale) say('Mac 的解析结果属于旧版 PDF，请重新解析后同步。');
  const blocks = readingOrder(stale ? [] : snapshot?.blocks ?? []);
  const coverage = translationCoverage(blocks);
  const modes = {};
  function mode() {
    if (!blocks.length) return 'pdf';
    const landscape = wide();
    return modes[landscape] ?? (landscape ? 'split' : 'both');
  }
  const toolbar = el('header','actions sheet'), controls = el('div','segment'), flow = el('section','flow');
  const title = el('strong','doc-title',paper.title);
  const num = el('input'); num.type = 'number'; num.min=1; num.max=pdf.numPages; num.setAttribute('aria-label','跳转页码');
  const previous = glyph('previous','上一页',()=>turn(page-1));
  const next = glyph('next','下一页',()=>turn(page+1));
  const pagebar = el('div','pagebar');
  pagebar.append(previous,num,el('span','',`/ ${pdf.numPages}`),next);
  const panes=el('div','reading-panes');
  const ink = createInk(panes, inkKey, notes ?? {},say);
  const unbindReflow = bindReflow(panes,say);
  const detail=pdfDetail(flow,()=>say('高清绘制失败，暂时保留原始预览。'));
  const bars=[];
  const middle=middleScroll(panes,ink);
  let syncEnabled=false, driving, syncPending=false;
  function stopSync() {
    driving=undefined;
    syncPending=false;
  }
  function drive(side) {
    if (!syncEnabled || right.port.hidden || side.zoom.moving || !ink.acceptTouch()) return;
    driving=side;
    side.top=side.port.scrollTop;
  }
  function pane(port,label) {
    const stack=el('div','page-stack');
    port.append(stack);
    port.setAttribute('aria-label',label);
    const zoom=paperZoom(port,stack,ink,port===flow ? detail : undefined);
    zoom.reset.setAttribute('aria-label',label+'恢复适宽');
    const reset=el('div','pane-reset');
    reset.append(zoom.reset); bars.push(reset);
    const side={port,stack,zoom,reset,changes:new Map()};
    function activate() {
      if (active!==side) stopSync();
      active=side;
      (side===left ? right : left).zoom.interrupt();
    }
    port.onpointerdown=e=>{
      activate();
      if (e.pointerType==='mouse' && e.button===0 && e.target===port) drive(side);
      if (e.button===1) side.top=port.scrollTop;
    };
    port.onwheel=e=>{
      activate();
      if (e.ctrlKey) stopSync();
      else if (e.deltaY) drive(side);
    };
    port.addEventListener('touchmove',e=>{
      if (e.touches.length===1 && active===side && driving!==side) drive(side);
    },{passive:true,capture:true});
    port.onkeydown=e=>{
      if (e.target===port && ['ArrowDown','ArrowUp','PageDown','PageUp','Home','End',' '].includes(e.key)) {
        activate(); drive(side);
      }
    };
    port.onscrollend=()=>{ if (driving===side) driving=undefined; };
    port.onscroll=e=>{
      if (zoom.moving) return;
      if (side.changes.size) applyVisibility(side);
      if (side===active) {
        // Zoom commits also dispatch scroll to refresh the visible page.
        // Only real vertical movement in the input pane drives its peer.
        if (!e.isTrusted) stopSync();
        else if (syncEnabled && !right.port.hidden && (driving===side || middle.port===port) && side.top!==port.scrollTop) {
          side.top=port.scrollTop;
          syncPending=true;
        }
        if (!frame) frame=requestAnimationFrame(align);
      }
      if (side===left) scheduleDetail();
    };
    panes.append(port);
    return side;
  }
  const left=pane(flow,'原文'), right=pane(el('section','flow'),'译文');
  let active=left, frame;
  panes.append(...bars);
  const handle=divider(panes,ink);
  const showPen = glyph('annotate','批注',()=>{
    ink.bar.hidden = !ink.bar.hidden;
    if (ink.bar.hidden) ink.bar.querySelector('button').click();
    else ink.bar.querySelectorAll('button')[1].click();
    showPen.setAttribute('aria-pressed',String(!ink.bar.hidden));
  });
  showPen.setAttribute('aria-pressed','true');
  const workspace=el('div','reader-workspace');
  const sidebar=noteSidebar(key,say);
  toolbar.append(glyph('back','返回书库',home),title,pagebar,controls);
  const sync=glyph('sync','开启同步滚动',()=>setSync(!syncEnabled));
  toolbar.append(sync);
  function setSync(enabled) {
    stopSync();
    syncEnabled=enabled;
    sync.setAttribute('aria-pressed',String(enabled));
    sync.title=enabled ? '关闭同步滚动' : '开启同步滚动';
    sync.setAttribute('aria-label',sync.title);
  }
  const appearance=stationery(panes,toolbar,key=>{
    focus.clear();
    if (key==='syncScroll') setSync(appearance.prefs.syncScroll);
  });
  setSync(appearance.prefs.syncScroll);
  toolbar.append(showPen,sidebar.toggle);
  workspace.append(panes,sidebar.panel,ink.bar,ink.swatches);
  const rows=new WeakMap(), pages=new Map();
  const manual=new Set();
  function counterpart(spread) {
    if (!spread.matches('.split')) return;
    const other=spread.parentElement===left.stack ? right : left;
    return other.stack.children[Number(spread.dataset.page)-1];
  }
  const focus=sentenceFocus(panes,ink,appearance.prefs,rows,pages,counterpart,async (spread,range)=>{
    stopSync();
    const peer=counterpart(spread);
    for (const old of manual) {
      if (old!==peer && old!==spread && !range?.intersectsNode(spread.parentElement.children[Number(old.dataset.page)-1])) remove(old);
    }
    if (!live.has(peer)) manual.add(peer);
    await Promise.all([mount(peer),mount(spread)]);
    return peer;
  },(doc,columnFraction,source,translation,behavior)=>{
    // Match desktop parallel reading: fit the text column, capped at 200%
    // of PDF.js's 96 dpi size. Center each side using its own line heights.
    const pageWidth=live.get(doc.parentElement).pdfWidth;
    const maxWidth=pageWidth*(96/72)*2*columnFraction;
    // Measure both before changing either layout, then land together.
    const a=left.zoom.planCenter(source,maxWidth);
    const b=right.zoom.planCenter(translation);
    const ms=behavior==='smooth' ? Math.max(a.ms,b.ms) : 0;
    a.run(ms);
    b.run(ms);
  });
  // Keep the pane and focal point from the start of the native gesture,
  // even if its preview moves a page boundary underneath the cursor.
  let trackpad;
  window.readerPinch=(phase,ratio,x,y)=>{
    if (phase==='start') {
      middle.stop(); stopSync();
      trackpad?.endPinch(true);
      trackpad=undefined;
      const port=document.elementFromPoint(x,y)?.closest('.flow');
      if (!port || !panes.contains(port)) return;
      focus.cancel();
      active=port===left.port ? left : right;
      (active===left ? right : left).zoom.interrupt();
      if (active.zoom.startPinch(x,y)) trackpad=active.zoom;
    }
    if (phase==='start' || phase==='update') trackpad?.scalePinch(ratio);
    else {
      trackpad?.endPinch(phase==='cancel');
      trackpad=undefined;
    }
  };
  app.replaceChildren(toolbar,workspace);
  const dismiss = event => {
    stopSync();
    if (!appearance.anchor.contains(event.target) && !appearance.panel.contains(event.target)) appearance.close();
    if (!event.target.closest('.swatches,.ink-color')) {
      for (const panel of app.querySelectorAll('.swatches')) panel.hidden=true;
    }
  };
  function back() {
    if (middle.port) { middle.stop(); return; }
    const swatch=app.querySelector('.swatches:not([hidden])');
    if (swatch) swatch.hidden=true;
    else if (!appearance.panel.hidden) appearance.close();
    else if (!sidebar.panel.hidden) sidebar.toggle.click();
    else home();
  }
  const escape = event => {
    if (event.key==='Escape' && !event.defaultPrevented && !event.isComposing && (!appearance.panel.hidden || !sidebar.panel.hidden || app.querySelector('.swatches:not([hidden])'))) back();
  };
  window.goBack=back;
  app.addEventListener('pointerdown',dismiss,true);
  document.addEventListener('keydown',escape);
  let page = Math.min(pdf.numPages,last || 1), oldWidth = panes.clientWidth;
  const live = new Map();
  for (const block of blocks) {
    if (!pages.has(block.page)) pages.set(block.page,[]);
    pages.get(block.page).push(block);
  }
  num.onchange = () => turn(num.valueAsNumber);
  num.onkeydown = e => { if (e.key === 'Enter') num.blur(); };
  const images = new Map(entry.images?.map(image=>[image.id,image]));
  async function figure(img,id,state) {
    try {
      const data = await asset(`${base}/images/${id}`,images.get(id));
      if (state.closed) return;
      img.src = URL.createObjectURL(new Blob([data],{type:'image/png'})); state.urls.push(img.src);
    } catch { if (!state.closed) img.replaceWith(el('small','', '图表暂不可用，请连接 Mac 重试')); }
  }
  function reflow(selected, state, number) {
    const article=el('article','paper-body');
    const list=pages.get(number) ?? [];
    if (!list.length) article.append(el('p','wait','本页没有重排正文，请查看原文。'));
    for (const b of list) {
      const row = el('section','reflow-block'); row.dataset.label = b.label;
      rows.set(row,b);
      const template = el('template');
      template.innerHTML = blockHTML(b,paper.id,selected,undefined,true);
      const img = template.content.querySelector('img');
      if (img) { img.removeAttribute('src'); void figure(img,b.id,state); }
      row.append(template.content);
      for (const source of row.querySelectorAll('.source')) source.lang='en';
      if (selected==='source') row.lang='en';
      // Bind reflow ink to the same text run across portrait and split panes.
      const parts = row.querySelectorAll('.source,.translation');
      if (!parts.length) row.dataset.anchor = 'block:'+b.id+':'+selected;
      else {
        let src=0, target=0;
        for (const part of parts) {
          const language = part.matches('.source') ? `src${src++}` : `tr${target++}`;
          part.dataset.anchor = `${b.id}:${language}:${parts.length>2?'paired':'full'}`;
        }
        if (img) { const frame = el('div'); frame.dataset.anchor = 'image:'+b.id; img.replaceWith(frame); frame.append(img); }
      }
      article.append(row);
    }
    return article;
  }
  function setPage(value) {
    if (page!==value) {
      page=value;
      savePage(key,page,paper,entry.libraryId).catch(()=>say('无法保存阅读位置'));
    }
    if (document.activeElement!==num) num.value=page;
    previous.disabled=page===1; next.disabled=page===pdf.numPages;
  }
  function turn(value) {
    if (!Number.isInteger(value) || value < 1 || value > pdf.numPages) { num.value=page; return; }
    middle.stop(); stopSync();
    setPage(value);
    focus.clear();
    for (const {port,stack,zoom} of [left,right]) {
      zoom.interrupt();
      if (!port.hidden) port.scrollTop=(stack.children[value-1].offsetTop-12)*zoom.scale;
    }
  }
  // Coalesce scroll and size events without waiting for the user to stop.
  let detailFrame;
  function scheduleDetail() {
    if (detailFrame || left.zoom.moving) return;
    detailFrame=requestAnimationFrame(()=>{
      detailFrame=0;
      if (!left.zoom.moving) detail.update();
    });
  }
  function remove(spread) {
    const state=live.get(spread);
    if (!state) return;
    state.closed=true;
    state.render?.cancel();
    state.releaseDetail?.();
    state.closeText?.();
    if (state.preview) state.preview.width=0;
    if (state.pdfPage) {
      // The proxy survives cleanup, but the next operator list may differ.
      state.pdfPage.recordedBBoxes=null;
      state.pdfPage.cleanup();
    }
    ink.observe(spread,false);
    state.urls.forEach(url=>URL.revokeObjectURL(url));
    spread.style.height=spread.offsetHeight+'px';
    spread.replaceChildren();
    live.delete(spread);
    manual.delete(spread);
  }
  function mount(spread) {
    if (live.has(spread)) return live.get(spread).ready;
    const state={urls:[]}; live.set(spread,state);
    state.ready=render(spread,state);
    return state.ready;
  }
  async function render(spread,state) {
    const number=Number(spread.dataset.page), selected=mode();
    const translated=spread.parentElement===right.stack;
    const doc=el('div','original');
    if (selected==='pdf'||selected==='split' && !translated) {
      doc.dataset.anchor='pdf:'+number; doc.style.aspectRatio='1/1.414'; spread.append(doc);
    }
    if (!doc.parentNode) spread.append(reflow(selected,state,number));
    spread.style.height='';
    ink.observe(spread,true);
    if (!doc.isConnected) return;
    try {
      const pdfPage=await pdf.getPage(number);
      if (state.closed) return;
      state.pdfPage=pdfPage;
      const natural=pdfPage.getViewport({scale:1});
      state.pdfWidth=natural.width;
      doc.style.aspectRatio=`${natural.width}/${natural.height}`;
      const scale=Math.min(doc.clientWidth*Math.max(2,devicePixelRatio)/natural.width,3072/Math.max(natural.width,natural.height));
      const viewport=pdfPage.getViewport({scale});
      const canvas=el('canvas','pdf'); canvas.width=Math.ceil(viewport.width); canvas.height=Math.ceil(viewport.height);
      const surface=el('div','pdf-surface');
      surface.append(canvas);
      doc.prepend(surface);
      state.preview=canvas;
      state.render=pdfPage.render({canvas,viewport,recordOperations:true});
      await state.render.promise;
      if (state.closed) return;
      state.render=undefined;
      state.releaseDetail=detail.add(surface,canvas,pdfPage,natural);
      scheduleDetail();
      try {
        await selectablePage(doc,pdfPage,natural,state);
      } catch {
        say(`第 ${number} 页文字层不可用，仍可点按段落定位。`);
      }
    } catch (e) { if (!state.closed) say(`第 ${number} 页渲染失败：${e.message}`); }
  }
  // Pinching and focus transforms can sweep over many pages. Don't build
  // text layers and canvases for intermediate positions that never settle.
  function applyVisibility(side) {
    for (const [target,visible] of side.changes) {
      if (visible) {
        manual.delete(target);
        void mount(target);
      } else if (!manual.has(target)) remove(target);
    }
    side.changes.clear();
  }
  for (const side of [left,right]) {
    side.nearby=new IntersectionObserver(changes=>{
      for (const {target,isIntersecting} of changes) {
        if (target.parentNode===side.stack) side.changes.set(target,isIntersecting);
      }
      if (!side.zoom.moving) applyVisibility(side);
    },{root:side.port,rootMargin:'75% 0px'});
  }
  function align() {
    frame=0;
    const {zoom,stack,port}=active;
    if (zoom.moving || port.hidden) return;
    const line=zoom.centered ? .5 : .35;
    const at=(port.scrollTop+port.clientHeight*line)/zoom.scale;
    let lo=0,hi=stack.children.length;
    while (lo+1<hi) {
      const mid=(lo+hi)>>1;
      if (stack.children[mid].offsetTop<=at) lo=mid; else hi=mid;
    }
    setPage(lo+1);
    if (!syncPending) return;
    syncPending=false;
    const peer=active===left ? right : left;
    if (peer.zoom.moving || !ink.acceptTouch()) return;
    const top=linkedScrollTop(active,peer,lo,line);
    if (Math.abs(peer.port.scrollTop-top)>=1) peer.port.scrollTop=top;
  }
  function reset() {
    middle.stop(); stopSync();
    trackpad=undefined;
    cancelAnimationFrame(detailFrame); detailFrame=0;
    detail.pause();
    for (const side of [left,right]) {
      side.nearby.disconnect();
      side.changes.clear();
      side.zoom.cancel();
    }
    cancelAnimationFrame(frame); frame=0;
    for (const spread of live.keys()) remove(spread);
  }
  function layout(keep=false) {
    const before=active.stack.children[page-1];
    const fraction=keep && before ? Math.max(0,(active.port.scrollTop/active.zoom.scale-before.offsetTop+12)/before.offsetHeight) : 0;
    focus.clear(); ink.finish(); reset();
    const selected=mode(), split=selected==='split';
    active=left;
    right.port.hidden=right.reset.hidden=handle.hidden=sync.hidden=!split;
    panes.classList.toggle('divided',split);
    controls.replaceChildren();
    for (const [id,name] of Object.entries(names)) {
      if (id==='split' && innerWidth<760 || !blocks.length && id!=='pdf') continue;
      const tab=glyph(id,name,()=>{
        if (selected===id) return;
        modes[wide()]=id;
        layout(true);
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
          panes.animate([{opacity:.45},{opacity:1}],{duration:180,easing:'ease-out'});
        }
      });
      tab.setAttribute('aria-pressed',String(selected===id)); controls.append(tab);
    }
    for (const {port,stack,zoom,nearby} of [left,right]) {
      stack.replaceChildren();
      if (port.hidden) continue;
      stack.classList.toggle('pdf-pages',port===flow && (split || selected==='pdf'));
      stack.style.width=port.clientWidth+'px';
      const height=Math.round(Math.min(1016,port.clientWidth-24)*1.414);
      const fragment=document.createDocumentFragment();
      for(let i=1;i<=pdf.numPages;i++) {
        const spread=el('div','spread '+selected);
        spread.dataset.page=i; spread.style.height=height+'px';
        fragment.append(spread); nearby.observe(spread);
      }
      stack.append(fragment);
      const target=stack.children[page-1];
      void mount(target);
      port.scrollTop=(target.offsetTop-12+fraction*target.offsetHeight)*zoom.scale;
    }
    setPage(page);
  }
  if (!blocks.length && entry.reading && !stale && snapshot) say('Mac 尚未解析此文档，当前显示原版 PDF。');
  else if (blocks.length && coverage.done<coverage.total) say(`已翻译 ${coverage.done} / ${coverage.total} 段，其余保留原文`);
  const size = new ResizeObserver(() => {
    if (oldWidth!==panes.clientWidth) { oldWidth=panes.clientWidth; layout(true); return; }
    for (const {port,stack} of [left,right]) if (!port.hidden) stack.style.width=port.clientWidth+'px';
    scheduleDetail();
  });
  const rotate = () => { oldWidth=panes.clientWidth; layout(true); };
  size.observe(panes); size.observe(flow); size.observe(right.port);
  screen.orientation?.addEventListener('change',rotate);
  layout();
  return () => {
    delete window.readerPinch;
    middle.dispose();
    app.removeEventListener('pointerdown',dismiss,true); flow.onscroll=right.port.onscroll=null;
    document.removeEventListener('keydown',escape); window.goBack=home; sidebar.dispose(); focus.dispose();
    unbindReflow();
    ink.close(); reset(); size.disconnect(); screen.orientation?.removeEventListener('change',rotate); void job.destroy();
  };
}
