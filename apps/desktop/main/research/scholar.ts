import { session, WebContentsView, type BrowserWindow } from "electron";
import { isIP } from "node:net";
import type { ScholarAction, ScholarCapture, ScholarViewState } from "../../../../packages/neoread-core/src/research-daily";

const scholarOrigin = "https://www.scholar-inbox.com";
export const scholarHome = `${scholarOrigin}/home`;
const googleLoginError = "内嵌页不支持 Google 登录。可使用 Scholar Inbox 的邮箱和密码登录。";
const googleClient = "https://accounts.google.com/gsi/client";
const maxPDFBytes = 50 * 1024 * 1024;

function googleSignIn(raw: string) {
  try { const url = new URL(raw); return url.hostname.replace(/\.$/, "") === "accounts.google.com"; }
  catch { return false; }
}

function scholarSignIn(raw: string) {
  const url = scholarURL(raw);
  return url?.origin === scholarOrigin && url.pathname.replace(/\/$/, "") === "/login";
}

function scholarAccountPage(url: URL) {
  return url.origin === scholarOrigin && /^\/(?:login(?:-modern)?|account-recovery(?:-modern)?|reset-password|password-reset)(?:\/|$)/.test(url.pathname);
}

export function scholarURL(raw: string): URL | null {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || !host.includes(".") || host === "accounts.google.com" ||
        host.endsWith(".localhost") || host.endsWith(".local") || isIP(host.replace(/^\[|\]$/g, ""))) return null;
    return url;
  } catch { return null; }
}

export class ScholarBrowser {
  private owner?: BrowserWindow;
  private view?: WebContentsView;
  private attached = false;
  private error?: string;
  private partition?: Electron.Session;
  private captureController?: AbortController;
  private downloadable?: string;

  private create(owner: BrowserWindow) {
    if (!this.partition) {
      this.partition = session.fromPartition("persist:neoread-scholar-inbox");
      this.partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      this.partition.setPermissionCheckHandler(() => false);
      this.partition.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
        const inView = details.webContentsId === this.view?.webContents.id;
        // Load only the public bootstrap script so the blocked OAuth popup can report an error.
        const client = inView && details.resourceType === "script" && details.url === googleClient &&
          scholarURL(details.referrer)?.origin === scholarOrigin;
        if (inView && details.resourceType === "mainFrame" && googleSignIn(details.url)) this.reportGoogleLoginError();
        callback({ cancel: !client && !scholarURL(details.url) });
      });
      this.partition.on("will-download", (event, item, contents) => {
        event.preventDefault();
        if (contents !== this.view?.webContents) return;
        this.downloadable = scholarURL(item.getURL())?.toString();
        this.error = this.downloadable ? "已找到下载链接，可点击「保存到论文库」。" : "该下载不能直接收录，请在外部浏览器打开。";
        this.changed();
      });
    }
    const view = new WebContentsView({ webPreferences: {
      session: this.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, plugins: true,
    } });
    const page = view.webContents;
    this.owner = owner;
    this.view = view;
    this.attached = false;
    this.error = undefined;
    this.downloadable = undefined;
    page.setWindowOpenHandler(({ url }) => {
      if (googleSignIn(url) || (url === "about:blank" && scholarSignIn(page.getURL()))) this.reportGoogleLoginError();
      else if (scholarURL(url)) this.load(url);
      return { action: "deny" };
    });
    const guard = (event: Electron.Event, target: string) => {
      if (!scholarURL(target)) {
        event.preventDefault();
        if (googleSignIn(target)) this.reportGoogleLoginError();
      }
    };
    page.on("will-navigate", guard);
    page.on("will-redirect", (event, target, _inPlace, isMainFrame) => {
      if (isMainFrame) guard(event, target);
    });
    page.on("did-start-loading", () => this.changed());
    page.on("did-stop-loading", () => this.changed());
    const changedPage = () => {
      this.downloadable = undefined;
      this.error = undefined;
      this.changed();
    };
    page.on("did-navigate", changedPage);
    page.on("did-navigate-in-page", (_event, _url, isMainFrame) => { if (isMainFrame) changedPage(); });
    page.on("render-process-gone", () => { this.error = "Scholar Inbox 网页已关闭，请重新加载。"; this.changed(); });
    owner.once("closed", () => { if (this.view === view) this.dispose(); });
    this.load(scholarHome);
  }

  private reportGoogleLoginError() {
    if (this.error === googleLoginError) return;
    this.error = googleLoginError;
    this.changed();
  }

  private changed() {
    if (this.owner && !this.owner.isDestroyed() && this.view && !this.view.webContents.isDestroyed())
      this.owner.webContents.send("neoread:scholar-change", this.state());
  }

  private state(): ScholarViewState {
    const page = this.view?.webContents;
    return {
      canGoBack: !!page?.navigationHistory.canGoBack(), canGoForward: !!page?.navigationHistory.canGoForward(),
      loading: !!page?.isLoading(), error: this.error,
    };
  }

  private load(url: string) {
    void this.view?.webContents.loadURL(url).catch((error: Error) => {
      if (error.message.includes("ERR_ABORTED")) return;
      this.error = "无法打开此网页，请重新加载。";
      this.changed();
    });
  }

  show(owner: BrowserWindow, value: unknown) {
    const b = value as Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;
    if (!b || ![b.x, b.y, b.width, b.height].every(Number.isSafeInteger)) throw new Error("无效的网页区域。");
    const zoom = owner.webContents.getZoomFactor();
    const area = { x: Math.round(b.x * zoom), y: Math.round(b.y * zoom), width: Math.round(b.width * zoom), height: Math.round(b.height * zoom) };
    if (this.owner !== owner || !this.view) { this.dispose(); this.create(owner); }
    const view = this.view!;
    const [width, height] = owner.getContentSize();
    const x = Math.min(width, Math.max(0, area.x)), y = Math.min(height, Math.max(0, area.y));
    const w = Math.min(width - x, area.width), h = Math.min(height - y, area.height);
    if (w < 1 || h < 1) this.hide();
    else {
      view.setBounds({ x, y, width: w, height: h });
      if (!this.attached) { owner.contentView.addChildView(view); this.attached = true; }
    }
    return this.state();
  }

  hide() {
    if (this.attached && this.owner && !this.owner.isDestroyed() && this.view) this.owner.contentView.removeChildView(this.view);
    this.attached = false;
  }

  navigate(action: ScholarAction) {
    if (!this.view) return;
    const page = this.view.webContents;
    switch (action) {
      case "home": this.load(scholarHome); break;
      case "back": if (page.navigationHistory.canGoBack()) page.navigationHistory.goBack(); break;
      case "forward": if (page.navigationHistory.canGoForward()) page.navigationHistory.goForward(); break;
      case "reload": this.error = undefined; page.reload(); break;
      default: throw new Error("无效的浏览器操作。");
    }
  }

  async capture(): Promise<ScholarCapture> {
    if (!this.view || this.captureController) throw new Error("请先在 Scholar Inbox 打开论文或 PDF。");
    const current = scholarURL(this.downloadable || this.view.webContents.getURL());
    if (!current) throw new Error("请先打开可收录的论文 PDF。");
    if (scholarAccountPage(current)) throw new Error("登录或找回账号页面不是论文，无法收录。");
    const controller = new AbortController();
    this.captureController = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    try {
      let url = current;
      for (let redirects = 0; redirects <= 5; redirects++) {
        const response = await this.partition!.fetch(url.toString(), { credentials: "include", redirect: "manual", signal });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          const location = response.headers.get("location");
          const next = location && scholarURL(new URL(location, url).toString());
          if (!next) throw new Error("该 PDF 需要在外部浏览器登录后收录。");
          url = next;
          continue;
        }
        if (!response.ok || !response.body) throw new Error("无法读取该论文，请检查登录状态或在 Chrome 中收录。");
        const reader = response.body.getReader();
        let size = 0;
        const chunks: Uint8Array[] = [];
        try {
          // Check the PDF bytes, not the URL suffix or a publisher's Content-Type.
          while (size < 5) {
            const result = await reader.read();
            if (result.done) break;
            size += result.value.byteLength;
            chunks.push(result.value);
          }
          const first = Buffer.concat(chunks.map(chunk => chunk.subarray(0, 5)), Math.min(5, size));
          if (first.subarray(0, 5).toString("ascii") !== "%PDF-") {
            if (this.downloadable || /(?:login|signin|oauth)/i.test(current.pathname)) throw new Error("该链接未返回 PDF，请先在网页登录或改用 Chrome 收录。");
            const ref = new URL(current);
            if (ref.hostname !== "openreview.net") ref.search = "";
            else for (const key of [...ref.searchParams.keys()]) { if (key !== "id") ref.searchParams.delete(key); }
            ref.hash = "";
            return { kind: "link", url: ref.toString() };
          }
          if (Number(response.headers.get("content-length")) > maxPDFBytes || size > maxPDFBytes) throw new Error("该 PDF 超过 50 MB，请用外部浏览器下载后导入。");
          while (true) {
            const result = await reader.read();
            if (result.done) break;
            size += result.value.byteLength;
            if (size > maxPDFBytes) throw new Error("该 PDF 超过 50 MB，请用外部浏览器下载后导入。");
            chunks.push(result.value);
          }
          let filename = url.pathname.split("/").pop() || "Scholar Inbox";
          try { filename = decodeURIComponent(filename); } catch { /* Keep the encoded path segment. */ }
          filename = filename.replace(/[\x00-\x1f/\\]/g, " ").slice(0, 180);
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          return { kind: "pdf", name: /\.pdf$/i.test(filename) ? filename : `${filename}.pdf`, bytes };
        } finally { await reader.cancel().catch(() => {}); }
      }
      throw new Error("PDF 跳转次数过多，请在 Chrome 中打开。");
    } finally { this.captureController = undefined; }
  }

  private dispose() {
    this.captureController?.abort();
    this.hide();
    if (this.view && !this.view.webContents.isDestroyed()) this.view.webContents.close();
    this.view = undefined;
    this.owner = undefined;
  }

  stop() { this.dispose(); }
}
