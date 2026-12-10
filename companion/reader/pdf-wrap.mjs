import english from 'dictionary-en';
import nspell from 'nspell';

let dictionary;
const isWord = word => (dictionary ??= nspell(english)).correct(word);
// Both fragments can be words in common closed connectives, e.g. “How- ever”.
const closedConnectives = new Set(['although', 'furthermore', 'however', 'moreover', 'nevertheless',
  'nonetheless', 'otherwise', 'therefore', 'whereas', 'whereby', 'wherein', 'wherever', 'whenever']);
// These prefixes also form genuine hyphenated variants (e.g. “re-sign”).
const compoundPrefixes = new Set(['anti', 'co', 'cross', 'ex', 'extra', 'intra', 'micro', 'multi', 'non',
  'over', 'post', 'pre', 'pro', 're', 'self', 'semi', 'sub', 'super', 'ultra', 'under', 'vice', 'well']);
const suspended = new Set(['and', 'or', 'nor', 'but']);
// Match a full arXiv margin stamp only if it interrupts a word that we can
// restore. An arXiv citation elsewhere in a paragraph is not a line break.
const printedWrap = /(?<![\p{L}\p{M}\p{N}_./@\\])([A-Za-z]{1,48})([-\u2010])\s+(?:(arXiv:\s*\d{4}\.\d{4,5}v\d+\s+\[[a-zA-Z][a-zA-Z.-]*\]\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4})\s+)?(?=([a-z][A-Za-z]{0,47})(?![\p{L}\p{M}\p{N}_/@\\]|[.:][\p{L}\p{N}]))/gu;

function repairRun(text) {
  return text.replace(/(?<=\p{L})\u00ad\s*(?=\p{L})|\u00ad/gu, '')
    .replace(printedWrap, (raw, left, dash, stamp, right) => {
      if (suspended.has(right.toLowerCase())) return raw;
      const word = left + right, key = left.toLowerCase();
      if (closedConnectives.has(word.toLowerCase())) return left;
      const joined = isWord(word);
      const explicitCompound = isWord(`${left}-${right}`);
      const rightWord = isWord(right);
      const leftWord = isWord(left) || compoundPrefixes.has(key);
      if (joined && !explicitCompound && !(leftWord && rightWord)) return left;
      if (!stamp && (explicitCompound || (leftWord && rightWord))) return left + dash;
      // Don't guess the spelling of unknown technical terms.
      return raw;
    });
}

// Run after Markdown tokenizes: only prose text/soft line breaks are changed.
// This leaves math, code, list markers, links and deliberately hard breaks alone.
export function pdfWraps(md) {
  md.core.ruler.after('text_join', 'pdf_wraps', state => {
    if (!state.env.pdfSource) return;
    for (let i = 1; i < state.tokens.length; i++) {
      const token = state.tokens[i];
      if (state.tokens[i - 1].type !== 'paragraph_open' || token.type !== 'inline') continue;
      const next = [];
      let linkDepth = 0;
      for (let j = 0; j < token.children.length;) {
        const child = token.children[j];
        if (child.type === 'link_open') linkDepth++;
        else if (child.type === 'link_close') linkDepth--;
        if (linkDepth || !isProse(child)) { next.push(child); j++; continue; }
        let end = j + 1;
        while (end < token.children.length && isProse(token.children[end])) end++;
        const run = token.children.slice(j, end);
        const original = run.map(part => part.type === 'softbreak' ? '\n' : part.content).join('');
        const repaired = repairRun(original);
        if (repaired === original) {
          for (const part of run) next.push(part);
        } else {
          const plain = new state.Token('text', '', 0);
          plain.content = repaired;
          next.push(plain);
        }
        j = end;
      }
      token.children = next;
    }
  });
}

const isProse = token => token.type === 'text' || token.type === 'softbreak';
