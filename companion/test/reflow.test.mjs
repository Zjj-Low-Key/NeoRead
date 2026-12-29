import assert from 'node:assert/strict';
import test from 'node:test';
import { blockHTML, readingOrder } from '../reader/reflow.mjs';
import { bindReflow } from '../reader/interactions.mjs';
import { navigationItems } from '../reader/navigation.mjs';
import { translationCoverage } from '../reader/translation-state.mjs';

const doc = 'a'.repeat(32);
const render = (b, mode = 'both') => blockHTML(b, doc, mode, undefined, true);
const block = (id, text, label = 'text') => ({ id, page: Number(id[1]), label, text });
function continuation(page) {
  const a = block('p1-b1', 'We study 𝛼'), b = block(`p${page}-b3`, 'in cells. Next. Last.');
  const group = { members: [a.id, b.id] };
  const part = (b, start, end) => ({ blockId: b.id, page: b.page, start, end });
  a.translation = { status: 'complete', group, sentences: [
    { source: 'We study 𝛼 in cells.', target: '研究细胞。', parts: [part(a, 0, a.text.length), part(b, 0, 9)] },
    { source: 'Next.', target: '接着。', parts: [part(b, 10, 15)] },
    { source: 'Last.', target: '最后。', paragraphStart: true, parts: [part(b, 16, 21)] },
  ] };
  b.translation = { status: 'complete', group, sentences: [] };
  return [a, block('p1-b2', 'Diagram', 'image'), b];
}

for (const page of [1, 2]) test(`continued translation across ${page === 1 ? 'columns' : 'pages'} keeps local PDF anchors and counts physical work`, () => {
  const raw = continuation(page), rows = readingOrder(raw);
  assert.deepEqual(rows.map(b => [b.page, b.id]), raw.map(b => [b.page, b.id]));
  assert.equal(navigationItems(rows).pages.get(page).id, page === 1 ? 'p1-b1' : 'p2-b3');
  assert.deepEqual(translationCoverage(raw), { done: 2, total: 2 });
  assert.deepEqual(translationCoverage(rows), { done: 2, total: 2 });
  assert.equal(raw[2].translation.sentences.length, 0);
  const html = rows.map(b => render(b)).join('');
  for (const word of ['研究细胞。', 'We study 𝛼', 'in cells.', '接着。', '最后。']) assert.equal(html.split(word).length, 2);
  assert.doesNotMatch(html, /暂无已保存译文/);
  assert.match(render(rows[2], 'split'), /data-sentence="1">接着。<\/span><\/p><p><span data-sentence="2">最后。/);
  assert.match(render(rows[2], 'source'), /data-sentence="0">in cells\.<\/span>.*data-sentence="1">Next\.<\/span><\/p><p>/);
  assert.doesNotMatch(render(rows[2], 'source'), /研究细胞|译文见/);
  assert.equal(rows[0].translation.sentences[0].source, raw[0].text);
  assert.equal(rows[2].translation.sentences[0].source, 'in cells.');
});

test('a restored formula stays on the correct side of a page cut', () => {
  const raw = continuation(2);
  const sentence = raw[0].translation.sentences[0];
  sentence.anchor = sentence.source;
  sentence.source = sentence.source.replace('𝛼', String.raw`$\alpha$`);
  const rows = readingOrder(raw);
  assert.match(render(rows[0], 'source'), /data-tex="\\alpha"/);
  assert.doesNotMatch(render(rows[2], 'source'), /data-tex|We study/);
});

test('a missing, stale or out-of-order part cannot hide originals or count as a completed group', () => {
  for (const breakGroup of [
    rows => rows.pop(),
    rows => { rows[2].translation.group = { ...rows[2].translation.group, generation: 'other' }; },
    rows => { rows[0].translation.sentences[0].parts[1].page = 1; },
    rows => { rows[0].translation.sentences[0].parts[0].end--; },
    rows => { rows[0].translation.sentences[0].parts.reverse(); },
    rows => { rows[0].translation.sentences[1].parts[0].start++; },
  ]) {
    const raw = continuation(2);
    breakGroup(raw);
    assert.equal(translationCoverage(raw).done, 0);
    const rows = readingOrder(raw);
    assert.match(render(rows[0], 'translation'), /We study 𝛼/);
    if (rows[2]) assert.match(render(rows[2], 'translation'), /in cells\. Next\. Last\./);
  }
  const raw = continuation(2);
  raw[0].translation.status = raw[2].translation.status = 'failed';
  const rows = readingOrder(raw);
  assert.equal(translationCoverage(rows).done, 0);
  assert.match(render(rows[2], 'translation'), /最后。/);
});

test('unique same-page footnotes move beside prose with bilingual controls, not formula buttons', () => {
  const body = block('p1-b1', 'Data 5,6.');
  body.mathText = 'Data^{5},^{6}.';
  body.translation = { status: 'complete', sentences: [{ source: String.raw`Data$^{\text{5,6}}$.`, anchor: body.text, target: String.raw`数据$^{\text{5,6}}$。` }] };
  const later = block('p1-b2', 'Later.'), five = block('p1-b3', '5 First', 'footnote'), six = block('p1-b4', '⁶ Second', 'vision_footnote');
  const rows = readingOrder([body, later, six, five]);
  assert.deepEqual(rows.map(b => b.id), [body.id, five.id, six.id, later.id]);
  const html = render(rows[0]);
  assert.equal(html.match(/data-notes="p1-b3 p1-b4"/g)?.length, 2);
  assert.doesNotMatch(html, /katex|data-tex|\\text/);
  assert.match(render(rows[1]), /<details .*data-note="p1-b3" open><summary>脚注 5<\/summary>.*5 First/s);
  assert.match(render(rows[2], 'source'), /脚注 6.*Second/s);
  assert.equal(body.footnotes, undefined);
});

test('incomplete markers, units, powers, duplicate numbers and wrong pages leave notes in place', () => {
  const later = block('p1-b2', 'Later.'), note = block('p1-b3', '5 First', 'footnote');
  for (const text of ['Area cm⁵.', 'Value d^{5}.', 'See 10^{5}.', 'Data 5.', 'Data⁵,⁶.', 'Data⁵. More⁵.', 'Figure⁵.']) {
    const rows = readingOrder([block('p1-b1', text), later, note]);
    assert.equal(rows[1].id, later.id, text);
    assert.doesNotMatch(render(rows[0]), /footnote-ref/);
  }
  const body = block('p1-b1', 'Data⁵.');
  for (const notes of [[note, { ...note, id: 'p1-b4' }], [{ ...note, page: 2 }]]) {
    assert.equal(readingOrder([body, later, ...notes])[1].id, later.id);
  }
  assert.match(render(readingOrder([body, later, note])[0], 'source'), /footnote-ref/);
});

test('a sentence shared by a footnote and prose is never folded away', () => {
  const raw = continuation(2);
  raw[0].label = 'footnote';
  const html = render(readingOrder(raw)[0]);
  assert.match(html, /研究细胞/);
  assert.doesNotMatch(html, /<details/);
});

test('only actual inline TeX offers copy; preserve citations, literal code, bibliography and equation numbering', () => {
  const text = String.raw`Prose$^{\text{4,6–8}}$. Footnote $^{2}$ and \(^{\dagger}\). Value $x^{2}$ and \(a<b\). $^{n}$ x$^{2}$ and $a=b\tag{3}$.` + ' `$fake$`';
  const html = render(block('p1-b1', text), 'source');
  assert.deepEqual([...html.matchAll(/data-tex="([^"]*)"/g)].map(m => m[1]), ['x^{2}', 'a&lt;b', '^{n}', '^{2}']);
  assert.match(html, /class="katex-display"/);
  assert.doesNotMatch(html, /katex-error/);
  assert.match(html, /Prose<sup>4,6–8<\/sup>\. Footnote <sup>2<\/sup> and <sup>†<\/sup>/);
  assert.match(html, /<code>\$fake\$<\/code>/);
  assert.match(render(block('p1-b2', '[1]: https://example.org', 'reference')), /\[1\]: https:\/\/example.org/);
  assert.match(render(block('p1-b3', '42. Original title', 'reference_content')), /42\. Original title/);
  const formula = block('p1-b4', '', 'display_formula');
  formula.translation = { status: 'complete', formulaMarkdown: String.raw`$$a=b$$$$c=d\tag*{\{4\}}$$` };
  const output = render(formula);
  assert.equal(output.match(/class="katex-display"/g)?.length, 2);
  assert.match(output, /class="formula-number">\{4\}<\/span>/);
  assert.doesNotMatch(output, /data-tex|katex-tag|katex-error/);
  const embedded = { ...formula, label: 'inline_formula', translation: { status: 'complete', formulaMarkdown: '$$x^2$$' } };
  assert.match(render(embedded), /data-tex="x\^2"/);
});

test('copy respects selection, repeated activation, blur, pending rejection and reader teardown', async () => {
  const win = new EventTarget(), document = new EventTarget(), root = new EventTarget();
  let focused = true, selected = false, reject;
  const messages = [], copied = [];
  win.navigator = { clipboard: { writeText(tex) {
    copied.push(tex);
    if (copied.length === 2) return new Promise((_, fail) => { reject = fail; });
  } } };
  Object.assign(document, { defaultView: win, hasFocus: () => focused, getSelection: () => ({ isCollapsed: !selected }) });
  Object.assign(root, { ownerDocument: document, isConnected: true, dataset: { tex: 'x^2' }, closest: selector => selector.includes('inline-math') ? root : null });
  const dispose = bindReflow(root, message => messages.push(message));
  const click = detail => root.dispatchEvent(Object.assign(new Event('click'), { detail }));
  selected = true; click(1);
  selected = false; click(2);
  focused = false; click(1);
  focused = true; click(1);
  await Promise.resolve();
  assert.deepEqual(copied, ['x^2']);
  assert.deepEqual(messages, ['已复制 LaTeX']);
  root.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  win.dispatchEvent(new Event('blur'));
  reject(new Error('not focused'));
  await Promise.resolve();
  dispose(); click(1);
  assert.deepEqual(copied, ['x^2', 'x^2']);
  assert.deepEqual(messages, ['已复制 LaTeX']);
});
