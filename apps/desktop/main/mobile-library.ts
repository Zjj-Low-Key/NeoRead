import { spawn, type ChildProcessByStdio } from "node:child_process";
import dns from "node:dns/promises";
import { closeSync, existsSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { MobileDevice, MobileLibraryState } from "../../../packages/neoread-core/src/mobile-library";

type BridgeProcess = ChildProcessByStdio<Writable, Readable, null>;
type Notice = NonNullable<MobileLibraryState["notice"]>;
const deviceID = /^[a-f0-9]{64}$/;
const initialState = (enabled: boolean): MobileLibraryState => ({
  enabled, phase: enabled ? "starting" : "stopped", loginAvailable: false, devices: [],
});

function loginURL(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 2048 || !/^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9_-]+(?:\?[^\s\\#]*)?$/.test(raw)) return;
  return raw;
}

function parseDevice(device: unknown): MobileDevice | undefined {
  if (!device || typeof device !== "object") return;
  const { id, name, pairedAt, offline, directImport } = device as Record<string, unknown>;
  if (typeof id !== "string" || !deviceID.test(id) || typeof name !== "string" || name.length > 64 ||
      typeof pairedAt !== "string" || pairedAt.length > 30 || !Number.isFinite(Date.parse(pairedAt))) return;
  return { id, name, pairedAt, offline: offline === true, directImport: offline === true && directImport === true };
}

type Options = {
  directory: string;
  profile: string;
  executable: string;
  endpoint: { port: number; token: string; library: string };
  openLogin: (url: string) => Promise<void>;
  record: (event: string, reason?: Notice) => void;
};

/** The renderer cannot supply binary paths, pipe commands or login URLs. */
export class MobileLibraryHost {
  private child?: BridgeProcess;
  private closed?: Promise<void>;
  private startupTimer?: NodeJS.Timeout;
  private networkTimer?: NodeJS.Timeout;
  private closing = false;
  private stopping = false;
  private url?: string;
  private readonly preference: string;
  private state: MobileLibraryState;

  constructor(private readonly options: Options) {
    this.preference = join(options.profile, "mobile-library-enabled");
    this.state = initialState(existsSync(this.preference));
    if (this.state.enabled) this.start();
  }

  status(): MobileLibraryState {
    if (this.state.qr && this.state.qr.expires <= Date.now()) this.state.qr = undefined;
    return this.state;
  }

  async setEnabled(enabled: boolean) {
    if (this.closing) throw new Error("NeoRead 正在退出");
    if (typeof enabled !== "boolean") throw new Error("无效的设置");
    if (enabled !== this.state.enabled) {
      try {
        if (enabled) closeSync(openSync(this.preference, "a", 0o600));
        else rmSync(this.preference, { force: true });
      } catch {
        this.options.record("mobile.preference_failed");
        throw new Error("无法保存手机书库设置，请重试");
      }
      this.state = initialState(enabled);
      this.options.record(enabled ? "mobile.enabled" : "mobile.disabled");
    }
    if (enabled) {
      if (this.state.networkIssue) await this.stop();
      if (this.stopping) await this.closed;
      if (!this.child && this.state.enabled && !this.closing) this.start();
    } else {
      await this.stop();
    }
    return this.status();
  }

  async login() {
    if (this.state.phase !== "login") return;
    if (this.url) {
      try { await this.options.openLogin(this.url); }
      catch { throw new Error("无法打开 Tailscale 登录页面，请重试"); }
    } else this.send("login");
  }

  pairOffline() {
    if (this.state.phase !== "running") throw new Error("请先连接 Tailscale");
    this.state.qr = undefined;
    this.state.notice = undefined;
    this.send("pair-offline");
  }

  cancelPair() {
    this.state.qr = undefined;
    this.send("cancel-pair");
  }

  setDirectImport(id: unknown, enabled: unknown) {
    if (typeof id !== "string" || !deviceID.test(id) || typeof enabled !== "boolean" ||
        !this.state.devices.some(device => device.id === id && device.offline))
      throw new Error("请先为此设备配对离线书库");
    this.state.notice = undefined;
    this.send(`direct-import ${id} ${enabled ? "on" : "off"}`);
  }

  remove(id: unknown) {
    if (typeof id !== "string" || !deviceID.test(id) || !this.state.devices.some(device => device.id === id))
      throw new Error("找不到此配对设备");
    this.state.notice = undefined;
    this.send(`remove ${id}`);
  }

  shutdown() {
    this.closing = true;
    return this.stop();
  }

  private start() {
    const { directory, executable, endpoint, record } = this.options;
    this.state = initialState(true);
    this.url = undefined;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      // macOS: a TUN's synthetic DNS addresses are unreachable on the default physical NIC.
      TS_BIND_TO_INTERFACE_BY_ROUTE: "true",
    };
    for (const key of Object.keys(env)) if (/^(?:NODE_|DYLD_)/.test(key)) delete env[key];
    record("mobile.starting");
    const child = spawn(executable, [join(directory, "bridge.cjs"), join(directory, "neoread-tailnet"), "--owner"], {
      env, stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    this.startupTimer = setTimeout(() => { this.fail("startup"); void this.stop(); }, 12_000).unref();
    const lines = createInterface({ input: child.stdout });
    child.stdin.on("error", () => {
      if (!this.stopping && this.state.phase !== "failed") this.fail("startup");
    });
    child.once("error", () => { if (!this.stopping) this.fail("startup"); });
    this.closed = new Promise(resolve => child.once("close", () => {
      clearTimeout(this.startupTimer);
      lines.close();
      this.child = undefined;
      if (!this.stopping && this.state.phase !== "failed") this.fail("startup");
      this.stopping = false;
      resolve();
    }));
    lines.on("line", line => {
      if (this.stopping || this.state.phase === "failed") return;
      try {
        if (line.length > 500_000) throw new Error("Invalid frame");
        this.receive(JSON.parse(line));
      } catch {
        this.fail("startup");
        void this.stop();
      }
    });
    child.stdin.write(`${JSON.stringify({ ...endpoint, studyArchive: join(this.options.profile, "research-daily.sqlite") })}\n`);
  }

  private clearNetworkWait() {
    clearTimeout(this.networkTimer);
    this.networkTimer = undefined;
    this.state.networkIssue = undefined;
  }

  private watchNetwork() {
    if (this.state.phase !== "starting" || this.networkTimer) return;
    // tsnet already retries control-plane connections with backoff. Don't kill a
    // pending handshake just to show a timeout, or start a second node.
    const timer = setTimeout(async () => {
      this.state.networkIssue = "timeout";
      this.options.record("mobile.network_timeout");
      try {
        const addresses = await dns.lookup("controlplane.tailscale.com", { all: true });
        if (this.networkTimer === timer && addresses.some(({ address }) => /^198\.1[89]\./.test(address))) {
          this.state.networkIssue = "fake-ip";
        }
      } catch {
        if (this.networkTimer === timer) this.state.networkIssue = "dns";
      }
    }, 20_000).unref();
    this.networkTimer = timer;
  }

  private receive(event: Record<string, unknown>) {
    switch (event.type) {
      case "ready":
        clearTimeout(this.startupTimer);
        this.watchNetwork();
        break;
      case "network": {
        const previous = this.state.phase;
        this.state.phase = event.state === "Running" && typeof event.host === "string" && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}$/.test(event.host)
          ? "running" : event.state === "NeedsLogin" ? "login" : event.state === "NeedsMachineAuth" ? "approval" : "starting";
        this.url = this.state.phase === "login" ? loginURL(event.login) : undefined;
        this.state.loginAvailable = this.url !== undefined;
        if (this.state.phase !== "running") this.state.qr = undefined;
        if (this.state.phase === "starting") this.watchNetwork();
        else this.clearNetworkWait();
        if (previous !== this.state.phase) this.options.record(`mobile.${this.state.phase}`);
        break;
      }
      case "qr":
        this.state.qr = this.state.phase === "running" && typeof event.image === "string" && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(event.image) &&
          typeof event.expires === "number" && event.expires > Date.now() && event.expires <= Date.now() + 120_000
          ? { png: event.image, expires: event.expires } : undefined;
        break;
      case "devices":
        if (Array.isArray(event.devices) && event.devices.length <= 16) this.state.devices = event.devices.map(parseDevice).filter((d): d is MobileDevice => !!d);
        break;
      case "notice":
        if (event.reason === "qr" || event.reason === "remove" || event.reason === "permission") {
          this.state.notice = event.reason;
          this.options.record("mobile.command_failed", event.reason);
        }
        break;
      case "failure": this.fail(event.reason === "in-use" ? "in-use" : "startup"); break;
    }
  }

  private fail(notice: Notice) {
    clearTimeout(this.startupTimer);
    this.clearNetworkWait();
    this.url = undefined;
    this.state = { ...initialState(this.state.enabled), phase: "failed", notice };
    this.options.record("mobile.failed", notice);
  }

  private send(line: string) {
    if (this.stopping || !this.child?.stdin.writable) throw new Error("手机书库服务尚未启动");
    this.child.stdin.write(`${line}\n`);
  }

  private stop() {
    const child = this.child;
    if (!child) return;
    if (this.stopping) return this.closed;
    this.stopping = true;
    clearTimeout(this.startupTimer);
    this.clearNetworkWait();
    this.url = undefined;
    this.state.qr = undefined;
    child.stdin.end("stop\n");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8500).unref();
    child.once("close", () => clearTimeout(timer));
    return this.closed;
  }
}
