/// <reference lib="es2024.promise" />

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { researchACPExecutables, researchAgents, type ACPChoice, type ACPConfiguration, type ACPSelection, type ResearchACPAgent } from "../../../../packages/neoread-core/src/research-daily";

export class ResearchAgentError extends Error {
  constructor(readonly kind: "missing" | "login" | "quota" | "error", message: string) {
    super(message);
  }
}

const verificationRequired = (text: string) => /^(?:⚠(?:️)?\s*)?Verification Required$/i.test(text.trim());

type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: unknown;
  error?: { code?: number; message?: string };
  result?: unknown;
};

const flags = {
  antigravity: ["acp", "--sandbox"],
  omp: ["--mode", "acp", "--no-tools", "--no-context-files", "--no-rules", "--no-skills", "--no-session"],
};
const pathDirs = () => [...new Set([
  join(homedir(), ".local", "bin"),
  join(homedir(), ".bun", "bin"),
  ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ...(process.env.PATH || "").split(delimiter).filter(isAbsolute),
])];

export async function agentPath(agent: ResearchACPAgent, custom: string): Promise<string> {
  const executable = researchACPExecutables[agent] + (process.platform === "win32" ? ".exe" : "");
  const candidates = custom ? [custom] : pathDirs().map(dir => join(dir, executable));
  for (const path of candidates) {
    if (!isAbsolute(path) || basename(path).toLowerCase() !== executable) continue;
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* Continue with the next installation path. */ }
  }
  return "";
}

function rpcError(label: string, error: NonNullable<RpcMessage["error"]>) {
  const message = error.message || "";
  if (error.code === -32000 && /auth|login|sign.?in/i.test(message) || /auth(?:entication)? required|no api key/i.test(message))
    return new ResearchAgentError("login", `请先登录本机 ${label}。`);
  if (/quota|rate.?limit|resource.exhausted|too many requests/i.test(message))
    return new ResearchAgentError("quota", `${label} 额度不足或已限流，请稍后手动重试。`);
  return new ResearchAgentError("error", `${label} ACP 请求失败。请在「设置 → Agent」重新检测连接。`);
}

type Choice = ACPChoice["choices"][number];
type SelectOption = {
  id: string; category?: string; type: string; currentValue: string | boolean;
  options?: (Choice | { options: Choice[] })[];
};
type SessionOptions = {
  configOptions?: SelectOption[];
  models?: { availableModels: { modelId: string; name: string }[]; currentModelId: string };
};

function readOptions({ configOptions, models }: SessionOptions) {
  const selectors: Pick<ACPConfiguration, "model" | "thought"> = {};
  const configIds: Partial<Record<keyof ACPSelection, string>> = {};
  for (const option of configOptions ?? []) {
    const kind = option.category ?? option.id;
    const key = kind === "model" ? "model" : kind === "thought_level" ? "thought" : undefined;
    if (!key || selectors[key] || option.type !== "select" || typeof option.currentValue !== "string" || !option.options?.length) continue;
    selectors[key] = { current: option.currentValue, choices: option.options.flatMap(choice => "options" in choice ? choice.options : [choice]) };
    configIds[key] = option.id;
  }
  // Older ACP agents advertise combined model/effort ids via the legacy models field.
  if (!selectors.model && models?.availableModels.length)
    selectors.model = { current: models.currentModelId, choices: models.availableModels.map(({ modelId, name }) => ({ value: modelId, name })) };
  return { selectors, configIds };
}

const optionName = { model: "模型", thought: "思考强度" };
function unavailableOption(label: string, key: keyof ACPSelection) {
  return `已选的 ${label} ${optionName[key]}不可用，请在「设置 → Agent → 任务模型」重新选择。`;
}

class ACP {
  readonly child;
  private id = 0;
  private dead?: Error;
  private pending = new Map<number | string, { resolve(value: unknown): void; reject(error: unknown): void }>();
  private receive?: (params: unknown) => void;
  private buffer = "";
  private label: string;

  constructor(agent: ResearchACPAgent, path: string, private cwd: string, private signal: AbortSignal) {
    this.label = researchAgents[agent];
    const env: NodeJS.ProcessEnv = { PATH: pathDirs().join(delimiter), HOME: homedir() };
    for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "USERPROFILE", "SystemRoot", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    this.child = spawn(path, flags[agent], { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.child.stdout.setEncoding("utf8").on("data", (text: string) => this.consume(text));
    this.child.stdin.on("error", () => this.fail(new Error(`无法向 ${this.label} ACP 写入请求。`)));
    this.child.on("error", () => this.fail(new Error(`无法启动 ${this.label}，请检查所选路径。`)));
    this.child.on("exit", () => this.fail(new Error(`${this.label} ACP 提前退出，请确认本机 CLI 支持 ACP。`)));
    signal.addEventListener("abort", this.abort, { once: true });
    if (signal.aborted) this.abort();
  }

  private fail(error: Error) {
    if (this.dead) return;
    this.dead = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  private abort = () => {
    this.fail(new Error(`${this.label} 请求已取消或超时。`));
    this.child.kill();
  };

  private send(message: object) {
    if (!this.dead) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private consume(text: string) {
    if (this.dead) return;
    this.buffer += text;
    let end: number;
    while ((end = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      let message: RpcMessage;
      try { message = JSON.parse(line); }
      catch { this.fail(new Error(`${this.label} 返回了无效的 ACP 协议消息。`)); this.child.kill(); return; }
      if (!message || typeof message !== "object") continue;
      if (message.method) {
        if (message.id !== undefined) {
          if (message.method === "session/request_permission")
            this.send({ id: message.id, result: { outcome: { outcome: "cancelled" } } });
          else this.send({ id: message.id, error: { code: -32601, message: "Client method unavailable" } });
        } else if (message.method === "session/update") this.receive?.(message.params);
        continue;
      }
      if (message.id === undefined) continue;
      const request = this.pending.get(message.id);
      if (!request) continue;
      this.pending.delete(message.id);
      if (message.error) request.reject(rpcError(this.label, message.error));
      else request.resolve(message.result);
    }
    if (this.buffer.length > 2_000_000) {
      this.fail(new Error(`${this.label} ACP 消息超出大小限制。`));
      this.child.kill();
    }
  }

  private request<T>(method: string, params: object): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.id;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve, reject });
    this.send({ id, method, params });
    return promise as Promise<T>;
  }

  async initialize(signIn: boolean) {
    const info = await this.request<{
      protocolVersion: number;
      authMethods?: { id: string; type?: string }[];
    }>("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "neoread", version: "1" } });
    if (info?.protocolVersion !== 1) throw new Error(`${this.label} 不支持 ACP 协议版本 1。`);
    if (signIn) {
      const method = info.authMethods?.find(m => m.id === "oauth-personal" && (m.type === undefined || m.type === "agent"));
      if (!method) throw new ResearchAgentError("login", "请在终端运行 agy 登录，完成后返回 NeoRead 重新检测。");
      await this.request("authenticate", { methodId: method.id });
    }
  }

  async startSession(selection: ACPSelection = { model: "", thought: "" }) {
    const result = await this.request<SessionOptions & { sessionId: string }>("session/new", { cwd: this.cwd, mcpServers: [] });
    if (!result?.sessionId) throw new Error(`${this.label} 未返回可用的 ACP 会话。`);
    const sessionId = result.sessionId;
    let { selectors, configIds } = readOptions(result);
    let warning: string | undefined;
    // Model changes can replace or remove the thought-level selector.
    for (const key of ["model", "thought"] as const) {
      const value = selection[key];
      if (!value) continue;
      const option = selectors[key];
      if (!option?.choices.some(choice => choice.value === value)) {
        warning = unavailableOption(this.label, key);
        break;
      }
      if (option.current === value) continue;
      const configId = configIds[key];
      if (configId) {
        const updated = await this.request<Pick<SessionOptions, "configOptions">>("session/set_config_option", { sessionId, configId, value });
        const legacyModel = configIds.model ? undefined : selectors.model;
        ({ selectors, configIds } = readOptions(updated ?? {}));
        if (!selectors.model && legacyModel) selectors.model = legacyModel;
        if (selectors[key]?.current !== value) {
          warning = unavailableOption(this.label, key);
          break;
        }
      } else {
        await this.request("session/set_model", { sessionId, modelId: value });
        selectors[key] = { ...option, current: value };
      }
    }
    if (!warning && selection.model && selectors.model?.current !== selection.model) warning = unavailableOption(this.label, "model");
    const configuration: ACPConfiguration = { ...selectors, selection, warning };
    return { id: sessionId, configuration };
  }

  async prompt(sessionId: string, text: string, onText?: (text: string) => void) {
    const chunks: string[] = [];
    let size = 0;
    this.receive = params => {
      const event = params as { sessionId?: string; update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } };
      const content = event?.update?.content;
      if (event?.sessionId !== sessionId || event.update?.sessionUpdate !== "agent_message_chunk" || content?.type !== "text" || typeof content.text !== "string") return;
      size += content.text.length;
      if (size <= 1_000_000) {
        chunks.push(content.text);
        if (!verificationRequired(content.text)) onText?.(content.text);
      }
      else { this.fail(new Error(`${this.label} 的日报输出超出大小限制。`)); this.child.kill(); }
    };
    try {
      const result = await this.request<{ stopReason: string }>("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      if (result?.stopReason === "max_tokens") throw new Error(`${this.label} 输出被模型长度限制截断，未发布此期。`);
      if (result?.stopReason !== "end_turn" || !chunks.length) throw new Error(`${this.label} 未完成此次导读，未发布此期。`);
      const answer = chunks.join("");
      if (verificationRequired(answer))
        throw new ResearchAgentError("login", `请先在本机完成 ${this.label} 的账号验证，再返回 NeoRead 重试。`);
      return answer;
    } finally { this.receive = undefined; }
  }

  close() {
    this.signal.removeEventListener("abort", this.abort);
    this.abort();
  }
}

export async function withResearchACP<T>(
  agent: ResearchACPAgent,
  path: string,
  signal: AbortSignal,
  signIn: boolean,
  work: (connection: Pick<ACP, "startSession" | "prompt">) => Promise<T>,
): Promise<T> {
  if (!path) throw new ResearchAgentError("missing", `未找到 ${researchACPExecutables[agent]}，请在「设置 → Agent」检查 ${researchAgents[agent]} 连接。`);
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "neoread-daily-"));
  const connection = new ACP(agent, path, cwd, signal);
  try {
    await connection.initialize(agent === "antigravity" && signIn);
    return await work(connection);
  } finally {
    connection.close();
    await rm(cwd, { recursive: true, force: true });
  }
}
