import { useEffect, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { Button } from "@neoread/ui/components/button";
import { ModelVisibility, useHiddenModels } from "../model-visibility";
import { ProviderIcon } from "../ProviderIdentity";
import { researchACPExecutables, researchAgents, studyAgent, studyKinds, studyLabels, type ACPChoice, type ACPSelection, type ResearchACPAgent, type ResearchConnection, type StudyAgentTask, type StudyDesktop, type StudyKind, type StudyOverview } from "../../../../packages/neoread-core/src/research-daily";

export function useResearchOverview(bridge?: StudyDesktop) {
  const [overview, setOverview] = useState<StudyOverview>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!bridge) return;
    let closed = false, generation = 0;
    const refresh = () => {
      const current = ++generation;
      void bridge.overview().then(value => {
        if (!closed && current === generation) { setOverview(value); setError(""); }
      }).catch(error => {
        if (!closed && current === generation) setError((error as Error).message);
      });
    };
    const unsubscribe = bridge.onChange(refresh);
    refresh();
    return () => { closed = true; unsubscribe(); };
  }, [bridge]);
  return { overview, error };
}

const beijingTime = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function ResearchScheduleSettings({ bridge, overview }: { bridge: StudyDesktop; overview: StudyOverview }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { schedule, nextRun } = overview;
  const save = async (value: typeof schedule) => {
    setSaving(true); setError("");
    try { await bridge.saveSchedule(value); }
    catch (error) { setError((error as Error).message); }
    finally { setSaving(false); }
  };
  return <section className="mt-4" aria-label="研习自动更新">
    <h4 className="text-sm font-medium mb-2">研习自动更新</h4>
    <div className="research-controls">
      <label className="research-control"><input type="checkbox" checked={schedule.enabled} disabled={saving || (!schedule.enabled && !studyKinds.every(kind => studyAgent(schedule, kind)))} onChange={e => void save({ ...schedule, enabled: e.target.checked })} />自动更新数学知识和经典论文</label>
      <label className="research-control">北京时间<input type="time" className="research-select" aria-label="每日更新时间" value={schedule.time} disabled={saving} onChange={e => { if (e.target.value) void save({ ...schedule, time: e.target.value }); }} /></label>
      {nextRun && <span className="research-kicker">下次 {beijingTime.format(new Date(nextRun))}</span>}
    </div>
    {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
  </section>;
}

export const acpStatus = {
  unchecked: "待检测", disconnected: "已断开", checking: "正在连接…", ready: "已连接", missing: "未找到 CLI", login: "需要登录", error: "连接失败",
} as const;

export function ACPConnection({ agent, bridge, overview, close }: {
  agent: ResearchACPAgent; bridge: StudyDesktop; overview?: StudyOverview; close(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const connection = overview?.connections[agent];
  const label = researchAgents[agent], executable = researchACPExecutables[agent];
  const disabled = busy || connection?.state === "checking" || !!overview?.active;
  const run = async (operation: () => Promise<void>) => {
    setError(""); setBusy(true);
    try { await operation(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="p-5" id={`settings-${agent}`}>
    <Button variant="ghost" aria-label="返回 Agent 设置" onClick={close}><ChevronLeft /> {label}（ACP）</Button>
    <div className="mt-3 grid gap-3">
      <div className="settings-agent-heading !m-0"><h3 className="text-sm font-medium">本机 {label} CLI</h3><span className="text-xs text-muted-foreground" role="status">{connection ? acpStatus[connection.state] : "读取连接…"}</span></div>
      <p className="text-xs leading-5 text-muted-foreground">复用本机 {executable} 的登录和模型，用于研习生成和侧栏问答。检测后可在「任务模型」选择模型和思考强度。</p>
      {connection?.path && <code className="break-all text-xs text-muted-foreground">{connection.path}</code>}
      <div className="settings-agent-actions">
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => void run(() => bridge.selectAgent(agent))}>选择 {executable}</Button>
        {connection?.custom && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void run(() => bridge.resetAgent(agent))}>自动查找</Button>}
        <Button size="sm" variant="outline" disabled={disabled || !connection?.path} onClick={() => void run(() => bridge.checkAgent(agent))}>{connection?.state === "disconnected" ? "重新连接" : "检测连接"}</Button>
        {agent === "antigravity" && <Button size="sm" variant="outline" disabled={disabled || !connection?.path} onClick={() => void run(() => bridge.checkAgent(agent, true))}>登录 Antigravity</Button>}
        {connection?.path && ["ready", "login", "error"].includes(connection.state) && <Button size="sm" variant="outline" disabled={disabled} onClick={() => void run(() => bridge.disconnectAgent(agent))}>断开连接</Button>}
      </div>
      {connection?.configuration?.model && <ModelVisibility provider={agent} models={connection.configuration.model.choices.map(({ value, name }) => ({ id: value, name }))} />}
      {(error || connection?.message) && <p className="text-xs text-destructive" role="alert">{error || connection?.message}</p>}
    </div>
  </section>;
}

function DefaultChoice({ catalog, value, label }: { catalog: ACPChoice; value: string; label: string }) {
  const current = !value && catalog.choices.find(choice => choice.value === catalog.current);
  const listed = !value || catalog.choices.some(choice => choice.value === value);
  return <>
    <option value="">CLI 默认{current ? `（${current.name}）` : ""}</option>
    {!listed && <option value={value} disabled>{label}已不可用</option>}
    {catalog.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
  </>;
}

export function ACPTaskOptions({ agent, bridge, connection, disabled, task, label = "研习生成", chat }: {
  agent: ResearchACPAgent; bridge: StudyDesktop; connection?: ResearchConnection; disabled: boolean; task?: StudyAgentTask; label?: string;
  chat?: { selection: ACPSelection; save: (selection: ACPSelection) => Promise<void> };
}) {
  const [busy, setBusy] = useState(false);
  const hidden = useHiddenModels()[agent];
  const [error, setError] = useState("");
  const configuration = connection?.configuration;
  const checking = connection?.state === "checking";
  const pending = disabled || busy || checking;
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const save = (model: string, thought: string) => {
    const selection = { model, thought };
    if (chat) return chat.save(selection);
    return task ? bridge.saveAgentOptions(agent, selection, task) : bridge.saveAgentOptions(agent, selection);
  };
  const message = error || configuration?.warning || connection?.message;
  const feedback = message && <div className="col-span-full flex flex-wrap items-center gap-2">
    <p className="text-xs text-destructive" role="alert">{message}</p>
    {configuration?.warning && <Button size="sm" variant="outline" disabled={pending}
      onClick={() => void run(() => save("", ""))}>恢复 CLI 默认</Button>}
  </div>;
  if (!configuration?.model && !configuration?.thought) return <>
    <div className="settings-agent-model-hint flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground">
        {busy || checking ? `正在读取 ${researchAgents[agent]} 模型…` : configuration ? "此 CLI 未提供模型或思考强度选择" : acpStatus[connection?.state ?? "unchecked"]}
      </span>
      <Button size="sm" variant="outline" disabled={pending || !connection?.path} onClick={() => void run(() => bridge.checkAgent(agent, false, task))}>读取模型列表</Button>
    </div>
    {feedback}
  </>;
  const { model, thought } = configuration;
  const selection = chat?.selection ?? configuration.selection;
  return <>
    {model ? <div className="settings-acp-model"><ProviderIcon provider={agent} size={20} /><select className="research-select min-w-0 w-full text-sm" aria-label={`${label}模型`} disabled={pending} value={selection.model}
      title="切换模型后，思考强度先恢复为该模型的 CLI 默认。"
      onChange={event => {
        const value = event.target.value;
        void run(() => save(value, ""));
      }}><DefaultChoice catalog={{ ...model, choices: model.choices.filter(choice => !hidden?.includes(choice.value) || choice.value === selection.model) }} value={selection.model} label="模型" /></select></div>
      : <span className="text-xs text-muted-foreground">模型由 CLI 管理</span>}
    {thought ? <select className="research-select min-w-0 w-full text-sm" aria-label={`${label}思考强度`} title="思考强度" disabled={pending} value={selection.thought}
      onChange={event => {
        const value = event.target.value;
        void run(() => save(selection.model, value));
      }}><DefaultChoice catalog={thought} value={selection.thought} label="思考强度" /></select>
      : <span className="text-xs text-muted-foreground" title="此模型未公开独立的思考强度设置">思考强度由模型决定</span>}
    {feedback}
  </>;
}

export function ResearchPromptSettings({ bridge }: { bridge: StudyDesktop }) {
  const [prompt, setPrompt] = useState("");
  const [saved, setSaved] = useState("");
  const [open, setOpen] = useState<StudyKind>();
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const act = async (fn: () => Promise<void>) => {
    setError(""); setPending(true);
    try { await fn(); }
    catch (error) { setError((error as Error).message); }
    finally { setPending(false); }
  };
  return <div className="mt-3">
    <div className="settings-agent-actions">
      {open && <Button size="sm" variant="ghost" disabled={pending} onClick={() => void act(async () => {
        await navigator.clipboard.writeText(prompt); setCopied(true);
      })}>{copied ? "已复制" : "复制提示词"}</Button>}
      {studyKinds.map(kind => <Button key={kind} size="sm" variant="outline" disabled={pending || prompt !== saved} aria-expanded={open === kind} onClick={() => {
        setCopied(false);
        if (open === kind) setOpen(undefined);
        else void act(async () => { const text = await bridge.promptTemplate(kind); setPrompt(text); setSaved(text); setOpen(kind); });
      }}>{open === kind ? "收起提示词" : `编辑${studyLabels[kind]}提示词`}</Button>)}
    </div>
    {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    {open && <div className="mt-2 space-y-2">
      <textarea aria-label={`${studyLabels[open]}生成提示词`} rows={14} maxLength={32000} disabled={pending} value={prompt} onChange={e => { setPrompt(e.target.value); setCopied(false); }}
        className="w-full resize-y rounded-md border border-border bg-background p-3 text-sm leading-6" />
      <div className="settings-agent-actions">
        <Button size="sm" disabled={pending || !prompt.trim() || prompt === saved} onClick={() => void act(async () => {
          const text = await bridge.savePrompt(open, prompt); setSaved(text); setPrompt(text);
        })}>保存提示词</Button>
        <Button size="sm" variant="ghost" disabled={pending || prompt === saved} onClick={() => setPrompt(saved)}>撤销编辑</Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => void act(async () => {
          const text = await bridge.savePrompt(open, null); setSaved(text); setPrompt(text); setCopied(false);
        })}>恢复默认</Button>
      </div>
      <p className="text-xs text-muted-foreground" role="status">{prompt !== saved ? "有未保存的修改" : "当前生效的提示词"} · 影响下一次手动或定时生成，不改写已有笔记。</p>
    </div>}
  </div>;
}
