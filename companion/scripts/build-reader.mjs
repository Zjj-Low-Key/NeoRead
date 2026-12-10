import { cp, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
import english from 'dictionary-en';

// Replace the package's Node file loader with the same pinned, offline data in WebView.
const dictionary = {
  name: 'reader-dictionary',
  setup(bundle) {
    bundle.onResolve({ filter: /^dictionary-en$/ }, () => ({ path: 'english', namespace: 'reader-dictionary' }));
    bundle.onLoad({ filter: /.*/, namespace: 'reader-dictionary' }, () => ({
      loader: 'json', contents: JSON.stringify({ aff: english.aff.toString('utf8'), dic: english.dic.toString('utf8') }),
    }));
  },
};

const out = new URL('../build/reader/', import.meta.url);
const licenses = new URL('licenses/', out);
const jsLicenses = {
  '@mdit/helper': 'LICENSE', '@mdit/plugin-katex': 'LICENSE', '@mdit/plugin-tex': 'LICENSE',
  entities: 'LICENSE', katex: 'LICENSE', 'linkify-it': 'LICENSE', 'markdown-it': 'LICENSE',
  mdurl: 'LICENSE', 'punycode.js': 'LICENSE-MIT.txt', 'uc.micro': 'LICENSE.txt',
  'dictionary-en': 'license', nspell: 'license', 'is-buffer': 'LICENSE',
};
await mkdir(licenses, { recursive: true });
await Promise.all([
  cp(new URL('../licenses/', import.meta.url), licenses, { recursive: true }),
  ...Object.entries(jsLicenses).map(([name, file]) => cp(
    new URL(`../node_modules/${name}/${file}`, import.meta.url),
    new URL(`${name.replace(/[\/@]/g, '-')}.txt`, licenses),
  )),
  ...['index.html', 'reader.css'].map(name => cp(new URL(`../reader/${name}`, import.meta.url), new URL(name, out))),
  cp(new URL('../node_modules/katex/dist/katex.min.css', import.meta.url), new URL('katex.css', out)),
  cp(new URL('../node_modules/katex/dist/fonts', import.meta.url), new URL('fonts', out), { recursive: true }),
  build({ entryPoints: ['reader/app.mjs'], bundle: true, minify: true, target: 'chrome100', outfile: 'build/reader/reader.js', legalComments: 'eof', plugins: [dictionary] }),
]);
