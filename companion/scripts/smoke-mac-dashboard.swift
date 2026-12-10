// Compile with the three dashboard sources, not the application delegate. No bridge, real devices,
// update service, defaults, or power assertion is touched by this AppKit interaction test.
import AppKit

@MainActor private final class Actions: NSObject {
    var lastDevice: String?
    @objc func remove(_ sender: NSButton) { lastDevice = sender.identifier?.rawValue }
}

@main @MainActor struct DashboardSmoke {
    static func check(_ ok: @autoclosure () -> Bool, _ message: String) {
        guard ok() else { FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8)); exit(1) }
    }
    static func descendants(_ root: NSView) -> [NSView] { [root] + root.subviews.flatMap { descendants($0) } }
    static func main() throws {
        let app = NSApplication.shared; app.setActivationPolicy(.accessory); app.finishLaunching()
        let args = Array(CommandLine.arguments.dropFirst())
        let icon = args.first.flatMap { NSImage(contentsOfFile: $0) }
        let view = CompanionDashboard(version: args.count > 1 ? args[1] : nil, icon: icon)
        let win = NSWindow(contentRect: NSRect(origin: NSPoint(x: -8192, y: -8192), size: CompanionDashboard.initialSize),
                           styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        win.isReleasedWhenClosed = false; win.title = "NeoRead 伴侣"; win.contentView = view; win.orderBack(nil)
        defer { win.orderOut(nil) }
        let target = Actions(), select = #selector(Actions.remove(_:))
        let list = descendants(view).first { $0.identifier?.rawValue == "device-list" } as! NSScrollView
        func button(_ id: String) -> NSButton { descendants(list).compactMap { $0 as? NSButton }.first { $0.identifier?.rawValue == id }! }
        func has(_ text: String) -> Bool { descendants(view).compactMap { $0 as? NSTextField }.contains { $0.stringValue == text && !$0.isHiddenOrHasHiddenAncestor } }
        func frame(_ item: NSView) -> NSRect { view.convert(item.bounds, from: item) }
        func visible(_ item: NSView) -> Bool { !item.isHiddenOrHasHiddenAncestor && item.bounds.width > 1 && item.bounds.height > 1 && view.bounds.insetBy(dx: -1, dy: -1).contains(frame(item)) }
        func settle() { win.contentView?.superview?.layoutSubtreeIfNeeded(); view.layoutSubtreeIfNeeded(); win.displayIfNeeded() }
        func fits(_ controls: [NSView]) { settle(); for item in controls { check(visible(item), "\(item.className) lies outside \(view.bounds) at \(frame(item))") } }
        func state(_ connection: DashboardConnection, _ expected: NSButton?) {
            view.showConnection(connection); settle(); check(has(connection.headline), "missing headline: \(connection)")
            for b in [view.login, view.pair, view.retry] { check((!b.isHiddenOrHasHiddenAncestor) == (b === expected), "wrong visible action: \(b.title) for \(connection)") }
            fits([view.openLibrary, view.sleepToggle, view.update] + (expected.map { [$0] } ?? []))
        }
        func snapshot(_ appearance: NSAppearance.Name, _ file: String) throws {
            guard args.count > 2 else { return }
            win.appearance = NSAppearance(named: appearance); view.displayIfNeeded(); settle()
            guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw CocoaError(.fileWriteUnknown) }
            view.cacheDisplay(in: view.bounds, to: rep)
            let dest = URL(fileURLWithPath: args[2], isDirectory: true); try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
            try rep.representation(using: .png, properties: [:])!.write(to: dest.appendingPathComponent(file))
        }
        win.setContentSize(CompanionDashboard.minimumSize)
        let ready = DashboardConnection(bridgeState: "Running", host: "100.64.0.42", hasLoginURL: false)
        check(ready == .ready(host:"100.64.0.42"), "ready requires bridge address")
        check(DashboardConnection(bridgeState:"Running",host:nil,hasLoginURL:false) == .connecting, "no ready state before address")
        check(DashboardConnection(bridgeState:"FutureState",host:"100.64.0.42",hasLoginURL:false) == .connecting, "unknown state cannot authorize pairing")
        view.showDevices([], target: target, remove: select); state(.connecting, nil)
        state(.init(bridgeState:"NeedsLogin",host:nil,hasLoginURL:false), view.login); check(view.login.title == "获取授权链接", "no link yet")
        state(.init(bridgeState:"NeedsLogin",host:nil,hasLoginURL:true), view.login); check(view.login.title == "在浏览器授权 Mac", "validated link ready")
        check(has("还没有配对的手机") && has("0 台"), "empty list should explain next step")
        try snapshot(.aqua, "compact-first-use.png")
        state(.init(bridgeState:"NeedsMachineAuth",host:nil,hasLoginURL:false), nil); state(ready, view.pair)
        state(.init(bridgeState:"Unavailable",host:nil,hasLoginURL:false), view.retry); check(!has("本机地址  100.64.0.42"), "stale address after disconnect")
        print("PASS state transitions, current actions, empty state and minimum-size layout")
        let many = (1...18).map { i in Phone(id: "device-\(i)", name: i == 18 ? String(repeating:"长设备名称", count:18) : "测试手机 \(i)", pairedAt: "2026-12-02T12:00:00Z") }
        state(ready, view.pair); view.showDevices(many, target: target, remove: select)
        view.updateStatus.stringValue = "Mac 未授权读取私有发布，请检查 GitHub 登录。"; view.showNotice("无法生成二维码。请重试。")
        fits([view.pair, view.sleepToggle, view.update, view.updateStatus]); check(has("18 台") && has("无法生成二维码。请重试。"), "device counter and notice")
        func inList(_ v: NSView) -> Bool { list.contentView.bounds.contains(list.contentView.convert(v.bounds, from: v)) }
        let last = button("device-18"); check(inList(button("device-1")) && !inList(last), "long list should start at top")
        last.scrollToVisible(last.bounds); settle(); check(inList(last), "could not scroll to last revoke button")
        check(win.makeFirstResponder(last), "remove must be keyboard focusable")
        last.performClick(nil); check(target.lastDevice == "device-18", "action must address the selected device")
        let scroll = list.contentView.bounds.origin; view.showDevices(many, target: target, remove: select); settle()
        check(button("device-18") === last && scroll == list.contentView.bounds.origin && win.firstResponder === last, "identical snapshot should keep scroll and focus")
        print("PASS 18 devices, very long names, retained scroll/focus and correct revoke identifier")
        win.setContentSize(CompanionDashboard.initialSize); view.showNotice(nil); view.updateStatus.stringValue = "已是最新版本"
        let two = [Phone(id:"a",name:"Pixel 9",pairedAt:"2026-11-27"), Phone(id:"b",name:"阅读平板",pairedAt:"2026-12-02")]
        view.showDevices(two, target:target, remove:select); settle(); check(inList(button("a")) && inList(button("b")), "short list after shrink")
        let date = descendants(list).compactMap { $0 as? NSTextField }.first { $0.stringValue.hasPrefix("配对于 ") }!
        check(date.frame.width + 1 >= date.intrinsicContentSize.width, "short phone names should not truncate the pairing date")
        try snapshot(.aqua, "connected-light.png"); try snapshot(.darkAqua, "connected-dark.png")
        state(.unavailable, view.retry); try snapshot(.darkAqua, "offline-dark.png")
        let dummy = NSImage(size: NSSize(width:64,height:64)); view.showInvitation(dummy, on: win); check(win.attachedSheet != nil, "QR shown only on demand")
        view.showInvitation(nil, on:win)
        let deadline = Date().addingTimeInterval(2)
        while win.attachedSheet != nil && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
        check(win.attachedSheet == nil, "stale QR sheet must close")
        print("PASS light/dark and QR invalidation; no real device, credential, or library was accessed")
    }
}
