import { defaultKeymap, history, historyKeymap, redo, undo } from '@codemirror/commands';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { livePreview } from '../../../apps/web/src/note-editor/live-preview';
import { noteMarkdown } from '../../../apps/web/src/note-editor/note-markdown';
import { continueMarkup, insertBlock, setBlock, tableTemplate, toggleInline } from '../../../apps/web/src/note-editor/note-commands';
import { el } from '../../reader/ui.mjs';
import { glyph } from './palette.mjs';
import { load, save } from './vault.mjs';

// The PDF hash stays the same when a local import gets its Mac catalog entry.
export function noteSidebar(hash, say) {
  const key = 'note:' + hash;
  const panel = el('aside','paper-notes');
  panel.hidden = true;
  panel.setAttribute('aria-label','论文笔记');
  const header = el('div','note-head'), status = el('small');
  const tools = el('div','note-tools'), host = el('div','note-editor');
  let view, loading = false, disposed = false, timer, dirty = false, revision = 0;
  const toggle = glyph('notes','笔记', async () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded',String(!panel.hidden));
    if (panel.hidden) { flush(); return; }
    if (view) { view.requestMeasure(); return; }
    if (loading) return;
    loading = true;
    status.textContent = '正在读取…';
    try {
      const doc = await load(key);
      if (disposed) return;
      view = new EditorView({
        doc: doc ?? '', parent: host,
        extensions: [
          noteMarkdown, livePreview(), history(), EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label':'Markdown 笔记', role:'textbox', 'aria-multiline':'true', spellcheck:'false' }),
          placeholder('写下想法，支持 Markdown 和 $LaTeX$ 公式…'),
          keymap.of([
            { key:'Enter', run:continueMarkup },
            { key:'Mod-b', run:editor=>toggleInline(editor,'bold') },
            ...historyKeymap, ...defaultKeymap,
          ]),
          EditorView.updateListener.of(update => {
            if (!update.docChanged) return;
            dirty = true;
            revision++;
            status.textContent = '保存中…';
            clearTimeout(timer);
            timer = setTimeout(flush,300);
          }),
        ],
      });
      view.contentDOM.addEventListener('blur',flush);
      status.textContent = '本机笔记';
    } catch {
      status.textContent = '无法打开笔记，请重试';
    } finally { loading = false; }
  });
  toggle.setAttribute('aria-expanded','false');
  header.append(el('strong','','笔记'),status,glyph('close','关闭笔记',()=>toggle.click()));
  for (const [id,name,command] of [
    ['heading','标题',v=>setBlock(v,'h2')], ['bold','加粗',v=>toggleInline(v,'bold')],
    ['list','列表',v=>setBlock(v,'bullet')], ['math','公式',v=>insertBlock(v,'$$\n\n$$',3)],
    ['table','表格',v=>insertBlock(v,tableTemplate,2)], ['undo','撤销',undo], ['redo','重做',redo],
  ]) {
    const tool = glyph(id,name,()=>{
      if (!view) return;
      command(view);
      view.focus();
    });
    tool.onpointerdown = event => event.preventDefault();
    tools.append(tool);
  }
  panel.append(header,tools,host);

  function flush() {
    if (!dirty) return;
    clearTimeout(timer);
    dirty = false;
    const writing = revision;
    save(key,view.state.sliceDoc()).then(()=>{
      if (writing === revision) status.textContent = '已保存到本机';
    },()=>{
      if (writing !== revision) return;
      dirty = true;
      status.textContent = '保存失败';
      say('笔记未保存，请检查本机空间并复制保留内容。',true);
    });
  }
  document.addEventListener('visibilitychange',flush);
  window.addEventListener('pagehide',flush);
  return { toggle, panel, dispose() {
    disposed = true;
    flush();
    view?.destroy();
    document.removeEventListener('visibilitychange',flush);
    window.removeEventListener('pagehide',flush);
  }};
}
