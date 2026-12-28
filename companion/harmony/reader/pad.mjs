import { createLibraryIndex, readingLabels } from '../../reader/library-model.mjs';
import { button, el, icon } from '../../reader/ui.mjs';
import { load, importPdf, importReference, sync, submit, asset, cachedKeys } from './vault.mjs';
import { read } from './paper.mjs';
import { observeCovers } from './covers.mjs';
import { sortFields, sortPapers } from './sort.mjs';

const app = document.querySelector('#app'), notice = document.querySelector('#notice');
const expanded = new Set(JSON.parse(localStorage.getItem('expanded') || '[]'));
let catalog, current = 'all', search = '', dispose, pending, timer, screen = 0, lastTop = 0, navTop = 0;
let view = localStorage.getItem('view') || 'list';
let [sortKey, direction] = (localStorage.getItem('librarySort') || 'opened:desc').split(':');
const compact = matchMedia('(max-width:900px), (orientation:portrait)');
function say(message, hold = false) {
  clearTimeout(timer);
  notice.hidden = !message;
  notice.textContent = message;
  if (!hold) timer = setTimeout(() => { notice.hidden = true; }, 4200);
}
function show(title) {
  dispose?.(); dispose = null;
  const list = app.querySelector('.tiles');
  if (list) { lastTop = list.scrollTop; navTop = app.querySelector('nav').scrollTop; }
  document.title = title;
  app.replaceChildren();
  return ++screen;
}
async function openPaper(paper, entry) {
  if (pending) return;
  const ticket = show('阅读');
  app.append(button('返回书库', home), el('p', 'wait', '正在打开文档…'));
  try {
    const result = await read(app, paper, { ...entry, libraryId:catalog.libraryId }, home, say, () => ticket === screen);
    if (ticket === screen) dispose = result;
    else result?.();
  } catch (e) { if (ticket === screen) { say(e.message); void home(); } }
}

async function home() {
  const ticket = show('NeoRead');
  const local = await load('local') ?? [];
  if (screen !== ticket) return;
  const entries = new Map(catalog.entries?.map(e => [e.id,e]));
  const mac = new Map(catalog.entries?.map(e => [e.pdf.hash, e.id]));
  const localIds = new Set(local.map(p => mac.get(p.id) ?? p.id));
  const papers = [...local.filter(p => !mac.has(p.id)), ...catalog.papers];
  const index = createLibraryIndex({ ...catalog, papers });
  const shell = el('div','shelf'), nav = el('nav'), body = el('div','collection');
  const query = el('input'), picker = el('input'), tiles = el('div','tiles'), heading = el('h1');
  const menu = button('分类与书库',()=>shell.classList.toggle('drawer'),{ graphic:'sidebar', style:'icon-button menu' });
  const shade = button('收起侧栏',()=>shell.classList.remove('drawer'),{style:'shade'});
  const choices = el('div','segment');
  const list = button('列表',()=>switchView('list'),{graphic:'list',style:'icon-button'});
  const grid = button('卡片',()=>switchView('grid'),{graphic:'list',style:'icon-button'});
  grid.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/></svg>';
  choices.append(list,grid);
  const ordering = el('div','ordering'), field = el('select');
  field.setAttribute('aria-label','排序依据');
  for (const [key, label] of sortFields) field.add(new Option(label,key));
  const reverse = button('',()=>changeSort(sortKey));
  ordering.append(field,reverse);
  field.onchange = () => changeSort(field.value);
  function changeSort(key) {
    const descending = key === sortKey ? direction === 'asc' : key === 'opened' || key === 'createdAt';
    sortKey = key;
    direction = descending ? 'desc' : 'asc';
    localStorage.setItem('librarySort',`${key}:${direction}`);
    paint();
  }
  let covers;
  dispose = () => covers?.close();
  picker.type = 'file'; picker.accept = 'application/pdf'; picker.hidden = true;
  picker.onchange = async () => {
    if (!picker.files.length) return;
    try {
      await importPdf(picker.files[0]);
      if (ticket === screen) { current = 'device'; search = ''; tiles.scrollTop = 0; await home(); }
    } catch (e) { say(e.message); }
    picker.value = '';
  };
  function switchView(next) {
    if (view === next) return;
    view = next; localStorage.setItem('view',view); paint();
  }
  function paint() {
    const matches = index.search(current === 'device' ? 'all' : current, search);
    const found = current === 'device' ? matches.filter(p => localIds.has(p.id)) : matches;
    const cards = view === 'grid';
    sortPapers(found,sortKey,direction);
    field.value = sortKey;
    reverse.textContent = direction === 'asc' ? '↑' : '↓';
    reverse.setAttribute('aria-label',direction === 'asc' ? '当前升序，切换为降序' : '当前降序，切换为升序');
    list.setAttribute('aria-pressed',String(!cards)); grid.setAttribute('aria-pressed',String(cards));
    covers?.close(); covers = cards ? observeCovers(tiles) : null;
    tiles.className = 'tiles '+view;
    const fragment = document.createDocumentFragment();
    if (!found.length) {
      const empty = el('div','empty'); empty.innerHTML = icon('book');
      empty.append(el('h2','',!papers.length ? '把书库带到平板上' : '此处暂无论文'),
        el('p','',!papers.length ? '通过 USB 或 Tailscale 连接 Mac，扫描 NeoRead 设置 → 论文库中的离线配对码。' : search ? '试试其他关键词。' : '可以导入本机 PDF 或选择其他分类。'));
      fragment.append(empty);
    } else if (!cards) {
      const head = el('div','columns labels');
      for (const [key,name] of sortFields) {
        if (key === 'opened') continue;
        const column = button(name,()=>changeSort(key));
        if (key === sortKey) {
          column.className = 'sorted';
          column.append(' '+reverse.textContent);
        }
        head.append(column);
      }
      fragment.append(head);
    }
    for (const p of found) {
      const entry = entries.get(p.id) ?? { pdf:{hash:p.id} };
      const tile = el('div','tile'), open = button('',()=>openPaper(p,entry),{style:cards?'card':'columns row'});
      const titles = el('div','titles');
      titles.append(el('strong','',p.title),el('span','',p.translatedTitle));
      const state = p.local ? '仅本机' : readingLabels.get(p.readingStatus) || '已同步';
      if (cards) {
        const source = p.local ? '本机 PDF' : p.venue || p.folders?.[0]?.split('/').at(-1) || '—';
        const frame = el('div','cover');
        frame.append(el('b','',p.title),el('small','',p.author || source));
        covers.add(frame,p,entry);
        open.append(frame,titles,el('small','',p.author || source),el('small','state',state));
      } else {
        open.append(titles,el('span','',p.author || '—'),el('span','',p.createdAt?.slice(0,10) || '—'),el('span','state',state));
      }
      tile.append(open);
      if (p.local) tile.append(button('交给 Mac 解析翻译',()=>transfer(p),{style:'send-mac'}));
      fragment.append(tile);
    }
    tiles.replaceChildren(fragment); tiles.scrollTop = 0;
  }
  function tab(key,name,graphic,parent=nav) {
    const b = button('',()=>{
      current = key; heading.textContent = name;
      nav.querySelector('.selected')?.classList.remove('selected'); b.classList.add('selected');
      if (compact.matches) shell.classList.remove('drawer');
      paint();
    });
    b.innerHTML = icon(graphic);
    b.append(el('span','',name),el('em','',key==='device'?localIds.size:index.count(key)));
    if (current === key) { b.classList.add('selected'); heading.textContent = name; }
    parent.append(b); return b;
  }
  tab('all','全部论文','book'); tab('device','本机导入','folder'); tab('starred','星标','star');
  for (const [k,v] of readingLabels) tab(k,v,k==='reading'?'book':k);
  if (index.folders.length) nav.append(el('small','','分类'));
  function folders(items,parent) {
    for (const item of items) {
      const row = el('div','branch'); parent.append(row);
      if (item.children.length) {
        const nest = el('div','nested'); parent.append(nest);
        const toggle = button(item.title+' 子分类',()=>setOpen(nest.hidden),{graphic:'more',style:'disclosure'});
        function setOpen(open) {
          nest.hidden = !open; toggle.setAttribute('aria-expanded',String(open));
          if (open) expanded.add(item.key); else expanded.delete(item.key);
          localStorage.setItem('expanded',JSON.stringify([...expanded]));
        }
        nest.hidden = !expanded.has(item.key);
        toggle.setAttribute('aria-expanded',String(!nest.hidden)); row.append(toggle);
        tab(item.key,item.title,'folder',row).addEventListener('click',()=>setOpen(true));
        folders(item.children,nest);
      } else tab(item.key,item.title,'folder',row);
    }
  }
  folders(index.folders,nav);
  if (!heading.textContent) {current='all'; heading.textContent='全部论文';nav.firstChild.classList.add('selected');}
  query.type='search'; query.placeholder='搜索标题、作者和标签'; query.value=search;
  query.oninput=()=>{search=query.value; paint();};
  function addPaper() {
    const dialog=el('dialog','import-paper'), form=el('form');
    const input=el('input'), category=el('select'), ref=el('label','','论文标识或链接'), folder=el('label','','导入分类');
    input.placeholder='arXiv 编号、DOI、链接或完整标题';
    input.required=true; input.maxLength=2048; input.autocomplete='off';
    category.add(new Option('未分类',''));
    function options(items) {
      for (const item of items) {
        category.add(new Option(item.path,item.path,false,item.key===current));
        options(item.children);
      }
    }
    options(index.folders);
    ref.append(input); folder.append(category);
    const buttons=el('footer'), confirm=el('button','primary','交给 Mac 导入');
    confirm.type='submit';
    buttons.append(button('取消',()=>dialog.close()),confirm);
    form.append(el('h2','','导入论文'),button('选择本机 PDF',()=>{dialog.close();picker.click();},{style:'local'}),
      ref,folder,el('small','','支持论文网页和 PDF 链接。在 Mac 确认后下载到论文库并翻译，处理完成后再次同步即可阅读译文。'),buttons);
    form.onsubmit=event=>{
      event.preventDefault();
      if (!input.value.trim()) {input.focus();return;}
      dialog.close();
      void transfer({ref:input.value.trim(),folder:category.value});
    };
    dialog.onclose=()=>dialog.remove();
    dialog.append(form); shell.append(dialog); dialog.showModal();
  }
  const bar=el('header','actions');
  bar.append(menu,heading,query,ordering,choices,picker,button('导入论文',addPaper,{style:'primary'}));
  body.append(bar,tiles);shell.append(shade,nav,body);app.append(shell);paint();tiles.scrollTop=lastTop;nav.scrollTop=navTop;
}

async function transfer(paper) {
  if (pending || document.title==='阅读') return;
  pending = true;
  const panel = el('section','sync'), label = el('div'), meter = el('progress'), clock = el('small');
  panel.setAttribute('role','status'); panel.append(label,clock,meter); document.body.append(panel);
  const start = Date.now();
  const tick = setInterval(()=>{clock.textContent=`${Math.floor((Date.now()-start)/1000)} 秒`;},1000);
  function progress(text, fraction) {
    label.textContent = text;
    if (fraction == null) meter.removeAttribute('value'); else meter.value = fraction;
  }
  document.title = 'NeoRead · 同步';
  let sent, imported;
  try {
    if (paper?.ref) {
      progress('请在 Mac 上确认下载、入库并翻译');
      imported = await importReference(catalog.libraryId,paper.ref,paper.folder);
      sent = imported.status || 'received';
      current='all'; search=''; app.querySelector('.tiles').scrollTop=0;
    } else if (paper) sent = await submit(paper,catalog.libraryId,progress);
    const result = await sync(progress);
    catalog = result.catalog;
    if (imported) {
      const entry = catalog.entries.find(e=>e.id===imported.id);
      if (!entry) throw new Error('新论文不在当前书库，请重新同步');
      await asset(`/papers/${entry.id}/pdf`,entry.pdf,fraction=>progress('下载新论文到平板',fraction));
    }
    const keys = await cachedKeys();
    const updates = catalog.entries.filter(e=>keys.has(e.pdf.hash) && !keys.has(e.reading.hash));
    let failed = 0;
    for (const [i,e] of updates.entries()) {
      const report = fraction=>progress(`更新本机译文 ${i+1} / ${updates.length}`, (i+fraction)/updates.length);
      report(0);
      try { await asset(`/papers/${e.id}/reading`,e.reading,report); } catch { failed++; }
    }
    if (document.title !== '阅读') await home();
    const message = sent ? (['failed','paused','waiting'].includes(sent) ? '已入库，请在 Mac 检查任务状态' : 'Mac 已接收，翻译完成后请再次同步') : `已同步 ${catalog.papers.length} 篇目录 · 更新 ${updates.length-failed} 篇本机译文`;
    say(message + result.positions + (failed ? ` · ${failed} 篇未更新，请重新同步` : ''));
  } catch (e) { say((sent?'Mac 已接收，但同步失败：':'')+e.message); }
  finally {
    clearInterval(tick); panel.remove(); pending=false;
    if (document.title==='NeoRead · 同步') document.title='NeoRead';
  }
}
window.goBack = () => {
  const dialog=app.querySelector('dialog[open]');
  if (dialog) dialog.close(); else if (!pending) void home();
};
window.syncLibrary = () => void transfer();
load('catalog').then(value=>{catalog=value ?? {papers:[]};return home();}).catch(()=>say('无法打开本机书库，请检查存储空间',true));
