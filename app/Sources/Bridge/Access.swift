import AppKit
import SwiftUI

// MARK: - Access mode

/// One of an agent's own permission modes, under its own name: a row of the
/// server's table (server/modes.js, the state's `meta.modes`). Its rung, on
/// the ladder every agent has a mode on, gives its icon and tint, and is what
/// a chat keeps when it changes agent.
struct AccessMode: Hashable {
    let id: String
    let name: String
    let rung: String
    let meaning: String
    let how: String

    static let rungs = ["plan", "reads", "edits", "auto", "full"]

    init(_ j: JSON) {
        id = j["id"].string; name = j["name"].string; rung = j["rung"].string
        meaning = j["meaning"].string; how = j["how"].string
    }
    init(unknown id: String) { self.id = id; name = id.isEmpty ? "Permissions" : id; rung = "full"; meaning = ""; how = "" }

    var full: Bool { rung == "full" }
    var icon: String {
        switch rung {
        case "plan": return "map"
        case "reads": return "eye"
        case "edits": return "pencil.and.outline"
        case "auto": return "wand.and.stars"
        default: return "bolt.shield"
        }
    }
    var tint: Color {
        switch rung {
        case "plan": return T.purple
        case "reads": return T.text2
        case "edits": return T.green
        case "auto": return T.accent
        default: return T.orange
        }
    }
}

extension AppModel {
    func accessModes(_ agent: AgentKind) -> [AccessMode] { modes[agent.rawValue] ?? modes["claude"] ?? [] }

    /// `id` as `agent`'s own mode, as the server settles it (`modes.native`):
    /// itself, else the agent's mode on its rung, else the agent's default.
    func access(_ agent: AgentKind, _ id: String) -> AccessMode {
        own(agent, id) ?? defaultAccess(agent)
    }

    /// Settings' default for the agent, else its mode that runs everything (`store.defaultMode`).
    func defaultAccess(_ agent: AgentKind) -> AccessMode {
        let rows = accessModes(agent)
        return own(agent, config["followup"]["modes"][agent.rawValue].string) ?? rows.first { $0.full } ?? AccessMode(unknown: "")
    }

    private func own(_ agent: AgentKind, _ id: String) -> AccessMode? {
        guard !id.isEmpty else { return nil }
        let rows = accessModes(agent)
        if let m = rows.first(where: { $0.id == id }) { return m }
        let rung = AccessMode.rungs.contains(id) ? id : modes.values.joined().first { $0.id == id }?.rung
        return rows.first { $0.rung == rung }
    }
}

struct AccessPicker: View {
    let agent: AgentKind
    /// The chat's stored mode, any agent's id or a rung's name; "" for the default.
    let mode: String
    /// A narrow composer: the mode's icon alone.
    var compact = false
    let pick: (String) -> Void
    @Environment(AppModel.self) var model
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    static func chip(_ m: AccessMode, compact: Bool, open: Bool = false) -> some View {
        PickerChip(text: compact ? "" : m.name, warn: m.full, open: open) {
            Image(systemName: m.icon).font(T.ui(11, .medium)).foregroundStyle(m.tint)
        }
    }

    var body: some View {
        let m = model.access(agent, mode)
        Button { open.v.toggle() } label: { Self.chip(m, compact: compact, open: open.v) }
        .buttonStyle(Pressable())
        .help("\(m.name): \(m.meaning)")
        .popover(isPresented: $open.v, arrowEdge: .top) {
            AccessPanel(agent: agent, modes: model.accessModes(agent), mode: m, pick: { open.v = false; pick($0.id) }, close: { open.v = false })
        }
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen == "access" { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }
}

struct AccessPanel: View {
    let agent: AgentKind
    let modes: [AccessMode]
    let mode: AccessMode
    let pick: (AccessMode) -> Void
    let close: () -> Void
    @StateObject private var hi = Box(0)
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6.z) {
                AgentMark(agent: agent, size: 14)
                Text("\(agent.label)'s modes").font(T.ui(12, .semibold)).foregroundStyle(T.text2)
                Spacer()
            }
            .padding(.horizontal, 14.z).frame(height: 38.z)
            Hairline()
            VStack(spacing: 2.z) {
                ForEach(Array(modes.enumerated()), id: \.offset) { i, m in
                    Button { pick(m) } label: { row(m, highlighted: hi.v == i) }
                        .buttonStyle(.plain)
                        .onHover { if $0 { hi.v = i } }
                }
            }
            .padding(6.z)
            Hairline()
            KeyHints(hints: [("↑↓", "navigate"), ("↩", "select"), ("esc", "close")]).padding(.horizontal, 14.z).frame(height: 32.z)
        }
        .frame(width: 400.z)
        .background(T.raised)
        .pickerKeys(hi, count: modes.count, start: modes.firstIndex(of: mode) ?? 0, focused: $focused, pick: { pick(modes[$0]) }, close: close)
    }

    func row(_ m: AccessMode, highlighted: Bool) -> some View {
        HStack(alignment: .top, spacing: 11.z) {
            Image(systemName: m.icon).font(T.ui(13, .medium)).foregroundStyle(m.tint)
                .frame(width: 28.z, height: 28.z)
                .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(m.tint.opacity(0.12)))
            VStack(alignment: .leading, spacing: 3.z) {
                Text(m.name).font(T.ui(13, .medium)).foregroundStyle(m.full ? T.orange : T.text)
                Text(m.meaning).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(1)
            }
            Spacer(minLength: 4.z)
            Image(systemName: "checkmark").font(T.ui(11, .bold)).foregroundStyle(T.accent).opacity(m == mode ? 1 : 0).padding(.top, 7.z)
        }
        .padding(.horizontal, 8.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
        .help(m.how)
    }
}
