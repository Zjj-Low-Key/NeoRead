import MarkdownIt from 'markdown-it';
import { katex } from '@mdit/plugin-katex';
import { renderToString } from 'katex';
import { pdfWraps } from './pdf-wrap.mjs';
import { isDecoration, illustrationLabels, paragraphRows } from './translation-state.mjs';
import { footnoteOrder, isFootnote, locateMarker, noteNumber } from './footnotes.mjs';

const mathOptions = { trust: false, throwOnError: false, strict: 'ignore', maxExpand: 200, maxSize: 25 };
const markdown = new MarkdownIt({ html: false, linkify: false, maxNesting: 16 })
  .use(katex, { ...mathOptions, delimiters: 'all' }).use(pdfWraps);
// Only figures identified by the desktop block API can load. Model output and paper text may not load URLs.
markdown.renderer.rules.image = (tokens, i) => markdown.utils.escapeHtml(tokens[i].content);
markdown.renderer.rules.link_open = () => '<span class="paper-link">';
markdown.renderer.rules.link_close = () => '</span>';
export const formatMarkdown = text => markdown.render(String(text || ''));
const inline = text => markdown.renderInline(String(text || ''), { reading: true });
const esc = markdown.utils.escapeHtml;

// Restored citations can directly follow a word, where the normal dollar
// delimiter rule deliberately refuses to start math. Keep them out of KaTeX
// (and therefore also out of zoom, clipboard and formula selection).
const raisedLabel = /^(?:\{\})?\^(?:\{(?:\\(?:text|mathrm)\{([^{}]+)\}|([^{}]+))\}|([\d*†‡]))$/u;
function citation(tex) {
  const match = raisedLabel.exec(tex.trim());
  if (!match) return;
  const label = (match[1] || match[2] || match[3]).replaceAll('\\,', ' ')
    .replaceAll('\\ddagger', '‡').replaceAll('\\dagger', '†').replaceAll('\\ast', '∗').trim();
  if (/^[\d\s,，;；.()（）[\]–—\-*†‡§∗]+$/u.test(label)) return label;
}
markdown.inline.ruler.before('escape', 'raised_reference', (state, silent) => {
  if (state.src[state.pos] !== '$' || state.src[state.pos + 1] !== '^') return false;
  const end = state.src.indexOf('$', state.pos + 2);
  if (end < 0 || end >= state.posMax) return false;
  const tex = state.src.slice(state.pos + 1, end);
  if (!citation(tex)) return false;
  if (!silent) state.push('math_inline', 'math', 0).content = tex;
  state.pos = end + 1;
  return true;
});
const renderText = markdown.renderer.rules.text;
markdown.renderer.rules.text = (tokens, i, options, env, renderer) => {
  const html = renderText(tokens, i, options, env, renderer);
  return env.reading ? html.replace(/\^\{([\d,，–\-]+)\}/gu, '<sup>$1</sup>') : html;
};
const renderMath = markdown.renderer.rules.math_inline;
markdown.renderer.rules.math_inline = (tokens, i, options, env, renderer) => {
  const tex = tokens[i].content.trim();
  const label = citation(tex), before = tokens[i - 1];
  if (label && !(before?.type === 'text' && /(?:\d|\b[a-zA-Z])$/.test(before.content))) return `<sup>${esc(label)}</sup>`;
  // KaTeX only accepts equation tags in display mode, even when a model
  // put the formula between single dollar signs.
  if (/\\tag\*?\s*\{/.test(tex)) return renderToString(tex, { ...mathOptions, displayMode: true });
  const html = renderMath(tokens, i, options, env, renderer);
  if (!env.reading || !tex || html.includes('katex-error') || /^\[\d+(?:[,–-]\d+)*\]$/u.test(tex)) return html;
  return `<span class="inline-math" role="button" tabindex="0" aria-label="复制 LaTeX" data-tex="${esc(tex)}">${html}</span>`;
};

// The desktop stores the verified equation number in a trailing \tag*{…}
// for Markdown export. Keep it out of KaTeX's absolutely positioned tag slot.
function splitFormulaTag(markdown) {
  const tag = /\n?\\tag\*\{((?:\\[{}]|[^{}])*)\}\s*\$\$\s*$/.exec(markdown);
  return tag ? { markdown: `${markdown.slice(0, tag.index)}\n$$\n`, number: tag[1].replace(/\\([{}])/g, '$1') } : { markdown };
}

export function readingOrder(blocks) {
  const paired = new Set(), numbers = new Map();
  const formulas = blocks.filter(b => b.label === 'display_formula' && b.bounds);
  for (const b of blocks) {
    if (b.label !== 'formula_number' || !b.bounds || !b.text?.trim()) continue;
    const n = b.bounds;
    const matches = formulas.filter(f => f.page === b.page && !numbers.has(f.id)).flatMap(f => {
      const r = f.bounds;
      const height = Math.min(r.height, n.height);
      const overlap = Math.min(r.y + r.height, n.y + n.height) - Math.max(r.y, n.y);
      const gap = n.x - r.x - r.width;
      return height > 0 && overlap / height >= .4 && gap >= -.01 && gap <= .25 ?
        [{ id: f.id, distance: Math.max(0, gap) + Math.abs(r.y + r.height / 2 - n.y - n.height / 2) }] : [];
    }).sort((a, b) => a.distance - b.distance);
    if (!matches.length || matches[1]?.distance - matches[0].distance < .01) continue;
    numbers.set(matches[0].id, b.text.trim());
    paired.add(b.id);
  }
  const groups = paragraphRows(blocks);
  const rows = blocks.filter(b => !isDecoration(b) && !paired.has(b.id)).map(b => ({
    ...b, number: numbers.get(b.id) ?? b.number,
    translation: b.translation?.group ? groups.get(b.id) : b.translation,
  }));
  return footnoteOrder(rows);
}

// A saved translation record is not a paragraph. Merge prose, but render real
// Markdown structures (tables, lists, display math, etc.) as their own blocks.
function fragment(text, pdfSource = false, refs) {
  const env = { pdfSource, reading: true }, tokens = markdown.parse(text, env);
  const prose = tokens.length === 3 && tokens[0].type === 'paragraph_open' && tokens[2].type === 'paragraph_close';
  if (prose && refs?.length) {
    let html = '', offset = 0;
    for (const { numbers, ids } of refs) {
      const mark = locateMarker(text, numbers);
      if (!mark || mark.start < offset) continue;
      html += inline(text.slice(offset, mark.start));
      html += `<button type="button" class="footnote-ref" data-notes="${esc(ids.join(' '))}" aria-label="脚注 ${esc(numbers)}" aria-expanded="true">${esc(numbers)}</button>`;
      offset = mark.end;
    }
    if (offset) return { text, prose, html: html + inline(text.slice(offset)) };
  }
  const html = prose ? markdown.renderer.renderInline(tokens[1].children, markdown.options, env) : markdown.renderer.render(tokens, markdown.options, env);
  return { text, html, prose };
}
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
function joinSentences(parts) {
  return parts.map(({ text, html }, i) => {
    if (!i) return html;
    const left = parts[i - 1].text.trimEnd().replace(/[*_`]+$/, '').at(-1) || '';
    const right = text.trimStart().replace(/^[*_`]+/, '')[0] || '';
    return (cjk.test(left) || cjk.test(right) ? '' : ' ') + html;
  }).join('');
}
function translatedParagraph(parts) {
  let body = '', run = [];
  const flush = () => {
    if (run.length) body += `<p>${joinSentences(run)}</p>`;
    run = [];
  };
  for (const part of parts) {
    if (part.paragraphStart) flush();
    if (part.prose) run.push(part);
    else { flush(); body += part.html; }
  }
  flush();
  return body;
}

// Match the saved PDF anchors in order. Never drop unmatched original text to
// make a pair fit. Keep NeoRead's restored inline math when the anchor matches.
function alignedSources(source, sentences) {
  const parts = [];
  let end = 0;
  for (const { source: model, anchor } of sentences) {
    if (typeof model !== 'string' || !model.trim()) return;
    const key = (typeof anchor === 'string' && anchor.trim()) || model.trim();
    const start = source.indexOf(key, end);
    if (start < 0) return;
    const gap = source.slice(end, start);
    if (gap.trim()) return;
    end = start + key.length;
    const display = anchor && !/[\\$]/.test(key) && /\$[^$]+\$/.test(model) ? model.trim() : key;
    parts.push({ gap, display, end });
  }
  if (parts.length && !source.slice(end).trim()) return parts;
}
const shownSource = (parts, trimStart = false) => parts.map(({ gap, display }, i) => (trimStart && i === 0 ? '' : gap) + display).join('');
const sourceDiv = html => `<div class="source">${html}</div>`;
const translationDiv = html => `<div class="translation">${html}</div>`;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'sentence' }) : null;

const sentenceTag = (html,index) => `<span data-sentence="${index}">${html}</span>`;
function sourceSentences(parts,start,full,refs) {
  const chunks=parts.map(({display})=>fragment(display,true,refs));
  if (!chunks.every(c=>c.prose)) return full;
  const render=tagged=>chunks.map(({html},i)=>(i ? parts[i].gap : '')+(tagged ? sentenceTag(html,start+i) : html)).join('');
  // Avoid breaking emphasis, math, or links spanning multiple sentences.
  return render(false)===full ? render(true) : full;
}

function pairedParagraphs(source, aligned, targets, link) {
  if (!segmenter || source.trim().length < 520 || !aligned || aligned.length < 4 || aligned.length !== targets.length || !targets.every(t => t.prose)) return;
  const full = fragment(shownSource(aligned), true);
  if (!full.prose) return;
  const boundaries = new Set(Array.from(segmenter.segment(source), s => s.index + s.segment.trimEnd().length));
  // ponytail: use groups of 2–3 saved sentences rather than device-dependent
  // line measurement; adjust the threshold if long groups still read poorly.
  const count = Math.ceil(aligned.length / 3), pairs = [];
  let start = 0, combined = '';
  for (let group = 1; group <= count; group++) {
    const end = Math.ceil(group * aligned.length / count);
    if (end < aligned.length && !boundaries.has(aligned[end - 1].end)) return;
    const chunk = fragment(shownSource(aligned.slice(start, end), true), true);
    if (!chunk.prose) return;
    combined += aligned[start].gap + chunk.html;
    const html=link ? sourceSentences(aligned.slice(start,end),start,chunk.html) : chunk.html;
    pairs.push(`<div class="bilingual-pair">${sourceDiv(`<p>${html}</p>`)}${translationDiv(translatedParagraph(targets.slice(start, end)))}</div>`);
    start = end;
  }
  // Do not split across inline math, emphasis, or any other Markdown syntax.
  const fold = html => html.replace(/\s+/gu, ' ').trim();
  if (fold(combined) === fold(full.html)) return pairs.join('');
}

export function blockHTML(b, doc, mode, revision, linkSentences=false) {
  const body = blockContent(b, doc, mode, revision, linkSentences);
  if (!isFootnote(b) || b.translation?.sharedNote) return body;
  const number = noteNumber(b);
  return `<details class="paper-footnote" data-note="${esc(b.id || '')}" open><summary>脚注${number ? ` ${number}` : ''}</summary>${body}</details>`;
}

function blockContent(b, doc, mode, revision, linkSentences) {
  const t = b.translation;
  const translated = t?.status === 'complete' || t?.status === 'failed';
  const src = b.caption || b.text || '';
  const hasImage = b.image && /^[a-f0-9]{32}$/.test(doc) && /^p[1-9]\d{0,6}-b[1-9]\d{0,6}$/.test(b.id);
  const root = revision && /^[a-f0-9]{64}$/.test(revision) ? `/offline/${revision}/papers` : '/v1/papers';
  const asset = hasImage ? `<img loading="lazy" decoding="async" alt="${esc(b.caption || ({ table: '论文表格', display_formula: '原文公式', inline_formula: '原文公式' }[b.label] || '论文插图'))}" src="${root}/${doc}/images/${b.id}">` : '';
  if (b.label === 'display_formula' || b.label === 'inline_formula') {
    const tex = translated && t.formulaMarkdown;
    const tagged = tex && splitFormulaTag(tex);
    const number = tagged?.number || b.number;
    const single = tagged && !number && b.label === 'inline_formula' && /^\s*\$\$([^$]+)\$\$\s*$/.exec(tagged.markdown);
    const math = single ? inline(`\\(${single[1].trim()}\\)`) :
      tagged && formatMarkdown(tagged.markdown.replace(/\$\$([\s\S]*?)\$\$/g, (_, expr) => `\n$$\n${expr.trim()}\n$$\n`));
    return `<div class="formula"><div class="formula-body">${math && (!asset || !math.includes('katex-error')) ? math : asset || formatMarkdown(src)}</div>${number ? `<span class="formula-number">${esc(number)}</span>` : ''}</div>`;
  }
  // Do not turn numbered bibliography entries into lists or swallow a
  // “[1]: …” entry as a Markdown reference definition.
  if (['reference', 'reference_content', 'formula_number'].includes(b.label)) return asset || `<p>${markdown.renderInline(src)}</p>`;
  if ((hasImage || illustrationLabels.has(b.label)) && !b.caption) return asset || formatMarkdown(src);
  const sentences = t?.sentences || [];
  const aligned = translated ? alignedSources(src, sentences) : undefined;
  const restored = aligned ? shownSource(aligned) : src;
  const heading = b.label === 'doc_title' || b.label === 'paragraph_title';
  const stripHeading = text => text.trim().replace(/^#{1,6}\s+/, '');
  // Keep saved sentence anchors against the extracted text; repair only the rendered copy.
  const pdfSource = !b.caption && (!b.label || ['text', 'abstract', 'content', 'vertical_text'].includes(b.label));
  const breaks = aligned && sentences.some((s, i) => i > 0 && s.paragraphStart);
  const renderSource = () => {
    if (heading) return `<h2>${inline(stripHeading(restored))}</h2>`;
    if (b.footnotes || breaks || (linkSentences && aligned && pdfSource)) {
      const paragraph = (parts, start) => {
        const full = fragment(parts ? shownSource(parts, true) : restored, pdfSource, b.footnotes);
        if (!full.prose) return full.html;
        const html = linkSentences && parts ? sourceSentences(parts, start, full.html, b.footnotes) : full.html;
        return `<p>${html}</p>`;
      };
      if (!breaks) return paragraph(aligned, 0);
      let start = 0, body = '';
      for (let i = 1; i <= aligned.length; i++) {
        if (i !== aligned.length && !sentences[i].paragraphStart) continue;
        body += paragraph(aligned.slice(start, i), start);
        start = i;
      }
      return body;
    }
    return markdown.render(restored, { pdfSource, reading: true });
  };
  if (mode === 'source') return asset + renderSource();

  const targets = [];
  if (translated) sentences.forEach(({target, continuedFrom, paragraphStart},i)=>{
    if (typeof target !== 'string' || !target.trim()) return;
    const refs = b.footnotes?.filter(ref => aligned && locateMarker(aligned[i].display, ref.numbers));
    const part = Number.isSafeInteger(continuedFrom) && continuedFrom > 0 ? {
      text: '', prose: true,
      html: `<small class="continuation">译文见${continuedFrom === b.page ? '前段' : `第 ${continuedFrom} 页`}</small>`,
    } : heading ? { text: stripHeading(target), html: inline(stripHeading(target)) } : fragment(target, false, refs);
    part.paragraphStart = paragraphStart;
    if (linkSentences && (part.prose || heading)) part.html=sentenceTag(part.html,i);
    targets.push(part);
  });
  if (mode === 'both' && !asset && !b.caption && !breaks && !b.footnotes && (!b.label || b.label === 'text')) {
    const paired = pairedParagraphs(src, aligned, targets, linkSentences);
    if (paired) return paired;
  }
  const target = heading && targets.length ? `<h3>${joinSentences(targets)}</h3>` : translatedParagraph(targets);
  // Keep untranslated or failed blocks readable until the Mac saves their translation.
  return asset + (mode === 'both' || !target ? sourceDiv(renderSource()) : '') +
    (target ? translationDiv(target) : src ? '<small class="untranslated">暂无已保存译文</small>' : '');
}
