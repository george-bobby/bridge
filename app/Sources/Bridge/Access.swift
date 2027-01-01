import AppKit
import SwiftUI

// MARK: - Access mode

/// The five permission modes, and what each means for the agent at hand:
/// each runs as the agent's own mode (server/agents.js `command`), and what
/// the agent asks comes to you as its card; Bridge adds no asks of its own.
enum AccessMode: String, CaseIterable, Identifiable {
    case plan, manual, acceptEdits, auto, bypassPermissions
    var id: String { rawValue }
    static func of(_ s: String) -> AccessMode { AccessMode(rawValue: s) ?? .bypassPermissions }

    var label: String {
        switch self {
        case .plan: return "Plan mode"
        case .manual: return "Ask before acting"
        case .acceptEdits: return "Accept edits"
        case .auto: return "Auto"
        case .bypassPermissions: return "Bypass permissions"
        }
    }
    var short: String {
        switch self {
        case .plan: return "Plan"
        case .manual: return "Ask first"
        case .acceptEdits: return "Accept edits"
        case .auto: return "Auto"
        case .bypassPermissions: return "Bypass permissions"
        }
    }
    var icon: String {
        switch self {
        case .plan: return "map"
        case .manual: return "hand.raised"
        case .acceptEdits: return "pencil.and.outline"
        case .auto: return "wand.and.stars"
        case .bypassPermissions: return "bolt.shield"
        }
    }
    var tint: Color {
        switch self {
        case .plan: return T.purple
        case .manual: return T.text2
        case .acceptEdits: return T.green
        case .auto: return T.accent
        case .bypassPermissions: return T.orange
        }
    }

    func detail(_ a: AgentKind) -> String {
        switch (a, self) {
        case (.claude, .plan): return "Plans, changes nothing; builds once you approve."
        case (.claude, .manual): return "Asks before every call it isn't already allowed to make."
        case (.claude, .acceptEdits): return "Edits freely; asks before commands and the rest."
        case (.claude, .auto): return "A safety check runs routine calls; risky ones are held."
        case (.claude, .bypassPermissions): return "Runs everything unasked, outward writes too."
        case (.codex, .plan): return "Codex's plan mode, read-only; builds once approved."
        case (.codex, .manual): return "Read-only sandbox; asks before edits and commands."
        case (.codex, .acceptEdits): return "Works in the folder; asks to go beyond it."
        case (.codex, .auto): return "Works in the folder; its reviewer decides the rest."
        case (.codex, .bypassPermissions): return "No sandbox, no approvals, no Bridge guard."
        case (.cursor, .plan): return "Cursor's plan mode: proposes, edits nothing."
        case (.cursor, .manual): return "Refuses commands it isn't allowed to run."
        case (.cursor, .acceptEdits): return "Edits and runs commands (no edits-only mode)."
        case (.cursor, .auto): return "Its auto-review runs safe calls, refuses the rest."
        case (.cursor, .bypassPermissions): return "Runs everything unless explicitly denied."
        case (.devin, .plan): return "Devin's plan mode; builds once you approve."
        case (.devin, .manual): return "Ask mode: reads and answers, changes nothing."
        case (.devin, .acceptEdits): return "Edits in the folder; asks before commands."
        case (.devin, .auto): return "Smart: runs what a model judges safe, asks the rest."
        case (.devin, .bypassPermissions): return "Runs every tool unasked, no Bridge guard."
        }
    }

    func flag(_ a: AgentKind) -> String {
        switch (a, self) {
        case (.claude, .bypassPermissions): return "--dangerously-skip-permissions"
        case (.claude, _): return "--permission-mode \(rawValue)"
        case (.codex, .plan): return "plan mode, read-only, approvals on-request"
        case (.codex, .manual): return "sandbox read-only, approvals on-request"
        case (.codex, .acceptEdits): return "sandbox workspace-write, approvals on-request"
        case (.codex, .auto): return "sandbox workspace-write, approvals reviewer auto_review"
        case (.codex, .bypassPermissions): return "sandbox danger-full-access"
        case (.cursor, .plan): return "--mode plan"
        case (.cursor, .manual): return "no --force"
        case (.cursor, .auto): return "--auto-review"
        case (.cursor, _): return "--force"
        case (.devin, .plan): return "session mode plan"
        case (.devin, .manual): return "session mode ask"
        case (.devin, .acceptEdits): return "session mode accept-edits"
        case (.devin, .auto): return "session mode smart"
        case (.devin, .bypassPermissions): return "session mode bypass"
        }
    }
}

struct AccessPicker: View {
    let agent: AgentKind
    let mode: String
    /// A narrow composer: the mode's icon alone.
    var compact = false
    let pick: (String) -> Void
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    static func chip(_ m: AccessMode, compact: Bool, open: Bool = false) -> some View {
        PickerChip(text: compact ? "" : m.short, warn: m == .bypassPermissions, open: open) {
            Image(systemName: m.icon).font(T.ui(11, .medium)).foregroundStyle(m == .bypassPermissions ? T.orange : m.tint)
        }
    }

    var body: some View {
        let m = AccessMode.of(mode)
        Button { open.v.toggle() } label: { Self.chip(m, compact: compact, open: open.v) }
        .buttonStyle(Pressable())
        .help("\(m.label): \(m.detail(agent))")
        .popover(isPresented: $open.v, arrowEdge: .top) {
            AccessPanel(agent: agent, mode: m, pick: { open.v = false; pick($0.rawValue) }, close: { open.v = false })
        }
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen == "access" { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }
}

struct AccessPanel: View {
    let agent: AgentKind
    let mode: AccessMode
    let pick: (AccessMode) -> Void
    let close: () -> Void
    @StateObject private var hi = Box(0)
    @FocusState private var focused: Bool

    var body: some View {
        let all = AccessMode.allCases
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6.z) {
                AgentMark(agent: agent, size: 14)
                Text("Access for \(agent.label)").font(T.ui(12, .semibold)).foregroundStyle(T.text2)
                Spacer()
                if agent != .claude { Chip(text: "own sandbox", icon: "shield.slash", tint: T.orange) }
            }
            .padding(.horizontal, 14.z).frame(height: 38.z)
            Hairline()
            VStack(spacing: 2.z) {
                ForEach(Array(all.enumerated()), id: \.offset) { i, m in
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
        .pickerKeys(hi, count: all.count, start: all.firstIndex(of: mode) ?? 0, focused: $focused, pick: { pick(all[$0]) }, close: close)
    }

    func row(_ m: AccessMode, highlighted: Bool) -> some View {
        HStack(alignment: .top, spacing: 11.z) {
            Image(systemName: m.icon).font(T.ui(13, .medium)).foregroundStyle(m.tint)
                .frame(width: 28.z, height: 28.z)
                .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(m.tint.opacity(0.12)))
            VStack(alignment: .leading, spacing: 3.z) {
                Text(m.label).font(T.ui(13, .medium)).foregroundStyle(m == .bypassPermissions ? T.orange : T.text)
                Text(m.detail(agent)).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(1)
            }
            Spacer(minLength: 4.z)
            Image(systemName: "checkmark").font(T.ui(11, .bold)).foregroundStyle(T.accent).opacity(m == mode ? 1 : 0).padding(.top, 7.z)
        }
        .padding(.horizontal, 8.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
        .help(m.flag(agent))
    }
}
