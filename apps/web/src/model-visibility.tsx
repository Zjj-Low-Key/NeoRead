import { useEffect, useState, useSyncExternalStore } from "react";
import { loadModelCatalog } from "./model-catalog";
import { isResearchAgent } from "../../../packages/neoread-core/src/research-daily";
import { toast } from "sonner";
const key = "neoread.hidden-models";
const listeners = new Set<() => void>();
let cached = "{}";
let hydrated = false;
let revision = 0;
const snapshot = () => window.neoreadDesktop?.study?.hiddenModels ? cached : window.localStorage.getItem?.(key) ?? "{}";
function publish(value: Record<string, string[]>) {
  cached = JSON.stringify(value);
  listeners.forEach(listener => listener());
}
export function useHiddenModels() {
  const raw = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, snapshot);
  useEffect(() => {
    const bridge = window.neoreadDesktop?.study;
    if (!bridge?.hiddenModels || hydrated) return;
    hydrated = true;
    const before = revision;
    void bridge.hiddenModels().then(value => { if (before === revision) publish(value); }, error => {
      hydrated = false;
      toast.error(error.message);
    });
  }, []);
  return JSON.parse(raw) as Record<string, string[]>;
}
export function ModelVisibility({ provider, models }: { provider: string; models: readonly { id: string; name: string }[] }) {
  const hidden = useHiddenModels()[provider] ?? [];
  if (!models.length) return null;
  return <details className="my-2 text-sm"><summary>启用模型</summary><div className="grid max-h-48 gap-1 overflow-auto py-2">
    {models.map(model => <label key={model.id} className="flex gap-2"><input type="checkbox" checked={!hidden.includes(model.id)} onChange={event => {
      const bridge = window.neoreadDesktop?.study;
      if (bridge?.setHiddenModel && isResearchAgent(provider)) {
        const current = ++revision;
        void bridge.setHiddenModel(provider, model.id, !event.target.checked).then(value => {
          if (current === revision) publish(value);
        }, error => toast.error(error.message));
        return;
      }
      const current = JSON.parse(snapshot()) as Record<string, string[]>;
      const next = new Set(current[provider]);
      current[provider] = [...next]; window.localStorage.setItem(key, JSON.stringify(current)); listeners.forEach(listener => listener());
    }} />{model.name}</label>)}
  </div></details>;

}

export function AgentModelVisibility({ provider }: { provider: string }) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<readonly { id: string; name: string }[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void loadModelCatalog(provider, controller.signal, false, true).then(value => {
      if (!controller.signal.aborted) { setModels(value); if (!value.length) setError("没有可用模型。"); }
    }, error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [open, provider]);
  return open ? models.length ? <ModelVisibility provider={provider} models={models} />
    : <p role="status" className="text-xs text-muted-foreground">{error || "正在读取模型目录…"}</p>
    : <button type="button" className="text-sm underline" onClick={() => setOpen(true)}>管理可用模型</button>;
}
