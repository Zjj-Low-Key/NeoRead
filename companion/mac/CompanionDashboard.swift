import AppKit

private final class DeviceListDocument: NSView { override var isFlipped: Bool { true } }

// The dashboard renders bridge facts and exposes native actions; it does not own sessions or credentials.
@MainActor final class CompanionDashboard: NSView {
    static let initialSize = NSSize(width: 624, height: 540)
    static let minimumSize = NSSize(width: 460, height: 492)
    let login = DeskPrimaryButton("在浏览器授权 Mac", symbol: "person.badge.key")
    let pair = DeskPrimaryButton("生成配对二维码", symbol: "qrcode")
    let retry = DeskPrimaryButton("重试连接", symbol: "arrow.clockwise")
    let openLibrary = NSButton(title: "打开 NeoRead", target: nil, action: nil)
    let sleepToggle = NSSwitch()
    let update = NSButton(title: "检查更新", target: nil, action: nil)
    let updateStatus = DeskUI.label("手动检查或在启动时自动检查。", 11, .regular, DeskInk.muted, wrap: true)

    private let headline = DeskUI.label("", 25, .bold)
    private let detail = DeskUI.label("", 13, .regular, DeskInk.muted, wrap: true)
    private let notice = DeskUI.label("", 12, .medium, DeskInk.alert, wrap: true)
    private let badge = DeskPlate(DeskInk.tint, radius: 15, outline: false)
    private let badgeText = DeskUI.label("", 11, .semibold), badgeIcon = NSImageView()
    private let address = DeskUI.label("", 11, .medium, DeskInk.muted)
    private let commandRow = NSStackView(), emblem = BookEmblem()
    private let deviceCount = DeskUI.label("", 11, .semibold, DeskInk.green)
    private let phones = NSStackView(), list = NSScrollView()
    private var deviceList: [Phone]?, connection: DashboardConnection = .connecting
    private var invitation: NSAlert?

    init(version: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
         icon: NSImage? = Bundle.main.url(forResource: "Companion", withExtension: "icns").flatMap(NSImage.init(contentsOf:))) {
        super.init(frame: NSRect(origin: .zero, size: Self.initialSize))
        DeskUI.styleButton(openLibrary, "arrow.up.forward.app")
        DeskUI.styleButton(update, "arrow.triangle.2.circlepath")
        sleepToggle.setAccessibilityLabel("运行时防止 Mac 自动休眠"); sleepToggle.identifier = .init("keep-awake")
        headline.setAccessibilityIdentifier("tailnet-status"); address.identifier = .init("private-address")
        notice.isHidden = true
        let mast = makeMast(icon), hero = makeConnectionCard(), devices = makeDeviceCard(), settings = makeSettings(version)
        let stack = DeskUI.column([mast, hero, devices, settings], gap: 12)
        DeskUI.fill(stack, in: self, x: 20, y: 14)
        for item in [mast, hero, devices, settings] { item.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        showConnection(.connecting)
    }
    required init?(coder: NSCoder) { return nil }
    override var isOpaque: Bool { true }
    override func draw(_ dirtyRect: NSRect) { DeskInk.canvas.setFill(); dirtyRect.fill() }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
    override func resizeSubviews(withOldSize oldSize: NSSize) {
        super.resizeSubviews(withOldSize: oldSize)
        // Drop the decorative graphic, never a control or instruction, in compact windows.
        let hide = bounds.width < 560; if emblem.isHidden != hide { emblem.isHidden = hide }
    }

    private func makeMast(_ icon: NSImage?) -> NSView {
        let mark = NSImageView(); mark.image = icon ?? DeskUI.image("book.closed.fill", 30)
        mark.imageScaling = .scaleProportionallyUpOrDown; mark.setAccessibilityElement(false)
        mark.widthAnchor.constraint(equalToConstant: 48).isActive = true; mark.heightAnchor.constraint(equalToConstant: 48).isActive = true
        let name = DeskUI.label("NeoRead 伴侣", 21, .bold)
        let title = DeskUI.column([name, DeskUI.label("连接与设备", 11, .medium, DeskInk.muted)], gap: 1)
        return DeskUI.row([mark, title, DeskUI.spring(), openLibrary], gap: 9)
    }
    private func makeConnectionCard() -> NSView {
        let card = DeskPlate(DeskInk.heroStart, end: DeskInk.heroEnd, radius: 18)
        card.setAccessibilityElement(true); card.setAccessibilityRole(.group); card.setAccessibilityLabel("私网连接")
        badgeIcon.setAccessibilityElement(false)
        DeskUI.fill(DeskUI.row([badgeIcon, badgeText], gap: 5), in: badge, x: 9, y: 4)
        let upper = DeskUI.row([DeskUI.glyph("network", 13, DeskInk.green), DeskUI.label("Tailscale 私网", 12, .semibold, DeskInk.green), DeskUI.spring(), badge], gap: 6)
        let text = DeskUI.column([headline, detail], gap: 5)
        detail.widthAnchor.constraint(equalTo: text.widthAnchor).isActive = true
        emblem.setAccessibilityElement(false); emblem.setContentCompressionResistancePriority(.required, for: .horizontal)
        emblem.setContentHuggingPriority(.required, for: .horizontal)
        let middle = DeskUI.row([text, DeskUI.spring(), emblem], gap: 12)
        commandRow.orientation = .horizontal; commandRow.alignment = .centerY; commandRow.spacing = 8
        for control in [login, pair, retry] { commandRow.addArrangedSubview(control) }
        commandRow.addArrangedSubview(DeskUI.spring()); commandRow.addArrangedSubview(address)
        address.font = .monospacedSystemFont(ofSize: 11, weight: .medium)
        let stack = DeskUI.column([upper, middle, commandRow, notice], gap: 9)
        DeskUI.fill(stack, in: card, x: 17, y: 13)
        for item in [upper, middle, commandRow, notice] { item.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        return card
    }

    func showConnection(_ state: DashboardConnection) {
        connection = state; let description = state.badge
        headline.stringValue = state.headline; detail.stringValue = state.detail(hasDevices: !(deviceList ?? []).isEmpty)
        pair.isHidden = state.address == nil; retry.isHidden = state != .unavailable
        if case .login(let ready) = state { login.title = ready ? "在浏览器授权 Mac" : "获取授权链接"; login.isHidden = false }
        else { login.isHidden = true }
        commandRow.isHidden = pair.isHidden && retry.isHidden && login.isHidden
        address.stringValue = state.address.map { "本机地址  \($0)" } ?? ""; address.isHidden = state.address == nil
        let tone: NSColor, fill: NSColor
        switch state {
        case .login, .approval: (tone, fill) = (DeskInk.warm, DeskInk.warmTint)
        case .unavailable: (tone, fill) = (DeskInk.alert, DeskInk.alertTint)
        default: (tone, fill) = (DeskInk.green, DeskInk.tint)
        }
        badge.fill = fill; badgeIcon.image = DeskUI.image(description.1, 11); badgeIcon.contentTintColor = tone
        badgeText.stringValue = description.0; badgeText.textColor = tone
    }
    func showNotice(_ text: String?) { notice.stringValue = text ?? ""; notice.isHidden = notice.stringValue.isEmpty }

    private func makeDeviceCard() -> NSView {
        let card = DeskPlate(DeskInk.card)
        card.setAccessibilityElement(true); card.setAccessibilityRole(.group); card.setAccessibilityLabel("配对设备管理")
        let heading = DeskUI.label("已配对设备", 16, .semibold)
        let count = DeskPlate(DeskInk.tint, radius: 12, outline: false); DeskUI.fill(deviceCount, in: count, x: 8, y: 3)
        let head = DeskUI.row([heading, DeskUI.spring(), count], gap: 8)
        list.drawsBackground = false; list.hasVerticalScroller = true; list.autohidesScrollers = true
        list.identifier = .init("device-list"); list.setAccessibilityLabel("已授权读取文库的手机")
        let doc = DeviceListDocument(); doc.translatesAutoresizingMaskIntoConstraints = false; list.documentView = doc
        phones.translatesAutoresizingMaskIntoConstraints = false; phones.orientation = .vertical; phones.alignment = .leading; phones.spacing = 5
        doc.addSubview(phones)
        let fit = doc.heightAnchor.constraint(equalTo: list.contentView.heightAnchor); fit.priority = .fittingSizeCompression
        NSLayoutConstraint.activate([
            doc.widthAnchor.constraint(equalTo: list.contentView.widthAnchor), doc.topAnchor.constraint(equalTo: list.contentView.topAnchor),
            doc.leadingAnchor.constraint(equalTo: list.contentView.leadingAnchor), doc.heightAnchor.constraint(greaterThanOrEqualTo: list.contentView.heightAnchor), fit,
            phones.topAnchor.constraint(equalTo: doc.topAnchor, constant: 3), phones.bottomAnchor.constraint(lessThanOrEqualTo: doc.bottomAnchor, constant: -3),
            phones.leadingAnchor.constraint(equalTo: doc.leadingAnchor), phones.trailingAnchor.constraint(equalTo: doc.trailingAnchor, constant: -4),
            list.heightAnchor.constraint(greaterThanOrEqualToConstant: 54),
        ])
        list.setContentHuggingPriority(.init(1), for: .vertical)
        let divider = NSBox(); divider.boxType = .separator
        let stack = DeskUI.column([head, divider, list], gap: 8); DeskUI.fill(stack, in: card, x: 16, y: 12)
        for v in [head, divider, list] { v.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }; return card
    }
    private func iconTile(_ symbol: String) -> NSView {
        let tile = DeskPlate(DeskInk.tint, radius: 10, outline: false); let img = DeskUI.glyph(symbol, 16, DeskInk.green)
        DeskUI.fill(img, in: tile, x: 6, y: 6)
        tile.widthAnchor.constraint(equalToConstant: 34).isActive = true; tile.heightAnchor.constraint(equalToConstant: 34).isActive = true
        tile.setAccessibilityElement(false); return tile
    }
    func showDevices(_ devices: [Phone], target: AnyObject, remove: Selector) {
        guard devices != deviceList else { return }; deviceList = devices
        detail.stringValue = connection.detail(hasDevices: !devices.isEmpty)
        deviceCount.stringValue = "\(devices.count) 台"; deviceCount.setAccessibilityLabel("已配对 \(devices.count) 台设备")
        for item in phones.arrangedSubviews { phones.removeArrangedSubview(item); item.removeFromSuperview() }
        func append(_ row: NSView) { phones.addArrangedSubview(row); row.widthAnchor.constraint(equalTo: phones.widthAnchor).isActive = true }
        if devices.isEmpty {
            let hint = DeskUI.label("私网就绪后，用安卓伴侣扫描这台 Mac 的配对码。", 12, .regular, DeskInk.muted, wrap: true)
            let text = DeskUI.column([DeskUI.label("还没有配对的手机", 14, .semibold), hint], gap: 3)
            hint.widthAnchor.constraint(equalTo: text.widthAnchor).isActive = true
            append(DeskUI.row([iconTile("iphone"), text], gap: 10))
        }
        for phone in devices { append(deviceRow(phone, target: target, remove: remove)) }
    }
    private func deviceRow(_ phone: Phone, target: AnyObject, remove: Selector) -> NSView {
        let row = NSView(), tile = iconTile("iphone")
        let name = DeskUI.label(phone.name, 14, .semibold); name.toolTip = phone.name
        let date = DeskUI.label("配对于 \(phone.pairedAt.prefix(10))", 11, .regular, DeskInk.muted)
        let revoke = NSButton(title: "移除", target: target, action: remove); revoke.controlSize = .small; revoke.bezelStyle = .rounded
        revoke.identifier = .init(phone.id); revoke.setAccessibilityLabel("移除设备：\(phone.name)"); revoke.toolTip = "撤销这台手机访问文库的权限"
        revoke.setContentCompressionResistancePriority(.required, for: .horizontal)
        revoke.setContentHuggingPriority(.required, for: .horizontal)
        for field in [name, date] { field.setContentHuggingPriority(.defaultLow, for: .horizontal) }
        for item in [tile, name, date, revoke] { item.translatesAutoresizingMaskIntoConstraints = false; row.addSubview(item) }
        // The two labels share the actual column, not the intrinsic width of the device name.
        NSLayoutConstraint.activate([
            row.heightAnchor.constraint(equalToConstant: 40),
            tile.leadingAnchor.constraint(equalTo: row.leadingAnchor), tile.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            revoke.trailingAnchor.constraint(equalTo: row.trailingAnchor, constant: -2), revoke.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            name.leadingAnchor.constraint(equalTo: tile.trailingAnchor, constant: 10), name.trailingAnchor.constraint(equalTo: revoke.leadingAnchor, constant: -12),
            name.topAnchor.constraint(equalTo: row.topAnchor, constant: 3), date.topAnchor.constraint(equalTo: name.bottomAnchor, constant: 1),
            date.leadingAnchor.constraint(equalTo: name.leadingAnchor), date.trailingAnchor.constraint(equalTo: name.trailingAnchor),
        ])
        return row
    }
    private func makeSettings(_ version: String?) -> NSView {
        let card = DeskPlate(DeskInk.card)
        card.setAccessibilityElement(true); card.setAccessibilityRole(.group); card.setAccessibilityLabel("运行与更新")
        func setting(_ title: String, _ hint: NSTextField, _ symbol: String, _ control: NSControl) -> NSView {
            let text = DeskUI.column([DeskUI.label(title, 13, .semibold), hint], gap: 2)
            hint.widthAnchor.constraint(equalTo: text.widthAnchor).isActive = true
            return DeskUI.row([DeskUI.glyph(symbol, 16, DeskInk.green), text, DeskUI.spring(), control], gap: 10)
        }
        let keep = setting("防止自动休眠", DeskUI.label("仅在伴侣运行时生效，不影响手动休眠或合盖。", 11, .regular, DeskInk.muted, wrap: true), "moon.zzz", sleepToggle)
        let versionTitle = version.map { "软件更新 · \($0)" } ?? "软件更新"
        let releases = setting(versionTitle, updateStatus, "arrow.down.circle", update)
        let line = NSBox(); line.boxType = .separator
        let group = DeskUI.column([keep, line, releases], gap: 7); DeskUI.fill(group, in: card, x: 16, y: 10)
        for v in [keep, line, releases] { v.widthAnchor.constraint(equalTo: group.widthAnchor).isActive = true }; return card
    }

    // An invitation is ephemeral. Never keep a QR visible after it is used, superseded or expires.
    func showInvitation(_ image: NSImage?, on window: NSWindow) {
        if let old = invitation, old.window.sheetParent === window { window.endSheet(old.window) }; invitation = nil
        guard let image else { return }
        let alert = NSAlert(); alert.messageText = "配对新的安卓手机"
        alert.informativeText = "在同一私网的安卓伴侣中点「扫描电脑二维码」。此码仅限使用一次，2 分钟后失效，请勿转发。"
        let qr = NSImageView(frame: NSRect(x: 0, y: 0, width: 224, height: 224)); qr.image = image
        qr.imageScaling = .scaleProportionallyUpOrDown; qr.setAccessibilityLabel("一次性安卓配对二维码")
        alert.accessoryView = qr; alert.addButton(withTitle: "关闭"); invitation = alert
        alert.beginSheetModal(for: window) { [weak self, weak alert] _ in if self?.invitation === alert { self?.invitation = nil } }
    }
}
