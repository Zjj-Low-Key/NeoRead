import { app, autoUpdater, dialog, type BrowserWindow } from "electron";
import { constants } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { UpdateProgress } from "../../../packages/neoread-core/src/update-progress";
import { stageUpdate } from "./mac-squirrel";
import { WorkspaceUpdateError, workspaceUpdate, type WorkspaceManifest } from "./workspace-update-channel";
import { saveWorkspaceArchive } from "./workspace-update-download";
import { checkWorkspaceRelease } from "./workspace-update-github";
import { verifyWorkspaceArchive, verifyWorkspaceBundle } from "./workspace-update-mac";
import { requestWorkspaceUpdate } from "./workspace-update-network";

// Squirrel owns staged updates for this application process, not for a window.
let pending: WorkspaceManifest | undefined;
let active: { signal: AbortSignal; done: Promise<void> } | undefined;
let installError: (() => void) | undefined;
let stageInProgress = false;
let watchingInstall = false;

export interface WorkspaceUpdateService {
  check(): Promise<void>;
  stop(): void;
}

export function startWorkspaceUpdateService(
  window: BrowserWindow,
  record: (code: WorkspaceUpdateError["code"]) => void,
): WorkspaceUpdateService {
  const controller = new AbortController();
  const { signal } = controller;
  const alive = () => !signal.aborted && !window.isDestroyed();
  const current = `当前个人桌面版：${app.getVersion()}（构建 ${workspaceUpdate.build}）`;

  function report(progress: UpdateProgress | null) {
    if (!alive()) return;
    window.setProgressBar(!progress ? -1 : progress.total
      ? progress.received / progress.total : 2);
    window.webContents.send("neoread:update-progress", progress);
  }

  async function showError(error: WorkspaceUpdateError) {
    if (!alive()) return;
    record(error.code);
    await dialog.showMessageBox(window, {
      type: error.code === "no_auth" || error.code === "not_found" ? "info" : "error",
      message: error.code === "no_auth" ? "未登录 GitHub" :
        error.code === "not_found" ? "未找到个人桌面更新" : "无法完成个人桌面更新",
      detail: error.message,
    });
  }

  const installedFailed = () => {
    void showError(new WorkspaceUpdateError("install")).catch(() => {});
  };
  async function offerRestart(manifest: WorkspaceManifest) {
    const choice = await dialog.showMessageBox(window, {
      type: "info",
      message: `个人桌面版 ${manifest.version}（构建 ${manifest.build}）已准备就绪`,
      detail: `${manifest.notes}\n\n重启前会保存阅读数据。选择“稍后”会在退出 NeoRead 时完成安装。`,
      buttons: ["立即重启", "稍后"],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice.response !== 0 || !alive()) return;
    try {
      autoUpdater.quitAndInstall(); // Uses the existing before-quit-for-update flush path.
    } catch {
      throw new WorkspaceUpdateError("install");
    }
  }

  async function runCheck() {
    installError = installedFailed;
    if (!app.isPackaged || process.platform !== "darwin" ||
        (process.arch !== "arm64" && process.arch !== "x64")) {
      await dialog.showMessageBox(window, {
        message: "当前模式不能检查个人桌面更新",
        detail: "请在已安装的个人版 NeoRead for macOS 中检查。",
      });
      return;
    }
    const arch = process.arch;
    let scratch: string | undefined;
    try {
      const result = await checkWorkspaceRelease({
        arch, currentBuild: workspaceUpdate.build, signal,
        request: requestWorkspaceUpdate,
      });
      if (!alive()) return;
      if (result.status === "latest") {
        await dialog.showMessageBox(window, { message: "当前已是最新个人桌面版", detail: current });
        return;
      }
      const { manifest } = result;
      if (pending?.build === manifest.build) {
        if (pending.archive.sha256 !== manifest.archive.sha256 ||
            pending.archive.size !== manifest.archive.size || pending.tag !== manifest.tag ||
            pending.version !== manifest.version) throw new WorkspaceUpdateError("conflicting_build");
        await offerRestart(manifest);
        return;
      }
      if (pending && pending.build > manifest.build) throw new WorkspaceUpdateError("rollback");
      const choice = await dialog.showMessageBox(window, {
        type: "info",
        message: `个人桌面版 ${manifest.version}（构建 ${manifest.build}）可用`,
        detail: `${current}\n\n${manifest.notes}`,
        buttons: ["下载并准备安装", "取消"],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response !== 0 || !alive()) return;

      const bundle = join(app.getPath("exe"), "..", "..", "..");
      try {
        await access(dirname(bundle), constants.W_OK);
        await verifyWorkspaceBundle(bundle, { arch, build: workspaceUpdate.build, version: app.getVersion() }, signal);
      } catch {
        throw new WorkspaceUpdateError("installed_bundle");
      }
      signal.throwIfAborted();
      scratch = await mkdtemp(join(tmpdir(), "neoread-workspace-update-"));
      const archive = join(scratch, manifest.archive.name);
      const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]);
      const label = `${manifest.version}（构建 ${manifest.build}）`;
      const total = manifest.archive.size;
      let lastStep = -1;
      await saveWorkspaceArchive(await result.download(downloadSignal), manifest.archive, archive, (received) => {
        const step = Math.floor((received / total) * 100);
        if (step === lastStep) return;
        lastStep = step;
        report({ version: label, phase: "download", received, total });
      });
      if (!alive()) return;
      report({ version: label, phase: "prepare", received: 0 });
      try {
        await verifyWorkspaceArchive(archive, manifest, scratch, signal);
      } catch {
        throw new WorkspaceUpdateError("bundle");
      }
      if (!alive()) return;
      if (!watchingInstall) {
        watchingInstall = true;
        // Squirrel may finish after the window closes. Never expose its raw error.
        autoUpdater.on("error", () => {
          if (!stageInProgress) {
            pending = undefined;
            installError?.();
          }
        });
      }
      stageInProgress = true;
      try {
        await stageUpdate(autoUpdater, archive);
        pending = manifest;
      } finally {
        stageInProgress = false;
      }
      await rm(scratch, { recursive: true, force: true });
      scratch = undefined;
      report(null);
      if (alive()) await offerRestart(manifest);
    } catch (error) {
      report(null);
      await showError(error instanceof WorkspaceUpdateError ? error : new WorkspaceUpdateError("stage"));
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }

  function check(): Promise<void> {
    if (!alive()) return Promise.resolve();
    if (active) {
      if (active.signal === signal) return active.done;
      // A new window must not inherit an aborted check from the old window.
      return active.done.then(check, check);
    }
    const done = runCheck().finally(() => {
      active = undefined;
      report(null);
    });
    active = { signal, done };
    return done;
  }

  return {
    check,
    stop() {
      controller.abort();
      if (installError === installedFailed) installError = undefined;
    },
  };
}
