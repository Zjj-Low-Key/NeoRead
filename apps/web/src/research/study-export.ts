import { studyLabels, type ResearchItem, type ResearchMedia, type StudyDesktop } from '../../../../packages/neoread-core/src/research-daily';
import { sanitizeCustomSvg } from '../../../../packages/neoread-core/src/custom-svg';
import { exportMarkdownFile, type ExportFormat } from '../document-export';
import { fileTitle } from '../download';
import { researchURL } from './source-link';

const escapeLabel = (s: string) => s.replace(/[\\\[\]]/g, '\\$&').replace(/\s*\n\s*/g, ' ');
const link = (label: string, src?: string) => {
  const url = researchURL(src);
  return url ? `[${escapeLabel(label)}](<${url}>)` : '';
};
function dataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// GFM has no merged cells. Leave their covered slots empty so numeric columns stay aligned.
function table(media: ResearchMedia): string {
  if (!media.rows?.length) return '';
  const spans: number[] = [], rows: string[][] = [];
  for (const row of media.rows) {
    const out: string[] = []; let col = 0;
    for (const cell of row) {
      while (spans[col] > rows.length) out[col++] = '';
      const c = typeof cell === 'string' ? { text: cell } : cell;
      const text = c.text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
      const start = col;
      for (let j = 0; j < (c.colSpan || 1); j++, col++) {
        spans[col] = rows.length + (c.rowSpan || 1);
        out[col] = col === start ? (c.bold || c.header || media.methodRows?.includes(rows.length) ? `**${text}**` : text) : '';
      }
    }
    rows.push(out);
  }
  const header = media.headers?.map(s => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')) ?? [];
  const width = rows.reduce((n, r) => Math.max(n, r.length), header.length);
  return [header, Array(width).fill('---'), ...rows].map(r => `| ${Array.from({length:width}, (_, i) => r[i] || '').join(' | ')} |`).join('\n');
}

export async function exportStudy(note: ResearchItem, date: string, format: ExportFormat, bridge: StudyDesktop, diagram: SVGSVGElement | null, signal: AbortSignal) {
  const out = [`# ${note.title}`, `${date} · ${studyLabels[note.kind]}`, note.en !== note.title && note.en,
    [note.authors, note.institution, note.source, note.published].filter(Boolean).join(' · '), note.summary,
    [link('原始资料', note.url), link('代码', note.code), link('项目页', note.project)].filter(Boolean).join(' · ')];
  async function image(src: string, alt: string) {
    const remote = researchURL(src);
    let url = remote;
    if (!remote && src.startsWith('/paper-media/')) {
      url = await bridge.media(src) || '';
      if (!url) throw new Error(`归档中缺少插图：${alt}`);
    } else if (remote && format === 'pdf') {
      try {
        const response = await fetch(remote, {signal, credentials:'omit', referrerPolicy:'no-referrer'});
        if (!response.ok) throw Error();
        const blob = await response.blob();
        if (!/^image\/(png|jpeg|webp|gif|avif)$/.test(blob.type)) throw Error();
        url = await dataURL(blob);
      } catch {
        signal.throwIfAborted();
        return link(`${alt}（在线原图）`, remote);
      }
    }
    return url ? `![${escapeLabel(alt)}](<${url}>)` : '';
  }
  if (note.diagram?.kind === 'custom_svg') {
    const safe = sanitizeCustomSvg(note.diagram.svg);
    if (!safe) throw new Error('教学插画未通过安全校验');
    const url = await dataURL(new Blob([safe], {type:'image/svg+xml'}));
    out.push(`![教学示意](<${url}>)`, note.diagram.caption);
  } else if (diagram && note.diagram) {
    const svg = diagram.cloneNode(true) as SVGSVGElement;
    svg.setAttribute('width', String(diagram.viewBox.baseVal.width));
    svg.setAttribute('height', String(diagram.viewBox.baseVal.height));
    const url = await dataURL(new Blob([new XMLSerializer().serializeToString(svg)], {type:'image/svg+xml'}));
    out.push(`![教学示意](<${url}>)`, note.diagram.caption);
  }
  if (note.cover?.src && !note.media?.some(m => m.src === note.cover!.src)) out.push(await image(note.cover.src, note.cover.alt || note.title));
  for (const [heading, body] of note.sections) {
    out.push(`## ${heading}`, body);
    for (const m of note.media?.filter(m => m.section === heading) || []) {
      if (m.src) out.push(await image(m.src, m.label));
      const source = researchURL(m.pdfUrl) || researchURL(m.source);
      out.push(table(m), `${m.label} · ${m.caption}`, link(m.pdfPage ? `原文第 ${m.pdfPage} 页` : '图表来源', m.pdfPage && source ? `${source.split('#')[0]}#page=${m.pdfPage}` : source));
    }
  }
  await exportMarkdownFile(out.filter(Boolean).join('\n\n')+'\n', fileTitle(`${date} ${note.title}`), format, signal);
}
