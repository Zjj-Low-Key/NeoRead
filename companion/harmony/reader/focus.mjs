import { el } from '../../reader/ui.mjs';
import { sentenceRanges } from './sentences.mjs';
import { lineRects } from './lines.mjs';

const distance = (p,r) => Math.hypot(Math.max(0,r.left-p.x,p.x-r.right),Math.max(0,r.top-p.y,p.y-r.bottom));
const overlaps = (a,b) => a.left<b.right && a.right>b.left && a.top<b.bottom && a.bottom>b.top;
const selected = (range,r) => range.compareBoundaryPoints(Range.END_TO_START,r)<0 && range.compareBoundaryPoints(Range.START_TO_END,r)>0;
// Justified PDF text can separate words by a full line height. Only bridge
// that distance inside one matched sentence, never between layout blocks.
const boxes = pair => lineRects(pair.ranges.flatMap(r=>Array.from(r.getClientRects())),1.35);

// Group overlapping glyphs once, but composite only the marked part of a page.
function paint(doc,area,rects,style='focus-layer') {
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for (const r of rects) {
    left=Math.min(left,r.left); top=Math.min(top,r.top);
    right=Math.max(right,r.right); bottom=Math.max(bottom,r.bottom);
  }
  if (right<=left || bottom<=top) return;
  const width=right-left,height=bottom-top;
  const layer=el('div',style);
  layer.setAttribute('aria-hidden','true');
  Object.assign(layer.style,{left:(left-area.left)/area.width*100+'%',top:(top-area.top)/area.height*100+'%',
    width:width/area.width*100+'%',height:height/area.height*100+'%'});
  for (const r of rects) {
    const line=el('div');
    Object.assign(line.style,{left:(r.left-left)/width*100+'%',top:(r.top-top)/height*100+'%',
      width:(r.right-r.left)/width*100+'%',height:(r.bottom-r.top)/height*100+'%'});
    layer.append(line);
  }
  doc.append(layer);
  return layer;
}

function blockRect(area,b) {
  return {left:area.left+b.x*area.width,right:area.left+(b.x+b.width)*area.width,
    top:area.top+b.y*area.height,bottom:area.top+(b.y+b.height)*area.height};
}

export function sentenceFocus(panes,ink,prefs,blocks,pages,counterpart,partner,centerPair) {
  let marked=[], layers=[], timer, frame, selecting=false, generation=0;
  // Hover never mounts a peer, scrolls a pane or replaces an explicit selection.
  let hoverFrame, hovered=[], hoverLayer, hoverKey;
  function leave() {
    cancelAnimationFrame(hoverFrame);
    hoverFrame=0;
    hoverLayer?.remove();
    for (const item of hovered) item.classList.remove('paired-hover');
    hovered.length=0;
    hoverLayer=hoverKey=undefined;
  }
  function highlight(item) {
    item.classList.add('paired-hover');
    hovered.push(item);
  }
  function hover(source,point) {
    const spread=source.closest('.spread');
    if (!spread?.isConnected || !ink.acceptTouch() || panes.querySelector('.pinching,.gliding') ||
        !window.getSelection().isCollapsed) return leave();
    const peer=prefs.linkedHover ? counterpart(spread) : null;
    const original=source.closest('.original');
    const doc=original || peer?.querySelector('.original');
    const area=doc?.getBoundingClientRect();
    let row=source.closest('.reflow-block'), span=source.closest('[data-sentence]');
    let block=blocks.get(row), pair, rect;
    if (original) {
      const list=pages.get(Number(spread.dataset.page)) ?? [];
      const x=(point.x-area.left)/area.width, y=(point.y-area.top)/area.height;
      let smallest=Infinity;
      for (const candidate of list) {
        const b=candidate.bounds;
        if (!b || x<b.x || x>b.x+b.width || y<b.y || y>b.y+b.height || b.width*b.height>=smallest) continue;
        block=candidate;
        smallest=b.width*b.height;
      }
      if (!block) {
        // Unparsed PDFs have text runs but no aligned sentences yet.
        const run=source.closest('.pdf-text span');
        if (!run) return leave();
        if (run===hoverKey) return;
        leave();
        hoverKey=run;
        hoverLayer=paint(doc,area,[run.getBoundingClientRect()],'hover-layer');
        return;
      }
      pair=sentenceRanges(block,doc).find(p=>p.ranges.some(r=>{
        for (const box of r.getClientRects()) if (!distance(point,box)) return true;
        return false;
      }));
      row=peer?.querySelector('.paper-body')?.children[list.indexOf(block)];
      if (pair) span=row?.querySelector(`[data-sentence="${pair.index}"]`);
      else rect=blockRect(area,block.bounds);
    } else {
      if (!block) return leave();
      if (doc && block.bounds) {
        if (span) pair=sentenceRanges(block,doc).find(p=>p.index===Number(span.dataset.sentence));
        else rect=blockRect(area,block.bounds);
      }
    }
    // Untagged bilingual paragraphs share a row. With linking off, keep
    // the hover on just the language under the pointer.
    if (!prefs.linkedHover && !span && spread.matches('.both')) {
      span=source.closest('.source,.translation');
      if (!span) return leave();
    }
    const key=pair || span || block;
    if (key===hoverKey) return;
    leave();
    if (marked.includes(span || row)) return;
    hoverKey=key;
    if (prefs.linkedHover && span && spread.matches('.both')) {
      row.querySelectorAll(`[data-sentence="${span.dataset.sentence}"]`).forEach(highlight);
    } else if (span || row) highlight(span || row);
    if (pair || rect) hoverLayer=paint(doc,area,pair ? boxes(pair) : [rect],'hover-layer');
  }
  function move({pointerType,buttons,clientX:x,clientY:y}) {
    if (pointerType!=='mouse' || buttons || panes.classList.contains('middle-scrolling')) return leave();
    cancelAnimationFrame(hoverFrame);
    hoverFrame=requestAnimationFrame(()=>{
      hoverFrame=0;
      const source=document.elementFromPoint(x,y);
      if (panes.contains(source)) hover(source,{x,y});
      else leave();
    });
  }
  function scroll() {
    // A layout change may deliver scroll after a new pointermove. That
    // pending frame will hit-test the new layout, not the old event target.
    if (!hoverFrame) leave();
  }
  function cancel() { leave(); clearTimeout(timer); cancelAnimationFrame(frame); generation++; }
  function clear() {
    cancel();
    for (const item of marked) item.classList.remove('paired-focus');
    for (const layer of layers) layer.remove();
    marked=[]; layers=[];
  }
  function mark(item) { item.classList.add('paired-focus'); marked.push(item); }
  function follow({target,layer,single}) {
    if (!target.isConnected || panes.querySelector('.pinching') || !ink.acceptTouch()) return;
    const behavior=matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    if (layer) {
      if (!layer.isConnected) return;
      // Re-measure the painted lines after selection handles settle.
      const first=layer.firstElementChild.getBoundingClientRect();
      const last=single ? layer.lastElementChild.getBoundingClientRect() : first;
      const doc=layer.parentElement;
      const page=doc.getBoundingClientRect();
      const b=blocks.get(target.closest('.reflow-block')).bounds;
      centerPair(doc,b.width,{left:page.left+b.x*page.width,width:b.width*page.width,
        top:first.top,height:Math.max(first.height,last.bottom-first.top)},target.getBoundingClientRect(),behavior);
      return;
    }
    const flow=target.closest('.flow');
    const view=flow.getBoundingClientRect(), r=target.getBoundingClientRect();
    const delta=(start,end,size)=>start>=12 && end<=size-12 ? 0 : start-Math.max(12,(size-end+start)/2);
    const dx=delta(r.left-view.left,r.right-view.left,view.width);
    const dy=delta(r.top-view.top,r.bottom-view.top,view.height);
    if (Math.abs(dx)>1 || Math.abs(dy)>1) flow.scrollBy({left:dx,top:dy,behavior});
  }
  function match(spread,doc,source,point,range,fromPDF) {
    const area=doc?.getBoundingClientRect();
    const selection=fromPDF && range ? Array.from(range.getClientRects()).filter(r=>r.width && r.height && overlaps(r,area)) : [];
    const hits=n=>range ? range.intersectsNode(n) : n.contains(source);
    const results=[];
    let closest, best=6;
    for (const row of spread.querySelectorAll('.reflow-block')) {
      if (!fromPDF && !hits(row)) continue;
      const b=blocks.get(row).bounds;
      if (!doc) {
        const spans=Array.from(row.querySelectorAll('[data-sentence]'));
        const ids=new Set(spans.filter(hits).map(n=>n.dataset.sentence));
        for (const span of spans) if (ids.has(span.dataset.sentence)) results.push({target:span,other:!hits(span)});
        if (!spans.length) results.push({target:row});
        continue;
      }
      if (!b) continue;
      const rect=blockRect(area,b);
      if (fromPDF && (range ? !selection.some(r=>overlaps(r,rect)) : distance(point,rect)>8)) continue;
      for (const pair of sentenceRanges(blocks.get(row),doc)) {
        const target=row.querySelector(`.translation [data-sentence="${pair.index}"]`);
        if (!target) continue;
        if (fromPDF && !range) {
          const lines=boxes(pair);
          for (const line of lines) {
            const d=distance(point,line);
            if (d<best) { best=d; closest={target,lines}; }
          }
        } else if (fromPDF ? pair.ranges.some(r=>selected(range,r)) : hits(target)) {
          results.push({target,lines:boxes(pair)});
        }
      }
      // Never paint the entire paragraph as if it were a matched sentence.
      if (!row.querySelector('[data-sentence]') && (!point || !fromPDF || distance(point,rect)===0)) {
        results.push({target:row,lines:[rect]});
      }
    }
    if (closest) return [closest];
    return results;
  }
  async function focus(source,point,range) {
    const spread=source?.closest('.spread:is(.split,.both)');
    clear();
    if (!prefs.linkedFocus || !spread || !panes.contains(spread)) return;
    const ticket=generation;
    const fromPDF=!!source.closest('.original');
    const stack=spread.parentElement;
    if (range && !stack.contains(range.endContainer)) return;
    let first;
    const spreads=range && !spread.contains(range.endContainer) ? stack.querySelectorAll('.spread') : [spread];
    for (const page of spreads) {
      if (range && !range.intersectsNode(page)) continue;
      const other=page.matches('.split') ? await partner(page,range) : null;
      if (ticket!==generation || !page.isConnected || !page.firstChild || (other && !other.firstChild)) return;
      const doc=(fromPDF ? page : other)?.querySelector('.original');
      const results=match(fromPDF ? other : page,doc,source,point,range,fromPDF);
      if (!results.length) continue;
      for (const result of results) mark(result.target);
      if (doc) {
        const rects=lineRects(results.flatMap(r=>r.lines));
        const layer=paint(doc,doc.getBoundingClientRect(),rects);
        if (!layer) continue;
        layers.push(layer);
        first ??= {target:results[0].target,layer,single:results.length===1};
      } else first ??= results.find(r=>r.other);
    }
    if (first) timer=setTimeout(()=>follow(first),range ? 280 : 0);
  }
  function selection() {
    if (!prefs.linkedFocus) return;
    const sel=window.getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) {
      if (selecting) clear();
      selecting=false;
      return;
    }
    const range=sel.getRangeAt(0);
    if (!panes.contains(range.startContainer) || !panes.contains(range.endContainer)) return;
    selecting=true;
    cancel();
    frame=requestAnimationFrame(()=>focus(range.startContainer.parentElement,null,range));
  }
  function click(event) {
    if (event.target.closest('summary,button,[role="button"]')) return;
    if (event.button===0 && prefs.linkedFocus && ink.acceptTouch() && !panes.querySelector('.pinching') && window.getSelection().isCollapsed) {
      // ArkWeb can report the old selection's collapse after this click.
      // The pending selectionchange must not erase the new tap's focus.
      selecting=false;
      focus(event.target,{x:event.clientX,y:event.clientY});
    }
  }
  panes.addEventListener('pointermove',move);
  panes.addEventListener('pointerleave',leave);
  panes.addEventListener('scroll',scroll,true);
  window.addEventListener('blur',leave);
  panes.addEventListener('click',click);
  panes.addEventListener('pointerdown',cancel);
  panes.addEventListener('wheel',cancel,{passive:true});
  document.addEventListener('selectionchange',selection);
  return {
    clear,cancel,
    dispose() {
      clear(); document.removeEventListener('selectionchange',selection);
      panes.removeEventListener('pointermove',move);
      panes.removeEventListener('pointerleave',leave);
      panes.removeEventListener('scroll',scroll,true);
      window.removeEventListener('blur',leave);
      panes.removeEventListener('click',click); panes.removeEventListener('pointerdown',cancel); panes.removeEventListener('wheel',cancel);
    },
  };
}
