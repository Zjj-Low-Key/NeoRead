import { button, el, icon } from '../../reader/ui.mjs';
import { readingLabels } from '../../reader/library-model.mjs';
import { observeCovers } from './covers.mjs';
import { paperSnapshot, resumePage } from './vault.mjs';

export function showDetails(panel,paper,entry,library,actions) {
  const close = button('关闭详情',actions.close,{graphic:'close',style:'icon-button'});
  const top = el('div','detail-top');
  top.append(el('strong','','论文详情'),close);
  const body = el('div','detail-body'), hero = el('div','detail-hero');
  const frame = el('div','cover'), title = el('div');
  frame.innerHTML = icon('book');
  title.append(el('h2','',paper.title));
  if (paper.translatedTitle) title.append(el('p','',paper.translatedTitle));
  hero.append(frame,title);
  const controls = el('div','detail-controls');
  const read = button('开始阅读',actions.read,{style:'primary'});
  const percent = Math.round(100*(paper.percentage || 0));
  if (percent > 0) read.textContent = `继续阅读 · ${percent}%`;
  void resumePage(entry.pdf.hash,paper,library).then(page=>{
    if (page) read.textContent = `继续阅读 · 第 ${page} 页`;
  }).catch(()=>{});
  const star = button(paper.favorite?'取消星标':'加星标',()=>actions.change({favorite:!paper.favorite}),{graphic:'star',style:'icon-button favorite'});
  star.setAttribute('aria-pressed',String(!!paper.favorite));
  const pin = button(actions.pinned?'取消置顶':'置顶到侧栏',actions.pin,{style:'icon-button'});
  pin.setAttribute('aria-label',pin.textContent);
  pin.setAttribute('aria-pressed',String(actions.pinned));
  pin.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3h8l-1 8 3 3v2H6v-2l3-3zM12 16v5"/></svg>';
  controls.append(read,star,pin);
  body.append(hero,controls);
  const status = el('div','segment status-picker');
  status.setAttribute('aria-label','阅读状态');
  for (const [value,label] of readingLabels) {
    const item = button(label,()=>{ if (value!==paper.readingStatus) actions.change({readingStatus:value}); });
    item.setAttribute('aria-pressed',String(value===(paper.readingStatus || 'unread')));
    status.append(item);
  }
  body.append(status);
  if (paper.local) body.append(button('交给 Mac 解析翻译',actions.send,{style:'send-mac'}));
  const progress = el('div','detail-progress');
  const facts = el('dl');
  function describe(p) {
    facts.replaceChildren();
    function field(name,value) {
      if (value) facts.append(el('dt','',name),el('dd','',value));
    }
    field('作者',p.author || '—');
    field('分类',p.folders?.join('、') || '未分类');
    field('标签',p.tags?.join(' · '));
    field('日期',p.date); field('出处',p.venue);
    field('DOI',p.doi); field('arXiv',p.arxiv);
    field('添加时间',p.createdAt?.slice(0,10));
    field('最近打开',p.lastOpenedAt?.slice(0,10));
    const bytes=entry.pdf.bytes;
    if (bytes) field('文件',bytes<1048576 ? `PDF · ${Math.ceil(bytes/1024)} KB` : `PDF · ${(bytes/1048576).toFixed(1)} MB`);
    field('摘要',p.abstract);
  }
  describe(paper);
  body.append(progress,el('h3','','论文信息'),facts);
  panel.replaceChildren(top,body);
  panel.hidden=false;
  const covers=observeCovers(body);
  covers.add(frame,paper,entry);
  if (!paper.local && !paper.abstract) {
    // A missing Mac must not prevent inspecting or opening a cached paper.
    void paperSnapshot(library,paper.id).then(({paper:p})=>{
      if (body.isConnected) describe(p);
    }).catch(()=>{});
  }
  return ()=>covers.close();
}
