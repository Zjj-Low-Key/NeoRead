import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { el, button } from '../../reader/ui.mjs';
import { readingOrder, blockHTML } from '../../reader/reflow.mjs';
import { translationCoverage } from '../../reader/translation-state.mjs';
import { asset, load, json, save } from './vault.mjs';
import { createInk } from './ink.mjs';
import { glyph, stationery } from './palette.mjs';

GlobalWorkerOptions.workerSrc = '/worker.mjs';
const wide = matchMedia('(orientation: landscape) and (min-width: 760px)');
const names = { pdf:'原文', split:'双栏对照', both:'段落对照', source:'重排', translation:'译文' };

export async function read(app, paper, entry, home, say, alive) {
  const key = entry.pdf.hash, base = `/papers/${paper.id}`;
  const change = fraction => { if (alive()) app.querySelector('.wait').textContent = `正在下载 PDF · ${Math.round(fraction*100)}%`; };
  const data = paper.local ? await load(key) : await asset(base+'/pdf',entry.pdf,change);
  if (!alive()) return;
  const job = getDocument({ data, isEvalSupported:false, cMapUrl:'/cmaps/', cMapPacked:true, standardFontDataUrl:'/standard_fonts/', wasmUrl:'/wasm/' });
  const inkKey = 'ink:'+key;
  const [pdf, notes, last] = await Promise.all([job.promise, load(inkKey), load('page:'+key)]).catch(error => {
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
    return modes[wide.matches] ?? (wide.matches ? 'split' : 'both');
  }
  const toolbar = el('header','actions sheet'), controls = el('div','segment'), flow = el('section','flow');
  const title = el('strong','doc-title',paper.title);
  const num = el('input'); num.type = 'number'; num.min=1; num.max=pdf.numPages; num.setAttribute('aria-label','跳转页码');
  const previous = button('上一页',()=>turn(page-1),{graphic:'back'});
  const next = button('下一页',()=>turn(page+1),{graphic:'back',style:'forward'});
  const pagebar = el('div','pagebar');
  pagebar.append(previous,num,el('span','',`/ ${pdf.numPages}`),next);
  const ink = createInk(flow, inkKey, notes ?? {},say);
  const showPen = glyph('annotate','批注',()=>{
    ink.bar.hidden = !ink.bar.hidden;
    if (ink.bar.hidden) ink.bar.querySelector('button').click();
    else ink.bar.querySelectorAll('button')[1].click();
    showPen.setAttribute('aria-pressed',String(!ink.bar.hidden));
  });
  showPen.setAttribute('aria-pressed','true');
  toolbar.append(button('返回书库',home,{graphic:'back'}),title,controls);
  stationery(flow,toolbar);
  toolbar.append(showPen,pagebar);
  app.replaceChildren(toolbar,ink.bar,flow);
  const dismiss = event => {
    if (!event.target.closest('.swatches,.paper-color,.ink-color')) {
      for (const panel of app.querySelectorAll('.swatches')) panel.hidden=true;
    }
  };
  app.addEventListener('pointerdown',dismiss);
  let page = Math.min(pdf.numPages,last || 1), oldWidth = flow.clientWidth;
  const live = new Map(), pages = new Map();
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
      const template = el('template');
      template.innerHTML = blockHTML(b,paper.id,selected);
      const img = template.content.querySelector('img');
      if (img) { img.removeAttribute('src'); void figure(img,b.id,state); }
      row.append(template.content);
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
      save('page:'+key,page).catch(()=>say('无法保存阅读位置'));
    }
    if (document.activeElement!==num) num.value=page;
    previous.disabled=page===1; next.disabled=page===pdf.numPages;
  }
  function turn(value) {
    if (!Number.isInteger(value) || value < 1 || value > pdf.numPages) { num.value=page; return; }
    setPage(value);
    flow.scrollTop=flow.children[value-1].offsetTop-12;
  }
  function remove(spread) {
    const state=live.get(spread);
    if (!state) return;
    state.closed=true;
    state.render?.cancel();
    ink.observe(spread,false);
    state.urls.forEach(url=>URL.revokeObjectURL(url));
    spread.style.height=spread.offsetHeight+'px';
    spread.replaceChildren();
    live.delete(spread);
  }
  async function mount(spread) {
    if (live.has(spread)) return;
    const number=Number(spread.dataset.page), selected=mode();
    const state={urls:[]}; live.set(spread,state);
    const doc=el('div','original');
    if (selected==='pdf'||selected==='split') {
      doc.dataset.anchor='pdf:'+number; doc.style.aspectRatio='1/1.414'; spread.append(doc);
    }
    if (selected!=='pdf') spread.append(reflow(selected==='split'?'translation':selected,state,number));
    spread.style.height='';
    ink.observe(spread,true);
    if (!doc.isConnected) return;
    try {
      const pdfPage=await pdf.getPage(number);
      if (state.closed) return;
      const natural=pdfPage.getViewport({scale:1});
      doc.style.aspectRatio=`${natural.width}/${natural.height}`;
      const scale=Math.min(doc.clientWidth*Math.max(2,devicePixelRatio)/natural.width,3072/Math.max(natural.width,natural.height));
      const viewport=pdfPage.getViewport({scale});
      const canvas=el('canvas','pdf'); canvas.width=Math.ceil(viewport.width); canvas.height=Math.ceil(viewport.height);
      doc.prepend(canvas);
      state.render=pdfPage.render({canvas,viewport});
      await state.render.promise;
      pdfPage.cleanup();
    } catch (e) { if (!state.closed) say(`第 ${number} 页渲染失败：${e.message}`); }
  }
  // Reserve the height of off-screen spreads, never a full-paper stack of canvases.
  const nearby = new IntersectionObserver(changes=>{
    for (const {target,isIntersecting} of changes) {
      if (target.parentNode!==flow) continue;
      if (isIntersecting) void mount(target); else remove(target);
    }
  },{root:flow,rootMargin:'75% 0px'});
  let frame;
  function align() {
    frame=0;
    const at = flow.scrollTop + flow.clientHeight*.35;
    let lo=0,hi=flow.children.length;
    while (lo+1<hi) {
      const mid=(lo+hi)>>1;
      if (flow.children[mid].offsetTop<=at) lo=mid; else hi=mid;
    }
    setPage(lo+1);
    for (const spread of live.keys()) {
      const doc=spread.querySelector('.split .original');
      if (!doc) continue;
      const travel=Math.max(0,doc.offsetHeight+24-flow.clientHeight);
      const ratio=(flow.scrollTop-spread.offsetTop+12)/Math.max(1,spread.offsetHeight+24-flow.clientHeight);
      doc.style.top=`${12-travel*Math.max(0,Math.min(1,ratio))}px`;
    }
  }
  flow.onscroll=()=>{if(!frame) frame=requestAnimationFrame(align);};
  function reset() {
    nearby.disconnect(); cancelAnimationFrame(frame); frame=0;
    for (const spread of live.keys()) remove(spread);
  }
  function layout(keep=false) {
    const before=flow.children[page-1];
    const fraction=keep && before ? Math.max(0,(flow.scrollTop-before.offsetTop+12)/before.offsetHeight) : 0;
    ink.finish(); reset();
    const selected=mode();
    controls.replaceChildren();
    for (const [id,name] of Object.entries(names)) {
      if (id==='split' && !wide.matches || !blocks.length && id!=='pdf') continue;
      const tab=glyph(id,name,()=>{modes[wide.matches]=id;layout(true);});
      tab.setAttribute('aria-pressed',String(selected===id)); controls.append(tab);
    }
    const height=Math.round((selected==='split' ? (flow.clientWidth-36)/2 : Math.min(1016,flow.clientWidth-24))*1.414);
    const fragment=document.createDocumentFragment();
    for(let i=1;i<=pdf.numPages;i++) {
      const spread=el('div','spread '+selected);
      spread.dataset.page=i; spread.style.height=height+'px';
      fragment.append(spread); nearby.observe(spread);
    }
    flow.replaceChildren(fragment);
    const target=flow.children[page-1];
    void mount(target);
    setPage(page);
    flow.scrollTop=target.offsetTop-12+fraction*target.offsetHeight;
  }
  if (!blocks.length && entry.reading && !stale && snapshot) say('Mac 尚未解析此文档，当前显示原版 PDF。');
  else if (blocks.length && coverage.done<coverage.total) say(`已翻译 ${coverage.done} / ${coverage.total} 段，其余保留原文`);
  const size = new ResizeObserver(() => {
    if (oldWidth !== flow.clientWidth) { oldWidth = flow.clientWidth; void layout(true); }
  });
  const rotate = () => { oldWidth=flow.clientWidth; void layout(true); };
  size.observe(flow); wide.addEventListener('change',rotate);
  void layout();
  return () => {
    app.removeEventListener('pointerdown',dismiss); flow.onscroll=null;
    ink.close(); reset(); size.disconnect(); wide.removeEventListener('change',rotate); void job.destroy();
  };
}
