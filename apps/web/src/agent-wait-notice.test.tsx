// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Processing } from "@neoread/core";
import { toast } from "sonner";
import { useAgentWaitNotice } from "./agent-wait-notice";
import { useReaderStore } from "./store";

vi.mock("sonner", () => ({ toast: { warning: vi.fn(), dismiss: vi.fn() } }));
// The real module pulls icon packs that need JSON import attributes under Vitest.
vi.mock("./ProviderIdentity", () => ({
  providerLabel: (provider: string) =>
    ({ codex: "ChatGPT" })[provider] ?? provider,
}));

const job = (
  documentId: string,
  waiting: boolean,
  waitReason?: Processing["waitReason"],
) =>
  ({
    documentId,
    phase: "translating",
    status: waiting ? "waiting" : "queued",
    waitReason,
  }) as Processing;

type Options = {
  action: { label: string; onClick: () => void };
  onDismiss: () => void;
  description: string;
};
const lastOptions = () =>
  vi.mocked(toast.warning).mock.calls.at(-1)![1] as unknown as Options;
const lastTitle = () => vi.mocked(toast.warning).mock.calls.at(-1)![0];

function Probe({ jobs, open }: { jobs: Processing[]; open: () => void }) {
  useAgentWaitNotice(jobs, open);
  return null;
}

let host: HTMLDivElement;
let root: Root;
const render = (jobs: Processing[], open = vi.fn()) =>
  act(async () => root.render(<Probe jobs={jobs} open={open} />));

describe("useAgentWaitNotice", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    useReaderStore.setState({
      documents: [
        { id: "a", title: "Paper A" },
        { id: "b", title: "Paper B" },
      ] as never,
      aiConfig: { primary: "codex" } as never,
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("points an unusable agent to Agent settings", async () => {
    const open = vi.fn();
    await render([job("a", true)], open);
    expect(lastTitle()).toBe("任务 Agent 不可用");
    expect(lastOptions().description).toContain("Paper A");
    lastOptions().action.onClick();
    expect(open).toHaveBeenCalled();
  });

  it("separates image waits from running or completed text and names the translation provider", async () => {
    useReaderStore.setState({ aiConfig: { primary: "antigravity", translationAgent: "codex" } as never });
    const image = { ...job("a", false), status: "complete", translating: { status: "complete" },
      converting: { status: "waiting" } } as Processing;
    await render([image, job("b", true)]);
    expect(lastTitle()).toBe("公式与表格转换需要图片识别能力");
    expect(lastOptions().description).not.toContain("正文翻译已暂停");
    expect(lastOptions().description).not.toContain("Paper B");
    expect(vi.mocked(toast.warning).mock.calls[0][1]?.description).not.toContain("Paper A");
    await render([{ ...image, status: "running", waitReason: "billing" }]);
    expect(lastTitle()).toBe("ChatGPT 额度不足");
    expect(lastOptions().description).toContain("公式与表格转换已暂停");
  });

  it("names a rejected login or exhausted quota of the connected agent", async () => {
    await render([job("a", true, "authentication")]);
    expect(lastTitle()).toBe("ChatGPT 登录已失效");
    lastOptions().action.onClick();
    // A new document waiting reopens the notice with its own reason.
    await render([job("b", true, "billing")]);
    expect(lastTitle()).toBe("ChatGPT 额度不足");
  });

  it("stays closed after dismissal until another document waits, and closes on resume", async () => {
    vi.useFakeTimers();
    await render([job("a", true)]);
    lastOptions().onDismiss();
    await act(async () =>
      useReaderStore.setState({
        documents: [...useReaderStore.getState().documents],
      }),
    );
    await render([job("a", true)]);
    // A retry that briefly leaves waiting and is rejected again stays quiet.
    await render([job("a", false)]);
    await render([job("a", true)]);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(toast.warning).toHaveBeenCalledTimes(1);

    await render([job("a", true), job("b", true)]);
    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(lastOptions().description).toContain("等 2 份文档");

    await render([job("a", false), job("b", false)]);
    expect(toast.dismiss).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(toast.dismiss).toHaveBeenCalledWith("agent-waiting");
  });
});
