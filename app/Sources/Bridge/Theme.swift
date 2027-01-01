import AppKit
import SwiftUI

// MARK: - Palette
//
// Linear's palette: layered surfaces, hairline borders, three steps of gray
// text, one indigo accent. Every color resolves per appearance: near-black
// surfaces in dark; in light a cool off-white window, white content and
// deeper status hues so they read as text on white.

private func ndyn(_ dark: UInt32, _ light: UInt32, alpha da: CGFloat = 1, light la: CGFloat = 1) -> NSColor {
    NSColor(name: nil) { a in
        let isDark = a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let hex = isDark ? dark : light
        return NSColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: isDark ? da : la)
    }
}

/// The palette as NSColors, for AppKit views (RichText); `T` wraps these.
enum NT {
    static let bg = ndyn(0x0B0B0D, 0xF2F2F5)
    static let panel = ndyn(0x111113, 0xFFFFFF)
    static let raised = ndyn(0x18181B, 0xF6F6F8)
    static let hover = ndyn(0x1C1C20, 0xF0F0F4)
    static let selected = ndyn(0x222228, 0xE7E7EE)
    static let line = ndyn(0x232327, 0xE3E3E9)
    static let lineSoft = ndyn(0x1A1A1E, 0xEDEDF1)
    static let text = ndyn(0xEDEDEF, 0x18181D)
    static let text2 = ndyn(0x9A9AA3, 0x55555F)
    static let text3 = ndyn(0x5F5F68, 0x8A8A95)
    static let codeBg = ndyn(0x0E0E10, 0xF6F6F9)
    /// A focused field's 1pt border: a step stronger than `line`, never the accent.
    static let focus = ndyn(0x3A3A42, 0xC6C6D0)
    static let accent = ndyn(0x5E6AD2, 0x5560D0)
    static let link = ndyn(0x8594FA, 0x4C57C9)
    static let green = ndyn(0x4CB878, 0x1F9254)
    static let yellow = ndyn(0xF2C94C, 0xB98300)
    static let orange = ndyn(0xF28C45, 0xD9661A)
    static let red = ndyn(0xEB5757, 0xD63A3A)
    static let purple = ndyn(0x8C6BF2, 0x7048E0)
    static let slack = ndyn(0xCC73D9, 0xA846B8)
    /// Shadows and scrims: black in dark, a softer cool ink in light.
    static let shade = ndyn(0x000000, 0x1A1C3A, light: 0.55)
    /// The hairline around floating panels: a light rim in dark, a dark one in light.
    static let rim = ndyn(0xFFFFFF, 0x000000, alpha: 0.09, light: 0.10)
}

/// Light, dark or follow the system. Applied app-wide through
/// `NSApp.appearance`, so SwiftUI, the dynamic NSColors above, AppKit text
/// views and terminals all switch together. `BRIDGE_APPEARANCE=light|dark`
/// overrides it for a run (snapshots) without saving.
enum Appearance {
    static let key = "appearance"
    static var current: String {
        if let v = ProcessInfo.processInfo.environment["BRIDGE_APPEARANCE"], ["system", "light", "dark"].contains(v) { return v }
        return UserDefaults.standard.string(forKey: key) ?? "system"
    }
    @MainActor static func save(_ v: String) {
        UserDefaults.standard.set(v, forKey: key)
        apply(v)
    }
    @MainActor static func apply(_ v: String) {
        NSApp.appearance = v == "light" ? NSAppearance(named: .aqua) : v == "dark" ? NSAppearance(named: .darkAqua) : nil
    }
}

/// The app's zoom: ⌘+, ⌘− and ⌘0 (View › Zoom In, Zoom Out, Actual Size)
/// and Settings › General › Zoom. One factor on every size: numbers in the
/// code are points at 100%, fonts go through `T.ui`/`T.mono` and every other
/// size through `.z`, so a body that reads it redraws when it changes
/// (Observation). AppKit text follows `Zoom.changed`. UserDefaults `zoom`
/// (percent); `BRIDGE_SNAPSHOT_ZOOM=150` sets it for a run without saving.
@Observable final class Zoom {
    static let shared = Zoom()
    static let steps = [75, 85, 100, 115, 125, 150, 175, 200]
    static let key = "zoom"
    static let changed = Notification.Name("bridge.zoom")

    private(set) var percent: Int
    var factor: CGFloat { CGFloat(percent) / 100 }

    private init() {
        let run = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_ZOOM"].flatMap { Int($0) }
        let saved = UserDefaults.standard.object(forKey: Self.key) as? Int
        percent = [run, saved].compactMap { $0 }.first { Self.steps.contains($0) } ?? 100
    }

    func set(_ p: Int) {
        guard Self.steps.contains(p), p != percent else { return }
        percent = p
        UserDefaults.standard.set(p, forKey: Self.key)
        NotificationCenter.default.post(name: Self.changed, object: nil)
    }

    /// One step in (1) or out (-1), stopping at either end.
    func step(_ by: Int) {
        let i = Self.steps.firstIndex(of: percent) ?? Self.steps.firstIndex(of: 100) ?? 0
        set(Self.steps[min(max(i + by, 0), Self.steps.count - 1)])
    }
}

/// A size in points at 100%, at the app's zoom.
extension Int { var z: CGFloat { CGFloat(self) * Zoom.shared.factor } }
extension Double { var z: CGFloat { CGFloat(self) * Zoom.shared.factor } }
extension CGFloat { var z: CGFloat { self * Zoom.shared.factor } }

extension ControlSize {
    /// A native control's size at the app's zoom: a step smaller below 90%,
    /// a step larger from 120%, two from 160%.
    var z: ControlSize {
        let f = Zoom.shared.factor, all = ControlSize.allCases
        guard let i = all.firstIndex(of: self) else { return self }
        return all[min(max(i + (f < 0.9 ? -1 : f < 1.2 ? 0 : f < 1.6 ? 1 : 2), 0), all.count - 1)]
    }
}

/// A service's own colour (a Linear state or label), or `fallback` in an
/// appearance it's too faint in: Linear's Todo grey is near-white, unreadable
/// on the light panel. Faint is under 2:1 contrast against the panel.
func hexColor(_ s: String, fallback: Color = T.text3) -> Color {
    let h = s.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard h.count == 6, let v = UInt32(h, radix: 16) else { return fallback }
    let ink = NSColor(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    let lum = luminance(ink), other = NSColor(fallback)
    return Color(nsColor: NSColor(name: nil) { a in
        var p: CGFloat = 0
        a.performAsCurrentDrawingAppearance { p = luminance(NT.panel) }
        return (max(lum, p) + 0.05) / (min(lum, p) + 0.05) < 2 ? other : ink
    })
}

/// WCAG relative luminance of an sRGB colour.
private func luminance(_ c: NSColor) -> CGFloat {
    let c = c.usingColorSpace(.sRGB) ?? c
    let lin = { (x: CGFloat) in x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4) }
    return 0.2126 * lin(c.redComponent) + 0.7152 * lin(c.greenComponent) + 0.0722 * lin(c.blueComponent)
}

enum T {
    static let bg = Color(nsColor: NT.bg)          // window / sidebar
    static let panel = Color(nsColor: NT.panel)       // content surface
    static let raised = Color(nsColor: NT.raised)      // cards, inputs
    static let hover = Color(nsColor: NT.hover)
    static let selected = Color(nsColor: NT.selected)
    static let line = Color(nsColor: NT.line)
    static let lineSoft = Color(nsColor: NT.lineSoft)
    static let text = Color(nsColor: NT.text)
    static let text2 = Color(nsColor: NT.text2)
    static let text3 = Color(nsColor: NT.text3)
    static let accent = Color(nsColor: NT.accent)   // #5E6AD2
    static let accentSoft = Color(nsColor: NT.accent).opacity(0.16)

    static let green = Color(nsColor: NT.green)
    static let yellow = Color(nsColor: NT.yellow)
    static let orange = Color(nsColor: NT.orange)
    static let red = Color(nsColor: NT.red)
    static let purple = Color(nsColor: NT.purple)
    static let slack = Color(nsColor: NT.slack)
    static let shade = Color(nsColor: NT.shade)
    static let rim = Color(nsColor: NT.rim)
    static let codeBg = Color(nsColor: NT.codeBg)
    static let focus = Color(nsColor: NT.focus)

    /// The window's layout, at the current zoom (`B` and every other number
    /// are points at 100%). A page header clears the traffic lights, which
    /// never zoom, and the sidebar/back/forward buttons, which do; the gap
    /// round the content panel stays put with the lights.
    static var lightsInset: CGFloat { Chrome.buttonsLeft + 74.z }
    static let panelInset: CGFloat = 8
    static var headerHeight: CGFloat { 44.z }
    static let sideHover = Color.primary.opacity(0.055)
    static let sideSelected = Color.primary.opacity(0.10)

    static func ui(_ size: CGFloat = 13, _ weight: Font.Weight = .regular) -> Font { .system(size: size.z, weight: weight) }
    static func mono(_ size: CGFloat = 12, _ weight: Font.Weight = .regular) -> Font { .system(size: size.z, weight: weight, design: .monospaced) }
}

// MARK: - Status icon (Linear's workflow circles)

enum StatusKind: String, CaseIterable {
    case triage, backlog, todo, progress, review, done, canceled, attention

    static func linear(type: String, name: String) -> StatusKind {
        switch type {
        case "triage": return .triage
        case "backlog": return .backlog
        case "unstarted": return .todo
        case "started": return name.lowercased().contains("review") ? .review : .progress
        case "completed": return .done
        case "canceled", "duplicate": return .canceled
        default: return .todo
        }
    }

    var color: Color {
        switch self {
        case .triage: return T.orange
        case .backlog, .todo, .canceled: return T.text3
        case .progress: return T.yellow
        case .review: return T.green
        case .done: return T.accent
        case .attention: return T.orange
        }
    }
}

struct StatusIcon: View {
    let kind: StatusKind
    var color: Color? = nil
    var size: CGFloat = 14

    var body: some View {
        let c = color ?? kind.color
        ZStack {
            switch kind {
            case .backlog:
                Circle().stroke(c, style: StrokeStyle(lineWidth: 1.5, dash: [1.6, 1.9]))
            case .todo:
                Circle().stroke(c, lineWidth: 1.5)
            case .progress, .review:
                Circle().stroke(c, lineWidth: 1.5)
                Pie(fraction: kind == .review ? 0.75 : 0.5).fill(c).padding(size.z * 0.2)
            case .done:
                Circle().fill(c)
                Image(systemName: "checkmark").font(T.ui(size * 0.5, .heavy)).foregroundStyle(T.panel)
            case .canceled:
                Circle().fill(c)
                Image(systemName: "xmark").font(T.ui(size * 0.45, .heavy)).foregroundStyle(T.panel)
            case .triage:
                Circle().stroke(c, lineWidth: 1.5)
                Circle().fill(c).padding(size.z * 0.3)
            case .attention:
                Circle().fill(c)
                Text("!").font(T.ui(size * 0.7, .heavy)).foregroundStyle(T.panel)
            }
        }
        .frame(width: size.z, height: size.z)
    }
}

struct Pie: Shape {
    let fraction: Double
    func path(in r: CGRect) -> Path {
        var p = Path()
        let c = CGPoint(x: r.midX, y: r.midY)
        p.move(to: c)
        p.addArc(center: c, radius: r.width / 2, startAngle: .degrees(-90), endAngle: .degrees(-90 + 360 * fraction), clockwise: false)
        p.closeSubpath()
        return p
    }
}

/// Progress ring for an issue's sub-issues.
struct Ring: View {
    let done: Int
    let total: Int
    var size: CGFloat = 13
    var body: some View {
        ZStack {
            Circle().stroke(T.line, lineWidth: 2)
            Circle()
                .trim(from: 0, to: total == 0 ? 0 : CGFloat(done) / CGFloat(total))
                .stroke(done == total ? T.accent : T.green, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: size.z, height: size.z)
    }
}

// MARK: - Priority icon

struct PriorityIcon: View {
    let priority: Int // 0 none, 1 urgent, 2 high, 3 medium, 4 low
    var body: some View {
        Group {
            if priority == 1 {
                RoundedRectangle(cornerRadius: 3.z).fill(T.orange)
                    .overlay(Text("!").font(T.ui(10, .heavy)).foregroundStyle(.white))
            } else if priority == 0 {
                HStack(spacing: 1.5.z) { ForEach(0..<3, id: \.self) { _ in Capsule().fill(T.text3).frame(width: 2.5.z, height: 1.6.z) } }
            } else {
                let lit = priority == 2 ? 3 : priority == 3 ? 2 : 1
                HStack(alignment: .bottom, spacing: 1.5.z) {
                    ForEach(0..<3, id: \.self) { i in
                        RoundedRectangle(cornerRadius: 0.8)
                            .fill(i < lit ? T.text2 : T.text3.opacity(0.45))
                            .frame(width: 3.z, height: CGFloat(5 + i * 3).z)
                    }
                }
            }
        }
        .frame(width: 14.z, height: 14.z)
    }
}

// MARK: - Small pieces

struct Chip: View {
    let text: String
    var icon: String? = nil
    var dot: Color? = nil
    var tint: Color? = nil
    var mono = false

    var body: some View {
        HStack(spacing: 4.z) {
            if let dot { Circle().fill(dot).frame(width: 6.z, height: 6.z) }
            if let icon { Image(systemName: icon).font(T.ui(9.5, .semibold)) }
            if !text.isEmpty { Text(text).font(mono ? T.mono(10.5, .medium) : T.ui(11, .medium)).lineLimit(1) }
        }
        .foregroundStyle(tint ?? T.text2)
        .padding(.horizontal, 7.z)
        .frame(height: 22.z)
        .background(RoundedRectangle(cornerRadius: 5.z).fill((tint ?? T.text3).opacity(tint == nil ? 0.0 : 0.10)))
        .overlay(RoundedRectangle(cornerRadius: 5.z).stroke(tint == nil ? T.line : (tint ?? T.line).opacity(0.25), lineWidth: 1))
        .fixedSize()
    }
}

struct Avatar: View {
    let name: String
    var url: String = ""
    var size: CGFloat = 18

    var body: some View {
        ZStack {
            Circle().fill(Avatar.color(for: name))
            Text(Avatar.initials(name)).font(T.ui(size * 0.42, .semibold)).foregroundStyle(.white)
            if let u = URL(string: url), isWebLink(u) {
                AsyncImage(url: u) { img in img.resizable().scaledToFill() } placeholder: { Color.clear }
                    .clipShape(Circle())
            }
        }
        .frame(width: size.z, height: size.z)
    }

    static func initials(_ s: String) -> String {
        let parts = s.split(separator: " ").prefix(2)
        return parts.map { String($0.prefix(1)).uppercased() }.joined()
    }

    static func color(for s: String) -> Color {
        let palette: [Color] = [T.accent, T.purple, T.green, T.orange, Color(red: 0.25, green: 0.6, blue: 0.85), Color(red: 0.85, green: 0.4, blue: 0.6)]
        let h = s.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF }
        return palette[h % palette.count]
    }
}

/// The orchestrator's mark where a person's avatar would be: its messages in a worker's chat.
struct OrchestratorAvatar: View {
    var size: CGFloat = 18

    var body: some View {
        Image(systemName: "point.3.connected.trianglepath.dotted").font(T.ui(size * 0.46, .medium)).foregroundStyle(T.purple)
            .frame(width: size.z, height: size.z)
            .background(Circle().fill(T.purple.opacity(0.14)))
    }
}

struct Kbd: View {
    let keys: String
    var body: some View {
        Text(keys).font(T.ui(10.5, .medium)).foregroundStyle(T.text3)
            .padding(.horizontal, 5.z).frame(minWidth: 18.z, minHeight: 18.z)
            .background(RoundedRectangle(cornerRadius: 4.z).fill(T.raised))
            .overlay(RoundedRectangle(cornerRadius: 4.z).stroke(T.line, lineWidth: 1))
    }
}

/// A row that lights on hover, the way every Linear list does.
struct HoverRow<Content: View>: View {
    var selected = false
    var height: CGFloat? = 40
    /// A hairline under the row, inset like its content, so long lists read
    /// as rows (in light mode especially). Cards hide the last one under their border.
    var divider = true
    let content: () -> Content
    @StateObject private var hover = Box(false)

    var body: some View {
        content()
            .frame(minHeight: height?.z)
            .padding(.horizontal, 20.z)
            .background(selected ? T.selected : hover.v ? T.hover : Color.clear)
            .overlay(alignment: .bottom) { if divider { RowDivider() } }
            .contentShape(Rectangle())
            .hoverBox(hover)
    }
}

/// The hairline between list rows.
struct RowDivider: View {
    var inset: CGFloat = 20
    var body: some View { Rectangle().fill(T.line.opacity(0.7)).frame(height: 1).padding(.horizontal, inset.z) }
}

/// Group header in a list: icon, label, count — on a faint band.
struct GroupHeader<Trailing: View>: View {
    let title: String
    var count: Int? = nil
    var icon: AnyView? = nil
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 8.z) {
            if let icon { icon }
            Text(title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            if let count { Text(verbatim: "\(count)").font(T.ui(12)).foregroundStyle(T.text3) }
            Spacer()
            trailing()
        }
        .padding(.horizontal, 20.z)
        .frame(height: 38.z)
        .background(T.raised.opacity(0.55))
    }
}

extension GroupHeader where Trailing == EmptyView {
    init(title: String, count: Int? = nil, icon: AnyView? = nil) {
        self.init(title: title, count: count, icon: icon) { EmptyView() }
    }
}

/// The bar across the top of every page: title on the left, actions right.
struct PageHeader<Actions: View>: View {
    @Environment(AppModel.self) var model
    let title: String
    var subtitle: String = ""
    var icon: String? = nil
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        HStack(spacing: 10.z) {
            if let icon { NavIcon(icon: icon, size: 13).foregroundStyle(T.text2) }
            Text(title).font(T.ui(14, .semibold)).foregroundStyle(T.text)
            if !subtitle.isEmpty { Text(subtitle).font(T.ui(12.5)).foregroundStyle(T.text3).lineLimit(1) }
            Spacer()
            actions()
        }
        .padding(.horizontal, 20.z)
        .padding(.leading, model.sidebarHidden ? T.lightsInset : 0)
        .frame(height: T.headerHeight)
        .overlay(alignment: .bottom) { Rectangle().fill(T.line).frame(height: 1) }
    }
}

/// A sheet's top: its icon in a tinted tile, title and one line under it, and Close.
struct SheetHeader: View {
    let icon: String
    let title: String
    let detail: String
    let close: () -> Void

    var body: some View {
        HStack(spacing: 10.z) {
            Image(systemName: icon).font(T.ui(13, .medium)).foregroundStyle(T.accent)
                .frame(width: 28.z, height: 28.z).background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.accentSoft))
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                Text(detail).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer()
            IconButton(icon: "xmark", help: "Close (Esc)", action: close)
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
    }
}

extension PageHeader where Actions == EmptyView {
    init(title: String, subtitle: String = "", icon: String? = nil) {
        self.init(title: title, subtitle: subtitle, icon: icon) { EmptyView() }
    }
}

// MARK: - Buttons
//
// The style guide: every clickable control is one of these, so heights, corner
// radius, hover, press and disabled look the same everywhere.
//
//  • LButton(.primary | .secondary | .danger | .ghost): text actions, with an
//    optional leading icon (`Label`). Regular is 28pt tall, `small` 24pt.
//  • IconButton: an icon on its own, ghost (fills on hover). 28pt in page and
//    panel headers, 24pt inside rows, panes and the sidebar, 20pt inside dense
//    property rows only.
//  • MoreMenu: the "⋯" menu, drawn exactly like an IconButton.
//  • LinkButton: a quiet text link ("All", "Show 3 more").
//  • PickerChip (Composer.swift): a ghost button that shows a value and opens a picker.
//
// Metrics live in `B`; don't hand-roll a frame, radius or hover fill for a button.

enum B {
    static let regular: CGFloat = 28
    static let small: CGFloat = 24
    static let mini: CGFloat = 20
    /// Corner radius for a control of `height`: 7pt at 28, scaling down with it.
    static func radius(_ height: CGFloat) -> CGFloat { (height / 4).rounded() }
    /// SF Symbol point size for an icon button of `size`.
    static func glyph(_ size: CGFloat) -> CGFloat { (size * 13 / 28).rounded() }
}

/// An icon-only button: ghost, fills on hover, `on` for a selected state.
struct IconButton: View {
    let icon: String
    var help: String = ""
    var spinning = false
    var size: CGFloat = B.regular
    var on = false
    var tint: Color? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            IconFace(icon: icon, size: size, on: on, tint: tint, spinning: spinning)
        }
        .buttonStyle(Pressable())
        .help(help)
    }
}

/// What an IconButton draws, for controls that aren't plain Buttons (menus, drags).
struct IconFace: View {
    let icon: String
    var size: CGFloat = B.regular
    var on = false
    var tint: Color? = nil
    var spinning = false
    @Environment(\.isEnabled) private var enabled
    @StateObject private var hover = Box(false)

    var body: some View {
        Image(systemName: icon)
            .font(T.ui(B.glyph(size), .medium))
            .foregroundStyle(!enabled ? T.text3.opacity(0.5) : tint ?? (hover.v || on ? T.text : T.text2))
            // A symbol effect stops as soon as `spinning` goes false; a
            // repeatForever rotation could keep turning after the load ended.
            .symbolEffect(.rotate, options: .repeat(.continuous), isActive: spinning)
            .frame(width: size.z, height: size.z)
            .background(RoundedRectangle(cornerRadius: B.radius(size).z, style: .continuous).fill(hover.v && enabled ? T.hover : on ? T.selected : .clear))
            .contentShape(Rectangle())
            .hoverBox(hover)
    }
}

/// The "⋯" menu, looking like an IconButton.
struct MoreMenu<Items: View>: View {
    var help = "More"
    var size: CGFloat = B.regular
    var icon = "ellipsis"
    @ViewBuilder let items: () -> Items
    var body: some View {
        Menu { items() } label: { IconFace(icon: icon, size: size) }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help(help)
    }
}

/// A quiet text link: tertiary text that brightens on hover.
struct LinkButton: View {
    let title: String
    let action: () -> Void
    @StateObject private var hover = Box(false)
    init(_ title: String, action: @escaping () -> Void) { self.title = title; self.action = action }
    var body: some View {
        Button(action: action) {
            Text(title).font(T.ui(12, .medium)).foregroundStyle(hover.v ? T.text : T.text3).contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
    }
}

/// Text buttons, Linear-style: compact, one radius, filled accent or hairline.
struct LButton: ButtonStyle {
    enum Kind { case primary, secondary, danger, ghost }
    var kind: Kind = .secondary
    var small = false
    /// Icon only: as wide as it is tall.
    var square = false
    init(_ kind: Kind = .secondary, small: Bool = false, square: Bool = false) { self.kind = kind; self.small = small; self.square = square }
    func makeBody(configuration: Configuration) -> some View {
        LButtonBody(label: configuration.label, pressed: configuration.isPressed, kind: kind, height: small ? B.small : B.regular, square: square)
    }
}

private struct LButtonBody<Label: View>: View {
    let label: Label
    let pressed: Bool
    let kind: LButton.Kind
    let height: CGFloat
    let square: Bool
    @Environment(\.isEnabled) private var enabled
    @StateObject private var hover = Box(false)

    var fill: Color {
        switch kind {
        case .primary: return T.accent
        case .ghost: return hover.v ? T.hover : .clear
        default: return hover.v ? T.hover : T.raised
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: B.radius(height).z, style: .continuous)
        label
            .font(T.ui(height < B.regular ? 11.5 : 12.5, .medium))
            .labelStyle(ButtonLabel())
            .foregroundStyle(kind == .primary ? .white : kind == .danger ? T.red : T.text)
            .padding(.horizontal, square ? 0 : height < B.regular ? 9.z : 12.z)
            .frame(width: square ? height.z : nil, height: height.z)
            .background(shape.fill(fill))
            .overlay(shape.fill(.white.opacity(kind == .primary && hover.v ? 0.08 : 0)))
            .overlay(shape.stroke(kind == .primary || kind == .ghost ? Color.clear : T.line, lineWidth: 1))
            .opacity(enabled ? (pressed ? 0.85 : 1) : 0.45)
            .contentShape(Rectangle())
            .hoverBox(hover)
    }
}

/// Icon and title in a button, spaced and sized the same everywhere.
struct ButtonLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6.z) {
            configuration.icon.font(T.ui(11, .semibold))
            configuration.title
        }
    }
}

struct EmptyState<Action: View>: View {
    let icon: String
    let title: String
    var detail: String = ""
    @ViewBuilder var action: () -> Action
    var body: some View {
        VStack(spacing: 10.z) {
            NavIcon(icon: icon, size: Brand.of(icon) == nil ? 30 : 26, weight: .light).foregroundStyle(T.text3)
                .frame(width: 64.z, height: 64.z)
                .background(Circle().fill(T.raised.opacity(0.6)))
            Text(title).font(T.ui(14, .medium)).foregroundStyle(T.text2)
            if !detail.isEmpty { Text(detail).font(T.ui(12)).foregroundStyle(T.text3).multilineTextAlignment(.center).frame(maxWidth: 340.z) }
            action()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(40.z)
    }
}

extension EmptyState where Action == EmptyView {
    init(icon: String, title: String, detail: String = "") {
        self.init(icon: icon, title: title, detail: detail) { EmptyView() }
    }
}

/// A hairline-bordered text field in Linear's input style.
struct LField: View {
    let placeholder: String
    @Binding var text: String
    var onSubmit: () -> Void = {}
    @FocusState private var focused: Bool
    var body: some View {
        TextField(placeholder, text: $text)
            .textFieldStyle(.plain)
            .font(T.ui(13))
            .focused($focused)
            .padding(.horizontal, 10.z)
            .frame(height: 32.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.raised))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(focused ? T.focus : T.line, lineWidth: 1))
            .onSubmit(onSubmit)
    }
}

struct Hairline: View {
    var body: some View { Rectangle().fill(T.lineSoft).frame(height: 1) }
}

// MARK: - Motion
//
// Still by default: a hover, a press, a refresh or a page switch changes
// things at once. Motion is kept only where it explains a change (a panel or
// sheet opening, a disclosure folding, a list making room for a row), as one
// short ease-out: no springs, bounces, scaling or sliding rows. A running
// state shows as a LayerIcon (App.swift).

enum M {
    /// Panels, sheets, disclosures and rows coming or going.
    static let snappy = Animation.easeOut(duration: 0.15)
}

extension View {
    /// Tracks the pointer for a hover fill, which changes at once.
    func hoverBox(_ box: Box<Bool>) -> some View {
        onHover { h in if box.v != h { box.v = h } }
    }

    /// A Menu drawn only by its label (a PickerChip or SelectFace), at its own size.
    func chipMenu() -> some View {
        menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
    }

    /// The grouped-card surface shared by Settings and Usage.
    func card(radius: CGFloat = 12) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius.z, style: .continuous)
        return self
            .background(T.raised.opacity(0.5), in: shape)
            .clipShape(shape)
            .overlay(shape.stroke(T.line, lineWidth: 1))
    }

    /// A warning's tinted box: a banner that asks for a restart or a reload.
    func warningBox(radius: CGFloat = 10) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius.z, style: .continuous)
        return background(shape.fill(T.orange.opacity(0.07))).overlay(shape.stroke(T.orange.opacity(0.3), lineWidth: 1))
    }

    func floatingPanel(radius: CGFloat = 14) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius.z, style: .continuous)
        return self
            .background(T.raised.opacity(0.72), in: shape)
            .background(.regularMaterial, in: shape)
            .overlay(shape.stroke(T.rim, lineWidth: 1))
            .clipShape(shape)
            .shadow(color: T.shade.opacity(0.5), radius: 40, y: 18)
    }
}

// MARK: - Native pieces

/// Asks before an action: true when its button (the first, beside Cancel) is clicked.
@MainActor func confirm(_ title: String, _ info: String = "", button: String, cancel: String = "Cancel", destructive: Bool = false) -> Bool {
    let a = NSAlert()
    a.messageText = title
    a.informativeText = info
    a.addButton(withTitle: button)
    a.addButton(withTitle: cancel)
    a.buttons.first?.hasDestructiveAction = destructive
    return a.runModal() == .alertFirstButtonReturn
}

/// AppKit's own tooltip (`NSView.toolTip`) on a view behind the control, so
/// clicks never reach it. SwiftUI's `.help` never showed on the composer's
/// send and stop buttons; use this where `.help` doesn't show.
struct Tooltip: NSViewRepresentable {
    let text: String

    func makeNSView(context: Context) -> NSView { let v = TipView(); updateNSView(v, context: context); return v }
    func updateNSView(_ v: NSView, context: Context) {
        let tip = text.isEmpty ? nil : text
        if v.toolTip != tip { v.toolTip = tip }
    }

    private final class TipView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func isAccessibilityElement() -> Bool { false }
    }
}

extension View {
    func tooltip(_ text: String) -> some View { background(Tooltip(text: text)).accessibilityHint(text) }
}

/// The page filter: a quiet pill whose border firms up while you type. ⌘F
/// focuses it, Esc clears it, the × empties it.
struct SearchField: View {
    var placeholder = "Filter"
    @Binding var text: String
    @FocusState private var focused: Bool
    @StateObject private var hover = Box(false)

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7.z, style: .continuous)
        HStack(spacing: 6.z) {
            Image(systemName: "magnifyingglass").font(T.ui(11, .semibold))
                .foregroundStyle(focused || !text.isEmpty ? T.text2 : T.text3)
            TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(T.text3))
                .textFieldStyle(.plain).font(T.ui(12.5)).foregroundStyle(T.text)
                .focused($focused)
                .onExitCommand { if text.isEmpty { focused = false } else { text = "" } }
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(T.ui(11.5)).foregroundStyle(T.text3)
                }
                .buttonStyle(.plain).help("Clear (Esc)")
            } else if !focused {
                Text("⌘F").font(T.ui(10.5, .medium)).foregroundStyle(T.text3.opacity(0.8))
            }
        }
        .padding(.horizontal, 9.z).frame(height: 28.z)
        .background(shape.fill(focused ? T.panel : hover.v ? T.hover : T.raised.opacity(0.55)))
        .overlay(shape.stroke(focused ? T.focus : T.line, lineWidth: 1))
        .contentShape(shape)
        .onTapGesture { focused = true }
        .hoverBox(hover)
        .background(Button("") { focused = true }.keyboardShortcut("f").opacity(0).allowsHitTesting(false))
    }
}

struct SlidingTabs: View {
    struct Tab: Identifiable {
        let id: String
        let label: String
        var count = 0
        var hot = false
        var icon: String? = nil
    }

    let tabs: [Tab]
    @Binding var selection: String

    var body: some View {
        HStack(spacing: 2.z) {
            ForEach(tabs) { t in
                let on = selection == t.id
                Button { selection = t.id } label: {
                    HStack(spacing: 6.z) {
                        if let icon = t.icon { Image(systemName: icon).font(T.ui(10.5, .medium)) }
                        Text(t.label).font(T.ui(12, .medium))
                        if t.count > 0 {
                            Text(verbatim: "\(t.count)").font(T.ui(10.5, .semibold)).monospacedDigit()
                                .foregroundStyle(t.hot ? .white : T.text2)
                                .padding(.horizontal, 5.z).frame(minHeight: 15.z)
                                .background(Capsule().fill(t.hot ? T.orange : T.line))
                        }
                    }
                    .foregroundStyle(on ? T.text : T.text2)
                    .padding(.horizontal, 11.z).frame(height: 26.z)
                    .background {
                        if on {
                            RoundedRectangle(cornerRadius: 6.z).fill(T.selected)
                                .shadow(color: T.shade.opacity(0.25), radius: 1.5, y: 0.5)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2.z)
        .background(RoundedRectangle(cornerRadius: 8.z).fill(T.raised.opacity(0.7)))
        .overlay(RoundedRectangle(cornerRadius: 8.z).stroke(T.lineSoft, lineWidth: 1))
        .fixedSize()
    }
}

/// A plain button that dims while it's held: no scale, no spring.
struct Pressable: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.85 : 1)
    }
}
