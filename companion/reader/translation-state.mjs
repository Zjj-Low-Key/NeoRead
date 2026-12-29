import { isFootnote } from './footnotes.mjs';

// NeoRead can expose an old translation for a failed replacement. It is
// readable, but not evidence that the current work completed successfully.
function savedTranslation(block, item) {
  return item?.status === 'complete' && (isFormula(block) ? nonblank(item.formulaMarkdown) :
    Array.isArray(item.sentences) && item.sentences.some(sentence => nonblank(sentence?.target)));
}

const isFormula = block => block.label === 'display_formula' || block.label === 'inline_formula';

function nonblank(value) { return typeof value === 'string' && value.trim().length > 0; }

export function isDecoration(block) {
  if (['header', 'footer', 'number', 'header_image', 'footer_image'].includes(block.label)) return true;
  const r = block.bounds;
  return (!block.label || block.label === 'text') && r && (r.y < .1 || r.y + r.height > .9) && r.width < .18 && r.height < .045 &&
    /^(?:page\s+)?[-–—]?\s*(?:\d{1,5}|[ivxlcdm]{1,8})\s*[-–—]?$/i.test(block.text?.trim());
}

export const illustrationLabels = new Set(['algorithm', 'table', 'chart', 'image']);
function needsTranslation(block) {
  if (['reference', 'reference_content', 'formula_number'].includes(block.label)) return false;
  if (isFormula(block)) return !!block.image;
  return nonblank(block.image || illustrationLabels.has(block.label) ? block.caption : block.text);
}

// The Mac stores each natural paragraph on its first block. Project it back
// onto the physical rows for page navigation, PDF selection and progress.
// A sentence spanning rows has one translation and several local anchors.
function projectGroup(owner, byId) {
  const { group, sentences } = owner.translation;
  const ids = group.members;
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > byId.size || !sentences?.length) return;
  const rows = new Map();
  let previous = -1;
  for (const id of ids) {
    const entry = byId.get(id), t = entry?.block.translation;
    if (!t?.group || !nonblank(entry.block.text) || entry.index <= previous || t.group.generation !== group.generation ||
        !Array.isArray(t.group.members) || t.group.members.length !== ids.length ||
        !ids.every((member, i) => t.group.members[i] === member) ||
        !['complete', 'failed'].includes(t.status) || (id !== owner.id && t.sentences?.length)) return;
    previous = entry.index;
    rows.set(id, { status: t.status, sentences: [] });
  }
  let index = 0, offset = 0;
  for (const sentence of sentences) {
    const parts = sentence.parts;
    if (!Array.isArray(parts) || !parts.length || !nonblank(sentence.target)) return;
    const mixed = parts.length > 1 && parts.some(p => isFootnote(byId.get(p.blockId)?.block)) &&
      parts.some(p => !isFootnote(byId.get(p.blockId)?.block));
    let sentenceOffset = 0;
    for (const [i, part] of parts.entries()) {
      const { blockId, page, start, end } = part;
      if (index >= ids.length || ids[index] !== blockId) return;
      const { block } = byId.get(blockId);
      const text = block.text.trim();
      if (page !== block.page || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < offset || start >= end || end > text.length || text.slice(offset, start).trim() ||
          (part.sourceHash && block.translation.sourceHash && part.sourceHash !== block.translation.sourceHash)) return;
      const anchor = text.slice(start, end);
      if ((part.text != null && part.text !== anchor) || !anchor.trim()) return;
      const local = parts.length === 1 ? sentence : {
        source: anchor, target: sentence.target, parts: [part],
        paragraphStart: i === 0 && sentence.paragraphStart,
        continuedFrom: i ? parts[0].page : undefined,
      };
      // A model may have repaired math on just one side of the page cut.
      // Keep that repair only when both surrounding spans still match.
      if (parts.length > 1 && sentence.anchor && sentence.source?.includes('$')) {
        const prefix = sentence.anchor.slice(0, sentenceOffset);
        const suffix = sentence.anchor.slice(sentenceOffset + anchor.length);
        if (sentence.anchor.startsWith(anchor, sentenceOffset) &&
            sentence.source.startsWith(prefix) && sentence.source.endsWith(suffix)) {
          local.anchor = anchor;
          local.source = sentence.source.slice(prefix.length, sentence.source.length - suffix.length);
        }
        sentenceOffset += anchor.length + 1;
      }
      const row = rows.get(blockId);
      if (mixed && isFootnote(block)) row.sharedNote = true;
      row.sentences.push(local);
      offset = end;
      if (offset === text.length) { index++; offset = 0; }
    }
  }
  if (index === ids.length) return rows;
}

export function paragraphRows(blocks) {
  if (!blocks.some(b => b.translation?.group)) return;
  const byId = new Map(blocks.map((block, index) => [block.id, { block, index }]));
  const result = new Map();
  for (const block of blocks) {
    if (!block.translation?.group || block.translation.group.members?.[0] !== block.id) continue;
    const rows = projectGroup(block, byId);
    if (rows) for (const [id, row] of rows) result.set(id, row);
  }
  return result;
}

export function translationCoverage(blocks) {
  let done = 0, total = 0;
  const rows = paragraphRows(blocks);
  for (const block of blocks) {
    if (isDecoration(block) || !needsTranslation(block)) continue;
    total++;
    if (savedTranslation(block, block.translation?.group ? rows.get(block.id) : block.translation)) done++;
  }
  return { done, total };
}

// A native "complete" status or a closed stream is not sufficient. The
// expected translations must also exist in the snapshot used by the reader.
export function confirmTranslation(job, { done, total }) {
  if (job.status !== 'complete') return job;
  total = Math.max(total, job.translationsTotal || 0);
  return { ...job, status: done === total ? 'complete' : 'incomplete', translationsDone: done, translationsTotal: total };
}
