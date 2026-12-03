// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Document, Processing } from "@neoread/core";
import { useOriginalIntegrity } from "./original-integrity";

const mocks = vi.hoisted(() => ({
  originalRevision: vi.fn(),
  deferOriginal: vi.fn(),
  reparseOriginal: vi.fn(),
}));
vi.mock("@neoread/api", () => ({ api: mocks }));
vi.mock("./reparse-document", () => ({ trackReparsePublication: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const doc = { id: "document", type: "pdf", title: "Original" } as Document;
const initial = { hash: "a".repeat(64), changed: false, deferred: false };
const changed = { hash: "b".repeat(64), changed: true, deferred: false };
const queued = {
  documentId: doc.id,
  updatedAt: "2026-12-01T00:00:00Z",
  layoutRevision: "before",
  status: "queued",
} as Processing;

function Reader({ active = true, processing }: { active?: boolean; processing?: Processing }) {
  return useOriginalIntegrity(doc, active, processing).notice;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function button(label: string) {
  const match = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

it("warns on returning to the reader, lets the user defer, then only reparses the approved hash", async () => {
  mocks.originalRevision.mockResolvedValue(initial);
  await act(async () => root.render(<Reader />));
  expect(host.querySelector('[role="status"]')).toBeNull();
  mocks.originalRevision.mockResolvedValue(changed);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.textContent).toContain("旧批注和译文可能与当前原文不对应");
  expect(mocks.reparseOriginal).not.toHaveBeenCalled();
  mocks.deferOriginal.mockImplementation(async () => {
    mocks.originalRevision.mockResolvedValue({ ...changed, deferred: true });
  });
  await act(async () => button("稍后处理").click());
  expect(mocks.deferOriginal).toHaveBeenCalledWith(doc.id, changed.hash);
  expect(host.textContent).toContain("已暂缓解析");
  expect(host.textContent).not.toContain("稍后处理");
  expect(mocks.reparseOriginal).not.toHaveBeenCalled();
  mocks.reparseOriginal.mockResolvedValue(queued);
  await act(async () => button("仅重新解析原文").click());
  expect(mocks.reparseOriginal).toHaveBeenCalledWith(doc.id, changed.hash);
  expect(button("正在重新解析…").disabled).toBe(true);
  mocks.originalRevision.mockResolvedValue({ ...changed, changed: false, detachedMarks: ["old-mark"] });
  await act(async () => root.render(<Reader processing={{ ...queued, layoutRevision: "after", status: "paused" }} />));
  expect(host.textContent).toContain("旧版本的批注仍可在批注面板查看");
  expect(host.textContent).not.toContain("已暂缓解析");
});

it("shows a newly edited revision when a background reader tab is reopened", async () => {
  mocks.originalRevision.mockResolvedValue({ ...changed, deferred: true });
  await act(async () => root.render(<Reader />));
  expect(host.textContent).toContain("已暂缓解析");
  await act(async () => root.render(<Reader active={false} />));
  mocks.originalRevision.mockResolvedValue({ ...changed, hash: "c".repeat(64) });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.textContent).toBe("");
  await act(async () => root.render(<Reader />));
  expect(button("稍后处理").disabled).toBe(false);
  expect(mocks.reparseOriginal).not.toHaveBeenCalled();
});
