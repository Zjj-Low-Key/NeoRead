import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { load, save, cover } from './vault.mjs';

async function firstPage(data) {
  const task = getDocument({data, isEvalSupported:false, cMapUrl:'/cmaps/', cMapPacked:true, standardFontDataUrl:'/standard_fonts/', wasmUrl:'/wasm/'});
  try {
    const page = await (await task.promise).getPage(1);
    const size = page.getViewport({scale:1});
    const viewport = page.getViewport({scale:Math.min(520/size.width,780/size.height)});
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    await page.render({canvas, viewport}).promise;
    return await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',.84));
  } finally { await task.destroy(); }
}

export function observeCovers(root) {
  const items = new WeakMap(), queue = new Set(), urls = new Set();
  let active = 0, closed = false;
  async function display(frame) {
    const {paper, entry} = items.get(frame);
    const key = 'cover:'+entry.pdf.hash;
    let blob = await load(key);
    if (!blob && !closed) {
      if (!paper.local) {
        try { blob = await cover(paper); } catch { /* Use the offline PDF if one exists. */ }
      }
      if (!blob && !closed) {
        const data = await load(entry.pdf.hash);
        if (data) blob = await firstPage(data);
      }
      if (blob) await save(key,blob);
    }
    if (!blob || closed || !frame.isConnected) return;
    const image = new Image(); image.alt=''; image.decoding='async';
    image.src = URL.createObjectURL(blob); urls.add(image.src);
    image.onload = () => { if (!closed) frame.replaceChildren(image); };
  }
  function drain() {
    while (!closed && active < 2 && queue.size) {
      const frame = queue.values().next().value;
      queue.delete(frame); observer.unobserve(frame); active++;
      // A missing thumbnail never blocks the title or other cards.
      display(frame).catch(()=>frame.title='封面暂不可用').finally(()=>{active--;drain();});
    }
  }
  const observer = new IntersectionObserver(changes=>{
    for (const {target,isIntersecting} of changes) {
      if (isIntersecting) queue.add(target); else queue.delete(target);
    }
    drain();
  },{root,rootMargin:'240px'});
  return {
    add(frame,paper,entry) { items.set(frame,{paper,entry}); observer.observe(frame); },
    close() { closed=true; observer.disconnect(); queue.clear(); urls.forEach(url=>URL.revokeObjectURL(url)); },
  };
}
