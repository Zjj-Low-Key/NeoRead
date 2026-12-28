import { TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { el } from '../../reader/ui.mjs';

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

export function divider(panes,ink) {
  const handle=el('div','split-handle');
  handle.tabIndex=0;
  handle.setAttribute('role','separator');
  handle.setAttribute('aria-orientation','vertical');
  handle.setAttribute('aria-label','调整双栏比例');
  handle.setAttribute('aria-valuemin','30');
  handle.setAttribute('aria-valuemax','70');
  panes.append(handle);
  let ratio=clamp(Number(localStorage.getItem(ratioKey))||50), drag, frame;
  function resize(value) {
    ratio=clamp(Math.round(value));
    panes.style.setProperty('--source-width',ratio+'%');
    handle.setAttribute('aria-valuenow',String(ratio));
    handle.title=`原文 ${ratio}% · 译文 ${100-ratio}%`;
  }
  resize(ratio);
  handle.onpointerdown=e=>{
    if (drag || !ink.acceptTouch()) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    drag={id:e.pointerId,start:e.clientX,ratio};
  };
  handle.onpointermove=e=>{
    if (drag?.id!==e.pointerId) return;
    const value=drag.ratio+(e.clientX-drag.start)*100/panes.clientWidth;
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>resize(value));
  };
  handle.onlostpointercapture=()=>{
    if (!drag) return;
    drag=undefined;
    requestAnimationFrame(()=>localStorage.setItem(ratioKey,String(ratio)));
  };
  handle.onkeydown=e=>{
    const next={ArrowLeft:ratio-2,ArrowRight:ratio+2,Home:30,End:70,Enter:50}[e.key];
    if (next===undefined) return;
    e.preventDefault(); resize(next); localStorage.setItem(ratioKey,String(ratio));
  };
  return handle;
}
