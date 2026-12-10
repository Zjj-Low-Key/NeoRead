// An in-memory read-only index of one downloaded or live Mac library snapshot.
export const readingLabels = new Map([['reading', '在读'], ['unread', '未读'], ['done', '已读']]);
const fold = value => String(value ?? '').normalize('NFKC').toLowerCase();
const folderKey = path => `folder:${path.toLowerCase()}`;
const folderNames = paper => (paper.folders || []).filter(name => typeof name === 'string' && name.length);

function folderTree(names) {
  const roots = [], known = new Map();
  for (const name of names) {
    let parent, path = '';
    for (const title of name.split('/')) {
      path = path ? `${path}/${title}` : title;
      const key = folderKey(path);
      let node = known.get(key);
      if (!node) {
        node = { key, path, title, children: [] };
        known.set(key, node);
        (parent?.children || roots).push(node);
      }
      parent = node;
    }
  }
  return { roots, known };
}

export function createLibraryIndex({ papers, categories = [], includeChildren = true }) {
  const groups = new Map(), extra = new Set();
  function add(key, entry) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const time = p => Date.parse(p.lastOpenedAt) || Date.parse(p.createdAt) || 0;
  const entries = papers.map(paper => ({ paper, time: time(paper),
    text: fold([paper.title, paper.translatedTitle, paper.author, ...(paper.tags || [])].join(' ')) }));
  entries.sort((a, b) => b.time - a.time);
  for (const entry of entries) {
    const p = entry.paper, names = folderNames(p);
    const memberships = new Set(['all']);
    if (p.favorite === true) memberships.add('starred');
    if (readingLabels.has(p.readingStatus)) memberships.add(p.readingStatus);
    if (!names.length) memberships.add('unfiled');
    for (const name of names) {
      extra.add(name);
      let path = name;
      do {
        memberships.add(folderKey(path));
        const cut = path.lastIndexOf('/');
        if (!includeChildren || cut < 0) break;
        path = path.slice(0, cut);
      } while (path);
    }
    for (const key of memberships) add(key, entry);
  }
  const folders = folderTree([...categories.filter(n => typeof n === 'string' && n.length),
    ...[...extra].sort((a, b) => a.localeCompare(b, 'zh'))]);
  const hasStatus = [...readingLabels.keys()].some(key => groups.has(key));
  const members = key => groups.get(key.startsWith('folder:') ? key.toLowerCase() : key) || [];
  return {
    folders: folders.roots,
    folder: key => folders.known.get(key),
    count: key => members(key).length,
    missingStatus: key => entries.length > 0 && !hasStatus && readingLabels.has(key),
    search(key, query = '') {
      const terms = fold(query).trim().split(/\s+/).filter(Boolean);
      return members(key).filter(entry => terms.every(term => entry.text.includes(term))).map(entry => entry.paper);
    },
  };
}
