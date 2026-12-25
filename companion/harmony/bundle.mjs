import { cp, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { dictionary } from '../scripts/dictionary.mjs';

const raw = 'entry/src/main/resources/rawfile';
await mkdir(raw, { recursive: true });
const pdf = 'node_modules/pdfjs-dist/';
const android = '../build/reader/';
for (const name of ['licenses', 'fonts', 'katex.css', 'reader.css']) {
  await cp(android + name, `${raw}/${name}`, { recursive: true });
}
for (const name of ['cmaps', 'standard_fonts', 'wasm']) await cp(pdf + name, `${raw}/${name}`, { recursive: true });
await cp(pdf + 'legacy/build/pdf.worker.min.mjs', `${raw}/worker.mjs`);
await cp(pdf + 'LICENSE', `${raw}/licenses/pdfjs.txt`);
for (const name of ['index.html', 'pad.css']) await cp('reader/' + name, `${raw}/${name}`);
await build({ entryPoints: ['reader/pad.mjs'], format: 'esm', bundle: true, minify: true, target: 'chrome114',
  outfile: `${raw}/pad.js`, legalComments: 'eof', plugins: [dictionary] });
