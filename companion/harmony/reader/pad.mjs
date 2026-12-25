import { createLibraryIndex, readingLabels } from '../../reader/library-model.mjs';
import { button, el, icon } from '../../reader/ui.mjs';
import { renderStudy } from '../../reader/study.mjs';
import { load, asset, importPdf, sync, json } from './vault.mjs';
import { read } from './paper.mjs';

const app = document.querySelector('#app'), notice = document.querySelector('#notice');
let catalog, index, current = 'all', search = '', dispose, pending, timer, screen = 0, lastTop = 0;
function say(message, hold = false) {
  clearTimeout(timer);
  notice.hidden = !message;
  notice.textContent = message;
  if (!hold) timer = setTimeout(() => { notice.hidden = true; }, 3500);
}
function show(title) {
  dispose?.(); dispose = null;
  const list = app.querySelector('.tiles');
  if (list) lastTop = list.scrollTop;
  document.title = title;
  app.replaceChildren();
  return ++screen;
}
function study(kind) {
  show('研习');
  const entries = catalog.studies ?? [];
  renderStudy(app, kind, entries, async hash => json(await asset('/study', entries.find(e => e.hash === hash))), home,
    (id, open) => {
      const paper = catalog.papers.find(p => p.id === id);
      if (paper && open) void openPaper(paper);
      return !!paper;
    });
}
async function openPaper(paper) {
  const ticket = show('阅读');
  const entry = paper.local ? { pdf: { hash: paper.id } } : catalog.entries.find(e => e.id === paper.id);
  app.append(button('返回书库', home), el('p', 'wait', '正在打开文档…'));
  try {
    const result = await read(app, paper, entry, home, say, () => ticket === screen);
    if (ticket === screen) dispose = result;
    else result?.();
  } catch (e) { if (ticket === screen) { say(e.message); void home(); } }
}

async function home() {
  const ticket = show('NeoRead');
  const local = await load('local') ?? [];
  if (screen !== ticket) return;
  index = createLibraryIndex({ ...catalog, papers: [...local, ...catalog.papers] });
  const shell = el('div', 'shelf'), nav = el('nav'), body = el('div', 'collection');
  const query = el('input'), picker = el('input'), tiles = el('div', 'tiles'), heading = el('h1');
  picker.type = 'file'; picker.accept = 'application/pdf'; picker.hidden = true;
  picker.onchange = async () => {
    if (!picker.files.length) return;
    try {
      const paper = await importPdf(picker.files[0]);
      if (ticket === screen) { current = 'all'; search = ''; void openPaper(paper); }
    } catch (e) { say(e.message); }
    picker.value = '';
  };
  function paint() {
    const all = index.search(current === 'device' ? 'all' : current, search);
    const papers = current === 'device' ? all.filter(p => p.local) : all;
    tiles.replaceChildren();
    if (!papers.length) {
      const empty = el('div', 'empty');
      empty.innerHTML = icon('book');
      empty.append(el('h2', '', !index.count('all') ? '把书库带到平板上' : '这里还没有论文'),
        el('p', '', !index.count('all') ? '通过 USB 直连或 Tailscale 连接电脑。在 Mac 上打开 NeoRead 设置 → 论文库，生成离线书库配对码，用平板扫码。' : '试试其他关键词或分类。'));
      if (!index.count('all')) empty.append(button('打开本机 PDF', () => picker.click(), {style:'primary'}));
      tiles.append(empty);
    }
    for (const p of papers) {
      const tile = button('', () => openPaper(p), {style:'tile'});
      tile.append(el('small','', p.local ? '本机 PDF' : [p.year, p.venue || p.folders?.[0] || '来自 Mac'].filter(Boolean).join('  ·  ')),
        el('strong','', p.title), el('span','', p.translatedTitle), el('small','',p.author));
      tiles.append(tile);
    }
  }
  function tab(key, name, graphic) {
    const b = button('', () => {
      if (['math','classic'].includes(key)) return study(key);
      current = key; heading.textContent = name;
      nav.querySelector('.selected')?.classList.remove('selected'); b.classList.add('selected');
      paint(); tiles.scrollTop = 0;
    });
    b.innerHTML = icon(graphic);
    b.append(el('span','',name));
    if (current === key) { b.classList.add('selected'); heading.textContent = name; }
    nav.append(b);
  }
  tab('all','全部论文','book'); tab('device','本机导入','folder'); tab('starred','星标','star');
  for (const [k,v] of readingLabels) tab(k,v,k==='reading'?'book':k);
  nav.append(el('small','','研习'));
  tab('math','数学知识','sparkle'); tab('classic','经典论文','list');
  if (index.folders.length) nav.append(el('small','','分类'));
  function folders(items) { for (const item of items) { tab(item.key,item.path,'folder'); folders(item.children); } }
  folders(index.folders);
  if (!heading.textContent) nav.firstChild.click();
  query.type='search'; query.placeholder='搜索标题、作者和标签'; query.value=search;
  query.oninput=()=>{search=query.value; paint();};
  const bar=el('header','actions');
  bar.append(heading,query,picker,button('导入 PDF',()=>picker.click(),{style:'primary'}));
  body.append(bar,tiles);shell.append(nav,body);app.append(shell);paint();tiles.scrollTop = lastTop;
}
window.goBack = () => void home();
window.syncLibrary = () => {
  if (pending) return;
  say('正在同步书库目录…', true);
  pending = sync().then(value => {
    catalog = value;
    if (document.title === 'NeoRead') void home();
    say(`已同步 ${value.papers.length} 篇论文目录 · 首次打开时下载到本机`);
  }).catch(e => say(e.message)).finally(() => { pending = null; });
};
load('catalog').then(value => {catalog = value ?? {papers:[]}; return home();}).catch(() => say('无法打开本机书库，请检查存储空间',true));
