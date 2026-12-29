import { button, el } from '../../reader/ui.mjs';

import { createElement, FileText, Columns2, Rows2, WrapText, Languages, Type, StickyNote, BookOpen,
  ArrowLeft, ChevronLeft, ChevronRight, X, Bold, Heading2, List, Sigma, Table2, Crosshair } from 'lucide';

const icons = {
  pdf:FileText, split:Columns2, both:Rows2, source:WrapText, translation:Languages,
  appearance:Type, annotate:StickyNote, notes:BookOpen, back:ArrowLeft, previous:ChevronLeft, next:ChevronRight,
  close:X, bold:Bold, heading:Heading2, list:List, math:Sigma, table:Table2, sync:Crosshair,
};
const paths = {
  read:'M8 11V5a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v7q0 7-7 7-4 0-6-3l-4-6q1-3 5 1z',
  pen:'m4 20 3-11 8-4 4 4-4 8-11 3 6-6m5-9 3-3 4 4-3 3M12 13a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  ball:'m3 21 2-6L17 3q2-2 4 0t0 4L9 19zM5 15l4 4m5-13 4 4m-3 3 5-5 2 2-6 6',
  brush:'M11 13C13 7 20 2 22 2c0 3-5 10-10 12M3 21c5 0 10-1 10-5s-5-5-7-2c-2 3 0 5-3 7Z',
  marker:'m5 14 11-11 6 6-11 11zM4 19l3-3 2 2-3 3H2zm5-9 6 6',
  erase:'m3 13 10-10q1-1 2 0l6 6q1 1 0 2L11 21H8l-5-5q-2-2 0-3ZM7 9l8 8m-5 4h12',
  undo:'M9 5 3 11l6 6M4 11h10q7 0 7 8', redo:'m15 5 6 6-6 6m5-6H10q-7 0-7 8',
};
export function glyph(key,label,action) {
  const b=button('',action,{style:'tool'});
  b.title=label; b.setAttribute('aria-label',label);
  if (icons[key]) b.append(createElement(icons[key], { width:21, height:21, 'aria-hidden':true }));
  else b.innerHTML=`<svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round"><path d="${paths[key]}"/></svg>`;
  return b;
}
function popover(anchor,options,apply,title) {
  const panel=el('div','swatches'); panel.hidden=true;
  panel.append(el('strong','',title));
  const chips = [];
  function select(value) {
    apply(value); anchor.style.setProperty('--swatch',value);
    for (const chip of chips) chip.setAttribute('aria-pressed',String(chip.dataset.color===value));
    panel.hidden=true;
  }
  for (const [label,value] of options) {
    const chip=button('',()=>select(value)); chip.title=label; chip.setAttribute('aria-label',label);
    chip.style.background=value; chip.dataset.color=value; chips.push(chip); panel.append(chip);
  }
  anchor.addEventListener('click',()=>{
    const open=panel.hidden;
    for (const other of document.querySelectorAll('.swatches')) other.hidden=true;
    panel.hidden=!open;
    if (open) {
      const rect=anchor.getBoundingClientRect();
      panel.style.left=Math.max(8,Math.min(innerWidth-panel.offsetWidth-8,rect.x+rect.width/2-panel.offsetWidth/2))+'px';
      panel.style.top=rect.bottom+6+'px';
    }
  });
  return {panel,select};
}
// Keep the paper hex as the saved preference. The first three accents match
// the desktop light, sepia and sage themes.
const papers=[
  ['纯白','#ffffff','#1e1e1e'],
  ['暖米','#f8f1de','#c2643e'],
  ['护眼绿','#e5efdf','#526653'],
  ['雾蓝','#e5eef8','#315f99'],
  ['浅灰','#e9e9eb','#505565'],
  ['淡粉','#fae9e7','#a34160'],
];

export function stationery(flow,toolbar,onInteraction) {
  const panel=el('section','appearance'), colors=el('div','paper-colors');
  panel.hidden=true;
  const anchor=glyph('appearance','阅读外观',()=>toggle(panel.hidden));
  function toggle(open) {
    panel.hidden=!open;
    anchor.setAttribute('aria-expanded',String(open));
  }
  toggle(false);
  const defaults={sourceFont:'serif',translationFont:'sans',sourceSize:17,translationSize:18,leading:1.8,
    syncScroll:false,linkedHover:true,linkedFocus:true,hoverColor:''};
  const prefs={...defaults,...JSON.parse(localStorage.getItem('reading-style') || '{}')};
  const fonts={serif:'Georgia, "Noto Serif CJK SC", serif',sans:'system-ui, sans-serif',mono:'ui-monospace, monospace'};
  const controls=[];
  function apply() {
    for (const language of ['source','translation']) {
      flow.style.setProperty(`--${language}-font`,fonts[prefs[language+'Font']]);
      flow.style.setProperty(`--${language}-size`,prefs[language+'Size']+'px');
    }
    flow.style.setProperty('--leading',prefs.leading);
    flow.style.setProperty('--hover-color',prefs.hoverColor || 'var(--page-highlight)');
    for (const update of controls) update();
  }
  function change(key,value) {
    prefs[key]=value;
    localStorage.setItem('reading-style',JSON.stringify(prefs));
    apply();
  }
  function paper(saved) {
    const [,color,highlight]=papers.find(([,value])=>value===saved) ?? papers[0];
    flow.style.setProperty('--page',color);
    flow.style.setProperty('--pdf-blend',color==='#ffffff' ? 'normal' : 'multiply');
    flow.style.setProperty('--page-highlight',highlight);
    for (const b of colors.children) b.setAttribute('aria-pressed',String(b.dataset.color===color));
  }
  for (const [label,value] of papers) {
    const chip=button('',()=>{ paper(value); localStorage.setItem('page-color',value); });
    chip.title=label; chip.setAttribute('aria-label',label);
    chip.style.background=value; chip.dataset.color=value; colors.append(chip);
  }
  const head=el('div','appearance-head');
  head.append(el('strong','','阅读外观'),button('恢复默认',()=>{
    localStorage.removeItem('page-color'); paper();
    localStorage.removeItem('reading-style'); Object.assign(prefs,defaults); apply();
    onInteraction('syncScroll');
  }));
  panel.append(head,el('span','','纸张颜色'),colors);
  for (const [key,label] of [['syncScroll','双栏默认同步滚动'],['linkedHover','悬停时对照原文和译文'],['linkedFocus','点按或选中时联动高亮并定位']]) {
    const row=el('label','setting-row'), input=el('input');
    input.type='checkbox';
    input.onchange=()=>{ change(key,input.checked); onInteraction(key); };
    controls.push(()=>{ input.checked=prefs[key]; });
    row.append(label,input); panel.append(row);
  }
  const hover=el('div','paper-colors');
  for (const [label,value] of [['跟随纸张',''],['蓝色','#1769c2'],['绿色','#12845a'],['橙色','#df6a10'],['紫色','#8246c8'],['玫红','#c5316c']]) {
    const chip=button('',()=>change('hoverColor',value));
    chip.title=label; chip.setAttribute('aria-label','悬停颜色：'+label);
    if (value) chip.style.background=value;
    else chip.textContent='跟随';
    controls.push(()=>chip.setAttribute('aria-pressed',String(prefs.hoverColor===value)));
    hover.append(chip);
  }
  panel.append(el('span','','悬停颜色'),hover);
  function slider(key,label,min,max,step) {
    const row=el('label','setting-row'), input=el('input'), value=el('span');
    input.type='range'; input.min=min; input.max=max; input.step=step;
    input.setAttribute('aria-label',label);
    input.oninput=()=>change(key,input.valueAsNumber);
    controls.push(()=>{ input.value=prefs[key]; value.textContent=step===1 ? prefs[key]+' px' : prefs[key].toFixed(1); });
    row.append(label,input,value); panel.append(row);
  }
  for (const [key,label] of [['source','原文'],['translation','译文']]) {
    const row=el('label','setting-row'), select=el('select');
    for (const [value,name] of [['serif','衬线体'],['sans','无衬线体'],['mono','等宽体']]) select.add(new Option(name,value));
    select.onchange=()=>change(key+'Font',select.value);
    controls.push(()=>{ select.value=prefs[key+'Font']; });
    row.append(label+'字体',select); panel.append(row);
    slider(key+'Size',label+'字号',12,30,1);
  }
  slider('leading','行距',1.2,2.4,.1);
  panel.append(el('small','','字体、字号和行距仅影响重排文本，不改变 PDF 原页。'));
  paper(localStorage.getItem('page-color')); apply();
  toolbar.append(anchor,panel);
  return {anchor,panel,prefs,close:()=>toggle(false)};
}
export function penTools(bar,select,undo,redo) {
  const colors=['#1a1c21','#4b5669','#8893a6','#884626','#b71c37','#e95050','#ea7416','#ffcb12','#96bf29','#158063','#1cbab6','#297dda','#1655da','#563ac4','#955bc9','#de579d','#f499ba','#ffffff'];
  const defaults={pen:2.5,ball:1.5,brush:6,marker:16,erase:20};
  const prefs=JSON.parse(localStorage.getItem('ink-settings') || '{}');
  const tools=new Map();
  let tool;
  for (const [key,title] of Object.entries({read:'浏览',pen:'钢笔',ball:'圆珠笔',brush:'毛笔',marker:'荧光笔',erase:'橡皮'})) {
    const b=glyph(key,title,()=>select(key)); tools.set(key,b); bar.append(b);
  }
  const color=button('',()=>{},{style:'ink-color tool'}); color.setAttribute('aria-label','笔色');
  const slider=el('input'), number=el('input'); slider.type='range'; number.type='number';
  const settings = () => prefs[tool] ??= {width:defaults[tool],color:tool==='marker'?'#ffcb12':'#1655da'};
  const save=()=>localStorage.setItem('ink-settings',JSON.stringify(prefs));
  const palette=popover(color,colors.map(v=>[v,v]),value=>{settings().color=value; save();},'笔色');
  function size(v) {
    const n=Math.max(.5,Math.min(+slider.max,Math.round(v*2)/2));
    settings().width=n; number.value=slider.value=n; save();
  }
  for (const input of [slider,number]) {
    input.min=.5; input.step=.5; input.setAttribute('aria-label','笔宽（像素）');
  }
  slider.oninput=()=>size(slider.valueAsNumber);
  number.onchange=()=>size(Number.isFinite(number.valueAsNumber)?number.valueAsNumber:settings().width);
  number.onkeydown=e=>{if(e.key==='Enter') number.blur();};
  const previous=glyph('undo','撤销',undo), next=glyph('redo','重做',redo);
  bar.append(color,slider,number,previous,next);
  // Mount the fixed popup outside the frosted, horizontally scrolling bar.
  return { previous,next,settings,swatches:palette.panel,change(key) {
    tool=key; palette.panel.hidden=true;
    for (const [name,b] of tools) b.setAttribute('aria-pressed',String(name===key));
    color.disabled=key==='read'||key==='erase'; slider.disabled=number.disabled=key==='read';
    if (key!=='read') {
      slider.max=number.max=key==='erase'||key==='marker'?48:20;
      number.value=slider.value=settings().width;
      if (key!=='erase') palette.select(settings().color);
    }
  }};
}
