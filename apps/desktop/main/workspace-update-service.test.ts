import { createHash } from "node:crypto";
import type { BrowserWindow } from "electron";
import type * as fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import workspace from "../workspace-product.json";
import { workspaceArchiveName, type WorkspaceManifest } from "./workspace-update-channel";

const mocks = vi.hoisted(() => ({
  message: vi.fn(), check: vi.fn(), download: vi.fn(), bundle: vi.fn(), archive: vi.fn(),
  access: vi.fn(), stage: vi.fn(), quitAndInstall: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => "/Applications/NeoRead.app/Contents/MacOS/NeoRead", getVersion: () => "0.14.1" },
  dialog: { showMessageBox: mocks.message },
  net: {},
  autoUpdater: { on: vi.fn(), quitAndInstall: mocks.quitAndInstall },
  shell: { openPath: () => { throw new Error("Desktop update must not open a fallback installer"); } },
}));
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof fs>(), access: mocks.access,
}));
vi.mock("./workspace-update-github", () => ({ checkWorkspaceRelease: mocks.check }));
vi.mock("./workspace-update-mac", () => ({ verifyWorkspaceBundle: mocks.bundle, verifyWorkspaceArchive: mocks.archive }));
vi.mock("./mac-squirrel", () => ({ stageUpdate: mocks.stage }));
import type { WorkspaceUpdateService } from "./workspace-update-service";

const window = {
  isDestroyed: () => false,
  setProgressBar: vi.fn(),
  webContents: { send: vi.fn() },
} as unknown as BrowserWindow;
const zip = "signed archive payload";
const candidate: WorkspaceManifest = {
  schema: 1, repository: workspace.update.repository, product: workspace.appId,
  platform: "darwin", arch: "arm64", version: "0.14.1", build: 4, tag: "v0.12.0",
  notes: "支持离线阅读。",
  archive: {
    name: workspaceArchiveName("arm64", 4),
    size: Buffer.byteLength(zip),
    sha256: createHash("sha256").update(zip).digest("hex"),
  },
};
let service: WorkspaceUpdateService;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("process", { ...process, arch: "arm64", platform: "darwin" });
  mocks.download.mockImplementation(async () => new Response(zip));
  mocks.check.mockResolvedValue({ status: "available", manifest: candidate, download: mocks.download });
  // Each test runs as a separate application process with no staged updater state.
  const { startWorkspaceUpdateService } = await import("./workspace-update-service");
  service = startWorkspaceUpdateService(window, vi.fn());
});
afterEach(() => {
  service.stop();
  vi.unstubAllGlobals();
});

it("shows signed notes and the release version without downloading if the user cancels", async () => {
  mocks.message.mockResolvedValue({ response: 1 });
  await service.check();
  expect(mocks.message).toHaveBeenCalledWith(window, expect.objectContaining({
    message: `NeoRead ${candidate.version} 可用`, detail: expect.stringContaining(candidate.notes),
  }));
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.quitAndInstall).not.toHaveBeenCalled();
});

it("does not stage or restart for a wrong app signer, even with a signed and intact ZIP", async () => {
  mocks.message.mockResolvedValue({ response: 0 });
  mocks.archive.mockRejectedValue(new Error("Unexpected personal signing certificate"));
  await service.check();
  expect(mocks.message).toHaveBeenLastCalledWith(window, expect.objectContaining({
    type: "error", detail: expect.stringContaining("更新应用的签名"),
  }));
  expect(mocks.stage).not.toHaveBeenCalled();
  expect(mocks.quitAndInstall).not.toHaveBeenCalled();
});

it("does not stage a damaged archive and does not offer a DMG fallback", async () => {
  mocks.message.mockResolvedValue({ response: 0 });
  mocks.download.mockImplementation(async () => new Response(zip.toUpperCase()));
  await service.check();
  expect(mocks.message).toHaveBeenLastCalledWith(window, expect.objectContaining({
    type: "error", detail: expect.stringContaining("SHA-256"),
  }));
  expect(mocks.stage).not.toHaveBeenCalled();
  expect(mocks.quitAndInstall).not.toHaveBeenCalled();
});

it("refuses to replace an already staged build with a lower but otherwise admissible one", async () => {
  mocks.message.mockResolvedValueOnce({ response: 0 }).mockResolvedValue({ response: 1 });
  await service.check();
  expect(mocks.message).toHaveBeenLastCalledWith(window, expect.objectContaining({ message: expect.stringContaining("已准备就绪") }));
  const older = { ...candidate, build: 3, archive: { ...candidate.archive, name: workspaceArchiveName("arm64", 3) } };
  mocks.check.mockResolvedValue({ status: "available", manifest: older });
  await service.check();
  expect(mocks.message).toHaveBeenLastCalledWith(window, expect.objectContaining({
    type: "error", detail: expect.stringContaining("未替换为旧构建"),
  }));
  expect(mocks.stage).toHaveBeenCalledTimes(1);
  expect(mocks.quitAndInstall).not.toHaveBeenCalled();
});
