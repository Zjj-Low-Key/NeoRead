import { beforeEach, expect, it, vi } from "vitest";
import { ScholarBrowser, scholarHome } from "./scholar";

const fixture = vi.hoisted(() => ({ url: "", opened: vi.fn(), events: vi.fn(), network: vi.fn(), load: vi.fn(async (_url: string) => {}) }));
vi.mock("electron", () => ({
  session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest: fixture.network }, on() {} }) },
  WebContentsView: class {
    webContents = { id: 123, loadURL: fixture.load, setWindowOpenHandler: fixture.opened, on: fixture.events, isDestroyed: () => false, getURL: () => fixture.url || scholarHome, navigationHistory: { canGoBack: () => false, canGoForward: () => false }, isLoading: () => false };
    setBounds() {}
  },
}));

beforeEach(() => { fixture.url = ""; vi.clearAllMocks(); });

function show() {
  const send = vi.fn();
  const host = {
    once() {}, isDestroyed: () => false,
    getContentSize: () => [1200, 800],
    webContents: { getZoomFactor: () => 1, send },
    contentView: { addChildView() {} },
  } as unknown as Parameters<ScholarBrowser["show"]>[0];
  const browser = new ScholarBrowser();
  browser.show(host, { x: 240, y: 80, width: 960, height: 720 });
  return { browser, send };
}

it("blocks Google and private destinations but opens public paper popups in the embedded view", () => {
  const { send } = show();
  const popup = fixture.opened.mock.calls[0][0];
  expect(popup({ url: "https://accounts.google.com/o/oauth2/v2/auth" })).toEqual({ action: "deny" });
  expect(send).toHaveBeenLastCalledWith("neoread:scholar-change", expect.objectContaining({ error: expect.stringContaining("不支持 Google 登录") }));
  expect(popup({ url: "https://127.0.0.1:3000/" })).toEqual({ action: "deny" });
  expect(fixture.load.mock.calls).toEqual([[scholarHome]]);
  popup({ url: "https://arxiv.org/pdf/2612.00001" });
  expect(fixture.load).toHaveBeenLastCalledWith("https://arxiv.org/pdf/2612.00001");
});

it.each(["/login", "/account-recovery-modern"])("allows Scholar's own account page %s but never collects it as a paper", async path => {
  const { browser } = show();
  const popup = fixture.opened.mock.calls[0][0];
  fixture.url = new URL(path, scholarHome).href;
  popup({ url: fixture.url });
  expect(fixture.load).toHaveBeenLastCalledWith(fixture.url);
  await expect(browser.capture()).rejects.toThrow("不是论文");
});

it("allows only the static Google client on Scholar Inbox, not embedded authentication", () => {
  show();
  const beforeRequest = fixture.network.mock.calls[0][1];
  const url = "https://accounts.google.com/gsi/client";
  const request = { resourceType: "script", webContentsId: 123, url, referrer: "https://www.scholar-inbox.com/login" };
  const callback = vi.fn();
  beforeRequest(request, callback);
  beforeRequest({ ...request, resourceType: "mainFrame" }, callback);
  beforeRequest({ ...request, referrer: "https://arxiv.org/" }, callback);
  beforeRequest({ ...request, url: "https://accounts.google.com/o/oauth2/v2/auth" }, callback);
  expect(callback.mock.calls.map(([value]) => value.cancel)).toEqual([false, true, true, true]);
});

it("blocks a Google redirect from the embedded login and reports it as an error", () => {
  const { send } = show();
  const beforeRequest = fixture.network.mock.calls[0][1];
  const callback = vi.fn();
  beforeRequest({ resourceType: "mainFrame", webContentsId: 123, url: "https://accounts.google.com/o/oauth2/v2/auth" }, callback);
  expect(callback).toHaveBeenCalledWith({ cancel: true });
  expect(send).toHaveBeenLastCalledWith("neoread:scholar-change", expect.objectContaining({ error: expect.stringContaining("不支持 Google 登录") }));
});
