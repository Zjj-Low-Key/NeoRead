import { button, el, header } from './ui.mjs';
import { formatMarkdown } from './reflow.mjs';

function diagram(d) {
  const figure = el('figure'), caption = el('figcaption', '', `教学示意 · ${d.caption}`);
  if (d.kind === 'flow') {
    const list = el('ol', 'study-steps');
    for (const step of d.steps) list.append(el('li', '', step));
    figure.append(list);
  } else {
    const ns = 'http://www.w3.org/2000/svg';
    const node = (name, attrs) => { const n = document.createElementNS(ns, name); for (const [k,v] of Object.entries(attrs)) n.setAttribute(k,v); return n; };
    const svg = node('svg', {viewBox:'0 0 320 160', role:'img', 'aria-label':d.label});
    const pts = d.points, proj = d.kind === 'projection';
    const unit = proj && d.direction.map(v => v / Math.hypot(...d.direction));
    const foot = ([x,y]) => unit.map(v => v * (unit[0]*x + unit[1]*y));
    const all = proj ? [...pts,...pts.map(foot)] : pts;
    const axis = i => { const a = all.map(p=>p[i]); return [Math.min(...a),Math.max(...a)]; };
    const [xl,xr]=axis(0), [yb,yt]=axis(1); const sx=280/(xr-xl || 1), sy=124/(yt-yb || 1);
    const xy = ([x,y]) => [160+(x-(xl+xr)/2)*(proj?Math.min(sx,sy):sx),80-(y-(yb+yt)/2)*(proj?Math.min(sx,sy):sy)];
    const line = (a,b,dash) => svg.append(node('line',{x1:a[0],y1:a[1],x2:b[0],y2:b[1],stroke:'currentColor','stroke-dasharray':dash || 'none'}));
    if (proj) {
      const feet=pts.map(foot).sort((a,b)=>(a[0]-b[0])*unit[0]+(a[1]-b[1])*unit[1]);
      line(xy(feet[0]),xy(feet.at(-1)));
      for (const p of pts) {const [cx,cy]=xy(p);line([cx,cy],xy(foot(p)),'3 3');svg.append(node('circle',{cx,cy,r:3,fill:'currentColor'}));}
    } else {
      line([20,18],[20,142]);line([20,142],[300,142]);
      svg.append(node('polyline',{points:pts.map(p=>xy(p).join(',')).join(' '),fill:'none',stroke:'currentColor','stroke-width':2}));
    }
    figure.append(el('strong','',d.label),svg);
  }
  figure.append(caption); return figure;
}
function figure(m) {
  const f = el('figure');
  if (m.image && /^data:image\/(png|webp|jpeg|gif);base64,/.test(m.image)) {
    const img = el('img'); img.loading = 'lazy'; img.src = m.image; img.alt = m.label || '原图'; f.append(img);
  }
  if (m.rows?.length) {
    const box = el('div','study-table'), table = el('table');
    for (const [row,heading] of [...(m.headers?.length ? [[m.headers,true]] : []), ...m.rows.map(r=>[r,false])]) {
      const tr=el('tr'); for(const cell of row){const td=el(heading || cell.header?'th':'td','',cell.text ?? cell);td.colSpan=cell.colSpan || 1;td.rowSpan=cell.rowSpan || 1;tr.append(td);}table.append(tr);
    }box.append(table);f.append(box);
  }
  f.append(el('figcaption','',[m.label,m.caption,m.pdfPage && `原文第 ${m.pdfPage} 页`].filter(Boolean).join(' · ')));return f;
}
export function renderStudy(app, kind, entries, read, back, openOriginal) {
  const label = kind === 'math' ? '数学知识' : '经典论文';
  const rows = entries.filter(r=>r.kind===kind);
  const date=el('input');date.type='date'; date.setAttribute('aria-label','研习日期');
  date.value = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const search=el('input','search');search.type='search';search.placeholder='搜索标题、作者或主题';search.setAttribute('aria-label',search.placeholder);
  const article=el('article','study-reading');
  let request=0, catalog=false;
  const toggle=button('总览',()=>catalog ? open(rows.find(r=>r.date===date.value)) : overview());
  const toolbar=el('div','study-tools'); toolbar.append(date,toggle);
  app.append(header(label,[],back),toolbar,search,article);
  function mode(list){catalog=list;toggle.textContent=list?'返回笔记':'总览';search.hidden=!list;article.replaceChildren();article.scrollTop=0;request++;}
  function overview(){
    mode(true);
    const terms=search.value.trim().toLowerCase().split(/\s+/);
    const hits=rows.filter(r=>{const t=[r.title,r.en,r.authors,r.summary,...(r.tags||[])].join(' ').toLowerCase();return terms.every(w=>t.includes(w));});
    for(const r of hits){const b=button('',()=>{date.value=r.date;void open(r);},{style:'paper-card'});b.append(el('small','',r.date),el('strong','paper-title',r.title),el('span','paper-meta',r.summary));article.append(b);}
    if(!hits.length)article.append(el('p','notice',rows.length?'没有匹配的笔记。':'还没有已同步的笔记。'));
  }
  async function open(r){
    mode(false);const token=request;
    if(!r){article.append(el('p','notice','这一天还没有已同步的笔记。可以在总览中查看往期内容，或返回论文库同步 Mac。'));return;}
    article.append(el('p','notice','正在读取离线笔记…'));
    try {
      const n=await read(r.hash); if(token!==request || !article.isConnected)return;
      article.replaceChildren(el('small','',r.date+' · '+label),el('h2','',n.title));
      if(n.en && n.en!==n.title)article.append(el('p','study-meta',n.en));
      article.append(el('small','',[n.authors,n.source,n.published].filter(Boolean).join(' · ')),el('p','',n.summary));
      if(n.documentId && openOriginal(n.documentId,false))article.append(button('阅读库中原文',()=>openOriginal(n.documentId,true)));
      if(n.diagram)article.append(diagram(n.diagram));
      for(const [i,[title,text]] of n.sections.entries()){
        const stage=n.stages?.find(s=>s.start===i);if(stage)article.append(el('small','study-stage',stage.title));
        article.append(el('h3','',title)); const body=el('div','study-body');body.innerHTML=formatMarkdown(text);article.append(body);
        for(const m of n.media||[])if(m.section===title)article.append(figure(m));
      }
    }catch(e){if(request===token)article.replaceChildren(el('p','notice',e.message || '笔记读取失败，请重新同步。'));}
  }
  date.onchange=()=>open(rows.find(r=>r.date===date.value));search.oninput=overview;void open(rows.find(r=>r.date===date.value));
}
