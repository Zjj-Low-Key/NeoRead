import { setTimeout as delay } from "node:timers/promises";
import { httpsURL, type Evidence, type ResearchSources } from "./sources";

// Download publisher originals only, never follow a search result's arbitrary redirect.
export function publisherPDF(ref: string) {
  const u = httpsURL(ref);
  if (!u || u.port) return;
  if (u.hostname === "arxiv.org" && /^\/abs\/(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/i.test(u.pathname)) return u.origin + u.pathname.replace("/abs/", "/pdf/");
  switch (u.hostname) {
    case "openaccess.thecvf.com": u.pathname = u.pathname.replace(/\/html(?:_([^/]+))?\/([^/]+)\.html$/i, (_, year, name) => `/papers${year ? `_${year}` : ""}/${name}.pdf`).replace(/(\/content_[^/]+)\/papers_[^/]+\//, "$1/papers/"); break;
    case "proceedings.mlr.press": u.pathname = u.pathname.replace(/^(\/v\d+)\/([^/]+)\.html$/, "$1/$2/$2.pdf"); break;
    case "aclanthology.org": u.pathname = u.pathname.replace(/^\/([\w.-]+)\/$/, "/$1.pdf"); break;
    case "papers.nips.cc": case "proceedings.neurips.cc": u.pathname = u.pathname.replace("/hash/", "/file/").replace("-Abstract", "-Paper").replace(/\.html$/, ".pdf"); break;
    default: return;
  }
  if (/\.pdf$/i.test(u.pathname)) return u.origin + u.pathname;
}

type Bounds = { x: number; y: number; width: number; height: number };
type Block = { id: string; page: number; label: string; text: string; image?: string; bounds: Bounds };
export type PDFAsset = { src: string; type: "figure" | "table"; label: string; originalCaption: string; pdfUrl: string; pdfPage: number };
export type ParsedClassic = { text: string; assets: PDFAsset[]; bytes: Map<string, Buffer> };
export type LibraryRequest = (path: string, init: RequestInit) => Promise<Response>;
export type ImportedClassic = { date: string; source: Evidence; id: string; pdfUrl: string };
const classicFolder = "经典论文";

async function libraryResponse(library: LibraryRequest, path: string, init: RequestInit) {
  const response = await library(path, init);
  if (!response.ok) throw new Error((await response.json()).error || `文库操作失败（${response.status}）`);
  return response;
}

// Ignore ambiguous/missing captions rather than assigning one by page number alone.
export function captionedAssets(blocks: Block[], digest: string, pdfUrl: string) {
  const results: PDFAsset[] = [];
  // Some layouts keep the caption inside the image/table block itself.
  for (const b of blocks) {
    if (!/^p\d+-b\d+$/.test(b.id) || b.image !== `assets/${b.id}.png` || !["table","chart","image"].includes(b.label)) continue;
    const type = b.label === "table" ? "table" : "figure";
    const captions = [...b.text.matchAll(/(?:^|\s)(Figure|Table)\s+(\d+)\.\s+/gi)];
    if (captions.length !== 1 || captions[0][1].toLowerCase() !== type) continue;
    const match = captions[0];
    results.push({ src: `/paper-media/${digest}/${b.id}.png`, type, label: `${type === "table" ? "原表" : "原图"} ${match[2]}`,
      originalCaption: b.text.slice(match.index).trim().slice(0, 1200), pdfUrl, pdfPage: b.page });
  }
  for (const cap of blocks.filter(b => b.label === "figure_title")) {
    const match = /^(fig(?:ure)?\.?|table)\s*(\d+)\b/i.exec(cap.text.trim());
    if (!match) continue;
    const type = /^table/i.test(match[1]) ? "table" : "figure", c = cap.bounds;
    const candidates = blocks.flatMap(b => {
      if (b.page !== cap.page || !/^p\d+-b\d+$/.test(b.id) || b.image !== `assets/${b.id}.png` || !(type === "table" ? b.label === "table" : ["image", "chart"].includes(b.label))) return [];
      const r = b.bounds, overlap = Math.min(c.x + c.width, r.x + r.width) - Math.max(c.x, r.x);
      if (overlap < .6 * Math.min(c.width, r.width)) return [];
      const below = c.y - (r.y + r.height), above = r.y - (c.y + c.height);
      const distance = type === "table" ? Math.max(below, above) : below;
      return distance >= -.012 && distance <= .065 ? [{ b, distance: Math.abs(distance) }] : [];
    }).sort((a, b) => a.distance - b.distance);
    if (!candidates.length || candidates[1] && candidates[1].distance - candidates[0].distance < .012) continue;
    const src = `/paper-media/${digest}/${candidates[0].b.id}.png`;
    results.push({ src, type, label: `${type === "table" ? "原表" : "原图"} ${match[2]}`, originalCaption: cap.text.slice(0, 1200), pdfUrl, pdfPage: cap.page });
  }
  const bySource = new Map<string, PDFAsset | null>();
  for (const asset of results) {
    const previous = bySource.get(asset.src);
    bySource.set(asset.src, previous === undefined || previous?.label === asset.label ? asset : null);
  }
  return [...bySource.values()].filter((a): a is PDFAsset => a !== null);
}

// Only try another candidate before an import. Once a PDF is in the library,
// a layout or writing failure must not silently select a second daily paper.
export async function importClassicPDF(library: LibraryRequest, run: ResearchSources, source: Evidence) {
  const pdfUrl = publisherPDF(source.url);
  if (!pdfUrl) return;
  const signal = AbortSignal.any([run.signal, AbortSignal.timeout(60_000)]);
  let file: Blob;
  try {
    const response = await run.request(pdfUrl, { credentials: 'omit', redirect: 'error', signal });
    const limit = 48 * 1024 * 1024;
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); return; }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((length += value.byteLength) > limit) { await reader.cancel(); return; }
      chunks.push(value);
    }
    file = new Blob(chunks as BlobPart[], { type: 'application/pdf' });
    if (await file.slice(0, 5).text() !== '%PDF-') return;
  } catch { run.signal.throwIfAborted(); return; }
  const form = new FormData();
  const name = (source.title || new URL(pdfUrl).pathname.split('/').pop() || '经典论文').replace(/[/\\\p{Cc}]/gu, ' ').slice(0, 180);
  form.set("file", file, `${name.replace(/\.pdf$/i, '')}.pdf`);
  form.set("library", "papers");
  form.set("folder", classicFolder);
  const doc = await (await libraryResponse(library, "/api/documents", { method: "POST", body: form, signal: run.signal })).json();
  if (!/^[a-f0-9]{32}$/.test(doc.id) || doc.library !== "papers") throw new Error("相同 PDF 已在图书库，请先移到论文库再重试。");
  if (!doc.folders.includes(classicFolder)) {
    await libraryResponse(library, `/api/documents/${doc.id}`, { method: "PATCH", signal: run.signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folders: [...doc.folders, classicFolder], expectedFolders: doc.folders }) });
  }
  return { id: doc.id as string, pdfUrl };
}

export async function readClassicLayout(library: LibraryRequest, id: string, pdfUrl: string, signal: AbortSignal): Promise<ParsedClassic> {
  const get = (route: string) => libraryResponse(library, `/api/documents/${id}/${route}`, { signal });
  let blocks: Block[];
  for (let pause = 500; ; pause = Math.min(5000, pause * 2)) {
    blocks = await (await get("blocks")).json();
    if (blocks.length) break;
    const job = await (await get("assistance")).json();
    if (!job.enabled || ["failed", "paused", "complete"].includes(job.status)) {
      // Layout may have been published between the two reads.
      blocks = await (await get("blocks")).json();
      if (blocks.length) break;
      throw new Error(`经典论文已入库，尚无可用版面：${job.detail || job.status}。请在文库检查解析后重试。`);
    }
    await delay(pause, undefined, { signal });
  }
  const pages = new Map<number, string[]>();
  for (const block of blocks) {
    if (!block.text || ['header','footer','number','reference','reference_content'].includes(block.label)) continue;
    if (!pages.has(block.page)) pages.set(block.page, []);
    pages.get(block.page)!.push(block.text);
  }
  const excerpts = [...pages].map(([page, lines]) => `[p.${page}] ${lines.join('\n')}`);
  const totalChars = excerpts.reduce((sum, p) => sum + p.length, 0);
  const text = excerpts.map(p => {
    if (totalChars <= 60000) return p;
    const retained = Math.floor(60000 * p.length / totalChars);
    return `${p.slice(0, Math.ceil(retained / 2))}\n[本页中段节略]\n${p.slice(p.length - Math.floor(retained / 2))}`;
  }).join('\n');
  if (!text.trim()) throw new Error("经典论文已入库，但未解析到正文。请先在文库完成 OCR 再重试。");
  const bytes = new Map<string, Buffer>(), assets: PDFAsset[] = [];
  let total = 0;
  for (const asset of captionedAssets(blocks, id, pdfUrl)) {
    const crop = await libraryResponse(library, `/asset/${id}/${asset.src.split('/').pop()}`, { signal });
    const size = Number(crop.headers.get("content-length"));
    if (size > 8 * 1024 * 1024 || total + size > 20 * 1024 * 1024) { await crop.body?.cancel(); continue; }
    const data = Buffer.from(await crop.arrayBuffer());
    if (data.length > 8 * 1024 * 1024 || total + data.length > 20 * 1024 * 1024) continue;
    bytes.set(asset.src, data); assets.push(asset); total += data.length;
    if (assets.length === 16) break;
  }
  return { text, assets, bytes };
}
