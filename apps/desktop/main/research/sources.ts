import { createHash } from "node:crypto";

const abs = "https://arxiv.org/abs/";

export interface ResearchSources {
  request: typeof fetch;
  signal: AbortSignal;
}
export interface Evidence { url: string; title?: string; date?: string; text: string; images: string[]; pdfAssets?: import("./classic-pdf").PDFAsset[] }

export function httpsURL(ref: string) {
  try {
    const url = new URL(ref);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function canonicalResearchRef(ref: string) {
  const url = httpsURL(ref);
  if (!url) return "";
  url.hash = "";
  if (url.hostname === "arxiv.org" || url.hostname === "www.arxiv.org") {
    const id = url.pathname.match(/^\/(?:abs|pdf|html)\/([a-z.-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?\/?$/i)?.[1];
    if (id) return abs + id.toLowerCase();
  }
  if (url.hostname === "doi.org" || url.hostname === "dx.doi.org") return `https://doi.org/${url.pathname.slice(1).toLowerCase()}`;
  for (const key of [...url.searchParams.keys()]) if (key.startsWith("utm_")) url.searchParams.delete(key);
  return url.href;
}

export function paperIdentity(ref: string) { return `daily-${createHash("sha256").update(ref).digest("hex").slice(0, 32)}`; }

const titleKey = (title?: string) => typeof title === "string" ? title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "") : "";

export function sourceKeys(item: { url: string; title?: string; en?: string; doi?: string }) {
  return [canonicalResearchRef(item.url), titleKey(item.en || item.title), item.doi && `https://doi.org/${item.doi.toLowerCase()}`].filter((key): key is string => !!key);
}

async function publicResearch<T>(run: ResearchSources, method: "search" | "fetch", body: object): Promise<T> {
  const response = await run.request(`https://api.keenable.ai/v1/${method}/public`, {
    method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.any([run.signal, AbortSignal.timeout(60_000)]),
    headers: { "Content-Type": "application/json", "X-Keenable-Title": "NeoRead Research Daily" }, body: JSON.stringify(body),
  });
  if (response.status === 429) throw new Error("公开检索服务已限流，请稍后手动重试。");
  if (!response.ok) throw new Error(`公开来源${method === "search" ? "检索" : "读取"}失败（HTTP ${response.status}）。`);
  return response.json() as Promise<T>;
}

type Hit = { url: string; title?: string; published_at?: string };
type ReadPage = Hit & { content?: string; images?: { url: string }[]; error?: unknown };

export async function collectStudySources(run: ResearchSources, query: string, seen: ReadonlySet<string>) {
  const { results } = await publicResearch<{ results?: Hit[] }>(run, "search", { query, max_results: 7 });
  if (!Array.isArray(results)) throw new Error("导读原文检索未返回有效结果。");
  const hits = new Map<string, Hit>();
  for (const result of results) {
    if (typeof result?.url !== "string") continue;
    const url = canonicalResearchRef(result.url);
    if (!url || hits.has(url) || sourceKeys({ ...result, url }).some(key => seen.has(key))) continue;
    hits.set(url, { ...result, url });
  }
  return readStudySources(run, [...hits.values()].slice(0, 5));
}

export async function readStudySources(run: ResearchSources, first: Hit[]) {
  const evidence = new Map<string, Evidence>();
  const read = async (targets: Hit[], pdf: boolean) => {
    const urls = targets.map(hit => hit.url.startsWith(abs) ? hit.url.replace("/abs/", pdf ? "/pdf/" : "/html/") : hit.url);
    if (!urls.length) return;
    const { results } = await publicResearch<{ results?: ReadPage[] }>(run, "fetch", { urls, content: { max_chars: 24_000, images: 12 } });
    if (!Array.isArray(results)) throw new Error("导读原文读取未返回有效结果。");
    for (const page of results) {
      if (typeof page?.url !== "string" || page.error || typeof page.content !== "string" || page.content.trim().length < 500) continue;
      const url = canonicalResearchRef(page.url), hit = targets.find(target => target.url === url);
      if (!hit) continue;
      const images: string[] = [];
      for (const image of page.images ?? []) {
        try {
          const url = httpsURL(new URL(image.url, page.url).href);
          if (url) images.push(url.href);
        } catch { /* Only keep original image URLs from the source. */ }
      }
      evidence.set(url, { url, title: page.title || hit.title, date: page.published_at || hit.published_at, text: page.content, images });
    }
  };
  await read(first, false);
  await read(first.filter(hit => hit.url.startsWith(abs) && !evidence.has(hit.url)), true);
  return [...evidence.values()].slice(0, 4);
}
