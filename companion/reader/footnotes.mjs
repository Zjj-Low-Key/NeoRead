const superscripts = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const digits = value => value.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, c => superscripts.indexOf(c)).replace(/，/g, ',').replace(/[^\d,]/g, '');
const raised = /\$\^\{\\text\{\d+(?:\s*[,，]\s*\d+)*\}\}\$|\^\{\d+(?:\s*[,，]\s*\d+)*\}(?:\s*[,，]\s*\^\{\d+\})*|[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?:\s*[,，]\s*[⁰¹²³⁴⁵⁶⁷⁸⁹]+)*/gu;
const marker = new RegExp(String.raw`\$?(?:${raised.source})\$?|\d+(?:\s*[,，]\s*\d+)*`, 'gu');
const unitEnd = /(?:^|[^a-zA-Z])(?:[kmcdhnuµμfpyz]m|dam|in|ft|yd|mi|ha|kg|ms|Hz|Pa|kPa|MPa|kW|mol|rad)\s*$/u;
const prose = before => /(?:\p{L}{2,}|[\p{Script=Han}。！？.!?）)])\s*$/u.test(before) && !unitEnd.test(before) &&
  !/(?:^|\s)(?:Fig(?:ure)?|Table|Section|Eq|图|表|第)\s*$/iu.test(before);

export const isFootnote = b => b?.label === 'footnote' || b?.label === 'vision_footnote';
export function noteNumber(block) {
  const match = /^(?:\^\{\d+\}|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\d+(?=\s|[.、]))/u.exec((block.mathText || block.text || '').trimStart());
  return match ? digits(match[0]) : '';
}

// Layout is evidence of superscripting, not a replacement for the saved text.
// Locate the corresponding marker independently in each rendered language.
export function locateMarker(text, numbers) {
  if (/[`*[\]<>]|\\\(|\\\[/.test(text)) return;
  let found;
  for (const match of text.matchAll(marker)) {
    if (digits(match[0]) !== numbers) continue;
    const start = match.index, end = start + match[0].length;
    const before = text.slice(0, start);
    if (!prose(before) || (before.match(/\$/g)?.length || 0) % 2 ||
        !/^\s*(?:$|[.,;:!?。！？；，、：)）])/u.test(text.slice(end))) continue;
    if (found) return;
    found = { start, end };
  }
  return found;
}

// Move only whole, unique, same-page groups. Leave ambiguous and orphaned
// notes at their original position with their own physical ID and disclosure.
export function footnoteOrder(blocks) {
  const notes = new Map();
  for (const b of blocks) {
    if (!isFootnote(b)) continue;
    const number = noteNumber(b);
    if (!number) continue;
    const key = `${b.page}:${number}`;
    notes.set(key, notes.has(key) || b.image || b.translation?.sharedNote ? null : b);
  }
  if (!notes.size) return blocks;
  const refs = [], seen = new Set();
  for (const block of blocks) {
    if (block.label !== 'text' || block.image) continue;
    const text = block.mathText || block.text || '';
    for (const match of text.matchAll(raised)) {
      const numbers = digits(match[0]);
      const keys = numbers.split(',').map(n => `${block.page}:${n}`);
      for (const key of keys) {
        if (seen.has(key)) notes.set(key, null);
        seen.add(key);
      }
      if (!prose(text.slice(0, match.index).replace(/\$$/, '')) ||
          /^\s*[,，]\s*(?:\^|[⁰¹²³⁴⁵⁶⁷⁸⁹\d])/.test(text.slice(match.index + match[0].length)) ||
          !locateMarker(block.text, numbers)) continue;
      refs.push({ block, numbers, keys });
    }
  }
  const moved = new Map();
  for (const { block, numbers, keys } of refs) {
    const group = keys.map(key => notes.get(key));
    if (group.some(b => !b)) continue;
    const ids = group.map(b => b.id);
    (block.footnotes ??= []).push({ numbers, ids });
    for (const note of group) moved.set(note.id, note);
  }
  if (!moved.size) return blocks;
  const ordered = [];
  for (const block of blocks) {
    if (moved.has(block.id)) continue;
    ordered.push(block);
    for (const ref of block.footnotes || []) for (const id of ref.ids) ordered.push(moved.get(id));
  }
  return ordered;
}
