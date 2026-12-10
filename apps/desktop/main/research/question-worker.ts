import { agentPath, ResearchAgentError, withResearchACP } from "./acp";
import { DatabaseSync } from "node:sqlite";
import { isResearchACPAgent, type ResearchConnection } from "../../../../packages/neoread-core/src/research-daily";

async function main() {
  const [agent, database] = process.argv.slice(2);
  if (!isResearchACPAgent(agent) || !database) throw new Error("无效的 ACP 问答配置。");
  const db = new DatabaseSync(database, { readOnly: true });
  const rows = db.prepare("SELECT key, value FROM settings WHERE key IN ('studyCatalogs','studyProfileCatalogs','path','ompPath')").all();
  db.close();
  const settings = Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value as string)]));
  const base = settings.studyCatalogs?.[agent] as ResearchConnection | undefined;
  const scoped = settings.studyProfileCatalogs?.chat?.[agent] as ResearchConnection | undefined;
  const configuration = scoped?.configuration ?? base?.configuration
    ?? (settings.studyProfileCatalogs?.math?.[agent] as ResearchConnection | undefined)?.configuration
    ?? (settings.studyProfileCatalogs?.classic?.[agent] as ResearchConnection | undefined)?.configuration;
  const emit = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");
  let body = "";
  for await (const part of process.stdin.setEncoding("utf8")) body += part;
  const input: { prompt?: string; model?: string; thought?: string } = JSON.parse(body);
  if (base?.state === "disconnected") {
    if (input.prompt) throw new Error("此 Agent 已断开，请在 NeoRead 的 Agent 设置中重新连接。");
    emit({ models: [] });
    return;
  }
  if (!input.prompt) {
    const models = base?.configuration?.model ?? configuration?.model;
    const current = configuration?.model?.current;
    emit({ models: (models?.choices ?? []).map(({ value, name }) => ({
      id: value, name, description: "", isDefault: value === current,
      thoughtChoices: value === current ? configuration?.thought?.choices ?? [] : undefined,
      thoughtDefault: value === current ? configuration?.thought?.current : undefined,
    })) });
    return;
  }
  const path = await agentPath(agent, (agent === "omp" ? settings.ompPath : settings.path) ?? "");
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  await withResearchACP(agent, path, controller.signal, false, async connection => {
    const { id, configuration } = await connection.startSession({ model: input.model ?? "", thought: input.thought ?? "" });
    if (configuration.warning) throw new Error(configuration.warning);
    await connection.prompt(id, input.prompt!, text => emit({ text }));
    emit({ done: true });
  });
}

void main().catch(error => {
  process.stdout.write(JSON.stringify({
    error: error instanceof Error ? error.message : "ACP 问答失败。",
    loginRequired: error instanceof ResearchAgentError && error.kind === "login",
  }) + "\n");
  process.exitCode = 1;
});
