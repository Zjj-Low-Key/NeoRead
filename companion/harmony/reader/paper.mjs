import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { el, button } from '../../reader/ui.mjs';
import { readingOrder, blockHTML } from '../../reader/reflow.mjs';
import { translationCoverage } from '../../reader/translation-state.mjs';
import { asset, load, json, save } from './vault.mjs';
import { createInk } from './ink.mjs';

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
  const showPen = button('批注',()=>{
    ink.bar.hidden = !ink.bar.hidden;
    if (ink.bar.hidden) ink.bar.querySelector('button').click();
    else ink.bar.querySelectorAll('button')[1].click();
    showPen.setAttribute('aria-pressed',String(!ink.bar.hidden));
  });
  showPen.setAttribute('aria-pressed','true');
  toolbar.append(button('返回书库',home,{graphic:'back'}),title,controls,showPen,pagebar);
  app.replaceChildren(toolbar,ink.bar,flow);
  let page = Math.min(pdf.numPages,last || 1), sequence = 0, rendering, urls = [], oldWidth = flow.clientWidth;
  num.onchange = () => turn(num.valueAsNumber);
  num.onkeydown = e => { if (e.key === 'Enter') num.blur(); };
  const images = new Map(entry.images?.map(image=>[image.id,image]));
  async function figure(img,id,ticket) {
    try {
      const data = await asset(`${base}/images/${id}`,images.get(id));
      if (ticket !== sequence) return;
      img.src = URL.createObjectURL(new Blob([data],{type:'image/png'})); urls.push(img.src);
    } catch { if (ticket === sequence) img.replaceWith(el('small','', '图表暂不可用，请连接 Mac 重试')); }
  }
  function reflow(selected, ticket) {
    const article=el('article','paper-body');
    const list=blocks.filter(b=>b.page===page);
    if (!list.length) article.append(el('p','wait','本页没有重排正文，请查看原文。'));
    for (const b of list) {
      const row = el('section','reflow-block'); row.dataset.label = b.label;
      const template = el('template');
      template.innerHTML = blockHTML(b,paper.id,selected);
      const img = template.content.querySelector('img');
      if (img) { img.removeAttribute('src'); void figure(img,b.id,ticket); }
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
  function turn(value) {
    if (!Number.isInteger(value) || value < 1 || value > pdf.numPages) { num.value=page; return; }
    page=value; void layout();
    save('page:'+key,page).catch(()=>say('无法保存阅读位置'));
  }
  // Keep the original in view even when the translation spans several screens.
  // Move the page and its ink together, without relaying scroll events between panes.
  function align() {
    const doc = flow.querySelector('.split .original');
    if (!doc) return;
    const travel = Math.max(0, doc.offsetHeight + 24 - flow.clientHeight);
    const ratio = flow.scrollTop / Math.max(1, flow.scrollHeight - flow.clientHeight);
    doc.style.top = `${12 - travel * Math.min(1,ratio)}px`;
  }
  const spreadSize = new ResizeObserver(align);
  flow.onscroll = align;
  function reset() {
    spreadSize.disconnect();
    sequence++; rendering?.cancel();
    urls.forEach(url=>URL.revokeObjectURL(url)); urls=[];
  }
  async function layout(keep = false) {
    const fraction = keep ? flow.scrollTop / Math.max(flow.scrollHeight-flow.clientHeight,1) : 0;
    ink.finish(); reset(); const ticket = sequence, selected=mode();
    controls.replaceChildren();
    for (const [id,name] of Object.entries(names)) {
      if (id==='split' && !wide.matches || !blocks.length && id!=='pdf') continue;
      const tab=button(name,()=>{modes[wide.matches]=id;void layout(true);});
      tab.setAttribute('aria-pressed',String(selected===id)); controls.append(tab);
    }
    num.value=page; previous.disabled=page===1; next.disabled=page===pdf.numPages;
    flow.replaceChildren();
    const spread = el('div','spread '+selected); flow.append(spread);
    const doc = el('div','original');
    if (selected==='pdf'||selected==='split') spread.append(doc);
    if (selected!=='pdf') spread.append(reflow(selected==='split'?'translation':selected, ticket));
    if (doc.isConnected) {
      try {
        const pdfPage = await pdf.getPage(page); if (ticket!==sequence) return;
        const natural = pdfPage.getViewport({scale:1});
        const scale = Math.min(doc.clientWidth*Math.max(2,devicePixelRatio)/natural.width,4096/Math.max(natural.width,natural.height));
        const viewport = pdfPage.getViewport({scale});
        const canvas=el('canvas','pdf'); canvas.width=Math.ceil(viewport.width); canvas.height=Math.ceil(viewport.height);
        doc.dataset.anchor='pdf:'+page; doc.append(canvas);
        rendering=pdfPage.render({ canvas, viewport });
        await rendering.promise;
      } catch (e) { if (ticket===sequence) say('PDF 本页渲染失败：'+e.message); }
    }
    if (ticket!==sequence) return;
    ink.refresh(); flow.scrollTop = fraction*Math.max(flow.scrollHeight-flow.clientHeight,0);
    if (selected==='split') spreadSize.observe(spread);
  }
  if (!blocks.length && entry.reading && !stale && snapshot) say('Mac 尚未解析此文档，当前显示原版 PDF。');
  else if (blocks.length && coverage.done<coverage.total) say(`已翻译 ${coverage.done} / ${coverage.total} 段，其余保留原文`);
  const size = new ResizeObserver(() => {
    if (oldWidth !== flow.clientWidth) { oldWidth = flow.clientWidth; void layout(true); }
  });
  const rotate = () => { oldWidth=flow.clientWidth; void layout(true); };
  size.observe(flow); wide.addEventListener('change',rotate);
  void layout();
  return () => { ink.close(); reset(); size.disconnect(); wide.removeEventListener('change',rotate); void job.destroy(); };
}
