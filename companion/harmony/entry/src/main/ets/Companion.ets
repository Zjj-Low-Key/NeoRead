import { common } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { preferences } from '@kit.ArkData';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { HarmonyAppProxy, HarmonyHuksKeyStore, TsnetClient, TsnetForwardHandle, TsnetStatus } from '@tsnet/ohos';
import { Network, NetworkBridge } from './Network';

interface Invite {
  n: string;
  v: number;
  host: string;
  port: number;
  code: string;
  pin: string;
}
interface Peer {
  host: string;
  pin: string;
  token: string;
}
interface PairResult { token: string }

const port = 18429;
const loginAddress = /^https:\/\/login\.tailscale\.com\//;
const asset = /^\/papers\/[a-f0-9]{32}\/(pdf|reading|images\/p[1-9]\d{0,6}-b[1-9]\d{0,6})\/[a-f0-9]{64}$/;
const paperUpdate = /^\/(jobs|snapshot)\/[a-f0-9]{32}\/[a-f0-9]{32}(\/[a-f0-9]{64})?$/;
const jsonUpload: string[] = ['/reference', '/positions', '/status'];

// Keep the tailnet state, invitation and access token out of the web runtime.
export class Companion {
  private bridge: NetworkBridge = new NetworkBridge();
  private client: TsnetClient = new TsnetClient(this.bridge);
  private observer: HarmonyAppProxy = new HarmonyAppProxy();
  private network: string = '';
  private wanted: boolean = false;
  private hidden: boolean = false;
  private closed: boolean = false;
  private generation: number = 0;
  private pending?: Promise<void>;
  private tunnel?: TsnetForwardHandle;
  private opening?: Promise<TsnetForwardHandle>;
  private lan: string = '';
  private key: string = '';
  private active: number = 0;
  private ready: boolean = false;
  private timings: string = '';
  private changed: (state: string, login: string, detail: string) => void;
  private context: common.UIAbilityContext;
  private store: preferences.Preferences;
  private session = rcp.createSession();

  constructor(context: common.UIAbilityContext, changed: (state: string, login: string, detail: string) => void) {
    this.changed = changed;
    this.context = context;
    this.store = preferences.getPreferencesSync(context, { name: 'companion' });
    this.client.subscribe(status => {
      if (!this.wanted || this.lan || this.closed) return;
      if (status.state === 'connecting' && loginAddress.test(status.authUrl)) {
        this.store.putSync('authorized', false);
        this.changed('connecting', status.authUrl, '等待浏览器授权');
      } else if (this.ready && status.state === 'connected') {
        this.report(status);
      } else if (this.ready && status.state === 'error') {
        this.ready = false;
        this.changed('error', '', 'Tailscale 已断开，请重新连接');
      }
    });
    this.observer.startNetworkObserver(() => { this.networkChanged(); });
  }

  private report(status: TsnetStatus): void {
    const host = this.paired() ? (JSON.parse(this.store.getSync('peer', '') as string) as Peer).host : '';
    const peer = status.peers.find(item => item.tailnetIps.includes(host));
    const path = !host ? '请扫描 Mac 离线书库配对码' : !peer ? '等待 Mac 节点' : !peer.online ? 'Mac 当前离线' :
      peer.direct ? '点对点直连' : peer.relay ? `DERP 中继 · ${peer.relay}` : '等待传输路径';
    this.changed('connected', '', `Tailscale · ${path} · ${this.timings}`);
  }

  private async networkChanged(): Promise<void> {
    if (!this.wanted || this.hidden) return;
    const current = await Network.current();
    if (!this.wanted || this.hidden || JSON.stringify(current) === this.network) return;
    const status = this.client.currentStatus();
    if (status.state === 'connecting' && loginAddress.test(status.authUrl)) return;
    await this.reconnect();
  }

  background(): void {
    this.hidden = true;
    if (!this.active && !this.pending && this.client.currentStatus().state === 'connected') this.client.schedulePause(30000);
  }

  foreground(): void {
    if (!this.hidden || this.closed) return;
    this.hidden = false;
    this.client.cancelScheduledPause();
    if (!this.wanted || this.pending || this.active) return;
    if (!this.ready || this.client.currentStatus().state === 'paused' || this.lan || this.paired()) {
      this.reconnect();
    } else {
      this.networkChanged();
    }
  }

  paired(): boolean { return this.store.hasSync('peer'); }

  usb(): boolean { return this.store.getSync('usb', false) === true; }

  async selectUsb(enabled: boolean): Promise<void> {
    if (enabled) await this.cancelConnect();
    this.store.putSync('usb', enabled);
    await this.store.flush();
    if (!enabled && this.paired()) this.connect().catch(() => {});
  }

  connect(tailOnly: boolean = false): Promise<void> {
    if (this.pending) return this.pending;
    if (this.closed || this.usb()) return Promise.reject(new Error('无线连接未启用'));
    this.wanted = true;
    this.ready = false;
    const id = ++this.generation;
    this.pending = this.establish(id, tailOnly).catch((error: Error) => {
      if (id === this.generation) {
        this.changed('error', '', '连接失败 · ' + this.timings + ' 请检查网络或重新连接，已下载的论文仍可阅读。');
        throw error;
      }
    }).finally(() => {
      if (id === this.generation) {
        this.pending = undefined;
        if (this.hidden) this.background();
      }
    });
    return this.pending;
  }

  private async reconnect(): Promise<void> {
    if (!this.wanted) return;
    if (this.pending) {
      ++this.generation;
      this.pending = undefined;
      if (this.client.currentStatus().state === 'connecting') await this.client.stop().catch(() => {});
    }
    if (this.wanted) await this.connect().catch(() => {});
  }

  private async establish(id: number, tailOnly: boolean): Promise<void> {
    this.lan = '';
    this.timings = '';
    this.changed('connecting', '', '正在检查网络…');
    const net = await Network.current();
    if (id !== this.generation) return;
    this.network = JSON.stringify(net);
    this.resetTransport();
    if (this.paired() && !tailOnly) {
      const peer = JSON.parse(this.store.getSync('peer', '') as string) as Peer;
      const start = Date.now();
      this.changed('connecting', '', '正在查找同一局域网的 Mac…');
      const host = await net.discover(this.context, peer.pin, this.store.getSync('lastLan', '') as string,
        async (address: string): Promise<boolean> => {
          const response = await this.send(peer, '/v1/connection', '', '', undefined, '', address);
          return response.statusCode === 200;
        });
      if (id !== this.generation) return;
      this.timings = `局域网探测 ${Date.now() - start} ms`;
      if (host) {
        this.lan = host;
        this.ready = true;
        this.store.putSync('lastLan', host);
        this.store.flush().catch(() => {});
        this.changed('connected', '', `局域网加密直连 · ${this.timings}`);
        if (this.client.currentStatus().state === 'connected') this.client.schedulePause();
        return;
      }
      this.timings += ' · ';
    }
    const start = Date.now();
    this.changed('connecting', '', this.timings + '正在连接 Tailscale…');
    const status = this.client.currentStatus();
    const reuse = (status.state === 'connected' || status.state === 'paused') &&
      JSON.stringify(net.settings) === JSON.stringify(this.bridge.settings);
    if (reuse) {
      await this.client.resume();
    } else {
      if (status.state !== 'stopped') await this.client.stop();
      if (id !== this.generation) return;
      if (!this.key) this.key = await HarmonyHuksKeyStore.deriveStateKeyBase64();
      if (id !== this.generation) return;
      this.bridge.settings = net.settings;
      const returning = this.store.getSync('authorized', false) === true;
      await this.client.start({ stateDir: this.context.filesDir + '/tailnet', hostname: 'neoread-pad',
        stateEncryptionKeyBase64: this.key, routeMode: 'tailnet_only', dialTimeoutMs: 10000,
        startTimeoutMs: returning ? 30000 : 300000 });
    }
    if (id !== this.generation) return;
    const current = this.client.currentStatus();
    if (current.state !== 'connected') throw new Error('Tailscale 暂不可用');
    this.store.putSync('authorized', true);
    this.store.flush().catch(() => {});
    this.timings += `${reuse ? '恢复' : '入网'} ${Date.now() - start} ms`;
    this.ready = true;
    this.report(current);
  }

  async cancelConnect(): Promise<void> {
    this.wanted = false;
    ++this.generation;
    this.pending = undefined;
    this.ready = false;
    this.lan = '';
    this.resetTransport();
    this.changed('stopped', '', '');
    await this.client.stop();
  }

  async login(copy: boolean): Promise<void> {
    const status = this.client.currentStatus();
    const url = status.authUrl;
    if (status.state !== 'connecting' || !loginAddress.test(url)) throw new Error('登录地址无效');
    if (copy) {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, url);
      const property = data.getProperty();
      property.shareOption = pasteboard.ShareOption.LOCALDEVICE;
      data.setProperty(property);
      await pasteboard.getSystemPasteboard().setData(data);
      return;
    }
    await this.context.startAbility({ action: 'ohos.want.action.viewData', entities: ['entity.system.browsable'], uri: url });
  }

  async scan(): Promise<void> {
    const result = await scanBarcode.startScanForResult(this.context, { scanTypes: [scanCore.ScanType.QR_CODE] });
    const invite = JSON.parse(result.originalValue) as Invite;
    if (invite.n !== 'neoread-companion' || invite.v !== 3 || invite.port !== port ||
      !/^100\.(6[4-9]|[789]\d|1[01]\d|12[0-7])\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.test(invite.host) ||
      invite.host.split('.').some(value => Number(value) > 255) || invite.host === '100.100.100.100' ||
      !/^[0-9a-f]{64}$/.test(invite.pin) || !/^[0-9a-f]{48}$/.test(invite.code)) throw new Error('请扫描 Mac 的离线书库配对码');
    // Enrollment is never available over LAN, even if a service advertises it.
    if (this.pending) await this.pending;
    if (this.lan) await this.connect(true);
    if (!this.usb() && (!this.ready || this.lan)) throw new Error('请先连接 Tailscale');
    this.resetTransport();
    const peer: Peer = { host: invite.host, pin: invite.pin, token: '' };
    const resultData = await this.request(peer, '/v1/pair', invite.code);
    const paired = resultData.toJSON() as PairResult;
    if (!/^[a-f0-9]{64}$/.test(paired.token)) throw new Error('配对凭据无效');
    peer.token = paired.token;
    this.store.putSync('peer', JSON.stringify(peer));
    this.store.deleteSync('lastLan');
    await this.store.flush();
    if (!this.usb()) this.report(this.client.currentStatus());
  }

  async read(path: string, start: number, end: number): Promise<ArrayBuffer> {
    if (!this.paired()) throw new Error('请先扫描 Mac 配对码');
    const cover = /^\/papers\/[a-f0-9]{32}\/cover$/.test(path);
    if (!asset.test(path) && path !== '/manifest' && !cover && !paperUpdate.test(path)) throw new Error('未知资源');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start >= 2097152) {
      throw new Error('请求范围无效');
    }
    const peer = JSON.parse(this.store.getSync('peer', '') as string) as Peer;
    const response = await this.request(peer, (cover ? '/v1' : '/v1/offline') + path, '', asset.test(path) ? `bytes=${start}-${end}` : '');
    if (!response.body) throw new Error('资源为空');
    return response.body;
  }

  async upload(path: string, title: string, data: string): Promise<string> {
    if (!this.paired()) return '请先扫描 Mac 配对码';
    const json = jsonUpload.includes(path);
    if ((!json && !/^\/[a-f0-9]{32}\/[a-f0-9]{64}\/\d{1,9}\/\d{1,9}$/.test(path)) || title.length > 1024 ||
      !/^[\x21-\x7e]*$/.test(title) || data.length > 1400000) return '无法发送文件';
    try {
      const peer = JSON.parse(this.store.getSync('peer', '') as string) as Peer;
      const chunk = new util.Base64Helper().decodeSync(data);
      const response = await this.request(peer, '/v1/tablet' + path, '', '', chunk.buffer as ArrayBuffer, title);
      return response.toString() ?? '';
    } catch (error) {
      return (error as Error).message || '请检查 Mac 连接后重试';
    }
  }

  private resetTransport(): void {
    this.session.close();
    this.session = rcp.createSession();
    this.tunnel?.close().catch(() => {});
    this.tunnel = undefined;
    this.opening = undefined;
  }

  private async forward(target: string): Promise<number> {
    if (this.tunnel?.targetAddr === target) return this.tunnel.localPort;
    if (!this.opening) {
      const started = Date.now();
      const session = this.session;
      this.opening = this.client.openForward(target).then((handle: TsnetForwardHandle) => {
        if (this.session !== session) {
          handle.close().catch(() => {});
          throw new Error('网络已切换');
        }
        this.tunnel = handle;
        this.timings += ` · 转发 ${Date.now() - started} ms`;
        this.report(this.client.currentStatus());
        return handle;
      }).finally(() => { if (session === this.session) this.opening = undefined; });
    }
    return (await this.opening).localPort;
  }

  private async request(peer: Peer, path: string, code: string, range: string = '', chunk?: ArrayBuffer, title: string = ''): Promise<rcp.Response> {
    if (this.pending) await this.pending;
    if (!this.usb() && !this.ready) throw new Error('请先连接 Mac');
    this.active++;
    const session = this.session;
    const local = this.lan;
    let response: rcp.Response;
    try {
      try {
        response = await this.send(peer, path, code, range, chunk, title, local);
      } catch (error) {
        // Replay only idempotent reads, never a pairing code or an upload.
        if (this.usb()) throw new Error('USB 连接失败，请检查数据线、Mac 直连工具和配对码是否属于同一台电脑');
        if (code || chunk || !this.wanted) throw error as Error;
        if (this.session === session) {
          if (local) await this.connect(true);
          else this.resetTransport();
        }
        if (this.pending) await this.pending;
        if (!this.ready || !this.wanted) throw new Error('连接已断开');
        response = await this.send(peer, path, code, range, chunk, title, this.lan);
      }
    } finally {
      this.active--;
      if (this.hidden) this.background();
    }
    if (response.statusCode === 401) throw new Error('配对已失效，请重新扫码');
    if (path === '/v1/tablet/status' || path.startsWith('/v1/offline/jobs/') || path.startsWith('/v1/offline/snapshot/')) {
      if (response.statusCode === 404) throw new Error('请检查论文是否仍在 Mac 书库，并更新 Mac 至 0.15.8 或更高版本');
      if (response.statusCode === 409) throw new Error('Mac 书库或论文状态已变更');
    }
    if (chunk && response.statusCode === 403) {
      if (path === '/v1/tablet/status' || path === '/v1/tablet/positions') throw new Error('Mac 未授权，请在电脑上确认请求');
      throw new Error('请在 Mac 设置 → 手机离线书库 → 已配对设备，为此平板开启「直接导入」');
    }
    if (chunk && jsonUpload.includes(path.substring('/v1/tablet'.length))) {
      if (response.statusCode === 404) throw new Error('请更新 Mac NeoRead 至 0.15.7 或更高版本');
      if (response.statusCode === 409) throw new Error('书库已变更，请重新同步');
      if (response.statusCode === 422) throw new Error('未能导入，请检查论文来源、公开 PDF 和文件大小');
    }
    if (chunk && response.statusCode === 404) throw new Error('请更新 Mac NeoRead 至 0.15.5 或更高版本');
    if (chunk && response.statusCode !== 200) throw new Error(`Mac 未完成接收或解析，请检查书库（${response.statusCode}）`);
    if (response.statusCode === 403) throw new Error('请使用 Mac 的离线书库配对码');
    if (response.statusCode === 409) throw new Error('书库已更新，请重新同步目录');
    if (response.statusCode !== (code ? 201 : range ? 206 : 200)) throw new Error(`书库响应异常 ${response.statusCode}`);
    return response;
  }

  private async send(peer: Peer, path: string, code: string, range: string, chunk: ArrayBuffer | undefined, title: string, lan: string): Promise<rcp.Response> {
    const target = `${peer.host}:${port}`;
    const authority = lan ? `${lan}:18431` : target;
    const endpoint = lan ? authority : `127.0.0.1:${this.usb() ? 28430 : await this.forward(target)}`;
    const request = new rcp.Request(`https://${endpoint}${path}`);
    const headers: Record<string, string> = { 'Host': authority, 'Accept-Encoding': 'identity' };
    if (code) {
      request.method = 'POST';
      headers['Content-Type'] = 'application/json';
      request.content = JSON.stringify({ code: code, name: 'NeoRead · HarmonyOS' });
    } else headers['Authorization'] = 'Bearer ' + peer.token;
    if (chunk) {
      request.method = 'POST';
      request.content = chunk;
      if (jsonUpload.includes(path.substring('/v1/tablet'.length))) {
        headers['Content-Type'] = 'application/json';
      } else {
        headers['Content-Type'] = 'application/pdf';
        headers['X-Paper-Title'] = title;
      }
    }
    if (path === '/v1/offline/manifest') headers['X-NeoRead-Content'] = 'papers';
    if (range) headers['Range'] = range;
    request.headers = headers;
    request.configuration = {
      proxy: 'no-proxy', transfer: { autoRedirect: false, timeout: {
        connectMs: lan ? 1200 : 10000, transferMs: path === '/v1/connection' ? 1500 : 120000 } },
      security: { remoteValidation: async (context: rcp.ValidationContext): Promise<boolean> => {
        if (!context.x509Certs.length) return false;
        const der = await context.x509Certs[0].getEncoded();
        const md = cryptoFramework.createMd('SHA256');
        await md.update({ data: der.data });
        const digest = await md.digest();
        return Array.from(digest.data).map(n => n.toString(16).padStart(2, '0')).join('') === peer.pin;
      } }
    };
    return this.session.fetch(request);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.wanted = false;
    ++this.generation;
    this.observer.stopNetworkObserver();
    this.session.close();
    await this.client.dispose();
  }
}
