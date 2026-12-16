export const studyLabels = { math: "数学知识", classic: "经典论文" } as const;
export type StudyKind = keyof typeof studyLabels;
export const studyKinds = ["math", "classic"] as const;
export function isStudyKind(value: unknown): value is StudyKind {
  return value === "math" || value === "classic";
}

export interface ResearchMedia {
  type: "figure" | "table";
  section: string;
  label: string;
  caption: string;
  source: string;
  src?: string;
  pdfUrl?: string;
  pdfPage?: number;
  headers?: string[];
  rows?: (string | { text: string; rowSpan?: number; colSpan?: number; header?: boolean; bold?: boolean })[][];
  methodRows?: number[];
  afterParagraph?: number;
}

export interface StudyRef { date: string; id: string }
export interface StudyEntry extends StudyRef {
  title: string;
  en?: string;
  summary: string;
  authors?: string;
  tags: string[];
  coverSource?: string;
  diagram?: import("./study-diagram").StudyDiagram;
}
export interface StudySection { title: string; content: string }

/** Read canonical chapters, historical [heading, Markdown] pairs, or a heading-keyed archive.
 * Never split, trim or unescape Markdown: JSON decoding has already restored its backslashes. */
export function parseStudySections(note: { sections?: unknown; mathSections?: unknown }): StudySection[] {
  const raw = note.sections ?? note.mathSections;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object"
    ? Object.entries(raw).map(([title, value]) => typeof value === "string" ? { title, content: value } : { title, ...value })
    : [];
  if (!list.length) throw new Error("笔记缺少正文。");
  return list.map(part => {
    const { title, content } = Array.isArray(part) ? { title: part[0], content: part[1] } : part ?? {};
    if (typeof title !== "string" || !title.trim() || typeof content !== "string" || !content.trim())
      throw new Error("章节需要非空的 title 与 Markdown content。");
    return { title, content };
  });
}

interface ResearchMetadata extends Omit<StudyEntry, "date"> {
  documentId?: string;
  source: string;
  published: string;
  url: string;
  doi?: string;
  institution?: string;
  code?: string;
  project?: string;
  cover?: { src: string; alt?: string; label?: string } | null;
  media?: ResearchMedia[];
  stages?: { title: string; start: number }[];
}
export type ResearchItem = ResearchMetadata & (
  | { kind: "math"; sections: StudySection[] }
  | { kind: "classic"; sections: [string, string][] }
);

export function articleSections(note: ResearchItem): StudySection[] {
  return note.kind === "math" ? note.sections : note.sections.map(([title, content]) => ({title, content}));
}

export const researchAgents = {
  antigravity: "Antigravity",
  omp: "OMP",
  codex: "Codex",
  claude: "Claude",
  kimi: "Kimi",
  api: "API Key",
} as const;
export type ResearchAgent = keyof typeof researchAgents;
export const researchACPExecutables = { antigravity: "agy", omp: "omp" } as const;
export type ResearchACPAgent = keyof typeof researchACPExecutables;
export type ResearchModelAgent = Exclude<ResearchAgent, ResearchACPAgent>;
export function isResearchACPAgent(value: unknown): value is ResearchACPAgent {
  return value === "antigravity" || value === "omp";
}
export function isResearchAgent(value: unknown): value is ResearchAgent {
  return typeof value === "string" && Object.hasOwn(researchAgents, value);
}

export interface ResearchSchedule {
  enabled: boolean;
  time: string;
  startDate?: string;
  agent: ResearchAgent | "";
  agents?: Partial<Record<StudyKind, ResearchAgent>>;
}
export function studyAgent(schedule: ResearchSchedule, kind: StudyKind) {
  return schedule.agents?.[kind] ?? schedule.agent;
}

export interface ACPSelection { model: string; thought: string }
export interface ACPChoice { current: string; choices: { value: string; name: string }[] }
export interface ACPConfiguration {
  selection: ACPSelection;
  model?: ACPChoice;
  thought?: ACPChoice;
  warning?: string;
}
export interface ResearchConnection {
  path: string;
  custom: boolean;
  state: "unchecked" | "disconnected" | "checking" | "ready" | "missing" | "login" | "error";
  message?: string;
  configuration?: ACPConfiguration;
}

export type StudyAgentTask = StudyKind | "chat";
export type StudyAgentProfiles<T> = Partial<Record<StudyAgentTask, Partial<Record<ResearchACPAgent, T>>>>;

export type StudyPhase = "connecting" | "searching" | "importing" | "parsing" | "writing" | "checking" | "archiving";
export interface StudyRun {
  date: string;
  state: "running" | "complete" | "failed" | "cancelled";
  phase: StudyPhase;
  startedAt: number;
  endedAt?: number;
  message?: string;
}
export interface StudyOverview {
  today: string;
  entries: Record<StudyKind, StudyEntry[]>;
  schedule: ResearchSchedule;
  connections: Record<ResearchACPAgent, ResearchConnection>;
  profileConnections?: StudyAgentProfiles<ResearchConnection>;
  chatAgent?: ResearchAgent;
  active?: StudyKind;
  lastRuns: Partial<Record<StudyKind, StudyRun>>;
  nextRun?: string;
}
export type StudyAnswer = Pick<import("./index").Message, "tools" | "webSources"> & { text: string };
export interface StudyMessage { role: "user" | "assistant"; text: string }
export interface StudyQuestion {
  requestId: string;
  kind: StudyKind;
  entry?: StudyRef;
  agent: ResearchAgent;
  messages: StudyMessage[];
}
export const studyChatLimits = { turns: 4, question: 4000, answer: 16000 } as const;

export interface StudyDesktop {
  overview(): Promise<StudyOverview>;
  note(kind: StudyKind, entry: StudyRef): Promise<ResearchItem | null>;
  media(ref: string): Promise<string | null>;
  importArchive(): Promise<Record<StudyKind, number> | null>;
  promptTemplate(kind: StudyKind): Promise<string>;
  savePrompt(kind: StudyKind, value: string | null): Promise<string>;
  saveSchedule(schedule: ResearchSchedule): Promise<void>;
  generate(kind: StudyKind, ref?: StudyRef): Promise<void>;
  cancel(kind: StudyKind): Promise<void>;
  selectAgent(agent: ResearchACPAgent): Promise<void>;
  resetAgent(agent: ResearchACPAgent): Promise<void>;
  disconnectAgent(agent: ResearchACPAgent): Promise<void>;
  checkAgent(agent: ResearchACPAgent, signIn?: boolean, task?: StudyAgentTask): Promise<void>;
  saveAgentOptions(agent: ResearchACPAgent, selection: ACPSelection, task?: StudyAgentTask): Promise<void>;
  saveChatAgent(agent: ResearchAgent | ""): Promise<void>;
  ask(request: StudyQuestion): Promise<StudyAnswer>;
  cancelAnswer(requestId: string): Promise<void>;
  hiddenModels(): Promise<Record<string, string[]>>;
  setHiddenModel(agent: ResearchAgent, model: string, hidden: boolean): Promise<Record<string, string[]>>;
  onChange(listener: () => void): () => void;
}

export interface ScholarViewState {
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  error?: string;
}
export type ScholarAction = "home" | "back" | "forward" | "reload";
export type ScholarCapture =
  | { kind: "link"; url: string }
  | { kind: "pdf"; name: string; bytes: Uint8Array<ArrayBuffer> };
export interface ScholarDesktop {
  show(bounds: { x: number; y: number; width: number; height: number }): Promise<ScholarViewState>;
  hide(): Promise<void>;
  navigate(action: ScholarAction): Promise<void>;
  capture(): Promise<ScholarCapture>;
  onChange(listener: (state: ScholarViewState) => void): () => void;
}
