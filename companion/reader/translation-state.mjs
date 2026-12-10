// NeoRead can expose an old translation for a failed replacement. It is
// readable, but not evidence that the current work completed successfully.
function savedTranslation(block) {
  const item = block.translation;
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

export function translationCoverage(blocks) {
  let done = 0, total = 0;
  for (const block of blocks) {
    if (isDecoration(block) || !needsTranslation(block)) continue;
    total++;
    if (savedTranslation(block)) done++;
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
