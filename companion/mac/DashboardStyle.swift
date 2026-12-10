import AppKit

// Colors resolve at drawing time, so an already-open window follows system appearance.
@MainActor enum DeskInk {
    static func pair(_ light: Int, _ dark: Int) -> NSColor {
        NSColor(name: nil) { appearance in
            let n = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat((n >> 16) & 255) / 255, green: CGFloat((n >> 8) & 255) / 255,
                           blue: CGFloat(n & 255) / 255, alpha: 1)
        }
    }
    static let canvas = pair(0xF3F5F0, 0x191F1D), card = pair(0xFCFDF9, 0x252C29)
    static let edge = pair(0xD6DED4, 0x3F4943), ink = pair(0x20372C, 0xF1F6EC), muted = pair(0x52665A, 0xB3C2B7)
    static let green = pair(0x285D47, 0xB0DDBD), tint = pair(0xE4EDE3, 0x33483B)
    static let heroStart = pair(0xEBF3E7, 0x293E33), heroEnd = pair(0xDDEBDD, 0x21362E)
    static let primary = pair(0x326249, 0xA6D3B2), onPrimary = pair(0xFFFFFF, 0x173426)
    static let warm = pair(0x795416, 0xF2CE84), warmTint = pair(0xF8ECCC, 0x514633)
    static let alert = pair(0x8D3D32, 0xF6BAAD), alertTint = pair(0xF7E6DE, 0x503731)
}

@MainActor enum DeskUI {
    static func label(_ text: String, _ size: CGFloat, _ weight: NSFont.Weight = .regular,
                      _ color: NSColor? = nil, wrap: Bool = false) -> NSTextField {
        let field = wrap ? NSTextField(wrappingLabelWithString: text) : NSTextField(labelWithString: text)
        field.font = .systemFont(ofSize: size, weight: weight); field.textColor = color ?? DeskInk.ink
        if !wrap { field.lineBreakMode = .byTruncatingTail }
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.setContentCompressionResistancePriority(.required, for: .vertical)
        return field
    }
    static func image(_ symbol: String, _ size: CGFloat = 14) -> NSImage? {
        NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(
            NSImage.SymbolConfiguration(pointSize: size, weight: .medium))
    }
    static func glyph(_ symbol: String, _ size: CGFloat, _ color: NSColor) -> NSImageView {
        let v = NSImageView(); v.image = image(symbol, size); v.contentTintColor = color
        v.setAccessibilityElement(false); return v
    }
    static func column(_ items: [NSView], gap: CGFloat) -> NSStackView {
        let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = gap
        for v in items { stack.addArrangedSubview(v) }; return stack
    }
    static func row(_ items: [NSView], gap: CGFloat) -> NSStackView {
        let stack = NSStackView(views: items); stack.orientation = .horizontal; stack.alignment = .centerY; stack.spacing = gap; return stack
    }
    static func fill(_ view: NSView, in parent: NSView, x: CGFloat = 0, y: CGFloat = 0) {
        view.translatesAutoresizingMaskIntoConstraints = false; parent.addSubview(view)
        NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo: parent.leadingAnchor, constant: x),
            view.trailingAnchor.constraint(equalTo: parent.trailingAnchor, constant: -x),
            view.topAnchor.constraint(equalTo: parent.topAnchor, constant: y), view.bottomAnchor.constraint(equalTo: parent.bottomAnchor, constant: -y)])
    }
    static func spring() -> NSView {
        let v = NSView(); v.setContentHuggingPriority(.init(1), for: .horizontal)
        v.setContentCompressionResistancePriority(.init(1), for: .horizontal); return v
    }
    static func styleButton(_ button: NSButton, _ symbol: String) {
        button.bezelStyle = .rounded; button.controlSize = .regular
        button.font = .systemFont(ofSize: 12, weight: .medium)
        button.image = image(symbol, 12); button.imagePosition = .imageLeading
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
    }
}

// Paint only the primary button. AppKit keeps its native keyboard, tracking, target/action
// and accessibility behavior; the primary operation stays recognizable in inactive windows too.
@MainActor final class DeskPrimaryButton: NSButton {
    private let mark: NSImage?
    init(_ text: String, symbol: String) {
        mark = DeskUI.image(symbol, 14)
        super.init(frame: .zero); title = text; setButtonType(.momentaryPushIn)
        isBordered = false; focusRingType = .exterior; font = .systemFont(ofSize: 13, weight: .semibold)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }
    required init?(coder: NSCoder) { return nil }
    private var textStyle: [NSAttributedString.Key: Any] {
        [.font: font ?? NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: DeskInk.onPrimary]
    }
    override var intrinsicContentSize: NSSize {
        NSSize(width: ceil((title as NSString).size(withAttributes: textStyle).width) + (mark == nil ? 26 : 46), height: 31)
    }
    private var shape: NSBezierPath { NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 8, yRadius: 8) }
    override var focusRingMaskBounds: NSRect { bounds }
    override func drawFocusRingMask() { shape.fill() }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        DeskInk.primary.setFill(); shape.fill()
        if cell?.isHighlighted == true { NSColor.black.withAlphaComponent(0.16).setFill(); shape.fill() }
        let text = title as NSString, size = text.size(withAttributes: textStyle)
        let symbolSpace: CGFloat = mark == nil ? 0 : 20, x = round((bounds.width - size.width - symbolSpace)/2)
        if let image = mark?.withSymbolConfiguration(.init(paletteColors: [DeskInk.onPrimary])) {
            image.draw(in: NSRect(x: x, y: bounds.midY-7, width: 14, height: 14), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        text.draw(at: NSPoint(x: x + symbolSpace, y: round((bounds.height - size.height)/2)), withAttributes: textStyle)
    }
}

@MainActor final class DeskPlate: NSView {
    var fill: NSColor { didSet { needsDisplay = true } }
    private let end: NSColor?, radius: CGFloat, outlined: Bool
    init(_ fill: NSColor, end: NSColor? = nil, radius: CGFloat = 15, outline: Bool = true) {
        self.fill = fill; self.end = end; self.radius = radius; self.outlined = outline; super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { return nil }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        let width: CGFloat = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast ? 1.5 : 1
        let rect = bounds.insetBy(dx: width/2, dy: width/2)
        let r = min(radius, rect.height/2); let path = NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r)
        if let end, let gradient = NSGradient(starting: fill, ending: end) { gradient.draw(in: path, angle: 14) }
        else { fill.setFill(); path.fill() }
        if outlined { (NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast ? DeskInk.muted : DeskInk.edge).setStroke(); path.lineWidth = width; path.stroke() }
    }
}

// Line art for the private connection card. Decorative only: no invented device or activity data.
@MainActor final class BookEmblem: NSView {
    override var intrinsicContentSize: NSSize { NSSize(width: 110, height: 68) }
    override func draw(_ dirtyRect: NSRect) {
        NSGraphicsContext.saveGraphicsState(); defer { NSGraphicsContext.restoreGraphicsState() }
        let s = min(bounds.width/116, bounds.height/69); guard s > 0 else { return }
        let t = NSAffineTransform(); t.translateX(by: (bounds.width-116*s)/2, yBy: (bounds.height-69*s)/2); t.scale(by: s); t.concat()
        let stroke = DeskInk.green.withAlphaComponent(0.57)
        // Overlapping sheets seen from the edge; the gold bookmark echoes the launcher artwork.
        func sheet(_ offset: CGFloat, _ fill: NSColor) {
            let p = NSBezierPath(); p.move(to: .init(x: 8,y: 37+offset))
            p.curve(to: .init(x: 52,y: 29+offset), controlPoint1: .init(x: 24,y: 45+offset), controlPoint2: .init(x: 41,y: 43+offset))
            p.curve(to: .init(x: 104,y: 43+offset), controlPoint1: .init(x: 66,y: 42+offset), controlPoint2: .init(x: 86,y: 49+offset))
            p.line(to: .init(x: 95,y: 18+offset)); p.curve(to: .init(x: 46,y: 4+offset), controlPoint1: .init(x: 78,y: 24+offset), controlPoint2: .init(x: 59,y: 17+offset))
            p.curve(to: .init(x: 2,y: 12+offset), controlPoint1: .init(x: 32,y: 17+offset), controlPoint2: .init(x: 16,y: 19+offset)); p.close()
            fill.setFill(); p.fill(); stroke.setStroke(); p.lineWidth = 1.35; p.stroke()
        }
        sheet(3, DeskInk.heroEnd); sheet(7, DeskInk.heroStart); sheet(12, DeskInk.card)
        let spine = NSBezierPath(); spine.move(to:.init(x:52,y:41)); spine.line(to:.init(x:46,y:16)); stroke.setStroke(); spine.lineWidth=1.2; spine.stroke()
        for i in 0..<3 {
            let d = CGFloat(i)*4, line = NSBezierPath(); line.move(to:.init(x:16-d/3,y:46-d))
            line.curve(to:.init(x:42-d/3,y:42-d), controlPoint1:.init(x:24-d/3,y:49-d), controlPoint2:.init(x:35-d/3,y:47-d)); line.lineWidth=1; line.stroke()
        }
        let ribbon=NSBezierPath(); ribbon.move(to:.init(x:74,y:54)); ribbon.line(to:.init(x:83,y:56)); ribbon.line(to:.init(x:80,y:44)); ribbon.line(to:.init(x:76,y:47)); ribbon.line(to:.init(x:71,y:44)); ribbon.close(); DeskInk.pair(0xCD9A44,0xDABC79).setFill(); ribbon.fill()
    }
}
