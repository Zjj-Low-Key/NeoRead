import AppKit
import Darwin
import IOKit.pwr_mgt

struct Event: Decodable {
    let type: String
    let state: String?
    let host: String?
    let login: String?
    let image: String?
    let text: String?
    let devices: [Phone]?
    let updateState: String?
    let version: String?
    let build: Int?
    let path: String?
}

@MainActor final class Companion: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private let dashboard = CompanionDashboard()
    private var updateBuild: Int?
    private var requestedUpdate: Int?
    private var lastUpdateCheck = Date.distantPast
    private var installedUpdate = false
    private var updateTimer: Timer?
    private var loginURL: URL?
    private var child: Process?
    private var command: FileHandle?
    private var output: FileHandle?
    private var restartAfterExit = false
    private var generation = UUID()
    private var allowance: IOPMAssertionID = 0
    private var data = Data()

    func applicationDidFinishLaunching(_ note: Notification) {
        signal(SIGPIPE, SIG_IGN)
        installMenu()
        window = NSWindow(contentRect: NSRect(origin: .zero, size: CompanionDashboard.initialSize),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.contentMinSize = CompanionDashboard.minimumSize
        window.backgroundColor = DeskInk.canvas
        window.title = "NeoRead 伴侣"
        window.delegate = self
        window.contentView = dashboard
        let controls: [(NSControl, Selector)] = [(dashboard.login, #selector(logIn)), (dashboard.pair, #selector(pair)),
                                 (dashboard.retry, #selector(restart)), (dashboard.openLibrary, #selector(openNeoRead)),
                                 (dashboard.sleepToggle, #selector(toggleSleep)), (dashboard.update, #selector(updatePressed))]
        for (button, action) in controls {
            button.target = self; button.action = action
        }
        dashboard.sleepToggle.state = UserDefaults.standard.bool(forKey: "keepAwake") ? .on : .off
        toggleSleep()
        applyPhones([])
        showQR(nil)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        start()
        updateTimer = Timer.scheduledTimer(withTimeInterval: 30 * 60, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.checkUpdate(manual: false) }
        }
        updateTimer?.tolerance = 90
    }

    private func installMenu() {
        let bar = NSMenu()
        let app = NSMenuItem()
        bar.addItem(app)
        let menu = NSMenu(title: "NeoRead 伴侣")
        menu.addItem(withTitle: "关于 NeoRead 伴侣", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 NeoRead 伴侣", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        app.submenu = menu
        NSApp.mainMenu = bar
    }

    private func start() {
        guard child == nil, let path = Bundle.main.resourceURL else { return }
        generation = UUID()
        let ticket = generation
        data.removeAll()
        let process = Process(), to = Pipe(), from = Pipe()
        process.executableURL = path.appendingPathComponent("runtime/node")
        process.arguments = [path.appendingPathComponent("bridge.cjs").path, path.appendingPathComponent("runtime/neoread-tailnet").path]
        process.environment = ProcessInfo.processInfo.environment.filter { key, _ in
            !key.hasPrefix("NODE_") && !key.hasPrefix("DYLD_")
        }
        process.standardInput = to
        process.standardOutput = from
        process.standardError = FileHandle.nullDevice
        child = process
        command = to.fileHandleForWriting
        output = from.fileHandleForReading
        let read = from.fileHandleForReading
        read.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            if chunk.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { [weak self] in
                if self?.generation == ticket { self?.consume(chunk) }
            }
        }
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.generation == ticket else { return }
                self.closePipes()
                self.child = nil
                if !self.installedUpdate {
                    self.requestedUpdate = nil
                    self.dashboard.update.isEnabled = true
                    self.dashboard.updateStatus.stringValue = "重新连接伴侣后可再检查更新。"
                    if self.restartAfterExit { self.restartAfterExit = false; self.start(); return }
                }
                self.showFailure()
            }
        }
        dashboard.showConnection(.connecting)
        lastUpdateCheck = .distantPast
        do { try process.run(); checkUpdate(manual: false) }
        catch { closePipes(); child = nil; showFailure() }
    }

    private func send(_ line: String) {
        do { try command?.write(contentsOf: Data((line + "\n").utf8)) }
        catch { showFailure() }
    }

    private func consume(_ incoming: Data) {
        data.append(incoming)
        while let end = data.firstIndex(of: 10) {
            let line = Data(data[..<end]); data.removeSubrange(...end)
            if let event = try? JSONDecoder().decode(Event.self, from: line) { receive(event) }
        }
        if data.count > 1_000_000 { data.removeAll(); showFailure(); send("stop") }
    }

    private func receive(_ event: Event) {
        switch event.type {
        case "network":
            loginURL = nil
            if let raw = event.login, let url = URL(string: raw), url.scheme == "https", url.host == "login.tailscale.com",
               url.port == nil, url.user == nil, url.password == nil, url.path.hasPrefix("/a/") { loginURL = url }
            let state = DashboardConnection(bridgeState: event.state, host: event.host, hasLoginURL: loginURL != nil)
            dashboard.showConnection(state)
            if state.address == nil { showQR(nil) }
        case "devices": applyPhones(event.devices ?? [])
        case "qr": showQR(event.image)
        case "notice":
            dashboard.showNotice(event.text)
        case "update": showUpdate(event)
        case "update-file": installUpdate(event)
        case "update-error":
            requestedUpdate = nil
            updateBuild = nil
            dashboard.update.isEnabled = true
            dashboard.update.title = "检查更新"
            dashboard.updateStatus.stringValue = event.text ?? "更新下载未完成，请重试。"
        case "failure": showFailure()
        default: break
        }
    }

    private func showQR(_ base64: String?) {
        let image = base64.flatMap { Data(base64Encoded: $0) }.flatMap { NSImage(data: $0) }
        dashboard.showInvitation(image, on: window)
        dashboard.showNotice(nil)
    }

    private func applyPhones(_ list: [Phone]) {
        dashboard.showDevices(list, target: self, remove: #selector(removePhone(_:)))
    }

    private func showFailure() {
        loginURL = nil
        dashboard.showConnection(.unavailable)
        showQR(nil)
    }

    private func closePipes() {
        output?.readabilityHandler = nil
        try? command?.close()
        try? output?.close()
        output = nil
        command = nil
    }

    private var currentBuild: Int { Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0 }

    private func checkUpdate(manual: Bool) {
        guard requestedUpdate == nil, !installedUpdate, window != nil, dashboard.update.isEnabled,
              command != nil, manual || Date().timeIntervalSince(lastUpdateCheck) > 10 * 60 else { return }
        lastUpdateCheck = Date()
        dashboard.update.isEnabled = false
        if manual || updateBuild == nil { dashboard.updateStatus.stringValue = "正在检查私有发布…" }
        send(manual ? "update-refresh" : "update-check")
    }

    func applicationDidBecomeActive(_ notification: Notification) { checkUpdate(manual: false) }

    private func showUpdate(_ event: Event) {
        guard requestedUpdate == nil, !installedUpdate else { return }
        dashboard.update.isEnabled = true
        if let build = event.build, build > currentBuild, let version = event.version {
            updateBuild = build
            dashboard.update.title = "更新到 \(version)"
            dashboard.updateStatus.stringValue = event.updateState == "cached" ? "GitHub 暂不可用 · 显示上次核验的版本" : "有新版本可安装"
        } else {
            updateBuild = nil
            dashboard.update.title = "检查更新"
            switch event.updateState {
            case "online": dashboard.updateStatus.stringValue = "已是最新版本"
            case "credentials", "access": dashboard.updateStatus.stringValue = "Mac 未授权读取私有发布，请检查 GitHub 登录。"
            default: dashboard.updateStatus.stringValue = "暂时无法检查 GitHub 更新；阅读不受影响。"
            }
        }
    }

    @objc private func updatePressed() {
        guard let build = updateBuild else { checkUpdate(manual: true); return }
        guard requestedUpdate == nil, command != nil, !installedUpdate else { return }
        let alert = NSAlert()
        alert.messageText = "下载并安装 NeoRead 伴侣更新？"
        alert.informativeText = "更新会短暂重启 Mac 伴侣，不修改 NeoRead 书库和已配对的设备。"
        alert.addButton(withTitle: "下载并安装")
        alert.addButton(withTitle: "稍后")
        alert.beginSheetModal(for: window) { [weak self] value in
            guard let self, value == .alertFirstButtonReturn, self.command != nil else { return }
            self.requestedUpdate = build
            self.dashboard.update.isEnabled = false
            self.dashboard.updateStatus.stringValue = "正在下载并验证安装包…"
            self.send("update-download \(build)")
        }
    }

    private func installUpdate(_ event: Event) {
        guard let path = event.path, let version = event.version, let build = event.build,
              build == requestedUpdate, build > currentBuild, path.hasSuffix(".dmg") else { return }
        let image = URL(fileURLWithPath: path), installed = Bundle.main.bundleURL
        dashboard.updateStatus.stringValue = "正在安装已校验的更新…"
        Task { [weak self] in
            let result = await Task.detached(priority: .userInitiated) { () -> Result<Bool, Error> in
                Result { try UpdateInstaller.replaceInstalledApp(from: image, installed: installed, version: version, build: build) }
            }.value
            guard let self else { return }
            self.requestedUpdate = nil
            switch result {
            case .success(true):
                self.installedUpdate = true
                do { try UpdateInstaller.restart(installed); NSApp.terminate(nil) }
                catch { self.dashboard.updateStatus.stringValue = "新版已安装；请退出后重新打开。" }
            case .success(false):
                self.dashboard.update.isEnabled = true
                self.dashboard.updateStatus.stringValue = "已打开安装包，请拖到「应用程序」中替换。"
                NSWorkspace.shared.open(image)
            case .failure:
                self.dashboard.update.isEnabled = true
                self.dashboard.updateStatus.stringValue = "安装未完成，未替换原应用。请稍后重试。"
            }
        }
    }

    @objc private func pair() {
        let alert = NSAlert()
        alert.messageText = "授予这部手机哪种权限？"
        alert.informativeText = "「仅在线阅读」不允许下载原件。「允许离线副本」可将论文 PDF、已保存的译文、插图和笔记下载到手机。撤销配对只能阻止之后的访问，不能远程清除已经下载的内容。二维码仅一次有效，两分钟后过期。"
        alert.addButton(withTitle: "仅在线阅读")
        alert.addButton(withTitle: "允许离线副本")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { [weak self] choice in
            if choice == .alertFirstButtonReturn { self?.send("pair") }
            if choice == .alertSecondButtonReturn { self?.send("pair-offline") }
        }
    }
    @objc private func logIn() {
        if let url = loginURL { NSWorkspace.shared.open(url) }
        else { send("login") }
    }
    @objc private func restart() {
        if child != nil {
            restartAfterExit = true
            dashboard.showConnection(.connecting)
            send("stop")
        } else { start() }
    }
    @objc private func removePhone(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue else { return }
        let alert = NSAlert()
        alert.messageText = "移除此手机的访问权限？"
        alert.informativeText = "手机将不能再从 Mac 同步，除非重新扫码。已下载的离线副本不会被远程清除；可在手机上解除配对以清理。"
        alert.addButton(withTitle: "移除设备")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { [weak self] value in
            if value == .alertFirstButtonReturn { self?.send("remove \(id)") }
        }
    }
    @objc private func openNeoRead() {
        let workspace = NSWorkspace.shared
        if let url = workspace.urlForApplication(withBundleIdentifier: "io.github.zjj-low-key.neoread-workspace")
            ?? workspace.urlForApplication(withBundleIdentifier: "io.github.cynicalight.neoread") {
            NSWorkspace.shared.openApplication(at: url, configuration: .init()) { _, _ in }
        } else {
            let alert = NSAlert()
            alert.messageText = "未找到 NeoRead"
            alert.informativeText = "请从「应用程序」打开 NeoRead。伴侣不会新建或移动书库。"
            alert.beginSheetModal(for: window)
        }
    }
    @objc private func toggleSleep() {
        if dashboard.sleepToggle.state == .on {
            if allowance == 0 {
                let result = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                    IOPMAssertionLevel(kIOPMAssertionLevelOn), "NeoRead 伴侣正在提供跨网阅读" as CFString, &allowance)
                if result != kIOReturnSuccess { dashboard.sleepToggle.state = .off; allowance = 0 }
            }
        } else if allowance != 0 { IOPMAssertionRelease(allowance); allowance = 0 }
        UserDefaults.standard.set(dashboard.sleepToggle.state == .on, forKey: "keepAwake")
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        updateTimer?.invalidate()
        generation = UUID()
        send("stop")
        closePipes()
        if allowance != 0 { IOPMAssertionRelease(allowance) }
    }
}

@main struct MacApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = Companion()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}
