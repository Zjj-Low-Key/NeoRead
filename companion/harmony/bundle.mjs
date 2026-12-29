import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { releaseKey } from '../updates/channel.mjs';
import { build } from 'esbuild';
import { dictionary } from '../scripts/dictionary.mjs';

const raw = 'entry/src/main/resources/rawfile';
await mkdir(raw, { recursive: true });
const { app } = JSON.parse(await readFile('AppScope/app.json5', 'utf8'));
// Bump shell when the native bridge or packaged dependencies (e.g. PDF worker) change incompatibly.
await writeFile(`${raw}/reader-version.json`, JSON.stringify({
  version: app.versionName, build: app.versionCode, shell: 1, publicKey: releaseKey
}));
const pdf = 'node_modules/pdfjs-dist/';
const android = '../build/reader/';
for (const name of ['licenses', 'fonts', 'katex.css', 'reader.css']) {
  await cp(android + name, `${raw}/${name}`, { recursive: true });
}
for (const name of ['cmaps', 'standard_fonts', 'wasm']) await cp(pdf + name, `${raw}/${name}`, { recursive: true });
await cp(pdf + 'legacy/build/pdf.worker.min.mjs', `${raw}/worker.mjs`);
await cp(pdf + 'LICENSE', `${raw}/licenses/pdfjs.txt`);
for (const name of ['lucide', '@codemirror/commands', '@codemirror/language', '@codemirror/state',
  '@codemirror/view', '@codemirror/streamparser', '@lezer/common', '@lezer/lr', '@lezer/markdown',
  '@lezer/highlight', '@marijn/find-cluster-break', 'crelt', 'style-mod', 'w3c-keyname']) {
  await cp(`node_modules/${name}/LICENSE`, `${raw}/licenses/${name.replace(/[@/]/g,'-')}.txt`);
}
await cp('../../apps/web/src/note-editor/note-editor.css', `${raw}/note-editor.css`);
for (const name of ['index.html', 'pad.css']) await cp('reader/' + name, `${raw}/${name}`);
await build({ entryPoints: ['reader/pad.mjs'], format: 'esm', bundle: true, minify: true, target: 'chrome114',
  // The desktop extensions and tablet must share a single CodeMirror instance.
  alias: { '@codemirror':'./node_modules/@codemirror', '@lezer':'./node_modules/@lezer',
    '@neoread/core':'../../packages/neoread-core/src/index.ts', katex:'../node_modules/katex' },
  loader: { '.css':'empty' }, // KaTeX CSS and fonts are copied with the reader assets above.
  outfile: `${raw}/pad.js`, legalComments: 'eof', plugins: [dictionary] });
