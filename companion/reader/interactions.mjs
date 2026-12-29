// Insecure LAN previews and some WebViews have no async clipboard. Never
// move focus for this fallback after an asynchronous permission decision.
function copySelection(doc, tex) {
  if (!doc.execCommand) return false;
  const previous = doc.activeElement, selection = doc.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const field = doc.createElement('textarea');
  field.readOnly = true;
  field.style.cssText = 'position:fixed;inset:0;width:1px;height:1px;opacity:0;pointer-events:none';
  field.value = tex;
  doc.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return doc.activeElement === field && doc.hasFocus() && doc.execCommand('copy');
  } finally {
    const restore = doc.activeElement === field && doc.hasFocus();
    field.remove();
    if (restore) {
      previous?.focus({ preventScroll: true });
      if (range) { selection.removeAllRanges(); selection.addRange(range); }
    }
  }
}

function notePanels(article) {
  return new Map(Array.from(article.querySelectorAll('details[data-note]'), n => [n.dataset.note, n]));
}
const panelsFor = (ref, panels) => ref.dataset.notes.split(' ').map(id => panels.get(id)).filter(Boolean);
function syncNotes(article, panels) {
  for (const ref of article.querySelectorAll('.footnote-ref')) {
    ref.setAttribute('aria-expanded', String(panelsFor(ref, panels).every(panel => panel.open)));
  }
}

// Delegate on a stable reader root: tablet page virtualization replaces
// articles, and the phone replaces its article on a mode/snapshot change.
export function bindReflow(root, notify) {
  const doc = root.ownerDocument, win = doc.defaultView;
  let ticket = 0, notice, timer;
  function cancel() {
    ticket++;
    clearTimeout(timer);
    notice?.remove();
  }
  function report(message) {
    if (notify) { notify(message); return; }
    notice ??= doc.createElement('div');
    notice.className = 'copy-status';
    notice.setAttribute('role', 'status');
    notice.textContent = message;
    doc.body.append(notice);
    clearTimeout(timer);
    timer = setTimeout(() => notice.remove(), 1800);
  }
  async function copy(math) {
    if (doc.hidden || !doc.hasFocus() || !math.isConnected) return;
    const current = ++ticket;
    let copied = false;
    try {
      const clipboard = win.navigator.clipboard;
      if (clipboard?.writeText) {
        await clipboard.writeText(math.dataset.tex);
        copied = true;
      } else copied = copySelection(doc, math.dataset.tex);
    } catch { /* Permission denied or the WebView lost focus. */ }
    if (current === ticket && math.isConnected && doc.hasFocus() && !doc.hidden) {
      report(copied ? '已复制 LaTeX' : '复制失败，请选择文字后复制。');
    }
  }
  function activate(event) {
    const ref = event.target.closest('.footnote-ref');
    if (ref && event.type === 'click') {
      event.stopPropagation();
      const article = ref.closest('article') || root;
      const panels = notePanels(article), group = panelsFor(ref, panels);
      const open = !group.every(panel => panel.open);
      for (const panel of group) panel.open = open;
      syncNotes(article, panels);
      return;
    }
    const math = event.target.closest('.inline-math[data-tex]');
    if (!math || event.defaultPrevented || event.isComposing) return;
    if (event.type === 'keydown') {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
    }
    event.stopPropagation();
    if (event.repeat || event.detail > 1 || doc.getSelection()?.isCollapsed === false) return;
    void copy(math);
  }
  function toggle(event) {
    if (!event.target.matches('details[data-note]')) return;
    const article = event.target.closest('article') || root;
    syncNotes(article, notePanels(article));
  }
  const capture = { capture: true };
  root.addEventListener('click', activate, capture);
  root.addEventListener('keydown', activate, capture);
  root.addEventListener('toggle', toggle, capture);
  win.addEventListener('blur', cancel);
  doc.addEventListener('visibilitychange', cancel);
  return () => {
    cancel();
    root.removeEventListener('click', activate, capture);
    root.removeEventListener('keydown', activate, capture);
    root.removeEventListener('toggle', toggle, capture);
    win.removeEventListener('blur', cancel);
    doc.removeEventListener('visibilitychange', cancel);
  };
}
