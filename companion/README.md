# NeoRead 伴侣 0.12.0

Android 可把 Mac 论文库下载到手机，断网时也能阅读已解析的正文、译文和插图。手机不提供整篇原 PDF、笔记或批注的查看入口；已有笔记和批注不受影响。Mac 是书库的主副本；下载与同步本身不解析论文、不调用模型，也不需要购买服务器。

## MatePad 更新

从 1.3.0 开始，在书库顶部点「检查更新」，确认后可通过网络直接更新书库和阅读器，不要求 Mac 在线或已配对。下载失败或签名不通过时保留当前版本；更新后可点「恢复内置」退回安装包自带版本。本机论文与配对不变。旧版首次升级和涉及鸿蒙原生能力的整包升级，仍需用原签名在 Mac 上覆盖安装，不要先卸载。

## 连接

### 推荐：Mac App 与安卓内置 Tailscale

1. 打开个人版 **NeoRead → 设置 → 论文 → 手机离线书库** 并启用连接，不必再启动单独的 Mac 伴侣。也可单独使用新版 Mac 伴侣，但不要同时启用两个连接服务。Android 8 或更新版本、64 位 ARM / x86 和近期 Android System WebView 可用。
2. Mac 和手机分别按提示在浏览器授权 Tailscale，加入**同一个私网**。如果启用了设备审批，请先批准两台设备。
3. 在 Mac 明确允许手机保存**离线副本**后生成二维码，使用 Android 伴侣扫码。邀请码两分钟内仅能使用一次。已配对的旧手机仍可在线阅读；下载原件前需要重新获得离线授权。
4. 首次点同步会下载书目和论文文件，先确认手机空间充足。以后从手机本地打开，只有主动同步才拉取 Mac 的变动；文件没变就不重新下载。同步、在线问答和请求桌面处理时，Mac 需开机、NeoRead 正在运行且私网可达。离线阅读不需要满足这些条件。
5. 下载中断或关掉手机 App 后，重新点「同步」即可。同一配对和书库里，已校验的文件不重传；正在下载的文件从保留下来的位置继续。较旧的 Mac 如果不支持续传，只重下这个文件。只有所有必需文件均校验成功，手机才切换到新版书库；否则仍可读上次完整下载的版本。

设备列表表示「已授权」，不是「当前在线」。撤销设备会阻止之后的同步，不会远程擦除已下载的文件。要清除手机副本，在手机上解除配对；换书库或 Mac 时不要把旧副本当作新书库。

MatePad 可在「导入论文」提交 PDF、链接、DOI、arXiv 编号或标题。出门前，在 Mac「设置 → 手机离线书库 → 已配对设备」为这台平板开启「直接导入」。此后 Mac 不再逐篇询问，会加入当前论文库并自动处理，可能消耗翻译额度。平板自动接收结果。保持 Mac 唤醒、联网并运行 NeoRead；不需要人在旁边。取消勾选可停止后续导入，已提交的任务不会因此取消。新设备或换书库需要单独授权。

两端都内置 [Tailscale 用户态引擎](https://tailscale.com/docs/features/tsnet)，无需另外安装 Tailscale、设置系统 VPN 或使用 Quick Tunnel。只有伴侣的书库连接走这个私网；不公开书库，也不启用 Funnel。两端仍需能连接 Tailscale；如果无法打洞，可由 Tailscale 中继转发。若私网设备授权过期，需要在官方页面重新授权；只要原节点及应用配对还在，不用重新扫 NeoRead 码。删除 Mac 私网节点、清除应用数据或撤销书库配对后则可能需要重新配对。

Mac 安装包包含 Node.js 和私网引擎，不需要打开终端或另外安装开发工具。本机测试包未经过 Apple 公证，从其他机器下载时可能需要在「系统设置 → 隐私与安全性」里单独允许此 App；不需要关闭全局安全设置。安卓同签名测试版可覆盖安装；已在隔离模拟器从 0.7.2 升到 0.8.0，原有配对保留。首次从旧连接方式迁到内置 Tailscale，需要在新模式扫一次；如果 Android 提示安装签名不匹配，保留旧 App 和配对，不要先卸载。

### 备用跨网：Cloudflare Quick Tunnel

1. 保持 Mac 上的 NeoRead 打开，双击 `打开跨网配对.command`。它会用 Mac 上的 `cloudflared` 启动 [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) 并打开本机配对页。
2. 首次在网页点「生成二维码」，用 0.3.0 或更新的安卓伴侣扫码。域名本身不能给新设备授权。手机换 Wi-Fi／移动数据不需要重新配对。
3. 隧道重建后如果地址变化，从 Mac 的配对页复制当前 `trycloudflare.com` 地址，或请能操作这台 Mac 的 Agent 在项目目录执行 `node desktop/main.mjs --address`。只发地址即可，**不要发送配对码、二维码或密钥**。已配对的 App 可在连接失败页点「更新公网地址」（文库左侧栏底部也能打开此入口）；确认仍是原 Mac 后才会保存新地址，设备权限和问答记录不变。

Quick Tunnel 是无可用性保证的测试服务，每次重建会换地址。终端窗口、伴侣和 NeoRead 必须保持运行；Mac 休眠或关闭窗口时不可访问。在启动伴侣的终端按 `Control+C` 会一并关闭本次公网入口。Cloudflare 只转发内层已加密的 TLS 字节，不接触论文、译文、问答或设备凭据的明文；Mac 配对页和 NeoRead 原生接口不在隧道内。用浏览器直接打开临时地址看不到书库。

### 其他连接方式

- **同一 Wi-Fi：** 使用 `打开配对.command` 或 `npm run desktop`；已有且地址未变的局域网配对可继续使用。
- **原 Tailscale 私网：** 若两端已有 Tailscale，可在项目目录用 `npm run desktop -- --remote` 启动，沿用以前的配对；不使用 Funnel 或路由器端口转发。

不同模式的授权名单独立，手机只保留当前一个配对。旧脚本需要 Mac 上的 Node.js 22.12 或更新版本，第一次启动前运行 `npm ci`。只有 Quick Tunnel 模式需要 Mac 安装 `cloudflared`，不会改写现有 Cloudflare 配置。

## 应用内更新

- 首次从旧私有渠道迁移，请从[公开 Releases](https://github.com/Zjj-Low-Key/NeoRead/releases) 手动安装新版 Mac 工作台或独立 Mac 伴侣。此后检查更新直接读取公开 Release，不需要 GitHub 账号；Android 仍通过已配对的 Mac 接收已签名的版本清单和 APK。
- Mac 伴侣启动或回到前台时会检查，主窗口也可点「检查更新」。有新版时点「更新到 …」并确认。如果 App 位于「应用程序」且当前账号可替换它，会安装并重新打开；如果不能自动替换，会打开已校验的 DMG。这里更新的是 **NeoRead 伴侣**，不是原来的 NeoRead。
- 手机可在连接管理入口手动检查应用更新。它只向已配对的 Mac 查版本和下载，不访问 GitHub，也不需要 GitHub 账号。第一次在伴侣内安装时，安卓可能要求允许该 App 安装应用；返回后由系统确认。打开离线文库不需要先检查更新。
- Mac 校验发布清单签名和文件的 SHA-256 后才会安装或转交 APK；网络不可达时仍可使用此前核验的缓存。发布凭据和签名私钥只在发布者的 Mac 上使用。

## 文库与阅读

- 文库首页可直接切换「全部／在读／星标」；左上角分类侧栏保留其他阅读状态、Mac 分类树和连接管理。搜索支持组合标题、译名、作者或标签关键词；切换分类时保留关键词。长列表每次显示至多 40 篇，可继续加载；本次打开论文再返回，保留筛选、搜索、展开的分类和列表位置。重新配对不沿用上一台 Mac 的浏览状态。
- 星标和阅读状态只读同步自 Mac；缺少状态的论文不会被当作未读。从旧版升级后重开 Mac 伴侣即可提供阅读状态，无需重新配对。
- 阅读页右上角的目录按钮按已载入的章节或原文页码跳转。没有识别到标题时仍可按页定位；尚未返回正文的页不会列成可跳转目的地。跳转不提交新的解析、翻译或问答。
- 英文原文在词间换行，只有整词宽于阅读列时才在词内断开。手机重排会复原可确认的 PDF 行末断词，保留真正的复合词连字符，不改动原 PDF 或已存译文。同一原段内的普通译句连成一段。双语模式下，可对齐的长段按完整句子分组，每组原文后紧跟译文；对不齐时保留整段。
- 长公式和表格可横滑，不会为塞进窄栏而缩小；公式编号留在右侧，不盖住公式。可用 `Aa` 调整字号或点放大按钮。下载的 PDF 仍用于高清图表：点插图、表格或公式图片可放大该区域，但不能切到整页或翻页。版次或坐标无法确认时只显示同步的缩略图。

1. 打开论文直接读重排正文。只有没有正文，或在「双语／译文」模式下还有段落缺译时，才显示「在 Mac 处理」；在「原文」模式下不会单为缺译显示按钮。点击才请求 Mac 处理，可能消耗桌面模型额度。若提示主 PDF 已更换，应先在 Mac 确认并解析新稿，再同步手机。
2. 解析时显示 Mac 上的进度；有解析结果后可以先读原文。翻译过程中同步已保存的段落；手机核对并加载当前正文和完整译文后才结束进度。只有部分段落有译文时，保留已保存内容并提示补齐。显式暂停的论文保留原状态，失败的可点「重试处理」；缺少模型设置则到 Mac 的 NeoRead 检查。返回文库、手机断线不取消 Mac 已接收的任务。断线恢复后可点「同步状态」；该操作只读，不重复提交。如果在解析阶段退出了 Mac 桥接，重新打开该论文以接续未提交的翻译阶段。
3. `Aa` 可调整背景（默认护眼绿）、字号、字体及双语／译文／原文。底部提问使用电脑的 NeoRead Agent。下滑收起问答浮层不会停止回答；显式「停止回答」才取消。问答断线先同步，不自动重发。

在个人版 NeoRead 的 Mac 端完成生成后，手机点击「同步论文库」。侧栏中的「数学知识」和「经典论文」默认打开北京时间当天的离线笔记；可按日期切换，或在「总览」搜索往期。笔记、公式和已归档的配图保存在手机；当天尚未同步时不会以旧笔记代替。研习不在手机上调用 Agent。

手机只从 Mac 拉取论文库，不回写或删除 Mac 上的文献；不镜像整个桌面数据库。图书库 PDF、EPUB、私人对话和账号凭据不在离线同步范围内。

## 权限与验证

二维码不要转发。旧的只读配对不授予下载整库原件的权限；只有在 Mac 明确授予离线权限、通过内置私网配对的手机才可下载原件。手机固定校验 Mac 证书，配对凭据用 Android Keystore 加密，离线副本保存在 App 私有空间。Mac 不向手机转交模型密钥或通用 API 令牌；桥接通过受限的本机接口读取文件，不让手机直接打开 SQLite。撤权不撤回已下载的副本，也不取消已经交给 Mac 的任务。若移动过书库，可用 `NEOREAD_DATA` 指定目录（不是数据库文件）。

## 前端模块边界

- `reader/app.mjs` 负责屏幕切换和当前论文的处理、结果同步；`transport.mjs` 封装 WebView 消息、取消订阅、只读请求和流式解码。
- `library-model.mjs` 对一份 Mac 文库快照建立筛选、分类计数和搜索索引；`library-view.mjs` 渲染卡片与分类，并持有本次会话的浏览位置。索引和位置不写入本地存储。
- `navigation.mjs` 从当前重排块生成章节、页码，`reflow.mjs` 只负责正文顺序与安全渲染。
- 在 Mac 端，`mac/DashboardState.swift` 将桥接事件映射为连接状态与提示，`DashboardStyle.swift` 定义深浅色和原生视觉组件，`CompanionDashboard.swift` 负责窗口内容和列表布局。`mac/App.swift` 保留桥接进程、私网授权校验、设备操作和更新生命周期。

## 从源码构建

需要 Go 1.27.4、Node.js 22.12+、Python 3。安卓另外需要 JDK 17、Gradle 8.11.1、Android SDK Platform 35 和 NDK r28c；将 Go、两个移动端绑定工具及 Java 放入构建环境。Mac 需要 Xcode 命令行工具、ImageMagick，以及预先校验并解压的 Node.js 24 Darwin arm64 发布包。构建后的 App 不需要这些开发工具。

```sh
npm ci
npm test
go install golang.org/x/mobile/cmd/gomobile@v0.0.0-20261117202452-47699113848a golang.org/x/mobile/cmd/gobind@v0.0.0-20261117202452-47699113848a
export PATH="${GOBIN:-$(go env GOPATH)/bin}:$PATH"
ANDROID_HOME=/path/to/android/sdk ANDROID_NDK_HOME=/path/to/ndk gradle :android:assembleDebug
NODE_MAC_DIST=/path/to/node-v24-darwin-arm64 bash scripts/build-mac.sh
(cd tailnet && go test -tags ts_omit_logtail,ts_omit_ssh,ts_omit_webclient,ts_omit_acme,ts_omit_taildrop,ts_omit_portmapper ./...)
```

Mac 的图形登录会话中运行 `bash scripts/smoke-mac-dashboard.sh` 可检查原生面板，不启动桥接进程、不访问真实设备或书库。可选传入截图目录和构建得到的 App 路径，导出使用合成设备的浅色、深色与首次授权截图。

已配置 Python Playwright 和 Chromium 的开发机还可运行 `npm run build:reader`，再运行 `python3 scripts/smoke-reader.py`（系统浏览器可通过 `--chrome /path/to/chrome` 指定）。它用 128 篇合成论文验证分批列表、搜索、返回位置及目录跳转，拦截所有页面请求，不连接真实书库；`--shots <目录>` 可保存界面截图。

### 窄屏与离线图表复测

1. 使用上述合成阅读数据，在 320 和 360 像素宽的视口打开论文，将 `Aa` 字号调到 25。在 (2)、(3)、(4) 的公式区域向右横滑：编号不动，末项 `W` 可完整滚入视野，页面本身不横移；嵌套矩阵不拆开。普通英文单词随整词换行，短行内公式仍跟随句子，过宽的行内公式另起一行并可横滑。
2. 在无旧书库或配对的**隔离 Android 模拟器**安装调试和测试 APK，用 `adb -s <模拟器> shell am instrument -w -e fixture synthetic-offline app.neoread.companion.test/app.neoread.companion.OfflineSeedInstrumentation` 准备三份合成论文。关闭模拟器网络后再打开应用，不用连接 Mac。
3. 打开 `Synthetic Offline Paper`：阅读页没有原 PDF、笔记批注或 Mac 处理按钮。点图片后应进入高清图表，只能缩放和拖动图表，不能查看整页或翻页。放大后可辨认 `PDF-only: thin ticks and label 1`；返回继续读正文。
4. 打开 `Synthetic Stale Layout` 和 `Synthetic Legacy Layout`：两者点图都应显示缩略图，不得套用旧坐标或跳到原 PDF。旧版重排应提示先在 Mac 确认现稿。原 PDF 本身只有低分辨率位图时，放大不会产生额外细节。

### 发布新版与旧更新渠道

本 fork 的修复交付以公开 Release 为准：每修复一个问题，先运行相关测试，再递增版本、同步源码、发布签名安装包，并验证匿名下载及应用内更新清单。不要只推送提交或停在本机安装。

两端在 `Zjj-Low-Key/NeoRead` 的 `feature/reading-workspace` 分支维护。普通 push 不发布更新。发版时递增桌面版本和内部更新序号；如修改伴侣，同步递增 Android、独立 Mac 伴侣和 npm 的版本，并保留原签名。完成构建、测试并提交源码后，在仓库根目录运行 `bash companion/scripts/publish-release.sh <安装包目录> <发布说明.txt>`。目录中应有 `NeoRead-<桌面版本>-mac-arm64.dmg`、`NeoRead-Companion-<伴侣版本>-arm64.dmg` 和 `NeoRead-Companion-<伴侣版本>-test.apk`。设置 `JAVA_HOME`、`APK_BUILD_TOOLS`；桌面 App 默认从 `release/workspace/mac-arm64/NeoRead.app` 取。命令推送当前提交和数字版本标签，生成签名清单和更新 ZIP，核验 GitHub 附件摘要后公开 Release。不要上传用户配置、书库、私钥或工具缓存。

MatePad：递增应用版本和版本号，先构建阅读器及 HAP，再运行 `node companion/harmony/prepare-update.mjs <安装包目录> <数字版本标签或 harmony-v版本>`。把生成的 `neoread-matepad.bin`、`neoread-matepad.zlib` 和 `neoread-matepad.json` 随该标签发布。确认发布成功后运行 `bash companion/harmony/publish-update.sh <标签>` 更新平板检查入口。不要发布本机设备签名的调试 HAP。原生接口、PDF worker 或字体等随包资源不兼容时，必须同时提高 `bundle.mjs` 中的 `shell` 版本。

发布签名私钥与 Android 密钥库保存在 Mac 的 `~/Library/Application Support/NeoRead Companion Publisher/`，不随源码同步；请做加密备份。不要把这两份密钥传入仓库、CI 日志或安装包。

本项目为独立测试版，参考 [NeoRead 公开接口](https://github.com/cynicalight/NeoRead/blob/main/docs/openapi.yaml) 与 [DS Bot 的扫码和设备撤销交互](https://github.com/Fei-Craft/DS-Bot/tree/main/link)，不使用 DS Bot 的中转。
