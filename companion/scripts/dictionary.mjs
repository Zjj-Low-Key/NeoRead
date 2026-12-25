import english from 'dictionary-en';

// Replace the package's Node file loader with the same pinned, offline data in WebView.
export const dictionary = {
  name: 'reader-dictionary',
  setup(bundle) {
    bundle.onResolve({ filter: /^dictionary-en$/ }, () => ({ path: 'english', namespace: 'reader-dictionary' }));
    bundle.onLoad({ filter: /.*/, namespace: 'reader-dictionary' }, () => ({
      loader: 'json', contents: JSON.stringify({ aff: english.aff.toString('utf8'), dic: english.dic.toString('utf8') }),
    }));
  },
};
