import { TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { el } from '../../reader/ui.mjs';
import { sentencePairs } from './sentences.mjs';

// PDF.js places text at the original page coordinates. Scale it independently
// of the backing canvas so selection stays accurate during a divider drag.
export async function selectablePage(doc, page, viewport, state) {
  const text=el('div','pdf-text');
  const { width, height }=viewport;
  text.style.setProperty('--total-scale-factor','1');
  text.style.setProperty('--scale-round-x','1px');
  text.style.setProperty('--scale-round-y','1px');
  doc.append(text);
  const layer=new TextLayer({container:text,viewport,textContentSource:page.streamTextContent()});
  const rotation={90:`translateX(${width}px) rotate(90deg)`,180:`translate(${width}px,${height}px) rotate(180deg)`,270:`translateY(${height}px) rotate(270deg)`};
  function fit() { text.style.transform=`scale(${doc.clientWidth/width}) ${rotation[viewport.rotation] || ''}`; }
  fit();
  const observer=new ResizeObserver(fit);
  observer.observe(doc);
  state.closeText=()=>{ observer.disconnect(); layer.cancel(); };
  try { await layer.render(); text.classList.add('ready'); }
  catch (error) {
    if (state.closed) return;
    observer.disconnect(); text.remove();
    throw error;
  }
}

const ratioKey='neoread:parallel-ratio';
const clamp=value=>Math.min(70,Math.max(30,value));

export function parallelReader(workspace, flow, stack, zoom, ink) {
  const handle=el('div','split-handle');
  handle.tabIndex=0;
  handle.setAttribute('role','separator');
  handle.setAttribute('aria-orientation','vertical');
  handle.setAttribute('aria-label','调整双栏比例');
  handle.setAttribute('aria-valuemin','30');
  handle.setAttribute('aria-valuemax','70');
  workspace.append(handle);
  let ratio=clamp(Number(localStorage.getItem(ratioKey))||50), split=false, drag;
  const width=()=>flow.clientWidth-44; // 12px gutters and a 20px gap
  function position() {
    if (!split) return;
    const offset=Math.max(0,flow.clientWidth*(1-zoom.scale)/2);
    const x=offset+(22+width()*ratio/100)*zoom.scale-flow.scrollLeft;
    handle.hidden=x<0 || x>flow.clientWidth;
    handle.style.left=x+'px';
  }
  function resize(value) {
    ratio=clamp(Math.round(value));
    stack.style.setProperty('--source-width',width()*ratio/100+'px');
    handle.setAttribute('aria-valuenow',String(ratio));
    handle.title=`原文 ${ratio}% · 译文 ${100-ratio}%`;
    position();
  }
  handle.onpointerdown=e=>{
    if (drag || !ink.acceptTouch()) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    drag={id:e.pointerId, start:e.clientX, ratio};
  };
  handle.onpointermove=e=>{
    if (drag?.id!==e.pointerId) return;
    resize(drag.ratio+(e.clientX-drag.start)*100/(width()*zoom.scale));
  };
  handle.onlostpointercapture=()=>{
    if (!drag) return;
    drag=undefined;
    localStorage.setItem(ratioKey,String(ratio));
  };
  handle.onkeydown=e=>{
    const next={ArrowLeft:ratio-2,ArrowRight:ratio+2,Home:30,End:70,Enter:50}[e.key];
    if (next===undefined) return;
    e.preventDefault(); resize(next); localStorage.setItem(ratioKey,String(ratio));
  };
  const blocks=new WeakMap();
  let marked=[], revealTimer;
  function clear() {
    clearTimeout(revealTimer);
    for (const item of marked) {
      if (item.matches('.original > .paired-focus')) item.remove();
      else item.classList.remove('paired-focus');
    }
    marked=[];
  }
  function mark(element) {
    element.classList.add('paired-focus');
    marked.push(element);
    return element;
  }
  function box(doc,{x,y,width,height}) {
    const item=el('div');
    Object.assign(item.style,{left:x*100+'%',top:y*100+'%',width:width*100+'%',height:height*100+'%'});
    doc.append(item);
    return mark(item);
  }
  function reveal(element) {
    if (!element?.isConnected) return;
    const rect=element.getBoundingClientRect(), area=flow.getBoundingClientRect();
    if (rect.top<area.top || rect.bottom>area.bottom) {
      flow.scrollTop+=rect.top-area.top-Math.max(16,(area.height-rect.height)/2);
    }
  }
  function focus(source,point,range) {
    const spread=source?.closest('.spread:is(.split,.both)');
    if (!spread || !stack.contains(spread)) return;
    clear();
    const doc=spread.querySelector('.original'), area=doc?.getBoundingClientRect();
    const fromPDF=doc?.contains(source);
    const inside=(p,r)=>p.x>=r.x && p.x<=r.x+r.width && p.y>=r.y && p.y<=r.y+r.height;
    const normalized=r=>({x:(r.left-area.left)/area.width,y:(r.top-area.top)/area.height,width:r.width/area.width,height:r.height/area.height});
    const hits=node=>range ? range.intersectsNode(node) : node.contains(source);
    const selection=fromPDF && range ? Array.from(range.getClientRects()).filter(r=>r.width && r.height) : [];
    const points=fromPDF ? (range ? selection.map(r=>({x:r.left+r.width/2,y:r.top+r.height/2})) : [point])
      .map(p=>({x:(p.x-area.left)/area.width,y:(p.y-area.top)/area.height})) : [];
    const boxes=[];
    let target;
    for (const row of spread.querySelectorAll('.reflow-block')) {
      const block=blocks.get(row);
      if (fromPDF ? !block.bounds || !points.some(p=>inside(p,block.bounds)) : !hits(row)) continue;
      if (!doc) {
        const spans=Array.from(row.querySelectorAll('[data-sentence]'));
        const indexes=new Set(spans.filter(hits).map(n=>n.dataset.sentence));
        if (!indexes.size) mark(row);
        else for (const span of spans) if (indexes.has(span.dataset.sentence)) {
          mark(span);
          if (!hits(span)) target ??= span;
        }
        continue;
      }
      const pairs=sentencePairs(row,block,doc);
      const before=boxes.length;
      for (const pair of pairs) {
        if (!fromPDF && !hits(pair.target)) continue;
        const rects=pair.ranges.flatMap(r=>Array.from(r.getClientRects(),normalized));
        if (fromPDF) {
          const matched=range ? pair.ranges.some(r=>range.compareBoundaryPoints(Range.END_TO_START,r)<0 &&
            range.compareBoundaryPoints(Range.START_TO_END,r)>0) : rects.some(r=>inside(points[0],r));
          if (!matched) continue;
        }
        mark(pair.target);
        boxes.push(...rects);
        if (fromPDF) target ??= pair.target;
      }
      if (boxes.length===before && block.bounds && (!pairs.length || !row.querySelector('[data-sentence]'))) {
        mark(row);
        boxes.push(block.bounds);
        if (fromPDF) target ??=row;
      }
    }
    for (const rect of boxes) {
      const item=box(doc,rect);
      if (!fromPDF) target ??= item;
    }
    if (target) revealTimer=setTimeout(()=>reveal(target),range ? 250 : 0);
  }
  flow.addEventListener('click',event=>{
    if (!ink.acceptTouch() || !window.getSelection().isCollapsed) return;
    focus(event.target,{x:event.clientX,y:event.clientY});
  });
  function selection() {
    const selected=window.getSelection();
    if (selected?.rangeCount && !selected.isCollapsed) focus(selected.anchorNode.parentElement,null,selected.getRangeAt(0));
  }
  document.addEventListener('selectionchange',selection);
  return {
    bind(row,block) { blocks.set(row,block); },
    position,
    layout(mode) {
      clear(); split=mode==='split'; handle.hidden=!split;
      if (split) resize(ratio);
      return width()*ratio/100;
    },
    dispose() { clear(); document.removeEventListener('selectionchange',selection); },
  };
}
