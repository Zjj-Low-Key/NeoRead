import { sentenceTextRanges } from '../../../apps/web/src/readers/pdf-sentence-matching';

// Only expand Latin ligatures. Normalizing mathematical letters changes meaning.
const normalize = s => s.toLowerCase().replace(/[\s\u00ad]/g,'').replace(/[\ufb00-\ufb06]/g,c=>c.normalize('NFKC'));
const indexes = new WeakMap(), pages = new WeakMap();

// PDF.js runs scale together. Measure once per mounted page, not per paragraph
// on every selectionchange. A new text layer gets a fresh index.
function pageRuns(layer,doc) {
  if (pages.has(layer)) return pages.get(layer);
  const page=doc.getBoundingClientRect(), runs=[];
  const walker=document.createTreeWalker(layer,NodeFilter.SHOW_TEXT);
  let node;
  while ((node=walker.nextNode())) {
    const r=node.parentElement.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    runs.push({node,x:(r.left-page.left)/page.width,y:(r.top-page.top)/page.height,
      width:r.width/page.width,height:r.height/page.height});
  }
  pages.set(layer,runs);
  return runs;
}

function match(row,block,runs) {
  const b=block.bounds, chars=[], positions=[], wraps=[];
  let previous;
  for (const run of runs) {
    const {node,x,y,width,height}=run;
    const dx=Math.min(x+width,b.x+b.width)-Math.max(x,b.x);
    const dy=Math.min(y+height,b.y+b.height+height)-Math.max(y,b.y-height);
    if (dx<=0 || dy<=0 || dx*dy<width*height*.5) continue;
    // Only try dropping a line-end hyphen if the literal anchor fails.
    if (previous && y>previous.y+previous.height*.5 && /[-‐]/.test(chars.at(-1)) && /^\s*\p{L}/u.test(node.data)) {
      wraps.push(positions.length-1);
    }
    for (let i=0;i<node.length;i++) {
      const expanded=normalize(node.data[i]);
      if (!expanded) continue;
      chars.push(expanded);
      for (let k=0;k<expanded.length;k++) positions.push({node,offset:i});
    }
    previous=run;
  }
  const text=chars.join(''), paragraph=normalize(block.caption || block.text || '');
  if (!text) return [];
  const targets=new Map(Array.from(row.querySelectorAll('.translation [data-sentence]'),n=>[Number(n.dataset.sentence),n]));
  let cursor=0, joined;
  const pairs=[];
  for (const [index,sentence] of block.translation.sentences.entries()) {
    const needle=normalize(sentence.anchor?.trim() || sentence.source || '');
    if (!needle) continue;
    const offset=paragraph.indexOf(needle,cursor);
    const start=offset<0 ? cursor : offset;
    cursor=start+needle.length;
    const target=targets.get(index);
    if (!target) continue;
    let [span]=sentenceTextRanges(text,paragraph,[needle],start);
    if (!span && wraps.length) {
      joined ??= text.split('').filter((_,i)=>!wraps.includes(i)).join('');
      const [found]=sentenceTextRanges(joined,paragraph,[needle],start);
      if (found) {
        const original=i=>wraps.reduce((n,at)=>n>=at ? n+1 : n,i);
        span={start:original(found.start),end:original(found.end-1)+1};
      }
    }
    if (!span) continue;
    const ranges=[];
    for (let i=span.start;i<span.end;) {
      const first=positions[i++];
      while (i<span.end && positions[i].node===first.node) i++;
      const range=document.createRange();
      range.setStart(first.node,first.offset);
      range.setEnd(first.node,positions[i-1].offset+1);
      ranges.push(range);
    }
    pairs.push({target,ranges});
  }
  return pairs;
}

export function sentencePairs(row,block,doc) {
  if (!block.bounds || !block.translation?.sentences?.length) return [];
  const layer=doc.querySelector('.pdf-text.ready');
  if (!layer) return [];
  const cached=indexes.get(row);
  if (cached?.layer===layer) return cached.pairs;
  const pairs=match(row,block,pageRuns(layer,doc));
  indexes.set(row,{layer,pairs});
  return pairs;
}
