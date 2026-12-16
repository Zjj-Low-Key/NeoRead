import { useEffect, useRef, useState } from "react";
import { Send, Square, X } from "lucide-react";
import { Button } from "@neoread/ui/components/button";
import { isResearchAgent, studyChatLimits, type StudyDesktop, type StudyEntry, type StudyKind, type StudyMessage, type StudyOverview } from "../../../../packages/neoread-core/src/research-daily";
import type { StudyAnswer } from "../../../../packages/neoread-core/src/research-daily";
import { ToolActivities } from "../chat/ToolActivities";
import { supportsNativeSearch } from "../chat/web-search";
import { ModelSelector } from "../ModelSelector";
import { MessageMarkdown } from "../chat/MessageMarkdown";
import { refreshAIConfig, useReaderStore } from "../store";

export function StudyAssistant({ bridge, kind, entry, overview, close, openSettings }: {
  bridge: StudyDesktop; kind: StudyKind; entry?: StudyEntry; overview?: StudyOverview; close(): void; openSettings(): void;
}) {
  const config = useReaderStore(s => s.aiConfig);
  const primary = config?.primary;
  const saving = useReaderStore(s => s.aiModelSaving);
  const [draft, setDraft] = useState("");
  const [messages, setMessages] = useState<(StudyMessage & StudyAnswer)[]>([]);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const request = useRef("");
  const bottom = useRef<HTMLDivElement>(null);
  const agent = isResearchAgent(primary) ? primary : undefined;
  useEffect(() => {
    if (config) return;
    let current = true;
    void refreshAIConfig().catch(error => { if (current) setError(error.message); });
    return () => { current = false; };
  }, [config]);
  useEffect(() => () => {
    const id = request.current;
    request.current = "";
    if (id) void bridge.cancelAnswer(id).catch(() => {});
  }, [bridge]);
  useEffect(() => { bottom.current?.scrollIntoView?.({ block: "nearest" }); }, [messages, pending, error]);
  const send = async () => {
    const question = draft.trim();
    if (!agent || !question || request.current || useReaderStore.getState().aiModelSaving) return;
    const requestId = crypto.randomUUID();
    const user: StudyMessage = { role: "user", text: question };
    const recent = messages.slice(-2 * studyChatLimits.turns).map(m => m.role === "assistant" && m.text.length > studyChatLimits.answer
      ? { ...m, text: m.text.slice(0, studyChatLimits.answer) } : m);
    request.current = requestId;
    setError(""); setDraft(""); setPending(question);
    try {
      const answer = await bridge.ask({ requestId, agent, kind, entry: entry && { date: entry.date, id: entry.id }, messages: [...recent, user] });
      if (request.current === requestId) setMessages([...messages, user, { role: "assistant", ...answer }]);
    } catch (e) {
      if (request.current === requestId) { setError((e as Error).message); setDraft(question); }
    } finally {
      if (request.current === requestId) { request.current = ""; setPending(""); }
    }
  };
  const stop = () => {
    if (request.current) void bridge.cancelAnswer(request.current).catch(e => setError(e.message));
  };
  return <aside className="study-assistant" aria-label="研习问答">
    <div className="study-assistant-head">
      <div className="research-controls"><h2>研习问答</h2><Button size="icon-sm" variant="ghost" aria-label="关闭研习问答" onClick={close}><X /></Button></div>
      <p className="research-kicker">{entry ? `引用当前笔记：${entry.title}` : "当前未选中笔记，可以提出通用问题。"}</p>
      <p className="research-kicker">{agent && config?.webSearch?.provider === "native" && !supportsNativeSearch(agent)
        ? "当前 Agent 不支持原生搜索，本轮仅使用已有资料。"
        : "用下方模型按钮切换 Agent、模型和思考强度。"}</p>
    </div>
    <div className="chat-thread"><div className="study-thread chat-messages" aria-live="polite">
      {!messages.length && !pending && <div className="chat-empty"><p className="research-kicker">例如：“这一步用了什么假设？能用具体数字算一遍吗？”</p></div>}
      {messages.map(({ role, text, tools, webSources }, i) => role === "user" ? <div key={i} className="chat-message user"><p className="whitespace-pre-wrap">{text}</p></div>
        : <div className="chat-message assistant" key={i}><ToolActivities tools={tools ?? []} sources={webSources ?? []} /><MessageMarkdown content={text} animated={false} /></div>)}
      {pending && <><div className="chat-message user"><p className="whitespace-pre-wrap">{pending}</p></div><p className="chat-status" role="status">Agent 正在回答…</p></>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div ref={bottom} />
    </div></div>
    <form className="chat-compose" onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea className="w-full" rows={2} aria-label="输入研习问题" placeholder="输入问题，Enter 发送…" value={draft} maxLength={studyChatLimits.question}
        disabled={!!pending} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
        }} />
      <div className="compose-footer">
        <ModelSelector key={agent} disabled={!!pending || !overview || !config} onSettings={openSettings} />
        {pending ? <Button size="icon-sm" variant="secondary" type="button" aria-label="停止回答" onClick={stop}><Square className="size-3" /></Button>
          : <Button size="icon-sm" type="submit" aria-label="发送问题" disabled={!draft.trim() || !agent || saving}><Send className="size-3.5" /></Button>}
      </div>
    </form>
  </aside>;
}
