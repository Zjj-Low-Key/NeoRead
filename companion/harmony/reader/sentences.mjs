import { sentenceTextRanges } from '../../../apps/web/src/readers/pdf-sentence-matching';

// Use the saved PDF anchor, not the model's repaired English. Geometry only
// selects candidate runs; a paragraph rectangle is never a sentence mark.
const normalize = s => s.toLowerCase().replace(/[\s\u00ad]/g,'').replace(/[\ufb00-\ufb06]/g,c=>c.normalize('NFKC'));
const indexes = new WeakMap();

function match(row, block, doc) {
  const page=doc.getBoundingClientRect(), b=block.bounds;
  const chars=[], positions=[];
  const walker=document.createTreeWalker(doc.querySelector('.pdf-text'),NodeFilter.SHOW_TEXT);
  let node;
  while ((node=walker.nextNode())) {
    const r=node.parentElement.getBoundingClientRect();
    const x=(r.left+r.width/2-page.left)/page.width, y=(r.top+r.height/2-page.top)/page.height;
    const margin=r.height/page.height;
    if (x<b.x || x>b.x+b.width || y<b.y-margin || y>b.y+b.height+margin) continue;
    for (let i=0;i<node.length;i++) {
      const expanded=normalize(node.data[i]);
      if (!expanded) continue;
      chars.push(expanded);
      for (let k=0;k<expanded.length;k++) positions.push({node,offset:i});
    }
  }
  const text=chars.join(''), paragraph=normalize(block.caption || block.text || '');
  let cursor=0;
  const pairs=[];
  for (const target of row.querySelectorAll('.translation [data-sentence]')) {
    const sentence=block.translation.sentences[Number(target.dataset.sentence)];
    const needle=normalize(sentence.anchor || sentence.source || '');
    if (!needle || !text) continue;
    const [span]=sentenceTextRanges(text,paragraph,[needle],cursor);
    cursor+=needle.length;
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
  if (!block.bounds || !block.translation?.sentences?.length || !doc.querySelector('.pdf-text.ready')) return [];
  if (!indexes.has(row)) indexes.set(row,match(row,block,doc));
  return indexes.get(row);
}
