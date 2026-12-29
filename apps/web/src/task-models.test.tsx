// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import type { AIConfig, AgentModel } from "@neoread/core";
import type { StudyDesktop, StudyOverview } from "../../../packages/neoread-core/src/research-daily";
import { TaskModels, taskChoice } from "./TaskModels";
import { useReaderStore } from "./store";
vi.mock("@lobehub/icons", () => import("./provider-icons.test-fixtures"));
vi.mock("@neoread/api", () => ({
  api: { agentModels: vi.fn(), aiConfig: vi.fn(), saveAIConfig: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
// The first Base UI select also pays jsdom warm-up; CI runners exceed 5 s.
vi.setConfig({ testTimeout: 20_000 });
const models: AgentModel[] = [
  { id: "opus", name: "Opus", description: "", isDefault: true },
  {
    id: "fable",
    name: "Fable",
    description: "",
    isDefault: false,
    recommendedFor: ["chat"],
  },
  {
    id: "sonnet",
    name: "Sonnet",
    description: "",
    isDefault: false,
    recommendedFor: ["translation"],
  },
];
let root: Root;
let host: HTMLDivElement;
let config: AIConfig;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  config = {
    primary: "claude",
    models: { claude: "opus" },
    efforts: { claude: { opus: "high" } },
    capabilities: {},
    api: { url: "", model: "", hasKey: false },
    textAPI: { url: "", model: "", hasKey: false },
    imageAPI: { url: "", model: "", hasKey: false },
  };
  useReaderStore.setState({ aiConfig: config, aiModelSaving: false });
  vi.mocked(api.agentModels).mockResolvedValue(models);
  vi.mocked(api.aiConfig).mockImplementation(async () => config);
  vi.mocked(api.saveAIConfig).mockImplementation(async (value) => {
    config = value;
    return value;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const trigger = (label: string) =>
  host.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement;
async function choose(label: string, text: string) {
  await act(async () => trigger(label).click());
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === text,
  ) as HTMLElement;
  expect(option).toBeDefined();
  await act(async () => {
    option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    option.click();
  });
}
it("defaults effort to medium and keys choices per task", () => {
  expect(taskChoice(config, "chat")).toEqual({ model: "opus", effort: "high" });
  expect(taskChoice(config, "translation")).toEqual({
    model: "",
    effort: "medium",
  });
});
it("saves the translation model without touching chat", async () => {
  await act(async () => root.render(<TaskModels disabled={false} />));
  await choose("翻译模型", "Fable");
  expect(config.translationModels).toEqual({ claude: "fable" });
  expect(config.models).toEqual({ claude: "opus" });
});
it("saves the translation effort without touching chat", async () => {
  config.translationModels = { claude: "fable" };
  useReaderStore.setState({ aiConfig: config });
  await act(async () => root.render(<TaskModels disabled={false} />));
  await choose("翻译思考强度", "Low");
  expect(config.translationEfforts).toEqual({ claude: { fable: "low" } });
  expect(config.efforts).toEqual({ claude: { opus: "high" } });
});
it("returns translation to automatic selection", async () => {
  config.translationModels = { claude: "fable" };
  useReaderStore.setState({ aiConfig: config });
  await act(async () => root.render(<TaskModels disabled={false} />));
  await choose("翻译模型", "自动推荐（Sonnet）");
  expect(config.translationModels).toEqual({ claude: "" });
});
it("shows the last automatic study recommendation on reopen without pinning it", async () => {
  const daily = {} as StudyDesktop;
  const overview = { schedule: { agent: "codex" }, connections: {} } as StudyOverview;
  const render = (key: number) => root.render(<TaskModels key={key} daily={daily} dailyOverview={overview} disabled={false} />);
  const sol = { ...models[1], id: "gpt-6.2-sol" };
  vi.mocked(api.agentModels).mockResolvedValue([sol]);
  await act(async () => render(0));
  let finish!: (list: AgentModel[]) => void;
  const pending = new Promise<AgentModel[]>(resolve => { finish = resolve; });
  vi.mocked(api.agentModels).mockReturnValue(pending);
  await act(async () => render(1));
  const value = () => trigger("数学知识模型").querySelector('[data-slot="select-value"]')?.textContent;
  expect(value()).toBe("自动推荐（GPT-6.2-Sol）");
  await act(async () => finish([{ ...sol, id: "gpt-6.3-sol" }]));
  expect(value()).toBe("自动推荐（GPT-6.3-Sol）");
  expect(api.saveAIConfig).not.toHaveBeenCalled();
  await choose("数学知识模型", "GPT-6.3-Sol");
  expect(config.researchModels?.codex).toBe("gpt-6.3-sol");
  expect(value()).toBe("GPT-6.3-Sol");
});

it("configures translation and report independently of the question-answering Agent", async () => {
  const saveSchedule = vi.fn(async () => {});
  const bridge = { saveSchedule } as unknown as StudyDesktop;
  const overview: StudyOverview = {
    today: "2026-12-09", entries: { math: [], classic: [] }, lastRuns: {},
    schedule: { agent: "kimi", time: "13:30", enabled: true },
    connections: { antigravity: { path: "/fixture/agy", custom: false, state: "ready" }, omp: { path: "/fixture/omp", custom: false, state: "ready" } },
  };
  const agents = ["claude", "codex", "kimi", "antigravity", "omp"].map(id => ({ id, name: id, available: true }));
  vi.mocked(api.agentModels).mockImplementation(async provider => provider === "claude" ? models : [
    { ...models[0], id: `${provider}-default`, name: `${provider} Default` },
    { ...models[1], id: `${provider}-custom`, name: `${provider} Custom`, recommendedFor: [] },
  ]);
  await act(async () => root.render(<TaskModels disabled={false} agents={agents} daily={bridge} dailyOverview={overview} />));
  const changeAgent = async (label: string, value: string) => act(async () => {
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label} Agent"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await changeAgent("翻译", "codex");
  await choose("翻译模型", "codex Custom");
  await choose("数学知识模型", "kimi Custom");
  expect(config.primary).toBe("claude");
  expect(config.models).toEqual({ claude: "opus" });
  expect(config.translationAgent).toBe("codex");
  expect(config.translationModels).toEqual({ codex: "codex-custom" });
  expect(config.researchModels).toEqual({ kimi: "kimi-custom" });
  expect(host.querySelector('select[aria-label="翻译 Agent"] option[value="omp"]')).toBeNull();
  expect(host.querySelector('select[aria-label="问答 Agent"] option[value="omp"]')).not.toBeNull();
  await changeAgent("数学知识", "omp");
  expect(saveSchedule).toHaveBeenCalledExactlyOnceWith({ agent: "kimi", agents: { math: "omp" }, time: "13:30", enabled: true });
});

it.each(["antigravity", "omp"] as const)("%s uses only its live ACP catalog and discards the old thought choice on a model switch", async agent => {
  const saveAgentOptions = vi.fn(async () => {});
  const daily = { saveAgentOptions } as unknown as StudyDesktop;
  const makeOverview = (model: string, thought: string, choices: { value: string; name: string }[]): StudyOverview => ({
    today: "2026-12-09", entries: { math: [], classic: [] }, lastRuns: {},
    schedule: { agent, time: "13:30", enabled: true },
    connections: {
      antigravity: { path: "/fixture/agy", custom: false, state: "ready" },
      omp: { path: "/fixture/omp", custom: false, state: "ready" },
      [agent]: { path: "/fixture/current", custom: true, state: "ready", configuration: {
        selection: { model, thought },
        model: { current: model, choices: [{ value: "quick", name: "Quick" }, { value: "deep", name: "Deep" }] },
        thought: { current: choices[0].value, choices },
      } },
    },
  });
  const change = async (label: string, value: string) => act(async () => {
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => root.render(<TaskModels disabled={false} daily={daily}
    dailyOverview={makeOverview("quick", "medium", [{ value: "medium", name: "Medium" }])} />));
  await change("数学知识模型", "deep");
  expect(saveAgentOptions).toHaveBeenLastCalledWith(agent, { model: "deep", thought: "" }, "math");
  await act(async () => root.render(<TaskModels disabled={false} daily={daily}
    dailyOverview={makeOverview("deep", "", [{ value: "high", name: "High" }, { value: "extra", name: "Extra" }])} />));
  const thought = host.querySelector<HTMLSelectElement>('select[aria-label="数学知识思考强度"]')!;
  expect(Array.from(thought.options, option => option.textContent)).toEqual(["CLI 默认（High）", "High", "Extra"]);
  await change("数学知识思考强度", "extra");
  expect(saveAgentOptions).toHaveBeenLastCalledWith(agent, { model: "deep", thought: "extra" }, "math");
  expect(api.saveAIConfig).not.toHaveBeenCalled();

  // Switching chat to ACP must keep two settings controls, not the chat popover.
  config = { ...config, primary: agent, translationAgent: "claude",
    models: { ...config.models, [agent]: "deep" }, efforts: { [agent]: { deep: "high" } } };
  await act(async () => useReaderStore.setState({ aiConfig: config }));
  expect(trigger("问答模型").value).toBe("deep");
  expect(trigger("问答思考强度").value).toBe("high");
  await change("问答思考强度", "extra");
  expect(config.efforts?.[agent]?.deep).toBe("extra");
  await change("问答模型", "quick");
  expect(saveAgentOptions).toHaveBeenLastCalledWith(agent, { model: "quick", thought: "" }, "chat");
  expect(config.models[agent]).toBe("quick");
  expect(trigger("问答思考强度").value).toBe("");
  expect(trigger("数学知识模型").value).toBe("deep");
  expect(config.translationAgent).toBe("claude");
});

const checked = { checkedAt: "2026-10-09" };
const apiModels: AgentModel[] = [
  {
    id: "deepseek-flash",
    name: "Flash",
    description: "",
    isDefault: false,
    recommendedFor: ["translation", "vision"],
    capability: { text: true, vision: true, ...checked },
  },
  {
    id: "deepseek-v4-pro",
    name: "Pro",
    description: "",
    isDefault: false,
    recommendedFor: ["chat"],
    capability: { text: true, vision: false, ...checked },
  },
  {
    id: "broken",
    name: "Broken",
    description: "",
    isDefault: false,
    custom: true,
    capability: { text: false, vision: false, ...checked },
  },
];
it("leaves the API image model empty when no model passed vision", async () => {
  config = { ...config, primary: "api", models: {}, efforts: {} };
  useReaderStore.setState({ aiConfig: config });
  vi.mocked(api.agentModels).mockResolvedValue(
    apiModels.slice(1).map((model) => ({
      ...model,
      recommendedFor: model.recommendedFor?.filter((t) => t !== "vision"),
    })),
  );
  await act(async () => root.render(<TaskModels disabled={false} />));
  expect(trigger("图片模型").textContent).toContain("无可用模型");
  expect(trigger("图片模型").disabled).toBe(false);
  expect(host.textContent).toContain("没有通过图片理解检测的模型");
});

it("disables effort for fixed models and keeps tunable models selectable", async () => {
  config.primary = "api";
  config.models = { api: "fixed" };
  config.translationModels = { api: "tunable" };
  useReaderStore.setState({ aiConfig: config });
  vi.mocked(api.agentModels).mockResolvedValue([
    {
      id: "fixed",
      name: "Fixed",
      description: "",
      isDefault: true,
      capability: { text: true, vision: false, checkedAt: "now" },
      effortInfo: { mode: "fixed", note: "固定模式" },
    },
    {
      id: "tunable",
      name: "Tunable",
      description: "",
      isDefault: false,
      capability: { text: true, vision: false, checkedAt: "now" },
      effortInfo: {
        mode: "levels",
        note: "官方映射",
        mappings: { medium: "high" },
      },
    },
  ]);
  await act(async () => root.render(<TaskModels disabled={false} />));
  expect(trigger("问答思考强度").disabled).toBe(true);
  expect(trigger("问答思考强度").textContent).toContain("固定／自动");
  expect(trigger("翻译思考强度").disabled).toBe(false);
});
it.each(["问答", "翻译"])(
  "replaces a removed Kimi choice for %s using the catalog ID",
  async (label) => {
    config = {
      ...config,
      primary: "kimi",
      models: { kimi: "retired" },
      translationModels: { kimi: "retired" },
    };
    useReaderStore.setState({ aiConfig: config });
    vi.mocked(api.agentModels).mockResolvedValue([
      {
        id: "new-ID",
        name: "Fresh",
        description: "",
        isDefault: false,
        effortInfo: { mode: "fixed", note: "" },
      },
    ]);
    await act(async () => root.render(<TaskModels disabled={false} />));
    const picker = trigger(label + "模型");
    expect(picker.textContent).toContain("retired（不可用）");
    await act(async () => picker.click());
    const options = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(options.map((item) => item.textContent)).not.toContain("retired");
    const fresh = options.find(
      (item) => item.getAttribute("aria-label") === "Fresh",
    )!;
    await act(async () => {
      fresh.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      fresh.click();
    });
    expect(config.models.kimi).toBe(label === "问答" ? "new-ID" : "retired");
    expect(config.translationModels?.kimi).toBe(
      label === "翻译" ? "new-ID" : "retired",
    );
    expect(trigger(label + "思考强度").disabled).toBe(true);
  },
);

it.each(["codex", "claude", "kimi"])(
  "checks expiry only when the settings picker opens for %s",
  async (provider) => {
    config = { ...config, primary: provider, models: { [provider]: "opus" } };
    useReaderStore.setState({ aiConfig: config });
    await act(async () => root.render(<TaskModels disabled={false} />));
    expect(api.agentModels).toHaveBeenCalledExactlyOnceWith(
      provider,
      expect.any(AbortSignal),
      false,
      true,
    );
    await choose("翻译模型", "Fable");
    expect(
      vi.mocked(api.agentModels).mock.calls.filter((call) => call[2]),
    ).toHaveLength(1);
    await act(async () =>
      useReaderStore.setState({
        aiConfig: {
          ...config,
          capabilities: {
            [provider]: { text: true, vision: false, checkedAt: "updated" },
          },
        },
      }),
    );
    expect(
      vi.mocked(api.agentModels).mock.calls.filter((call) => call[2]),
    ).toHaveLength(1);
    await choose("问答模型", "Sonnet");
    expect(
      vi.mocked(api.agentModels).mock.calls.filter((call) => call[2]),
    ).toHaveLength(2);
  },
);

it("reloads the catalog after detection while retaining the selected model", async () => {
  await act(async () =>
    root.render(<TaskModels disabled={false} refreshKey={0} />),
  );
  vi.mocked(api.agentModels).mockClear();
  let resolve!: (models: AgentModel[]) => void;
  vi.mocked(api.agentModels).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await act(async () =>
    root.render(<TaskModels disabled={false} refreshKey={1} />),
  );
  expect(api.agentModels).toHaveBeenCalledTimes(1);
  expect(api.agentModels).toHaveBeenCalledWith(
    "claude",
    expect.any(AbortSignal),
    false,
    true,
  );
  expect(trigger("问答模型").textContent).toContain("Opus");
  expect(useReaderStore.getState().aiConfig?.primary).toBe("claude");
  await act(async () => resolve(models));
  expect(api.saveAIConfig).not.toHaveBeenCalled();
});
