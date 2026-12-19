// @vitest-environment jsdom
import { EventEmitter, once } from "node:events";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, type PublicationCandidate } from "@neoread/api";
import { PublicationReviewDialog } from "./PublicationReviewDialog";
import { paper } from "./fixtures";

let root: Root, host: HTMLElement;
const docs = [
  paper({ id: "a", title: "Geometry preprint" }),
  paper({ id: "b", title: "Vision preprint" }),
  paper({ id: "c", title: "Unrelated" }),
];
const candidate = (id: string): PublicationCandidate => ({
  token: `review-${id}`,
  title: `Published ${id}`,
  venue: id === "a" ? "CVPR" : "ICLR",
  date: "2025",
  evidence: `https://doi.org/10.1234/${id}`,
  pdf: id === "a",
  changes: [
    { field: "venue", before: "arXiv", after: id === "a" ? "CVPR" : "ICLR" },
  ],
});
function button(label: string) {
  const el = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(label),
  );
  if (!el) throw new Error(`找不到 ${label}`);
  return el;
}
async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}
async function filter(value: string) {
  const el = document.querySelector<HTMLSelectElement>(
    '[aria-label="筛选发表候选"]',
  )!;
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const all = () =>
  [...document.querySelectorAll("label")]
    .find((l) => l.textContent?.includes("全选当前筛选"))!
    .querySelector("input")!;
function available() {
  vi.spyOn(api, "checkPublication").mockImplementation(async (id) =>
    id === "c"
      ? { status: "not-found" }
      : { status: "candidate", candidate: candidate(id) },
  );
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, "documents").mockResolvedValue(docs);
  vi.spyOn(api, "checkPublication").mockResolvedValue({ status: "not-found" });
  await act(async () => {
    root.render(<PublicationReviewDialog papers={docs} onClose={() => {}} />);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("queues only missing and preprint venues, regardless of the original import type", async () => {
  const papers = [
    paper({
      id: "journal",
      metadata: { itemType: "journal", venue: "Nature" },
    }),
    paper({
      id: "conference",
      metadata: { itemType: "preprint", venue: "NeurIPS", arxiv: "2401.01234" },
    }),
    paper({ id: "short", metadata: { venueShort: "ICLR" } }),
    paper({
      id: "empty",
      metadata: { itemType: "journal", venue: "  ", doi: "10.1234/test" },
    }),
    paper({
      id: "arxiv",
      metadata: { itemType: "journal", venue: " arXiv.org " },
    }),
    paper({ id: "review", metadata: { venue: "OpenReview" } }),
    paper({ id: "other", type: "epub" }),
  ];
  await act(async () => {
    root.render(<PublicationReviewDialog papers={papers} onClose={() => {}} />);
  });
  expect(document.body.textContent).toContain("待检查 3 篇 · 已跳过 3 篇");
  await click(button("开始检查"));
  expect(
    vi
      .mocked(api.checkPublication)
      .mock.calls.map(([id]) => id)
      .sort(),
  ).toEqual(["arxiv", "empty", "review"]);
  expect(document.body.textContent).toContain("已检查 3 / 3 篇");
});

it("recomputes the queue after a metadata update and makes no requests when all venues are known", async () => {
  const published = docs.map((doc) => ({
    ...doc,
    metadata: { venue: "CVPR" },
  }));
  await act(async () => {
    root.render(
      <PublicationReviewDialog papers={published} onClose={() => {}} />,
    );
  });
  expect(document.body.textContent).toContain("暂无需要检查的论文");
  expect(button("开始检查").disabled).toBe(true);
  expect(api.checkPublication).not.toHaveBeenCalled();
  await act(async () => {
    root.render(<PublicationReviewDialog papers={docs} onClose={() => {}} />);
  });
  await click(button("开始检查"));
  await act(async () => {
    root.render(
      <PublicationReviewDialog papers={published} onClose={() => {}} />,
    );
  });
  expect(button("重新检查").disabled).toBe(true);
  expect(api.checkPublication).toHaveBeenCalledTimes(3);
});

it("does not check on open or write on scan, and never applies a checked candidate hidden by a filter", async () => {
  available();
  const apply = vi
    .spyOn(api, "applyPublication")
    .mockResolvedValue({ updated: true, pdfReplaced: false });
  expect(api.checkPublication).not.toHaveBeenCalled();
  await click(button("开始检查"));
  expect(button("更新当前已选").disabled).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("书目差异（1 项）");
  expect(document.body.textContent).toContain("arXiv → CVPR");
  await click(all());
  await filter("metadata");
  expect(button("更新当前已选").textContent).toContain("（1）");
  await click(button("更新当前已选"));
  expect(apply.mock.calls).toEqual([["b", "review-b"]]);
  expect(api.documents).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("更换主 PDF 0 篇");
  await filter("all");
  expect(button("更新当前已选").textContent).toContain("（1）");
});

it("preserves successful results when a reviewed paper changed and requires a new scan before retrying it", async () => {
  available();
  const apply = vi
    .spyOn(api, "applyPublication")
    .mockImplementation(async (id) => {
      if (id === "b") throw new Error("原文件已改变，请重新检查");
      return { updated: true, pdfReplaced: true };
    });
  await click(button("开始检查"));
  await click(all());
  await click(button("更新当前已选"));
  expect(apply).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain("已更新 1 篇（更换主 PDF 1 篇）");
  await filter("errors");
  expect(document.body.textContent).toContain("原文件已改变，请重新检查");
  expect(document.body.textContent).not.toContain("Published a");
  expect(button("更新当前已选").disabled).toBe(true);
});

it("stops outstanding checks without accepting old callbacks into a new review", async () => {
  const completion = new EventEmitter();
  const signals: AbortSignal[] = [];
  const scan = vi
    .spyOn(api, "checkPublication")
    .mockImplementation(async (id, signal) => {
      signals.push(signal!);
      await once(completion, "finish");
      return { status: "candidate", candidate: candidate(id) };
    });
  await click(button("开始检查"));
  expect(scan).toHaveBeenCalledTimes(2);
  await click(button("停止检查"));
  expect(signals.every((s) => s.aborted)).toBe(true);
  scan.mockResolvedValue({ status: "current" });
  await click(button("重新检查"));
  await act(async () => {
    completion.emit("finish");
  });
  expect(document.querySelectorAll("article")).toHaveLength(0);
  expect(document.body.textContent).toContain("无需更新 3");
});
