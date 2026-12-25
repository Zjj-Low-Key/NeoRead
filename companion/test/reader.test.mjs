import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { blockHTML, formatMarkdown, readingOrder } from '../reader/reflow.mjs';
import { sseParser } from '../reader/transport.mjs';
import { createLibraryIndex } from '../reader/library-model.mjs';

test('library filters use Mac metadata and do not guess an unknown reading status', () => {
  const papers = [
    { folders: ['Vision/Geometry', 'Vision'], favorite: true, readingStatus: 'reading' },
    { folders: ['Vision/Geometry'], favorite: false, readingStatus: 'done' },
    { folders: [], favorite: true, readingStatus: 'unread' },
    { folders: [] },
  ];
  const count = (view, nested = true) => createLibraryIndex({ papers, includeChildren: nested }).count(view);
  assert.deepEqual(['all', 'starred', 'reading', 'unread', 'done', 'unfiled'].map(v => count(v)), [4, 2, 1, 1, 1, 2]);
  assert.equal(count('folder:vision', true), 2);
  assert.equal(count('folder:vision', false), 1);
});

test('classification keeps desktop order, empty categories, and nested folder membership', () => {
  const paper = { folders: ['Vision/Geometry', 'Foundations'] };
  const index = createLibraryIndex({ categories: ['Unused', 'Vision/Methods', 'VISION'], papers: [paper] });
  const tree = index.folders;
  assert.deepEqual(tree.map(c => c.title), ['Unused', 'Vision', 'Foundations']);
  assert.deepEqual(tree[1].children.map(c => c.title), ['Methods', 'Geometry']);
  assert.deepEqual(index.search('folder:vision'), [paper]);
  assert.deepEqual(createLibraryIndex({ papers: [paper], includeChildren: false }).search('folder:vision'), []);
  assert.deepEqual(createLibraryIndex({ papers: [{ folders: ['Visionary'] }] }).search('folder:vision'), []);
});

test('reflow pairs equation numbers, skips page decorations and displays saved translations and assets in order', () => {
  const id = 'a'.repeat(32);
  const [paragraph, formula] = readingOrder([
    { id: 'p1-b1', page: 1, label: 'header', text: 'Not body' },
    { id: 'p1-b2', page: 1, label: 'text', text: 'An experiment.', translation: { status: 'complete', sentences: [{ source: 'An experiment.', target: '**一项实验。**' }] } },
    { id: 'p1-b3', page: 1, label: 'display_formula', image: true, bounds: { x: .1, y: .2, width: .5, height: .05 }, translation: { status: 'complete', formulaMarkdown: '$$E=mc^2$$' } },
    { id: 'p1-b4', page: 1, label: 'formula_number', text: '(1)', bounds: { x: .7, y: .2, width: .02, height: .04 } },
  ]);
  assert.equal(paragraph.id, 'p1-b2');
  assert.equal(formula.number, '(1)');
  const both = blockHTML(paragraph, id, 'both');
  assert.ok(both.indexOf('An experiment.') < both.indexOf('<strong>一项实验。'));
  assert.doesNotMatch(blockHTML(paragraph, id, 'translation'), /An experiment/);
  assert.doesNotMatch(blockHTML(paragraph, id, 'source'), /一项实验/);
  assert.match(blockHTML({ ...paragraph, translation: undefined }, id, 'translation'), /暂无已保存译文/);
  assert.match(blockHTML(formula, id, 'translation'), /class="katex-display"/);
  assert.match(blockHTML({ ...formula, translation: undefined }, id, 'both'), new RegExp(`/v1/papers/${id}/images/p1-b3`));
});

test('numbered conversions retain nested matrices and show the original number only once', () => {
  const block = { id: 'p3-b2', label: 'display_formula', number: '(wrong)', translation: {
    status: 'complete', formulaMarkdown: String.raw`$$
\begin{bmatrix}x & \begin{pmatrix}a\\b\end{pmatrix}\\y & z\end{bmatrix}=W
\tag*{(3)}
$$`,
  } };
  const html = blockHTML(block, 'a'.repeat(32), 'both');
  assert.match(html, /<mtable\b[^>]*>.*<mtable\b/s);
  assert.match(html, /<mi>W<\/mi>/);
  assert.doesNotMatch(html, /katex-tag|wrong|katex-error/);
  assert.match(html, /<\/div><span class="formula-number">\(3\)<\/span><\/div>$/);
});

test('the local Markdown renderer supports math and tables and does not load document-provided URLs', () => {
  const rendered = formatMarkdown('![external](https://example.com/image) [link](https://example.com) <em>raw</em>\n\n\\(x^2\\)\n\n| A | B |\n| - | - |\n| 1 | 2 |');
  assert.match(rendered, /&lt;em&gt;raw/);
  assert.match(rendered, /class="katex"/);
  assert.match(rendered, /<table>/);
  assert.doesNotMatch(rendered, /<img|href=|https:\/\//);
});

const translatedBlock = (lines, targets, status = 'complete') => ({
  id: 'p1-b1', label: 'text', text: lines.join(' '),
  translation: { status, sentences: lines.map((source, i) => ({ source, target: targets[i] })) },
});
const doc = 'a'.repeat(32);
const pairCount = html => (html.match(/class="bilingual-pair"/g) || []).length;

test('PDF extraction wraps disappear in original prose without removing true compound hyphens', () => {
  const block = { id: 'p1-b1', label: 'text', text: 'How- arXiv:2411.19189v2 [cs.CV] 17 Mar 2025 ever, '
    + 'an estima-\ntor uses ev- ery single-image frame despite limita- tions. It uses a multi- frame model, '
    + 'fixed-\nlength outputs, non- linear fits, state-of- the-art methods, and soft\u00adware for pre- training.' };
  const expected = 'However, an estimator uses every single-image frame despite limitations. It uses a multi-frame model, '
    + 'fixed-length outputs, non-linear fits, state-of-the-art methods, and software for pre-training.';
  assert.equal(blockHTML(block, doc, 'source'), `<p>${expected}</p>\n`);
  assert.ok(blockHTML(block, doc, 'both').includes(expected));
});

test('original prose repair leaves references, protected spans and uncertain terms unchanged', () => {
  const text = 'A star- and triangle-based layout used a calc- vorn module, **obser- vation**, '
    + '`limita- tions`, [ev- ery](https://example.com), and $\\text{limita- tions}$. '
    + 'See arXiv:2411.19189v2 [cs.CV] 17 Mar 2025 for the results.\n\nNext paragraph.';
  const block = { id: 'p1-b1', label: 'text', text, translation: { status: 'complete', sentences: [
    { source: text, target: '译文保留引用 `limita- tions` 和变量 $x^2$。' },
  ] } };
  const rendered = blockHTML(block, doc, 'source');
  assert.match(rendered, /star- and triangle-based.*calc- vorn.*<strong>observation<\/strong>/s);
  assert.match(rendered, /<code>limita- tions<\/code>.*<span class="paper-link">ev- ery<\/span>/s);
  assert.ok(rendered.includes('See arXiv:2411.19189v2 [cs.CV] 17 Mar 2025'));
  assert.match(rendered, /<\/p>\n<p>Next paragraph\.<\/p>/);
  assert.match(blockHTML({ ...block, label: 'reference' }, doc, 'source'), /<strong>obser- vation<\/strong>/);
  assert.match(blockHTML(block, doc, 'translation'), /<code>limita- tions<\/code>/);
  assert.match(formatMarkdown('Assistant quotes limita- tions.'), /limita- tions/);
});

test('PDF word repair preserves paragraph boundaries, soft wraps and deliberate Markdown breaks', () => {
  const text = 'The recov-\r\nery tested devel\u00ad\r\n opment and re- signing.\n\nAn explicit charac-  \nter break.';
  const html = blockHTML({ id: 'p1-b1', label: 'text', text }, doc, 'source');
  assert.equal(html, '<p>The recovery tested development and re-signing.</p>\n<p>An explicit charac-<br>\nter break.</p>\n');
});

test('saved prose reads as one paragraph without adding spaces between Chinese sentences', () => {
  const block = translatedBlock(['First.', 'Second.', 'Third.'], ['这是**第一句**。', '第二句包含 $x^2$。', '最后一句。']);
  const html = blockHTML(block, doc, 'translation');
  assert.equal((html.match(/<p>/g) || []).length, 1);
  assert.match(html, /第一句<\/strong>。第二句/);
  assert.match(html, /class="katex"/);
  assert.match(html, /。最后一句。<\/p>/);
  assert.equal(pairCount(blockHTML(block, doc, 'both')), 0);
});

test('linked reflow keeps original sentence indices across missing translations and restored math', () => {
  const block = translatedBlock(['First.', 'Second.', 'Third.'], ['第一句。', '', '结果是 $x^2$。']);
  const html = blockHTML(block, doc, 'both', undefined, true);
  assert.match(html, /data-sentence="2">Third\.<\/span>/);
  assert.match(html, /data-sentence="2">结果是 .*class="katex"/);
  assert.equal((html.match(/data-sentence="1"/g) || []).length, 1);
  const split = blockHTML(block, doc, 'split', undefined, true);
  assert.doesNotMatch(split, /Second\.|data-sentence="1"/);
  assert.match(split, /data-sentence="2">结果是 /);
});

test('paragraph merging keeps real tables, lists and paragraph breaks', () => {
  const block = translatedBlock(['First.', 'Second.', 'Third.', 'Fourth.'], [
    'Alpha.\n\nAnother paragraph.', '| 列 |\n| --- |\n| 值 |', '- 第一项\n- 第二项', 'A sentence after the list.',
  ]);
  assert.match(blockHTML(block, doc, 'translation'), /<p>Alpha\.<\/p>\s*<p>Another paragraph\.<\/p>\s*<table>[\s\S]*<\/table>\s*<ul>[\s\S]*<\/ul>\s*<p>A sentence/);
});

test('long blocks alternate small pairs only in dual view and preserve repaired formulas', () => {
  const lines = Array.from({ length: 5 }, (_, i) => `Sentence ${i + 1} describes a carefully measured optical signal that was previously unavailable through existing mea- surement techniques.`);
  const targets = lines.map((_, i) => `第${i + 1}句是同一句的译文。`);
  const block = translatedBlock(lines, targets);
  block.translation.sentences[1].anchor = lines[1];
  block.translation.sentences[1].source = lines[1].replace('optical signal', 'optical signal $x^2$');
  const html = blockHTML(block, doc, 'both');
  assert.equal(pairCount(html), 2);
  assert.ok(html.indexOf('Sentence 3') < html.indexOf(targets[0]));
  assert.ok(html.indexOf(targets[2]) < html.indexOf('Sentence 4'));
  assert.ok(html.indexOf('Sentence 5') < html.indexOf(targets[3]));
  assert.doesNotMatch(html, /mea- surement/);
  assert.equal((html.match(/measurement techniques/g) || []).length, 5);
  assert.equal((html.match(/class="katex"/g) || []).length, 1);
  assert.match(blockHTML(block, doc, 'source'), /^<p>[\s\S]+<\/p>\s*$/);
  const targetOnly = blockHTML(block, doc, 'translation');
  assert.equal(pairCount(targetOnly), 0);
  assert.match(targetOnly, new RegExp(targets.join('')));
});

test('fall back to complete original text when a group boundary is not reliable', () => {
  const first = 'This is a full sentence about reconstructing camera motion and evaluating the independently acquired reference measurements.';
  const part1 = 'This longer sentence compares optical signals halfway through a measurement under the first set of recorded conditions';
  const part2 = 'and explains why the remaining reference measurements are needed before interpreting the result.';
  const last = 'The additional recordings are designed to reproduce the experimental conditions and report uncertainty on the estimated motion.';
  const block = translatedBlock([first, first, part1, part2, last], ['一。', '二。', '三。', '四。', '五。']);
  const noSplit = blockHTML(block, doc, 'both');
  assert.equal(pairCount(noSplit), 0);
  assert.ok(noSplit.includes(block.text));
  const valid = translatedBlock([first, first, last, last, last], ['一。', '二。', '三。', '四。', '五。']);
  assert.equal(pairCount(blockHTML(valid, doc, 'both')), 2);
  valid.text += ' An unmatched original sentence stays visible.';
  const missing = blockHTML(valid, doc, 'both');
  assert.equal(pairCount(missing), 0);
  assert.match(missing, /unmatched original sentence stays visible/);
});

test('chat decoder waits for complete events across UTF-8 chunks', () => {
  const source = Buffer.from(': heartbeat\r\n\r\nevent: delta\r\ndata: {"text":"论文"}\r\n\r\nevent: done\ndata: {"ok":true}\n\n');
  const output = [], parser = sseParser((kind, data) => output.push([kind, data]));
  const decoder = new TextDecoder();
  for (const byte of source) parser(decoder.decode(Uint8Array.of(byte), { stream: true }));
  assert.deepEqual(output, [['delta', { text: '论文' }], ['done', { ok: true }]]);
});
