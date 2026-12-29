import { webview } from '@kit.ArkWeb';
import { deviceInfo } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { picker } from '@kit.CoreFileKit';
import { Companion } from '../Companion';
import { ReaderUpdate } from '../ReaderUpdate';

// A stable, isolated secure origin for IndexedDB, Web Crypto and the PDF worker.
const origin = 'https://reader.neoread.invalid/';
const types: Record<string, string> = {
  'html': 'text/html', 'css': 'text/css', 'js': 'text/javascript', 'mjs': 'text/javascript',
  'woff2': 'font/woff2', 'woff': 'font/woff', 'ttf': 'font/ttf', 'wasm': 'application/wasm'
};

@Extend(Button) function shelfAction(primary: boolean) {
  .height(38).fontSize(15).fontWeight(FontWeight.Medium)
  .padding({ left: 16, right: 16 })
  .backgroundColor(primary ? '#AC4827' : $r('sys.color.ohos_id_color_button_normal'))
  .fontColor(primary ? Color.White : $r('sys.color.ohos_id_color_text_primary'))
  .clickEffect({ level: ClickEffectLevel.LIGHT, scale: 0.96 })
}

// ArkWeb owns the shell, not the document scale. Ctrl+wheel has a separate
// switch on API 22+, independent of the touchscreen zoom setting.
class ReaderZoom implements AttributeModifier<WebAttribute> {
  applyNormalAttribute(web: WebAttribute): void {
    if (deviceInfo.sdkApiVersion >= 22) web.zoomControlAccess(false);
  }
}

@Entry
@Component
struct Index {
  @State private state: string = 'stopped';
  @State private busy: boolean = false;
  @State private library: boolean = true;
  @State private detailsVisible: boolean = false;
  @State private syncing: boolean = false;
  @State private paired: boolean = false;
  private context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
  @State private usb: boolean = false;
  @State private loginUrl: string = '';
  @State private preparing: boolean = false;
  @State private connectFailed: boolean = false;
  private cancelling: boolean = false;
  @State private showCode: boolean = false;
  @State private detail: string = '';
  private peer: Companion = new Companion(this.context, (status: string, url: string, detail: string) => {
    this.state = status;
    this.detail = detail;
    this.connectFailed = status === 'error';
    this.loginUrl = url;
    if (!url) this.showCode = false;
  });
  private browser: webview.WebviewController = new webview.WebviewController();
  private zoomPolicy: ReaderZoom = new ReaderZoom();
  private update: ReaderUpdate = new ReaderUpdate(this.context);
  @State private updating: string = '';
  @State private patched: boolean = false;

  private async changeReader(restore: boolean): Promise<void> {
    if (this.updating || this.syncing || !this.library) return;
    this.updating = restore ? '恢复中' : '正在更新';
    try {
      if (restore) this.update.rollback();
      else await this.update.install((percent: number) => {
        if (this.updating) this.updating = `更新 ${percent}%`;
      });
      this.patched = this.update.installed();
      this.browser.refresh();
      this.getUIContext().getPromptAction().showToast({ message: `已切换至阅读器 ${this.update.version()}` });
    } catch (error) {
      this.getUIContext().getPromptAction().showToast({ message: restore ? '无法恢复内置版本' : (error as Error).message });
    } finally { this.updating = ''; }
  }

  private async checkReader(): Promise<void> {
    if (this.updating) return;
    this.updating = '检查中';
    try {
      const next = await this.update.check();
      if (this.cancelling) return;
      if (!next) {
        this.getUIContext().getPromptAction().showToast({ message: `阅读器 ${this.update.version()} 已是最新版本` });
        return;
      }
      this.getUIContext().showAlertDialog({
        title: '更新书库与阅读器',
        message: `${this.update.version()} → ${next}\n更新后会重新打开书库。已下载的论文、笔记和配对不变。`,
        primaryButton: { value: '稍后', action: () => {} },
        secondaryButton: { value: '下载并更新', action: () => { this.changeReader(false); } }
      });
    } catch (error) {
      this.getUIContext().getPromptAction().showToast({ message: (error as Error).message, duration: 4000 });
    } finally { this.updating = ''; }
  }

  private async pinch(phase: string, scale: number = 1, x: number = 0, y: number = 0): Promise<void> {
    if (this.library || this.cancelling) return;
    try {
      await this.browser.runJavaScript(`window.readerPinch?.('${phase}',${scale},${x},${y})`);
    } catch (error) {
      console.error(`NeoRead: cannot forward touchpad ${phase}: ${(error as Error).message}`);
    }
  }

  aboutToAppear(): void {
    this.update.restore();
    this.patched = this.update.installed();
    this.paired = this.peer.paired();
    this.usb = this.peer.usb();
    if (this.paired && !this.usb) this.connect();
  }

  onPageHide(): void { this.peer.background(); }

  onPageShow(): void { this.peer.foreground(); }

  aboutToDisappear(): void {
    this.cancelling = true;
    this.peer.close();
  }

  private async connect(): Promise<void> {
    if (this.preparing || this.busy || this.state === 'connecting' || this.state === 'connected') return;
    this.connectFailed = false;
    this.preparing = true;
    try {
      await this.peer.connect();
    } catch {
      if (!this.cancelling) this.connectFailed = true;
    } finally {
      this.preparing = false;
    }
  }

  onBackPress(): boolean {
    if (this.showCode) { this.showCode = false; return true; }
    if (this.library && !this.detailsVisible) return false;
    this.browser.runJavaScript('window.goBack()');
    return true;
  }

  private async action(name: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (name === 'switch' || name === 'cancel') {
        this.showCode = false;
        this.cancelling = true;
        if (name === 'cancel') await this.peer.cancelConnect();
        this.connectFailed = false;
        if (name === 'switch') {
          await this.peer.selectUsb(!this.usb);
          this.usb = this.peer.usb();
        }
      } else if (name === 'login' || name === 'copy') {
        await this.peer.login(name === 'copy');
        if (name === 'copy') {
          this.getUIContext().getPromptAction().showToast({ message: '已复制到本机，请粘贴到 Chrome 地址栏打开。请勿分享此链接。' });
        }
      } else {
        if (name === 'pair') {
          await this.peer.scan();
          this.paired = true;
        }
        await this.browser.runJavaScript('window.syncLibrary()');
      }
    } catch (error) {
      this.getUIContext().getPromptAction().showToast({ message: name === 'copy' ? '复制失败，请重新获取链接或用其他设备扫码' :
        name === 'login' ? '无法打开浏览器，请复制登录链接' :
        name === 'pair' && this.usb ? '请在 Mac 运行 USB 直连工具，再扫最新离线书库配对码' :
        name === 'pair' ? '请在 Mac 设置中生成新的离线书库配对码并重新扫码' : '请稍后再试' });
    } finally {
      this.cancelling = false;
      this.busy = false;
    }
  }

  private async fetchAsset(response: WebResourceResponse, path: string, start: number, end: number): Promise<void> {
    try {
      const bytes = await this.peer.read(path, start, end);
      response.setResponseData(bytes);
    } catch (error) {
      response.setResponseCode(502);
      response.setReasonMessage('Offline');
      response.setResponseData((error as Error).message || '无法连接 Mac');
    } finally { response.setResponseIsReady(true); }
  }

  // WebResourceRequest does not expose a POST body. Pull only this outstanding
  // slice from the isolated reader and acknowledge it via the intercepted fetch.
  private async sendSlice(response: WebResourceResponse, path: string): Promise<void> {
    try {
      const raw = await this.browser.runJavaScript('window.tabletSlice');
      const slice = JSON.parse(raw) as string[];
      if (slice.length !== 3 || slice[0] !== path) throw new Error('分片已过期');
      response.setResponseData(await this.peer.upload(path, slice[1], slice[2]));
    } catch (_) {
      response.setResponseCode(400);
      response.setReasonMessage('Invalid slice');
      response.setResponseData('无法从平板读取分片');
    } finally { response.setResponseIsReady(true); }
  }

  private intercept(url: string, method: string): WebResourceResponse {
    const response = new WebResourceResponse();
    const path = url.startsWith(origin) ? url.substring(origin.length) : '';
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    if (method === 'POST' && path.startsWith('tablet/')) {
      response.setResponseMimeType('text/plain');
      response.setResponseIsReady(false);
      this.sendSlice(response, path.substring(6));
      return response;
    }
    const match = /^offline(\/[a-z0-9\/-]+)\?(\d+)-(\d+)$/.exec(path);
    if (match) {
      response.setResponseMimeType('application/octet-stream');
      response.setResponseHeader([{ headerKey: 'Cache-Control', headerValue: 'no-store' }]);
      response.setResponseIsReady(false);
      this.fetchAsset(response, match[1], Number(match[2]), Number(match[3]));
      return response;
    }
    if (/^([\w-]+\/)*[\w-]+\.[\w]+$/.test(path)) {
      try {
        response.setResponseMimeType(types[path.substring(path.lastIndexOf('.') + 1)] || 'application/octet-stream');
        response.setResponseHeader([{ headerKey: 'Cache-Control', headerValue: 'no-store' }]);
        response.setResponseData(this.update.resource(path) ?? this.context.resourceManager.getRawFileContentSync(path).buffer as ArrayBuffer);
        return response;
      } catch (_) { /* Missing packaged resource. Never fall through to the network. */ }
    }
    response.setResponseCode(404);
    response.setReasonMessage('Not Found');
    response.setResponseData('');
    return response;
  }

  private async pick(result: FileSelectorResult): Promise<void> {
    const view = new picker.DocumentViewPicker(this.context);
    try {
      result.handleFileList(await view.select({ maxSelectNumber: 1, fileSuffixFilters: ['.pdf'] }));
    } catch (_) { result.handleFileList([]); }
  }

  build() {
    Column() {
      if (this.library) {
        Row({ space: 10 }) {
          Image($r('app.media.icon')).height(38).width(38).borderRadius(12)
          Text('NeoRead').fontWeight(FontWeight.Bold).fontSize(21).fontColor($r('sys.color.ohos_id_color_text_primary'))
          Blank()
          if (this.busy || (this.preparing && !this.loginUrl)) { LoadingProgress().width(22).height(22) }
          if (this.patched) {
            Button('恢复内置').shelfAction(false).enabled(!this.busy).onClick(() => {
              this.getUIContext().showAlertDialog({
                title: '恢复内置阅读器？',
                message: '移除已下载的阅读器更新，本机书库与配对不变。',
                primaryButton: { value: '取消', action: () => {} },
                secondaryButton: { value: '恢复', action: () => { this.changeReader(true); } }
              });
            })
          }
          Button(this.updating || '检查更新').shelfAction(false).enabled(!this.busy).onClick(() => this.checkReader())
          Button(this.usb ? '切换到无线' : 'USB 直连').shelfAction(false).onClick(() => this.action('switch'))
            .enabled(!this.busy && (!this.preparing || this.state === 'connecting'))
          if (!this.usb && this.state !== 'connected') {
            if (this.loginUrl) {
              Button('其他设备登录').shelfAction(false).onClick(() => { this.showCode = !this.showCode; })
              Button('复制登录链接').shelfAction(false).onClick(() => this.action('copy')).enabled(!this.busy)
              Button('本机登录').shelfAction(true).onClick(() => this.action('login')).enabled(!this.busy)
            } else if (!this.preparing && this.state !== 'connecting') {
              Button(this.connectFailed ? '重新连接' : this.paired ? '连接 Mac' : '连接 Tailscale')
                .shelfAction(true).onClick(() => this.connect()).enabled(!this.busy)
            }
          } else {
            Button(this.paired ? '重新配对' : '扫码配对').shelfAction(!this.paired)
              .onClick(() => this.action('pair')).enabled(!this.busy)
            if (this.paired) { Button('同步书库').shelfAction(true).onClick(() => this.action('sync')).enabled(!this.busy) }
          }
        }.width('100%').height(60).padding({ left: 22, right: 22 }).enabled(!this.syncing && !this.updating)
          .backgroundBlurStyle(BlurStyle.COMPONENT_THIN)
          .transition(TransitionEffect.OPACITY.combine(TransitionEffect.translate({ y: -8 }))
            .animation({ duration: 200, curve: Curve.EaseOut }))
        if (!this.usb && (this.state === 'connecting' || this.connectFailed || this.state === 'connected')) {
          Row({ space: 8 }) {
            Circle().width(7).height(7)
              .fill(this.state === 'connected' ? '#42916F' : this.connectFailed ? '#CA583D' : '#CF963B')
            Text(this.detail)
              .fontSize(13).fontColor($r('sys.color.ohos_id_color_text_secondary')).layoutWeight(1)
            if (this.state === 'connecting') {
              Button('取消连接').shelfAction(false).fontSize(13).height(30).enabled(!this.busy).onClick(() => this.action('cancel'))
            }
          }.width('100%').padding({ left: 24, right: 22, top: 4, bottom: 6 })
            .transition(TransitionEffect.OPACITY.animation({ duration: 180, curve: Curve.EaseOut }))
        }
        if (this.usb && !this.paired) {
          Text('USB 直连 · 插线后在 Mac 运行 NeoRead USB 直连工具，首次使用请扫描 Mac 上的离线书库配对码。')
            .fontSize(14).padding(12).width('100%').fontColor($r('sys.color.ohos_id_color_text_secondary'))
        } else if (this.showCode && this.loginUrl) {
          Column({ space: 10 }) {
            QRCode(this.loginUrl).width(190).height(190).padding(10).backgroundColor(Color.White)
            Text('用可联网的手机扫码，在浏览器登录 Mac 所在的 Tailscale 网络，授权本平板。请勿分享二维码。')
              .fontSize(14).fontColor($r('sys.color.ohos_id_color_text_primary'))
            Button('收起').shelfAction(false).onClick(() => { this.showCode = false; })
          }.padding(16).margin(8).borderRadius(24).backgroundBlurStyle(BlurStyle.COMPONENT_REGULAR)
            .transition(TransitionEffect.OPACITY.combine(TransitionEffect.translate({ y: -10 }))
              .animation({ duration: 220, curve: Curve.EaseOut }))
        }
      }
      Web({ src: origin + 'index.html', controller: this.browser })
        .width('100%').layoutWeight(1).domStorageAccess(true).javaScriptAccess(true).fileAccess(false)
        .enabled(!this.updating)
        .zoomAccess(false).attributeModifier(this.zoomPolicy)
        .parallelGesture(PinchGesture().allowedTypes([SourceTool.TOUCHPAD])
          .onActionStart(e => this.pinch('start', e.scale, e.pinchCenterX, e.pinchCenterY))
          .onActionUpdate(e => this.pinch('update', e.scale))
          .onActionEnd(() => this.pinch('end'))
          .onActionCancel(() => this.pinch('cancel')))
        .onInterceptRequest(event => this.intercept(event.request.getRequestUrl(), event.request.getRequestMethod()))
        .onOverrideUrlLoading(request => request.getRequestUrl() !== origin + 'index.html')
        .onTitleReceive(event => {
          this.syncing = event.title === 'NeoRead · 同步';
          this.detailsVisible = event.title === 'NeoRead · 详情';
          this.library = this.syncing || this.detailsVisible || event.title === 'NeoRead';
        })
        .onShowFileSelector(event => { this.pick(event.result); return true; })
    }.height('100%').width('100%').backgroundColor($r('sys.color.ohos_id_color_background'))
  }
}
