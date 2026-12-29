import { loadModelCatalog, subscribeModelCatalog } from "./model-catalog";
import { t } from "./i18n";
import { useEffect, useState } from "react";
import { api } from "@neoread/api";
import type { AIConfig, AgentModel, ModelTask, ReasoningEffort } from "@neoread/core";
import { isResearchACPAgent, isResearchAgent, studyAgent, studyKinds, studyLabels, type StudyKind, type StudyDesktop, type StudyOverview } from "../../../packages/neoread-core/src/research-daily";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@neoread/ui/components/select";
import { toast } from "sonner";
import { catalogRevision, effortLabel, usableModels, efforts, modelDisplayName, selectedAgentModel } from "./ModelSelector";
import { useReaderStore } from "./store";
import { ProviderIcon, providerLabel } from "./ProviderIdentity";
import { ACPTaskOptions } from "./research/ResearchAgentSettings";
import { useHiddenModels } from "./model-visibility";

const AUTO = "__auto__";
type Task = ModelTask | "research";
const labels: Record<Task, string> = { chat: "问答", translation: "翻译", research: "研习生成", vision: "图片" };
const fields = {
  chat: { models: "models", efforts: "efforts" },
  translation: { models: "translationModels", efforts: "translationEfforts" },
  research: { models: "researchModels", efforts: "researchEfforts" },
  vision: { models: "visionModels", efforts: "visionEfforts" },
} as const;
const noModels: AgentModel[] = [];
// API catalogs belong to a profile; Kimi snapshots are invalidated on sign-out.
const cliSnapshots = new Map<string, AgentModel[]>();

function taskProvider(config: AIConfig, task: Task, dailyAgent = "") {
  if (task === "research") return isResearchACPAgent(dailyAgent) ? "" : dailyAgent;
  if (task === "vision") return "api";
  return task === "translation" ? config.translationAgent || (isResearchACPAgent(config.primary) ? "" : config.primary) : config.primary;
}

export function taskChoice(config: AIConfig, task: Task, dailyAgent?: string) {
  const provider = taskProvider(config, task, dailyAgent);
  const model = config[fields[task].models]?.[provider] ?? "";
  const effort = config[fields[task].efforts]?.[provider]?.[model] ?? "medium";
  return { model, effort };
}

type AgentChoice = { id: string; name: string; available: boolean };
type Catalog = { models: AgentModel[]; loading: boolean; error?: string };

export function TaskModels({ disabled, onAPIModelsLoaded, onChatAgentChange, refreshKey = 0, agents = [], daily, dailyOverview }: {
  disabled: boolean;
  refreshKey?: number;
  onAPIModelsLoaded?: (models: AgentModel[]) => void;
  onChatAgentChange?: (agent: string) => void;
  agents?: AgentChoice[];
  daily?: StudyDesktop;
  dailyOverview?: StudyOverview;
}) {
  const hidden = useHiddenModels();
  const { aiConfig: config, setAIConfig, aiModelSaving: saving, setAIModelSaving } = useReaderStore();
  const schedule = dailyOverview?.schedule;
  const dailyAgent = schedule?.agent ?? "";
  const revision = catalogRevision(config);
  const tasks: { task: Task; scope?: StudyKind }[] = [{ task: "chat" }, { task: "translation" }];
  if (daily) tasks.push(...studyKinds.map(scope => ({ task: "research" as const, scope })));
  if (config?.primary === "api" || config?.translationAgent === "api") tasks.push({ task: "vision" });
  const effective = (settings: AIConfig, task: Task, scope?: StudyKind) =>
    taskProvider(settings, task, scope && schedule ? studyAgent(schedule, scope) : dailyAgent);
  const providers = config ? [...new Set(tasks.map(({ task, scope }) => effective(config, task, scope)).filter(id => id && !isResearchACPAgent(id)))].sort().join(" ") : "";
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const [openProvider, setOpenProvider] = useState("");
  const [dailySaving, setDailySaving] = useState(false);
  useEffect(() => {
    if (!providers.split(" ").includes("kimi")) return;
    return subscribeModelCatalog((source, models) => {
      if (source !== "kimi") return;
      setCatalogs((values) => ({ ...values, kimi: { models, loading: false } }));
    });
  }, [providers]);
  useEffect(() => {
    const controller = new AbortController();
    for (const provider of (openProvider || providers).split(" ").filter(Boolean)) {
      setCatalogs((values) => ({
        ...values,
        [provider]: {
          models: values[provider]?.models ?? cliSnapshots.get(provider) ?? noModels,
          loading: true,
        },
      }));
      void loadModelCatalog(provider, controller.signal, !!openProvider, !openProvider)
        .then((models) => {
          // Only the shared catalog can publish a current Kimi snapshot.
          if (controller.signal.aborted || provider === "kimi") return;
          if (provider === "api") onAPIModelsLoaded?.(models);
          const named = models.map((model) => ({
            ...model,
            name: modelDisplayName(model.id, model.name),
          }));
          if (provider !== "api") cliSnapshots.set(provider, named);
          setCatalogs((values) => ({
            ...values,
            [provider]: { loading: false, models: named },
          }));
        })
        .catch((error: Error) => {
          if (controller.signal.aborted) return;
          setCatalogs((values) => ({
            ...values,
            [provider]: {
              models: values[provider]?.models ?? noModels,
              loading: false,
              error: error.message,
            },
          }));
        });
    }
    return () => controller.abort();
  }, [providers, revision, refreshKey, openProvider, onAPIModelsLoaded]);
  if (!config) return null;

  const save = async (change: (latest: AIConfig) => AIConfig | Promise<AIConfig>) => {
    if (useReaderStore.getState().aiModelSaving) return;
    setAIModelSaving(true);
    try {
      const latest = await api.aiConfig();
      const saved = await api.saveAIConfig(await change(latest));
      setAIConfig(saved);
      if (saved.primary !== latest.primary) onChatAgentChange?.(saved.primary);
    } catch (error) { toast.error((error as Error).message); }
    finally { setAIModelSaving(false); }
  };
  const useAgent = (task: Task, agent: string, scope?: StudyKind) => {
    if (!scope) {
      return save(latest => task === "chat" ? { ...latest, primary: agent } : { ...latest, translationAgent: agent });
    }
    if (!daily || !schedule || dailySaving || !isResearchAgent(agent)) return;
    setDailySaving(true);
    return daily.saveSchedule({ ...schedule, agents: { ...schedule.agents, [scope]: agent } })
      .catch(error => toast.error((error as Error).message)).finally(() => setDailySaving(false));
  };

  return <div className="flex flex-col gap-2">
    {tasks.map(({ task, scope }) => {
      const label = scope ? studyLabels[scope] : labels[task];
      const provider = effective(config, task, scope);
      const preference = scope ? schedule?.agents?.[scope] ?? "" : task === "translation" ? config.translationAgent ?? "" : config.primary;
      const agent = scope && schedule ? studyAgent(schedule, scope) : preference;
      const unavailable = disabled || saving || (!!scope && (!schedule || dailySaving || !!dailyOverview?.active));
      const optionsForAgent = agents.filter(option => task !== "translation" || !isResearchACPAgent(option.id));
      const catalog = catalogs[provider];
      const models = catalog?.models ?? cliSnapshots.get(provider) ?? noModels;
      const loading = catalog?.loading ?? true;
      const error = catalog?.error;
      const model = config[fields[task].models]?.[provider] ?? "";
      const effort = config[fields[task].efforts]?.[provider]?.[model] ?? "medium";
      const recommendation = task === "research" ? "chat" : task;
      const usable = usableModels(provider, models, recommendation).filter(model => !hidden[provider]?.includes(model.id));
      const recommended = selectedAgentModel(usable, "", recommendation);
      const current = model ? selectedAgentModel(models, model, recommendation) : null;
      const notVerified = provider === "api" && !!current && !usable.some(m => m.id === current.id);
      const untested = provider === "api" && models.some(m => !m.disabled && !m.capability);
      const empty = (provider === "api" || provider === "kimi") && !loading && !error && !usable.length;
      const defaultLabel = recommended ? `自动推荐（${recommended.name}）` : loading ? "正在读取推荐模型…" :
        error ? "无法读取推荐模型" : empty ? (untested ? t("等待检测") : t("无可用模型")) : "Agent 默认模型";
      const effortInfo = (current ?? recommended ?? (provider === "kimi" ? usable[0] : undefined))?.effortInfo;
      const fixedEffort = (provider === "kimi" && !effortInfo) ||
        effortInfo?.mode === "fixed" || effortInfo?.mode === "unknown";
      const missing = current && !models.includes(current);
      const options = current && missing && provider !== "api" && provider !== "kimi" ? [current, ...usable] : usable;
      const changeModel = (change: (latest: AIConfig) => AIConfig | Promise<AIConfig>) => save(latest => {
        if (effective(latest, task, scope) !== provider) {
          setAIConfig(latest);
          throw new Error("该任务的 Agent 已改变，请重新选择模型");
        }
        return change(latest);
      });
      return <div key={scope ?? task}>
        <div className="settings-agent-model">
          <span className="text-sm">{label}</span>
          {task === "vision" ? <span className="text-xs text-muted-foreground">{config.primary === "api" ? "与问答相同" : "与翻译相同"}</span> : <select
            id={task === "chat" ? "chat-agent-choice" : undefined}
            className="research-select min-w-0 w-full text-sm"
            aria-label={`${label} Agent`}
            value={preference}
            disabled={unavailable}
            onChange={event => void useAgent(task, event.target.value, scope)}>
            <option value="" disabled={!!scope}>{scope && agent ? `${providerLabel(agent)}（原设置）` : task === "translation" ? "与问答相同" : "未选择"}</option>
            {preference && !optionsForAgent.some(option => option.id === preference) && <option value={preference}>{providerLabel(preference)}</option>}
            {optionsForAgent.map(option => <option key={option.id} value={option.id} disabled={!option.available && option.id !== preference}>
              {option.name}{option.available ? "" : " · 未就绪"}
            </option>)}
          </select>}
          {(task === "chat" || scope) && isResearchACPAgent(agent) && daily
            ? <ACPTaskOptions key={agent} agent={agent} bridge={daily} task={scope ?? "chat"} label={label}
                connection={dailyOverview?.profileConnections?.[scope ?? "chat"]?.[agent] ?? dailyOverview?.connections[agent]}
                disabled={unavailable}
                chat={task !== "chat" ? undefined : {
                  selection: { model, thought: config.efforts?.[agent]?.[model] ?? "" },
                  save: selection => changeModel(async latest => {
                    if ((latest.models[agent] ?? "") !== model) throw new Error("问答模型已改变，请重新选择");
                    await daily.saveAgentOptions(agent, selection, "chat");
                    const choices = { ...latest.efforts?.[agent] };
                    if (selection.thought) choices[selection.model] = selection.thought as ReasoningEffort;
                    else delete choices[selection.model];
                    return {
                      ...latest,
                      models: { ...latest.models, [agent]: selection.model },
                      efforts: { ...latest.efforts, [agent]: choices },
                    };
                  }),
                }} />
            : !provider ? <span className="settings-agent-model-hint text-xs text-muted-foreground">选择 Agent 后可配置模型</span> : <>
            <Select onOpenChange={open => setOpenProvider(open ? provider : "")}
              value={current?.id ?? AUTO} disabled={unavailable}
              onValueChange={value => value && void changeModel(latest => {
                const key = fields[task].models;
                return { ...latest, [key]: { ...latest[key], [provider]: value === AUTO ? "" : value } };
              })}>
              <SelectTrigger className="min-w-0 w-full" aria-label={`${label}模型`} aria-busy={loading || saving}>
                {(current ?? recommended) && <ProviderIcon provider={provider} model={current ?? recommended} size={20} />}
                <SelectValue>{current
                  ? `${current.name}${notVerified ? t("（未通过检测）") : provider === "kimi" && !loading && missing ? t("（不可用）") : ""}`
                  : defaultLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent align="start" alignItemWithTrigger={false}>
                {!empty && <SelectItem value={AUTO} label={defaultLabel}>{defaultLabel}</SelectItem>}
                {options.map(m => <SelectItem key={m.id} value={m.id} label={m.name} aria-label={m.name}>
                  <ProviderIcon provider={provider} model={m} size={20} />{m.name}
                </SelectItem>)}
                {!loading && error && <div className="px-2 py-1.5 text-xs text-muted-foreground" role="alert">{error}</div>}
              </SelectContent>
            </Select>
            <Select value={effort} disabled={unavailable || fixedEffort || (empty && !current)}
              onValueChange={value => value && void changeModel(latest => {
                if ((latest[fields[task].models]?.[provider] ?? "") !== model) throw new Error("模型已改变，请重新选择 Effort");
                const key = fields[task].efforts;
                return { ...latest, [key]: { ...latest[key], [provider]: { ...latest[key]?.[provider], [model]: value as ReasoningEffort } } };
              })}>
              <SelectTrigger className="w-full" aria-label={`${label}思考强度`}><SelectValue>{fixedEffort ? "固定／自动" : effortLabel(effort)}</SelectValue></SelectTrigger>
              <SelectContent>{efforts.filter(value => !effortInfo?.mappings || !!effortInfo.mappings[value]).map(value => <SelectItem key={value} value={value}>{effortLabel(value)}</SelectItem>)}</SelectContent>
            </Select>
          </>}
        </div>
        {task === "vision" && !loading && !error && !!models.length && !untested && !usable.length && <p className="mt-1 text-xs text-muted-foreground" role="status">
          {t("此 API Key 没有通过图片理解检测的模型，公式识别与图片提问不可用。")}
        </p>}
      </div>;
    })}
  </div>;
}
