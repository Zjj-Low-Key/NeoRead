import { createLibraryIndex, readingLabels } from '../../reader/library-model.mjs';
import { button, el, icon } from '../../reader/ui.mjs';
import { load, save, importPdf, importReference, sync, submit, asset, cachedKeys, changeStatus, paperSnapshot } from './vault.mjs';
import { trackImports } from './imports.mjs';
import { showDetails } from './details.mjs';
import { read } from './paper.mjs';
import { observeCovers } from './covers.mjs';
import { listColumns, sortFields, sortPapers } from './sort.mjs';
import { createElement, Columns3, Plus, FileUp } from 'lucide';

const app = document.querySelector('#app'), notice = document.querySelector('#notice');
const expanded = new Set(JSON.parse(localStorage.getItem('expanded') || '[]'));
let catalog, current = 'all', search = '', dispose, pending, timer, screen = 0, lastTop = 0, navTop = 0;
let selected, refresh, showTasks, reading, saving, syncing;
const tracking = trackImports(renderProgress,mergePaper,arrived);
function renderProgress() {
  showTasks?.();
  if (!reading) return;
  const task=tracking.tasks.get(reading.paper.id);
  let label=app.querySelector('.reader-progress');
  if (!task) {label?.remove();return;}
  if (!label) {label=el('div','reader-progress');app.append(label);}
  label.textContent=task.text;
}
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
  reading = {paper,entry};
  app.append(button('返回书库', home), el('p', 'wait', '正在打开文档…'));
  try {
    const result = await read(app, paper, { ...entry, libraryId:catalog.libraryId }, home, say, () => ticket === screen);
    if (ticket === screen) { dispose = result; renderProgress(); }
    else result?.();
  } catch (e) { if (ticket === screen) { say(e.message); void home(); } }
}

// A background result only replaces its own row. Never navigate away from
// the current reader, reset search, or send unrelated pending page changes.
async function mergePaper({libraryId,paper,entry}) {
  if (libraryId!==catalog.libraryId) return;
  if (saving) await saving;
  if (syncing) await syncing;
  if (libraryId!==catalog.libraryId) return;
  const existing=catalog.papers.find(p=>p.id===paper.id);
  if (existing && tracking.tasks.has(paper.id)) {
    // Status and page edits may have completed while a PDF was in transit.
    for (const key of ['readingStatus','favorite','page','lastOpenedAt','percentage']) paper[key]=existing[key];
  }
  for (const item of [paper,entry]) {
    const collection = item===paper ? catalog.papers : catalog.entries;
    const i = collection.findIndex(p=>p.id===item.id);
    if (i<0) collection.push(item); else collection[i]=item;
  }
  await save('catalog',catalog);
  refresh?.();
}
function arrived({paper,entry}) {
  if (reading?.entry.pdf.hash===entry.pdf.hash && reading.entry.reading?.hash!==entry.reading.hash) {
    app.querySelector('.edition-ready')?.remove();
    app.append(button('译文已就绪 · 查看对照',()=>openPaper(paper,entry),{style:'edition-ready primary'}));
  } else say(`译文已就绪 · ${paper.title}`);
}
async function home() {
  const ticket = show('NeoRead');
  reading = null;
  const local = await load('local') ?? [];
  if (screen !== ticket) return;
  let entries, papers, index;
  const pinKey='pins:'+(catalog.libraryId || 'offline');
  const pins=new Set(JSON.parse(localStorage.getItem(pinKey) || '[]'));
  const shell = el('div','shelf'), nav = el('nav'), body = el('div','collection');
  const query = el('input'), picker = el('input'), tiles = el('div','tiles'), heading = el('h1');
  const menu = button('分类与书库',()=>shell.classList.toggle('drawer'),{ graphic:'sidebar', style:'icon-button menu' });
  const shade = button('收起侧栏',()=>shell.classList.remove('drawer'),{style:'shade'});
  const choices = el('div','segment view-picker');
  const list = button('列表',()=>switchView('list'),{graphic:'list',style:'icon-button'});
  const grid = button('卡片',()=>switchView('grid'),{graphic:'list',style:'icon-button'});
  grid.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/></svg>';
  choices.append(list,grid);
  const narrow=matchMedia('(max-width:680px)');
  const columns=el('dialog','import-paper list-columns');
  columns.setAttribute('aria-label','列表显示列');
  const chooseColumns=button('',()=>{ columns.showModal(); title(); },{style:'icon-button'});
  chooseColumns.title='列表显示列';
  chooseColumns.setAttribute('aria-label',chooseColumns.title);
  chooseColumns.append(createElement(Columns3,{width:20,height:20,'aria-hidden':true}));
  let preferences=JSON.parse(localStorage.getItem('libraryColumns') || '{}');
  const options=new Map();
  columns.append(el('h2','','列表显示列'));
  for (const [key,name] of sortFields) {
    const label=el('label','keep-local',name), input=el('input');
    input.type='checkbox'; input.disabled=key==='title';
    input.onchange=()=>{
      preferences[key]=input.checked;
      localStorage.setItem('libraryColumns',JSON.stringify(preferences));
      applyColumns();
    };
    options.set(key,input);
    label.prepend(input); columns.append(label);
  }
  const footer=el('footer');
  footer.append(button('恢复默认',()=>{
    preferences={}; localStorage.removeItem('libraryColumns'); applyColumns();
  }),button('完成',()=>columns.close(),{style:'primary'}));
  columns.append(footer);
  columns.onclose=title;
  function applyColumns() {
    const visible=listColumns(preferences,narrow.matches);
    tiles.style.setProperty('--columns',[...visible.values()].join(' '));
    for (const [key,input] of options) {
      input.checked=visible.has(key);
      tiles.classList.toggle('hide-'+key,!input.checked);
    }
  }
  narrow.addEventListener('change',applyColumns);
  applyColumns();
  const tasks=el('div','import-tasks'), detail=el('aside','paper-detail');
  detail.hidden=true;
  detail.setAttribute('aria-label','论文详情');
  // Only animate explicit navigation, not search keystrokes, progress updates
  // or every row of a large library.
  let reveal;
  function navigate() {
    paint();
    reveal?.cancel();
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      reveal=tiles.animate([{opacity:.55,transform:'translateY(7px)'},{opacity:1,transform:'none'}],
        {duration:190,easing:'cubic-bezier(.2,.75,.25,1)'});
    }
  }
  function changeSort(key) {
    const descending = key === sortKey ? direction === 'asc' : key === 'opened' || key === 'createdAt';
    sortKey = key;
    direction = descending ? 'desc' : 'asc';
    localStorage.setItem('librarySort',`${key}:${direction}`);
    navigate();
  }
  let covers, closeDetail, localOnly, lastTap;
  function cancelTap() {
    if (!lastTap) return;
    clearTimeout(lastTap.timer);
    lastTap=null;
  }
  function title() {
    if (!pending) document.title=selected || shell.querySelector('dialog[open]') ? 'NeoRead · 详情' : 'NeoRead';
  }
  function select(id) {
    cancelTap();
    closeDetail?.(); closeDetail=null;
    tiles.querySelector('[aria-selected=true]')?.removeAttribute('aria-selected');
    const target=id && tiles.querySelector(`[data-paper=\"${id}\"]`);
    const paper=target && papers.find(p=>p.id===id);
    selected=paper?.id; title();
    if (!paper) { detail.hidden=true; detail.replaceChildren(); return; }
    target.setAttribute('aria-selected','true');
    const entry=entries.get(id) ?? {pdf:{hash:id}};
    closeDetail=showDetails(detail,paper,entry,catalog.libraryId,{
      close:()=>select(), read:()=>openPaper(paper,entry), send:()=>transfer(paper),
      change:change=>updateStatus(paper,change), pinned:pins.has(id),
      pin:()=>{
        if (pins.has(id)) pins.delete(id); else pins.add(id);
        localStorage.setItem(pinKey,JSON.stringify([...pins])); refresh();
      },
    });
    showTasks();
  }
  async function updateStatus(p,change) {
    if (saving || pending) return;
    const controls=detail.querySelectorAll('button:not(.primary)');
    controls.forEach(b=>b.disabled=true);
    const library=catalog.libraryId;
    saving=(async()=>{
      try {
        if (p.local) {
          const updated=local.map(item=>item.id===p.id ? {...item,...change} : item);
          await save('local',updated);
          Object.assign(p,change);
        } else {
          say('正在写回 Mac · 首次修改请在电脑上允许',true);
          await changeStatus(library,p,change);
          Object.assign(catalog.papers.find(item=>item.id===p.id),change);
          await save('catalog',catalog);
          say('已更新 Mac 论文库');
        }
        refresh?.();
      } catch (error) {
        say(error.message);
        if (!p.local && error.message.includes('已变更')) {
          void paperSnapshot(library,p.id).then(mergePaper).catch(()=>{});
        }
      } finally { controls.forEach(b=>b.disabled=false); }
    })();
    await saving;
    saving=null;
  }
  function back() {
    const dialog=shell.querySelector('dialog[open]');
    if (dialog) dialog.close();
    else if (shell.classList.contains('drawer')) shell.classList.remove('drawer');
    else select();
  }
  window.goBack=back;
  const escape=e=>{ if (e.key==='Escape' && !shell.querySelector('dialog[open]')) back(); };
  document.addEventListener('keydown',escape);
  dispose = () => {
    cancelTap(); covers?.close(); closeDetail?.(); refresh=showTasks=null;
    narrow.removeEventListener('change',applyColumns);
    document.removeEventListener('keydown',escape);
  };
  picker.type = 'file'; picker.accept = 'application/pdf'; picker.hidden = true;
  picker.onchange = async () => {
    if (!picker.files.length) return;
    try {
      const paper=await importPdf(picker.files[0]);
      if (ticket !== screen) return;
      current='all'; search=''; selected=undefined; tiles.scrollTop=0;
      await home();
      if (!localOnly && catalog.libraryId) await transfer(paper);
      else say('PDF 已存到本机，可在论文详情中交给 Mac 处理');
    } catch (e) { say(e.message); }
    picker.value = '';
  };
  function switchView(next) {
    if (view === next) return;
    view = next; localStorage.setItem('view',view); navigate();
  }
  function paint(keepPosition=false) {
    const top=keepPosition ? tiles.scrollTop : 0;
    const found = index.search(current,search);
    count.textContent=String(found.length);
    const cards = view === 'grid';
    sortPapers(found,sortKey,direction);
    list.setAttribute('aria-pressed',String(!cards)); grid.setAttribute('aria-pressed',String(cards));
    covers?.close(); covers = cards ? observeCovers(tiles) : null;
    tiles.classList.toggle('grid',cards);
    tiles.classList.toggle('list',!cards);
    chooseColumns.hidden=cards;
    const fragment = document.createDocumentFragment();
    if (!found.length) {
      const empty = el('div','empty'); empty.innerHTML = icon('book');
      empty.append(el('h2','',!papers.length ? '把书库带到平板上' : '此处暂无论文'),
        el('p','',!papers.length ? '通过 USB 或 Tailscale 连接 Mac，扫描 NeoRead 设置 → 论文库中的离线配对码。' : search ? '试试其他关键词。' : '可以导入本机 PDF 或选择其他分类。'));
      fragment.append(empty);
    } else if (!cards) {
      const head = el('div','columns labels');
      for (const [key,name] of sortFields) {
        const column = button(name,()=>changeSort(key),{style:key});
        if (key === sortKey) {
          column.classList.add('sorted');
          column.append(direction==='asc'?' ↑':' ↓');
        }
        head.append(column);
      }
      fragment.append(head);
    }
    for (const p of found) {
      const entry = entries.get(p.id) ?? { pdf:{hash:p.id} };
      const tile = el('div','tile'), open = button('',()=>{
        if (lastTap?.id===p.id) { cancelTap(); void openPaper(p,entry); return; }
        // The sheet must not intercept a second tap on the right-hand columns.
        cancelTap();
        tiles.querySelector('[aria-selected=true]')?.removeAttribute('aria-selected');
        open.setAttribute('aria-selected','true');
        lastTap={id:p.id,timer:setTimeout(()=>select(selected===p.id?undefined:p.id),320)};
      },{style:cards?'card':'columns row'});
      open.dataset.paper=p.id;
      open.onkeydown=e=>{ if (e.key==='Enter') {e.preventDefault();void openPaper(p,entry);} };
      const titles = el('div','titles');
      titles.append(el('strong','',p.title),el('span','',p.translatedTitle));
      if (p.favorite) titles.classList.add('starred');
      const state = readingLabels.get(p.readingStatus) || (p.local ? '仅本机' : '已同步');
      const badge=el('small','state',state);
      badge.dataset.status=p.readingStatus || (p.local ? 'local' : 'synced');
      if (cards) {
        const source = p.local ? '本机 PDF' : p.venue || p.folders?.[0]?.split('/').at(-1) || '—';
        const frame = el('div','cover');
        frame.append(el('b','',p.title),el('small','',p.author || source));
        covers.add(frame,p,entry);
        open.append(frame,titles,el('small','',p.author || source),badge);
      } else {
        open.append(titles,el('span','author',p.author || '—'),el('span','createdAt',p.createdAt?.slice(0,10) || '—'),
          el('span','opened',p.lastOpenedAt?.slice(0,10) || '—'),badge);
      }
      tile.append(open);
      fragment.append(tile);
    }
    tiles.replaceChildren(fragment); tiles.scrollTop=top;
    select(selected);
  }
  function tab(key,name,graphic,parent=nav) {
    const b = button('',()=>{
      selected=undefined; current = key; heading.textContent = name;
      nav.querySelector('.selected')?.classList.remove('selected'); b.classList.add('selected');
      if (compact.matches) shell.classList.remove('drawer');
      navigate();
    });
    b.innerHTML = icon(graphic);
    b.append(el('span','',name),el('em','',index.count(key)));
    if (current === key) { b.classList.add('selected'); heading.textContent = name; }
    parent.append(b); return b;
  }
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
  refresh=()=>{
    const top=nav.scrollTop;
    entries=new Map(catalog.entries.map(e=>[e.id,e]));
    const hashes=new Set(catalog.entries.map(e=>e.pdf.hash));
    papers=[...local.filter(p=>!hashes.has(p.id)),...catalog.papers];
    index=createLibraryIndex({...catalog,papers});
    nav.replaceChildren(); heading.textContent='';
    tab('all','全部论文','book'); tab('starred','星标','star');
    for (const [k,v] of readingLabels) tab(k,v,k==='reading'?'book':k);
    const pinned=papers.filter(p=>pins.has(p.id));
    if (pinned.length) nav.append(el('small','','置顶'));
    for (const paper of pinned) {
      const pin=button('',()=>{shell.classList.remove('drawer');void openPaper(paper,entries.get(paper.id)??{pdf:{hash:paper.id}});});
      pin.innerHTML=icon('book'); pin.append(el('span','',paper.title)); nav.append(pin);
    }
    if (index.folders.length) nav.append(el('small','','分类'));
    folders(index.folders,nav);
    if (!heading.textContent) {current='all'; heading.textContent='全部论文';nav.firstChild.classList.add('selected');}
    nav.scrollTop=top;
    paint(true);
  };
  showTasks=()=>{
    const list=document.createDocumentFragment();
    const info=detail.querySelector('.detail-progress');
    info?.replaceChildren();
    if (info && !tracking.tasks.has(selected) && entries.has(selected)) {
      const paper=papers.find(p=>p.id===selected);
      info.append(button('查看处理进度并接收译文',()=>tracking.add(paper.id,paper.title)));
    }
    for (const task of tracking.tasks.values()) {
      const row=el('div','import-task'), text=el('div');
      const p=papers.find(p=>p.id===task.id);
      const name=button(p?.title || task.title,()=>openPaper(p,entries.get(p.id)));
      name.disabled=!p;
      const meter=el('progress');
      if (task.fraction!=null) meter.value=task.fraction;
      if (task.error) row.classList.add('issue');
      text.append(name,el('span','',task.text)); row.append(text,meter);
      if (task.error) row.append(button('重新连接',()=>tracking.retry(task),{graphic:'refresh',style:'icon-button'}));
      row.append(button('停止跟踪，不停止 Mac 处理',()=>tracking.remove(task),{graphic:'close',style:'icon-button'}));
      list.append(row);
      if (selected===task.id) info?.append(el('span','',task.text));
    }
    tasks.replaceChildren(list);
  };
  query.type='search'; query.placeholder='搜索标题、作者和标签'; query.value=search;
  query.oninput=()=>{search=query.value; paint();};
  function addPaper() {
    if (pending || saving) return;
    if (lastTap) select();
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
    const offline=el('input'), keep=el('label','keep-local','仅在本机阅读，不发送给 Mac');
    offline.type='checkbox'; keep.prepend(offline); keep.hidden=!catalog.libraryId;
    const choose=button('选择本机 PDF',()=>{
      localOnly=offline.checked; dialog.close(); picker.click();
    },{style:'local'});
    choose.prepend(createElement(FileUp,{width:21,height:21,'aria-hidden':true}));
    form.append(el('h2','','导入论文'),choose,keep,ref,folder,
      el('small','',catalog.libraryId?'开启直接导入后，Mac 自动入库、解析和翻译，可能消耗模型额度。平板会显示进度并接收译文。':'尚未配对，可先在本机阅读 PDF。远程导入请连接 Mac 并配对书库。'),buttons);
    confirm.disabled=!catalog.libraryId;
    form.onsubmit=event=>{
      event.preventDefault();
      if (!input.value.trim()) {input.focus();return;}
      dialog.close();
      void transfer({ref:input.value.trim(),folder:category.value});
    };
    dialog.onclose=()=>{dialog.remove();title();};
    dialog.append(form); shell.append(dialog); dialog.showModal(); title();
  }
  const bar=el('header','actions'), count=el('span','paper-count');
  const searchBox=el('label','library-search'), add=button('导入论文',addPaper,{style:'primary'});
  searchBox.innerHTML=icon('search');
  query.setAttribute('aria-label',query.placeholder);
  searchBox.append(query);
  add.prepend(createElement(Plus,{width:18,height:18,'aria-hidden':true}));
  bar.append(menu,heading,count,searchBox,chooseColumns,choices,picker,add);
  body.append(bar,tasks,tiles,detail);shell.append(shade,nav,body,columns);app.append(shell);
  shell.addEventListener('click',event=>{
    if ((selected || lastTap) && !event.target.closest('.paper-detail,.tile,button,dialog,.import-tasks')) select();
  });
  refresh();showTasks();tiles.scrollTop=lastTop;nav.scrollTop=navTop;
}

async function transfer(paper) {
  if (pending || saving || document.title==='阅读' || app.querySelector('dialog[open]')) return;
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
  try {
    if (paper) {
      progress('正在提交到 Mac 论文库');
      const imported=paper.ref ? await importReference(catalog.libraryId,paper.ref,paper.folder)
        : await submit(paper,catalog.libraryId,progress);
      selected=undefined; current='all'; search=''; app.querySelector('.tiles').scrollTop=0;
      tracking.add(imported.id,paper.title || paper.ref);
      await home();
      return;
    }
    let release;
    syncing=new Promise(resolve=>{release=resolve;});
    let result;
    try {
      result=await sync(progress);
      if (catalog.libraryId!==result.catalog.libraryId) selected=undefined;
      catalog=result.catalog;
      tracking.switchLibrary(catalog.libraryId);
    } finally { syncing=null;release(); }
    const keys = await cachedKeys();
    const updates = catalog.entries.filter(e=>keys.has(e.pdf.hash) && !keys.has(e.reading.hash));
    let failed = 0;
    for (const [i,e] of updates.entries()) {
      const report = fraction=>progress(`更新本机译文 ${i+1} / ${updates.length}`, (i+fraction)/updates.length);
      report(0);
      try { await asset(`/papers/${e.id}/reading`,e.reading,report); } catch { failed++; }
    }
    if (document.title !== '阅读') await home();
    const message = `已同步 ${catalog.papers.length} 篇目录 · 更新 ${updates.length-failed} 篇本机译文`;
    say(message + result.positions + (failed ? ` · ${failed} 篇未更新，请重新同步` : ''));
  } catch (e) { say(e.message); }
  finally {
    clearInterval(tick); panel.remove(); pending=false;
    document.title=selected?'NeoRead · 详情':'NeoRead';
  }
}
window.syncLibrary = () => void transfer();
load('catalog').then(async value=>{
  catalog=value ?? {papers:[],entries:[]};
  await home();
  tracking.switchLibrary(catalog.libraryId);
}).catch(()=>say('无法打开本机书库，请检查存储空间',true));
