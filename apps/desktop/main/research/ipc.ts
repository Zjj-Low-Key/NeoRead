import { app, dialog, ipcMain, net, powerMonitor, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { resolve, join } from "node:path";
import { isResearchACPAgent, isStudyKind, researchACPExecutables } from "../../../../packages/neoread-core/src/research-daily";
import { ResearchService, studyKind } from "./service";
import { ScholarBrowser } from "./scholar";


function acpAgent(value: unknown) {
  if (!isResearchACPAgent(value)) throw new Error("无效的 ACP Agent。");
  return value;
}

function agentTask(value: unknown) {
  if (value === undefined || value === "chat" || isStudyKind(value)) return value;
  throw new Error("无效的研习配置项。");
}

export function registerResearchDesktop(
  owner: (event?: IpcMainInvokeEvent) => BrowserWindow | undefined,
  backend?: ConstructorParameters<typeof ResearchService>[3],
) {
  const service = new ResearchService(join(app.getPath("userData"), "research-daily.sqlite"), () => {
    const window = owner();
    if (window && !window.isDestroyed()) window.webContents.send("neoread:study-change");
  }, (url, init) => net.fetch(url instanceof URL ? url.toString() : url, init), backend);
  const scholar = new ScholarBrowser();
  const handle = (name: string, callback: (window: BrowserWindow, arg?: unknown, other?: unknown, task?: unknown) => unknown) => {
    ipcMain.handle(`neoread:${name}`, (event, arg, other, task) => {
      const window = owner(event);
      if (!window || window.isDestroyed()) throw new Error("NeoRead 窗口已关闭。");
      return callback(window, arg, other, task);
    });
  };
  handle("study-overview", () => service.overview());
  handle("study-note", (_window, kind, ref) => service.note(studyKind(kind), ref));
  handle("study-media", (_window, ref) => service.media(ref));
  handle("study-import", async window => {
    const result = await dialog.showOpenDialog(window, {
      title: "选择旧 research-daily 文件夹以导入数学与经典",
      defaultPath: app.isPackaged ? undefined : resolve(__dirname, "../../../../../research-daily"),
      properties: ["openDirectory"],
    });
    return result.canceled ? null : service.importArchive(result.filePaths[0]);
  });
  handle("study-prompt", (_window, kind) => service.prompt(studyKind(kind)));
  handle("study-save-prompt", (_window, kind, value) => service.savePrompt(studyKind(kind), value));
  handle("study-schedule", (_window, value) => service.saveSchedule(value));
  handle("study-generate", async (window, value, ref) => {
    const kind = studyKind(value);
    if (ref !== undefined) {
      const previous = service.note(kind, ref);
      if (!previous) throw new Error("找不到要重新生成的笔记。");
      const { response } = await dialog.showMessageBox(window, {
        type: "question", message: `重新生成《${previous.title}》？`,
        detail: "沿用原选题和资料，使用当前设置的 Agent 和已保存的提示词。新笔记通过校验才会替换原文；停止或失败不会改动原文。",
        buttons: ["取消", "重新生成"], defaultId: 0, cancelId: 0,
      });
      if (response !== 1) return;
    }
    service.generate(kind, ref);
  });
  handle("study-cancel", (_window, kind) => service.cancel(studyKind(kind)));
  handle("daily-agent-select", async (window, value) => {
    const agent = acpAgent(value);
    const result = await dialog.showOpenDialog(window, { title: `选择本机 CLI（${researchACPExecutables[agent]}）`, properties: ["openFile"] });
    if (!result.canceled) await service.selectAgent(agent, result.filePaths[0]);
  });
  handle("daily-agent-reset", (_window, agent) => service.selectAgent(acpAgent(agent), ""));
  handle("daily-agent-disconnect", (_window, agent) => service.disconnectAgent(acpAgent(agent)));
  handle("daily-agent-check", (_window, agent, signIn, task) => service.checkAgent(acpAgent(agent), signIn === true, agentTask(task)));
  handle("daily-agent-options", (_window, agent, value, task) => service.saveAgentOptions(acpAgent(agent), value, agentTask(task)));
  handle("study-chat-agent", (_window, value) => service.saveChatAgent(value));
  handle("study-ask", (_window, question) => service.ask(question));
  handle("study-cancel-answer", (_window, id) => service.cancelAnswer(id));
  handle("study-hidden-models", () => service.hiddenModels());
  handle("study-set-hidden-model", (_window, agent, model, hidden) => service.setHiddenModel(agent, model, hidden));
  handle("scholar-show", (window, bounds) => scholar.show(window, bounds));
  handle("scholar-hide", () => scholar.hide());
  handle("scholar-navigate", (_window, action) => scholar.navigate(action as Parameters<ScholarBrowser["navigate"]>[0]));
  handle("scholar-capture", () => scholar.capture());
  powerMonitor.on("resume", service.scheduleWake);
  return () => {
    powerMonitor.off("resume", service.scheduleWake);
    service.stop();
    scholar.stop();
  };
}
