import { isResearchACPAgent, isResearchAgent, isStudyKind, researchACPExecutables, researchAgents, studyAgent, studyChatLimits, studyKinds, studyLabels, type ACPSelection, type ResearchACPAgent, type ResearchAgent, type ResearchConnection, type ResearchSchedule, type StudyKind, type StudyOverview, type StudyQuestion, type StudyRef, type StudyRun } from "../../../../packages/neoread-core/src/research-daily";
import { agentPath, ResearchAgentError, withResearchACP } from "./acp";
import type { ResearchItem, StudyAgentProfiles, StudyAgentTask, StudyAnswer } from "../../../../packages/neoread-core/src/research-daily";
import { ResearchArchive, validResearchDate } from "./archive";
import { tutor, workflow } from "./editorial/editor.mjs";
import { generateStudyNote } from "./generate";
import { researchDay, researchDeadline, validSchedule } from "./schedule";

import type { LibraryRequest, ImportedClassic } from "./classic-pdf";
const keys = { antigravity: { path: "path", selection: "antigravity" }, omp: { path: "ompPath", selection: "omp" } } as const;
const unchecked = (path: string): ResearchConnection => ({ path, custom: !!path, state: "unchecked" });
export function studyKind(value: unknown) {
  if (!isStudyKind(value)) throw new Error("无效的研习类型。");
  return value;
}

export class ResearchService {
  private archive: ResearchArchive;
  private entries: StudyOverview["entries"];
  private schedule: ResearchSchedule;
  private local: Record<ResearchACPAgent, { path: string; selection: ACPSelection }>;
  private connections: StudyOverview["connections"];
  private profiles: StudyAgentProfiles<ACPSelection>;
  private profileConnections: StudyAgentProfiles<ResearchConnection> = {};
  private hidden: Record<string, string[]>;
  private chatAgent?: ResearchAgent;
  private lastRuns: StudyOverview["lastRuns"];
  private attempts: Partial<Record<StudyKind, string>>;
  private timer?: NodeJS.Timeout;
  private job?: { kind: StudyKind; controller: AbortController };
  private probe?: AbortController;
  private answers = new Map<string, AbortController>();
  private pendingClassic?: ImportedClassic;
  private stopped = false;

  constructor(path: string, private changed: () => void, private request: typeof fetch, private backend?: LibraryRequest) {
    this.archive = new ResearchArchive(path);
    this.entries = this.archive.entries();
    const stored = this.archive.configuration();
    this.pendingClassic = stored.pendingClassic;
    this.local = { antigravity: { path: stored.path, selection: stored.antigravity }, omp: { path: stored.ompPath, selection: stored.omp } };
    this.connections = { antigravity: unchecked(stored.path), omp: unchecked(stored.ompPath) };
    for (const agent of ["omp", "antigravity"] as const) {
      const cached = stored.studyCatalogs[agent];
      if (cached) this.connections[agent] = cached;
    }
    this.profiles = stored.studyAgentProfiles;
    this.profileConnections = stored.studyProfileCatalogs;
    this.hidden = stored.studyHiddenModels;
    this.chatAgent = stored.studyChatAgent || undefined;
    this.schedule = stored.schedule;
    this.lastRuns = stored.studyLastRuns;
    this.attempts = stored.studyAutoAttempts;
    for (const kind of studyKinds) {
      const run = this.lastRuns[kind];
      if (run?.state === "running") this.record(kind, { ...run, state: "cancelled", endedAt: Date.now(), message: "退出前未完成，可手动重试。" });
    }
    for (const agent of ["antigravity", "omp"] as const) void this.refreshPath(agent);
    this.scheduleWake();
  }

  private async refreshPath(agent: ResearchACPAgent) {
    const custom = this.local[agent].path;
    const path = await agentPath(agent, custom);
    if (this.stopped || custom !== this.local[agent].path || this.connections[agent].state !== "unchecked") return;
    this.connections[agent] = { path: path || custom, custom: !!custom, state: path ? "unchecked" : "missing" };
    this.changed();
  }

  private record(kind: StudyKind, value: StudyRun) {
    this.lastRuns[kind] = value;
    this.archive.setting("studyLastRuns", this.lastRuns);
  }

  overview(): StudyOverview {
    const now = Date.now(), today = researchDay(now);
    return { today, entries: this.entries, schedule: this.schedule, connections: this.connections, lastRuns: this.lastRuns,
      chatAgent: this.chatAgent, profileConnections: this.profileConnections, active: this.job?.kind,
      nextRun: this.schedule.enabled && !this.job ? new Date(researchDeadline(now, this.schedule.time, !this.pending(today), this.schedule.startDate)).toISOString() : undefined };
  }

  note(kind: StudyKind, value: unknown) {
    const ref = value as Partial<StudyRef> | undefined;
    if (!validResearchDate(ref?.date) || typeof ref.id !== "string" || !ref.id || ref.id.length > 256) throw new Error("无效的研习笔记引用。");
    return this.archive.note(kind, { date: ref.date, id: ref.id });
  }
  media(ref: unknown) { return typeof ref === "string" ? this.archive.media(ref) : null; }
  importArchive(directory: string) {
    const result = this.archive.importDirectory(directory);
    this.entries = this.archive.entries();
    this.changed(); this.scheduleWake();
    return result;
  }
  saveSchedule(value: unknown) {
    if (!validSchedule(value)) throw new Error("请选择有效的北京时间和 Agent，再启用定时任务。");
    if (this.job && studyAgent(value, this.job.kind) !== studyAgent(this.schedule, this.job.kind)) throw new Error("请在生成结束后切换研习 Agent。");
    this.archive.setting("schedule", value);
    this.schedule = value;
    this.changed(); this.scheduleWake();
  }

  async selectAgent(agent: ResearchACPAgent, custom: string) {
    if (this.job || this.probe) throw new Error("请等待研习生成或连接检测结束。");
    if (custom && !await agentPath(agent, custom)) throw new Error(`请选择可执行的 ${researchAgents[agent]} CLI（${researchACPExecutables[agent]}）。`);
    if (this.stopped || this.job || this.probe) throw new Error("Agent 状态已改变，请重试。");
    this.archive.setting(keys[agent].path, custom);
    this.local[agent].path = custom;
    this.connections[agent] = this.disconnected(agent) ? { ...unchecked(custom), path: custom || this.connections[agent].path, state: "disconnected" } : unchecked(custom);
    for (const task of ["math", "classic", "chat"] as const) delete this.profileConnections[task]?.[agent];
    this.persistCatalogs();
    await this.refreshPath(agent);
    this.changed();
  }
  private disconnected(agent: unknown) {
    return isResearchACPAgent(agent) && this.connections[agent].state === "disconnected";
  }
  disconnectAgent(agent: ResearchACPAgent) {
    if (this.job || this.probe || this.answers.size) throw new Error("请等待当前研习任务结束后断开连接。");
    const { path, custom } = this.connections[agent];
    this.connections[agent] = { path, custom, state: "disconnected" };
    for (const task of ["math", "classic", "chat"] as const) delete this.profileConnections[task]?.[agent];
    this.persistCatalogs();
    this.changed();
    this.scheduleWake();
  }
  saveChatAgent(value: unknown) {
    if (value !== "" && !isResearchAgent(value)) throw new Error("无效的研习问答 Agent。");
    this.chatAgent = value || undefined;
    this.archive.setting("studyChatAgent", value);
    this.changed();
  }
  checkAgent(agent: ResearchACPAgent, signIn = false, task?: StudyAgentTask) { return this.probeAgent(agent, signIn, task); }
  async saveAgentOptions(agent: ResearchACPAgent, value: unknown, task?: StudyAgentTask) {
    const selection = value as Partial<ACPSelection> | undefined;
    if (typeof selection?.model !== "string" || typeof selection.thought !== "string") throw new Error("无效的 ACP 模型或思考强度。");
    await this.probeAgent(agent, false, task, { model: selection.model, thought: selection.thought });
  }
  private persistCatalogs() {
    const { antigravity, omp } = this.connections;
    this.archive.setting("studyCatalogs", {
      ...((antigravity.configuration || antigravity.state === "disconnected") && { antigravity }),
      ...((omp.configuration || omp.state === "disconnected") && { omp }),
    });
    const profiles: StudyAgentProfiles<ResearchConnection> = {};
    for (const task of ["math", "classic", "chat"] as const) {
      for (const agent of ["omp", "antigravity"] as const) {
        const connection = this.profileConnections[task]?.[agent];
        if (connection?.configuration) (profiles[task] ??= {})[agent] = connection;
      }
    }
    this.archive.setting("studyProfileCatalogs", profiles);
  }
  private selection(agent: ResearchACPAgent, task?: StudyAgentTask) {
    return (task && this.profiles[task]?.[agent]) || (task === "chat" ? { model: "", thought: "" } : this.local[agent].selection);
  }
  private async probeAgent(agent: ResearchACPAgent, signIn: boolean, task?: StudyAgentTask, selection?: ACPSelection) {
    if (this.probe || (this.job && task !== "chat")) throw new Error("请等待研习生成或连接检测结束。");
    const disconnected = this.disconnected(agent);
    if (disconnected && task) throw new Error("请先在 Agent 设置中重新连接。");
    const connections = task ? this.profileConnections[task] ??= {} : this.connections;
    const local = this.local[agent], probe = new AbortController();
    this.probe = probe;
    let path = "";
    try {
      path = await agentPath(agent, local.path);
      if (this.stopped) return;
      if (!selection) { connections[agent] = { path, custom: !!local.path, state: "checking" }; this.changed(); }
      const signal = AbortSignal.any([probe.signal, AbortSignal.timeout(signIn ? 180_000 : 15_000)]);
      const { configuration } = await withResearchACP(agent, path, signal, signIn, connection => connection.startSession(selection ?? this.selection(agent, task)));
      if (this.stopped) return;
      if (selection) {
        if (configuration.warning) throw new Error(configuration.warning);
        if (task) {
          (this.profiles[task] ??= {})[agent] = selection;
          this.archive.setting("studyAgentProfiles", this.profiles);
        } else {
          this.archive.setting(keys[agent].selection, selection);
          local.selection = selection;
          for (const kind of studyKinds) if (!this.profiles[kind]?.[agent]) delete this.profileConnections[kind]?.[agent];
        }
      }
      connections[agent] = { path, custom: !!local.path, state: "ready", configuration };
      this.persistCatalogs();
    } catch (error) {
      if (selection) throw error;
      if (!this.stopped) connections[agent] = { path, custom: !!local.path,
        state: disconnected ? "disconnected" : error instanceof ResearchAgentError && (error.kind === "login" || error.kind === "missing") ? error.kind : "error",
        message: error instanceof Error ? error.message : "无法连接 Agent。" };
      if (!this.stopped) this.persistCatalogs();
    } finally {
      this.probe = undefined;
      if (!this.stopped) { this.changed(); this.scheduleWake(); }
    }
  }

  private async requestText(agent: ResearchAgent, signal: AbortSignal, prompt: string, task: StudyAgentTask) {
    const answer = task === "chat";
    if (this.disconnected(agent)) throw new Error("请先在 Agent 设置中重新连接。");
    if (isResearchACPAgent(agent) && (!answer || !this.backend)) {
      const local = this.local[agent], path = await agentPath(agent, local.path);
      return withResearchACP(agent, path, signal, false, async connection => {
        const { id, configuration } = await connection.startSession(this.selection(agent, task));
        if (configuration.warning) throw new Error(configuration.warning);
        if (!this.stopped) (this.profileConnections[task] ??= {})[agent] = { path, custom: !!local.path, state: "ready", configuration };
        return { text: await connection.prompt(id, answer ? `${tutor}\n\n${prompt}` : prompt) };
      });
    }
    if (!this.backend) throw new Error("NeoRead 书库服务未连接。");
    const response = await this.backend(answer ? "/api/desktop-runtime/research-answer" : "/api/desktop-runtime/research-write", { method: "POST", body: JSON.stringify({ agent, prompt }), headers: { "Content-Type": "application/json" }, signal });
    const body: StudyAnswer & { error?: string } = await response.json();
    if (!response.ok || !body.text?.trim()) throw new Error(body.error || "Agent 未返回可读内容。");
    return body;
  }

  async ask(value: unknown) {
    const q = value as Partial<StudyQuestion> | undefined;
    if (!isStudyKind(q?.kind) || !isResearchAgent(q.agent) || typeof q.requestId !== "string" || !/^[\da-f-]{36}$/.test(q.requestId) ||
        !Array.isArray(q.messages) || !q.messages.length || q.messages.length % 2 !== 1 || q.messages.length > 2 * studyChatLimits.turns + 1 ||
        q.messages.some((m, i) => m?.role !== (i % 2 ? "assistant" : "user") || typeof m.text !== "string" || !m.text.trim() || m.text.length > (i % 2 ? studyChatLimits.answer : studyChatLimits.question)))
      throw new Error("无效的研习问题或对话历史。");
    if (this.answers.size) throw new Error("请先结束正在进行的问答。");
    const note = q.entry ? this.note(q.kind, q.entry) : null;
    if (q.entry && !note) throw new Error("当前笔记不存在，请重新选择日期。");
    const prompt = JSON.stringify({ subject: studyLabels[q.kind], note: note && {
      title: note.title, en: note.en, summary: note.summary, sections: note.sections, source: note.url,
    }, conversation: q.messages.map(({ role, text }) => ({ role, text })) });
    const controller = new AbortController();
    this.answers.set(q.requestId, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]);
    try {
      const answer = await this.requestText(q.agent, signal, prompt, "chat");
      signal.throwIfAborted();
      if (!answer.text.trim()) throw new Error("Agent 未返回回答。");
      return answer;
    } catch (error) {
      if (controller.signal.aborted) throw new Error("已停止回答。");
      if (signal.aborted) throw new Error("等待回答超时，请重试。");
      throw error;
    } finally { this.answers.delete(q.requestId); }
  }
  cancelAnswer(requestId: unknown) { if (typeof requestId === "string") this.answers.get(requestId)?.abort(); }

  prompt(kind: StudyKind) { return this.archive.prompt(kind) ?? workflow[kind]; }
  savePrompt(kind: StudyKind, value: unknown) {
    if (value !== null && (typeof value !== "string" || !value.trim() || value.length > 32000))
      throw new Error("提示词不能为空，且不能超过 32000 个字符。");
    this.archive.setPrompt(kind, value === null || value.trim() === workflow[kind] ? null : value.trim());
    return this.prompt(kind);
  }

  hiddenModels() { return this.hidden; }
  setHiddenModel(agent: unknown, model: unknown, hide: unknown) {
    if (!isResearchAgent(agent) || typeof model !== "string" || !model.trim() || model.length > 512 || typeof hide !== "boolean")
      throw new Error("无效的模型筛选项。");
    const models = new Set(this.hidden[agent]);
    if (hide) models.add(model); else models.delete(model);
    this.hidden = { ...this.hidden, [agent]: [...models] };
    this.archive.setting("studyHiddenModels", this.hidden);
    return this.hidden;
  }

  private pending(date: string) {
    return studyKinds.find(kind => !this.disconnected(studyAgent(this.schedule, kind)) && this.attempts[kind] !== date && !this.archive.has(kind, date));
  }
  scheduleWake = () => {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const now = Date.now(), today = researchDay(now), midnight = Date.parse(`${today}T00:00:00+08:00`) + 86_400_000;
    const due = this.schedule.enabled && !this.job && !this.probe ? researchDeadline(now, this.schedule.time, !this.pending(today), this.schedule.startDate) : midnight;
    this.timer = setTimeout(() => {
      const now = Date.now(), date = researchDay(now);
      if (this.schedule.enabled && !this.job && !this.probe && researchDeadline(now, this.schedule.time, false, this.schedule.startDate) === now) {
        const kind = this.pending(date);
        if (kind) { this.start(kind, date, true); return; }
      }
      this.changed(); this.scheduleWake();
    }, Math.max(0, Math.min(due, midnight) - now));
  };

  generate(kind: StudyKind, ref?: unknown) {
    if (this.job || this.probe) throw new Error("请等待研习生成或连接检测结束。");
    if (!studyAgent(this.schedule, kind)) throw new Error("请先在「设置 → Agent → 任务模型」选择研习生成 Agent。");
    if (this.disconnected(studyAgent(this.schedule, kind))) throw new Error("请先在 Agent 设置中重新连接。");
    if (ref !== undefined) {
      const previous = this.note(kind, ref);
      if (!previous) throw new Error("找不到要重新生成的笔记。");
      this.start(kind, (ref as StudyRef).date, false, previous);
      return;
    }
    const now = Date.now(), date = researchDay(now);
    if (this.archive.has(kind, date)) throw new Error("今天已生成，不会覆盖原笔记。");
    this.start(kind, date, this.schedule.enabled && researchDeadline(now, this.schedule.time, false, this.schedule.startDate) === now);
  }
  private start(kind: StudyKind, date: string, markAttempt: boolean, previous?: ResearchItem) {
    const agent = studyAgent(this.schedule, kind);
    if (!agent) return;
    const controller = new AbortController();
    this.job = { kind, controller };
    if (markAttempt) { this.attempts[kind] = date; this.archive.setting("studyAutoAttempts", this.attempts); }
    this.record(kind, { date, state: "running", phase: "connecting", startedAt: Date.now() });
    this.changed(); this.scheduleWake();
    void this.perform(kind, date, agent, controller, previous);
  }
  private async perform(kind: StudyKind, date: string, agent: ResearchAgent, controller: AbortController, previous?: ResearchItem) {
    const state = this.lastRuns[kind]!;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25 * 60_000)]);
    const update = (phase: StudyRun["phase"]) => {
      this.record(kind, { ...state, phase }); this.changed();
    };
    try {
      const { note, images } = await generateStudyNote({ kind, date, instructions: this.prompt(kind), library: this.backend, pending: this.pendingClassic,
        imported: paper => { this.archive.setting("pendingClassic", paper); this.pendingClassic = paper; },
        previous, recent: previous ? [] : this.archive.references(kind), signal, request: this.request,
        update, write: async prompt => (await this.requestText(agent, signal, prompt, kind)).text });
      signal.throwIfAborted();
      update("archiving");
      this.archive.publish(date, note, images, !!previous);
      this.entries = this.archive.entries();
      this.record(kind, { ...state, phase: "archiving", state: "complete", endedAt: Date.now(), message: `已保存：${note.title}` });
    } catch (error) {
      if (this.stopped) return;
      const cancelled = controller.signal.aborted;
      this.record(kind, { ...this.lastRuns[kind]!, endedAt: Date.now(), state: cancelled ? "cancelled" : "failed",
        message: cancelled ? "已取消，未发布笔记。" : signal.aborted ? "生成超时，未发布笔记。" : (error as Error).message });
    } finally {
      this.job = undefined;
      if (!this.stopped) { this.changed(); this.scheduleWake(); }
    }
  }

  cancel(kind: StudyKind) { if (this.job?.kind === kind) this.job.controller.abort(); }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.probe?.abort(); this.job?.controller.abort();
    for (const answer of this.answers.values()) answer.abort();
    this.archive.close();
  }
}
