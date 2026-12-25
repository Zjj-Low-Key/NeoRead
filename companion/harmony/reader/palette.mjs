import { button, el } from '../../reader/ui.mjs';

const paths = {
  pdf:'M5 3h10l4 4v14H5zM14 3v6h5M8 13h8m-8 4h6',
  split:'M2 4h20v16H2zM12 4v16M5 9h4m-4 4h3m7-4h4m-4 4h3',
  both:'M4 3h16v7H4zM4 14h16v7H4zM7 6.5h8M7 17.5h10',
  source:'M3 5h18M3 10h14M3 15h18M3 20h9',
  translation:'M2 6h12M8 3v3m3 0c0 5-4 9-8 11m1-8 6 6m1 6 5-12 5 12m-8-4h6',
  annotate:'M4 16 16 4q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4M12 21h9',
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
  b.innerHTML=`<svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round"><path d="${paths[key]}"/></svg>`;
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
export function stationery(flow,toolbar) {
  const anchor = button('',()=>{},{style:'tool paper-color'});
  anchor.setAttribute('aria-label','纸张颜色'); anchor.title='纸张颜色';
  anchor.innerHTML='<svg width="25" height="25" viewBox="0 0 24 24" stroke-width="1.6"><rect x="4" y="3" width="16" height="18" rx="4"/><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/></svg>';
  toolbar.append(anchor);
  const colors = [['纯白','#ffffff'],['暖米','#f8f1de'],['护眼绿','#e5efdf'],['雾蓝','#e5eef8'],['浅灰','#e9e9eb'],['淡粉','#fae9e7']];
  const palette = popover(anchor,colors,value=>{
    flow.style.setProperty('--page',value); localStorage.setItem('page-color',value);
  },'纸张颜色');
  palette.select(localStorage.getItem('page-color') || '#ffffff');
  toolbar.append(palette.panel);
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
  bar.append(color,palette.panel,slider,number,previous,next);
  return { previous,next,settings,change(key) {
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
