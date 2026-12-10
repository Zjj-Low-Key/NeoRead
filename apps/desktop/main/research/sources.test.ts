import { expect, it } from "vitest";
import { canonicalResearchRef, collectStudySources, sourceKeys } from "./sources";

it("excludes previously featured study topics and uses the original PDF if arXiv HTML is unavailable", async () => {
  const duplicated = { url: "https://arxiv.org/abs/2612.00001", title: "Depth: With Motion" };
  const source = { url: "https://www.arxiv.org/abs/2102.00002v2", title: "Gradients of Camera Depth" };
  const original = canonicalResearchRef(source.url);
  expect(canonicalResearchRef("https://www.arxiv.org/pdf/2102.00002v1.pdf#page=2")).toBe(original);
  const requested: string[] = [];
  const result = await collectStudySources({ signal: new AbortController().signal, request: async (url, init) => {
      if (String(url).includes("/search/")) return Response.json({ results: [duplicated, source] });
      const { urls } = JSON.parse(String(init?.body)) as { urls: string[] };
      requested.push(...urls);
      return Response.json({ results: urls.filter(url => url.includes("/pdf/")).map(url => ({ url, content: "Read the original methods and experiments. ".repeat(25), images: [{ url: "/html/2102.00002v2/assets/figure.png" }] })) });
  } }, "foundational camera calibration", new Set(sourceKeys({ url: "https://doi.org/10.1234/depth", en: "Depth — with Motion" })));
  expect(requested).toEqual(["https://arxiv.org/html/2102.00002", "https://arxiv.org/pdf/2102.00002"]);
  expect(result).toMatchObject([{ url: original, images: ["https://arxiv.org/html/2102.00002v2/assets/figure.png"] }]);
});
