import { common } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { preferences } from '@kit.ArkData';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { HarmonyHuksKeyStore, NativeTsnetBridge, TsnetClient, TsnetForwardHandle } from '@tsnet/ohos';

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

// Keep the tailnet state, invitation and access token out of the web runtime.
export class Companion {
  private client: TsnetClient = new TsnetClient(new NativeTsnetBridge());
  private tunnel?: TsnetForwardHandle;
  private context: common.UIAbilityContext;
  private store: preferences.Preferences;
  private session = rcp.createSession();

  constructor(context: common.UIAbilityContext, changed: (state: string, login: string) => void) {
    this.context = context;
    this.store = preferences.getPreferencesSync(context, { name: 'companion' });
    this.client.subscribe(status => {
      // tsnet retains authUrl on timeout even though it has closed the node.
      const valid = status.state === 'connecting' && loginAddress.test(status.authUrl);
      changed(status.state, valid ? status.authUrl : '');
    });
  }

  paired(): boolean { return this.store.hasSync('peer'); }

  usb(): boolean { return this.store.getSync('usb', false) === true; }

  async selectUsb(enabled: boolean): Promise<void> {
    this.store.putSync('usb', enabled);
    await this.store.flush();
  }

  async connect(): Promise<void> {
    // start() clones the previous snapshot, including any expired authUrl.
    if (this.client.currentStatus().state === 'error') await this.client.stop();
    const key = await HarmonyHuksKeyStore.deriveStateKeyBase64();
    // start() resolves only after browser authorization. The live URL arrives
    // earlier via subscribe(); refreshStatus() queues behind start().
    await this.client.start({ stateDir: this.context.filesDir + '/tailnet', hostname: 'neoread-pad',
      stateEncryptionKeyBase64: key, routeMode: 'tailnet_only', startTimeoutMs: 5 * 60 * 1000 });
  }

  async cancelConnect(): Promise<void> {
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
    // A reinstalled Mac may have a different certificate at the same address.
    this.session.close();
    this.session = rcp.createSession();
    const peer: Peer = { host: invite.host, pin: invite.pin, token: '' };
    const resultData = await this.request(peer, '/v1/pair', invite.code);
    const paired = resultData.toJSON() as PairResult;
    if (!/^[a-f0-9]{64}$/.test(paired.token)) throw new Error('配对凭据无效');
    peer.token = paired.token;
    this.store.putSync('peer', JSON.stringify(peer));
    await this.store.flush();
  }

  async read(path: string, start: number, end: number): Promise<ArrayBuffer> {
    if (!this.paired()) throw new Error('请先扫描 Mac 配对码');
    const cover = /^\/papers\/[a-f0-9]{32}\/cover$/.test(path);
    if (!asset.test(path) && path !== '/manifest' && !cover) throw new Error('未知资源');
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
    if (!/^\/[a-f0-9]{32}\/[a-f0-9]{64}\/\d{1,9}\/\d{1,9}$/.test(path) || title.length > 1024 ||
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

  private async forward(target: string): Promise<number> {
    if (this.tunnel && this.tunnel.targetAddr !== target) {
      await this.tunnel.close();
      this.tunnel = undefined;
    }
    if (!this.tunnel) this.tunnel = await this.client.openForward(target);
    return this.tunnel.localPort;
  }

  private async request(peer: Peer, path: string, code: string, range: string = '', chunk?: ArrayBuffer, title: string = ''): Promise<rcp.Response> {
    // USB changes only the transport. Keep the QR's Host, TLS pin and bearer token.
    const target = `${peer.host}:${port}`;
    const wired = this.usb();
    const localPort = wired ? 28430 : await this.forward(target);
    const request = new rcp.Request(`https://127.0.0.1:${localPort}${path}`);
    const headers: Record<string, string> = { 'Host': target, 'Accept-Encoding': 'identity' };
    if (code) {
      request.method = 'POST';
      headers['Content-Type'] = 'application/json';
      request.content = JSON.stringify({ code: code, name: 'NeoRead · HarmonyOS' });
    } else headers['Authorization'] = 'Bearer ' + peer.token;
    if (chunk) {
      request.method = 'POST';
      request.content = chunk;
      headers['Content-Type'] = 'application/pdf';
      headers['X-Paper-Title'] = title;
    }
    if (path === '/v1/offline/manifest') headers['X-NeoRead-Content'] = 'papers';
    if (range) headers['Range'] = range;
    request.headers = headers;
    request.configuration = {
      proxy: 'no-proxy', transfer: { autoRedirect: false, timeout: { connectMs: 15000, transferMs: 120000 } },
      security: { remoteValidation: async (context: rcp.ValidationContext): Promise<boolean> => {
        if (!context.x509Certs.length) return false;
        const der = await context.x509Certs[0].getEncoded();
        const md = cryptoFramework.createMd('SHA256');
        await md.update({ data: der.data });
        const digest = await md.digest();
        return Array.from(digest.data).map(n => n.toString(16).padStart(2, '0')).join('') === peer.pin;
      } }
    };
    const response = await this.session.fetch(request).catch((error: Error) => {
      if (wired) throw new Error('USB 连接失败，请检查数据线、Mac 直连工具和配对码是否属于同一台电脑');
      throw error;
    });
    if (response.statusCode === 401) throw new Error('配对已失效，请重新扫码');
    if (chunk && response.statusCode === 403) throw new Error('Mac 未批准，请在电脑上确认导入');
    if (chunk && response.statusCode === 404) throw new Error('请更新 Mac NeoRead 至 0.15.5 或更高版本');
    if (chunk && response.statusCode !== 200) throw new Error(`Mac 未完成接收或解析，请检查书库（${response.statusCode}）`);
    if (response.statusCode === 403) throw new Error('请使用 Mac 的离线书库配对码');
    if (response.statusCode === 409) throw new Error('书库已更新，请重新同步目录');
    if (response.statusCode !== (code ? 201 : range ? 206 : 200)) throw new Error(`书库响应异常 ${response.statusCode}`);
    return response;
  }

  async close(): Promise<void> {
    this.session.close();
    await this.client.dispose();
  }
}
