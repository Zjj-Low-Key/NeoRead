export const sortFields = new Map([
  ['title','标题'], ['author','作者'], ['createdAt','添加时间'], ['opened','最近打开'], ['status','状态'],
]);
// An unset date column follows the compact layout until explicitly changed.
export function listColumns(preferences,narrow) {
  const widths={
    title:narrow ? 'minmax(0,2fr)' : 'minmax(0,3fr)',
    author:narrow ? 'minmax(0,1fr)' : 'minmax(0,1.4fr)',
    createdAt:'90px',opened:'90px',status:'64px',
  };
  const visible=new Map();
  for (const key of sortFields.keys()) {
    const compactDate=narrow && (key==='createdAt' || key==='opened');
    if (key==='title' || (preferences[key] ?? !compactDate)) visible.set(key,widths[key]);
  }
  return visible;
}

const text = new Intl.Collator('zh-CN', { numeric:true, sensitivity:'base' });
const status = new Map([['unread',0], ['reading',1], ['done',2]]);

// search() returns a fresh list already ordered by last open (or import) time.
export function sortPapers(papers, key, direction) {
  if (key === 'opened') {
    if (direction === 'asc') papers.reverse();
    return;
  }
  const sign = direction === 'asc' ? 1 : -1;
  const value = key === 'status' ? p => p.local ? 3 : status.get(p.readingStatus)
    : key === 'createdAt' ? p => Date.parse(p.createdAt)
    : p => p[key]?.trim();
  const compare = key === 'title' || key === 'author' ? text.compare : (a,b) => a-b;
  const missing = v => v == null || v === '' || Number.isNaN(v);
  papers.sort((a,b) => {
    const x = value(a), y = value(b);
    const emptyX = missing(x), emptyY = missing(y);
    if (emptyX || emptyY) return Number(emptyX) - Number(emptyY);
    return sign * compare(x,y);
  });
}
