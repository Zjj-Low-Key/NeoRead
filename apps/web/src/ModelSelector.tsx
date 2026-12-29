import { subscribeModelCatalog } from "./model-catalog";
import { useHiddenModels } from "./model-visibility";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { compactModelName } from "./model-name";
import { api } from "@neoread/api";
import type {
  AIConfig,
  AgentModel,
  ModelTask,
  ReasoningEffort,
} from "@neoread/core";
import { RotateCcw, Signal, SignalHigh, SignalLow, SignalMedium, Zap } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@neoread/ui/components/popover";
import { Slider } from "@neoread/ui/components/slider";
import { Button } from "@neoread/ui/components/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@neoread/ui/components/select";
import { useReaderStore } from "./store";
import { ProviderIcon } from "./ProviderIdentity";
import { toast } from "sonner";
import { isResearchACPAgent } from "../../../packages/neoread-core/src/research-daily";

export const efforts: ReasoningEffort[] = ["low", "medium", "high", "max"];
export const effortLabel = (value: ReasoningEffort) =>
  value[0]!.toUpperCase() + value.slice(1);
// Use the same GPT label before and after the SDK catalog arrives.
export const modelDisplayName = (id: string, name = id) =>
  /^gpt-\d/i.test(id)
    ? id
        .replace(/^gpt-/i, "GPT-")
        .replace(/-([a-z])/g, (_, letter: string) => `-${letter.toUpperCase()}`)
    : name;

// Unset choices follow the server's per-task recommendation, then the CLI default.
export function selectedAgentModel(
  models: AgentModel[],
  configured: string,
  task: ModelTask = "chat",
) {
  return configured
    ? (models.find(
        (model) =>
          model.id === configured || model.aliases?.includes(configured),
      ) ?? {
        id: configured,
        name: modelDisplayName(configured),
        description: "",
        isDefault: false,
      })
    : (models.find((model) => model.recommendedFor?.includes(task)) ??
        models.find((model) => model.isDefault));
}

export function ModelSelector({
  disabled,
  onSettings,
}: {
  disabled: boolean;
  onSettings: () => void;
}) {
  const {
    aiConfig: config,
    setAIConfig,
    aiModelSaving: saving,
    setAIModelSaving,
  } = useReaderStore();
  const provider = config?.primary ?? "";
  const study = window.neoreadDesktop?.study;
  const acp = isResearchACPAgent(provider);
  const revision = catalogRevision(config);
  const [catalog, setCatalog] = useState<{
    provider: string;
    models: AgentModel[];
  }>({ provider: "", models: [] });
  const catalogUpdate = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const effortTextId = useId();
  const [open, setOpen] = useState(false);
  const [effortSaving, setEffortSaving] = useState(false);
  const [animateEffort, setAnimateEffort] = useState(true);
  const effortQueue = useRef<ReasoningEffort | null>(null);
  const effortSaveRunning = useRef(false);
  const hidden = useHiddenModels();
  const [otherModels, setOtherModels] = useState<{ owner: string; model: AgentModel }[]>([]);
  useEffect(() => {
    if (!open || !config) return;
    const controller = new AbortController();
    const candidates = ["codex", "claude", "kimi", "api", ...(study ? ["antigravity", "omp"] : [])]
      .filter(id => id !== provider && (isResearchACPAgent(id) || config.capabilities[id]?.text));
    if (acp) setRetry(value => value + 1);
    void Promise.all(candidates.map(async owner => {
      try {
        return usableModels(owner, await api.agentModels(owner, controller.signal, false, true), "chat")
          .map(model => ({ owner, model: { ...model, name: modelDisplayName(model.id, model.name) } }));
      } catch { return []; }
    })).then(rows => { if (!controller.signal.aborted) setOtherModels(rows.flat()); });
    return () => controller.abort();
  }, [open, provider, revision, acp, study]);
  const [draftEffort, setDraftEffort] = useState<ReasoningEffort | null>(null);
  useEffect(() => {
    if (!provider) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const update = ++catalogUpdate.current;
    setLoading(true);
    setCatalog({ provider: "", models: [] });
    setError("");
    void api
      .agentModels(provider, controller.signal, false, true)
      .then((models) => {
        if (!controller.signal.aborted && update === catalogUpdate.current)
          setCatalog({
            provider,
            models: models.map((model) => ({
              ...model,
              name: modelDisplayName(model.id, model.name),
            })),
          });
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted && update === catalogUpdate.current)
          setError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [provider, revision, retry]);
  useEffect(
    () =>
      subscribeModelCatalog((updatedProvider, models) => {
        if (updatedProvider !== provider) return;
        ++catalogUpdate.current;
        setLoading(false);
        setCatalog({
          provider,
          models: models.map((model) => ({
            ...model,
            name: modelDisplayName(model.id, model.name),
          })),
        });
        setError("");
      }),
    [provider],
  );
  const models = catalog.provider === provider ? catalog.models : [];
  const configuredModel = config?.models[provider] ?? "";
  const usable = usableModels(provider, models, "chat");
  const current = configuredModel
    ? selectedAgentModel(models, configuredModel)
    : selectedAgentModel(usable, "");
  const effortInfo = (current ?? (provider === "kimi" ? usable[0] : undefined))?.effortInfo;
  const currentEffort = config?.efforts?.[provider]?.[configuredModel] ?? (current?.thoughtDefault as ReasoningEffort | undefined) ?? "medium";
  const thought = current?.thoughtChoices ?? [];
  const fixedEffort = acp
    ? thought.length < 2
    : (provider === "kimi" && !effortInfo) ||
      effortInfo?.mode === "fixed" ||
      effortInfo?.mode === "unknown";
  const levels = acp ? thought.map(choice => choice.value as ReasoningEffort) :
    efforts.filter(level => !effortInfo?.mappings || !!effortInfo.mappings[level]);
  const labelEffort = (value: ReasoningEffort) => acp ? thought.find(choice => choice.value === value)?.name ?? "自动" : effortLabel(value);
  const fallbackEffort = acp && levels.includes(current?.thoughtDefault as ReasoningEffort)
    ? current!.thoughtDefault as ReasoningEffort : levels.includes("medium") ? "medium" : levels[0] ?? "medium";
  const requestedEffort = draftEffort ?? currentEffort;
  const effort = levels.includes(requestedEffort) ? requestedEffort : fallbackEffort;
  const showEffort = !!current && !fixedEffort && levels.length > 1;
  const intensity = Math.round(3 * levels.indexOf(effort) / Math.max(1, levels.length - 1));
  const EffortIcon = [SignalLow, SignalMedium, SignalHigh, Signal][intensity] ?? Signal;
  const pending = loading && retry === 0;
  const effortFromSlider = (value: number | readonly number[]) => levels[typeof value === "number" ? value : value[0]!] ?? fallbackEffort;
  useEffect(() => {
    setDraftEffort(null);
  }, [provider, configuredModel]);
  // An API model that failed its check is never offered again.
  const options =
    current &&
    provider !== "api" &&
    provider !== "kimi" &&
    !models.some((model) => model.id === current.id)
      ? [current, ...usable]
      : usable;
  const allOptions = [...options.map(model => ({ owner: provider, model })), ...otherModels.filter(row => row.owner !== provider)]
    .filter(({ owner, model }) => !hidden[owner]?.includes(model.id));

  const choose = async (value: string | null) => {
    if (!value) return;
    const separator = value.indexOf(":");
    const owner = value.slice(0, separator), model = value.slice(separator + 1);
    if (
      (owner === provider && model === current?.id) ||
      useReaderStore.getState().aiModelSaving
    )
      return;
    setAIModelSaving(true);
    try {
      const latest = await api.aiConfig();
      if (latest.primary !== provider) {
        setAIConfig(latest);
        throw new Error("Agent SDK 已改变，请重新选择模型");
      }
      if (study && isResearchACPAgent(owner)) {
        await study.saveAgentOptions(owner, { model, thought: latest.efforts?.[owner]?.[model] ?? "" }, "chat");
        setRetry(value => value + 1);
      }
      setAIConfig(
        await api.saveAIConfig({
          ...latest,
          primary: owner,
          models: { ...latest.models, [owner]: model },
        }),
      );
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setAIModelSaving(false);
    }
  };
  const chooseEffort = async (value: ReasoningEffort) => {
    if (useReaderStore.getState().aiModelSaving && !effortSaveRunning.current)
      return;
    setDraftEffort(value);
    effortQueue.current = value;
    if (effortSaveRunning.current) return;
    effortSaveRunning.current = true;
    setEffortSaving(true);
    setAIModelSaving(true);
    try {
      // Keep interaction immediate; serialize writes so an older response
      // cannot replace a more recent choice or clear an in-progress drag.
      while (effortQueue.current !== null) {
        const next = effortQueue.current;
        effortQueue.current = null;
        const latest = await api.aiConfig();
        if (
          latest.primary !== provider ||
          (latest.models[provider] ?? "") !== configuredModel
        ) {
          setAIConfig(latest);
          throw new Error("模型已改变，请重新选择 Effort");
        }
        setAIConfig(
          await api.saveAIConfig({
            ...latest,
            efforts: {
              ...latest.efforts,
              [provider]: {
                ...latest.efforts?.[provider],
                [configuredModel]: next,
              },
            },
          }),
        );
        setDraftEffort((draft) => (draft === next ? null : draft));
      }
    } catch (error) {
      effortQueue.current = null;
      setDraftEffort(null);
      toast.error((error as Error).message);
    } finally {
      effortSaveRunning.current = false;
      setEffortSaving(false);
      setAIModelSaving(false);
    }
  };
  if (!provider)
    return (
      <Button
        className="model-select-trigger"
        variant="ghost"
        size="sm"
        disabled={disabled}
        onClick={onSettings}
      >
        选择模型
      </Button>
    );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setDraftEffort(null);
        if (next && error) setRetry((value) => value + 1);
      }}
    >
      <PopoverTrigger
        render={<Button variant="ghost" size="sm" />}
        className="model-select-trigger"
        aria-label="选择模型和思考强度"
        aria-describedby={showEffort ? effortTextId : undefined}
        title={showEffort ? `思考强度：${labelEffort(effort)}` : undefined}
        disabled={disabled}
      >
        <ProviderIcon provider={provider} size={20} />
        <span className="model-trigger-name">
          {current ? compactModelName(current.name) : pending ? "加载模型…" : "选择模型"}
        </span>
        {showEffort && (
          <>
            <EffortIcon className="model-trigger-effort" aria-hidden="true" />
            <span hidden id={effortTextId}>{labelEffort(effort)}</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent
        className="effort-panel"
        side="top"
        align="start"
        sideOffset={8}
      >
        <div className="effort-heading">
          <Zap size={16} className="effort-symbol" aria-hidden="true" />
          <PopoverTitle className="effort-title" aria-live="polite">
            {fixedEffort ? "自动" : labelEffort(effort)}
          </PopoverTitle>
          <Button
            variant="ghost"
            size="icon"
            className="effort-reset"
            aria-label="恢复默认思考强度"
            title={`恢复默认思考强度（${labelEffort(fallbackEffort)}）`}
            disabled={
              disabled ||
              fixedEffort ||
              (saving && !effortSaving) ||
              effort === fallbackEffort
            }
            onClick={() => {
              setAnimateEffort(true);
              void chooseEffort(fallbackEffort);
            }}
          >
            <RotateCcw size={16} />
          </Button>
          <Select
            value={current ? `${provider}:${current.id}` : null}
            disabled={disabled || saving}
            onValueChange={(value) => void choose(value)}
          >
            <SelectTrigger
              className="effort-model-trigger shadow-none"
              aria-label="选择模型"
              aria-busy={loading || saving}
            >
              {current && (
                <ProviderIcon provider={provider} model={current} size={20} />
              )}
              <SelectValue>
                {current?.name ?? (pending ? "加载模型…" : "选择模型")}
              </SelectValue>
            </SelectTrigger>
            <SelectContent
              className="model-select-menu"
              side="top"
              align="center"
              sideOffset={8}
              alignItemWithTrigger={false}
            >
              {allOptions.map(({ owner, model }) => (
                <SelectItem
                  key={`${owner}:${model.id}`}
                  value={`${owner}:${model.id}`}
                  label={model.name}
                  className="model-select-option"
                >
                  <ProviderIcon provider={owner} model={model} size={20} />
                  <span className="model-select-name">{model.name}</span>
                </SelectItem>
              ))}
              {loading && (
                <div className="model-select-status" role="status">
                  正在获取模型…
                </div>
              )}
              {!loading && error && (
                <div className="model-select-status" role="alert">
                  {error}。关闭后重新打开可重试。
                </div>
              )}
              {!loading && !error && allOptions.length === 0 && (
                <div className="model-select-status">暂无可用模型</div>
              )}
            </SelectContent>
          </Select>
        </div>
        {(!fixedEffort || provider === "kimi") && levels.length > 1 &&
        <div className="effort-slider-wrap">
          <Slider
            className="effort-slider"
            min={0}
            max={levels.length - 1}
            step={1}
            value={[levels.indexOf(effort)]}
            disabled={disabled || fixedEffort || (saving && !effortSaving)}
            data-instant={!animateEffort || undefined}
            style={
              {
                "--effort-position": levels.indexOf(effort) / (levels.length - 1),
              } as CSSProperties
            }
            thumbLabel="Effort"
            getAriaValueText={(_, value) => labelEffort(levels[value]!)}
            onValueChange={(value, details) => {
              setAnimateEffort(details.reason !== "keyboard");
              setDraftEffort(effortFromSlider(value));
            }}
            onValueCommitted={(value) =>
              void chooseEffort(effortFromSlider(value))
            }
          />
          <div className="effort-ticks" aria-hidden="true">
            {levels.map((value) => (
              <span key={value} />
            ))}
          </div>
        </div>}
      </PopoverContent>
    </Popover>
  );
}

/** The API agent's catalog carries per-model check results; reload it after
 * the address, the added models or any model check changes. */
export function catalogRevision(config: AIConfig | null | undefined) {
  if (!config) return "";
  const checks = Object.entries(config.capabilities)
    .filter(([key]) => key.startsWith("api:"))
    .map(([key, value]) => `${key}@${value.checkedAt}`)
    .sort();
  return [
    config.activeAPIProfile ?? "",
    config.api.url,
    config.api.protocol ?? "auto",
    ...(config.apiModels ?? []),
    "disabled:",
    ...(config.apiDisabledModels ?? []),
    ...checks,
  ].join("\n");
}

/** API models are offered only for tasks whose checks they passed. */
export function usableModels(
  provider: string,
  models: AgentModel[],
  task: ModelTask,
) {
  if (provider !== "api") return models;
  return models.filter(
    (model) =>
      !model.disabled && model.capability?.text && (task !== "vision" || model.capability.vision),
  );
}
