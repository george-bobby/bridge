import AppKit
import SwiftUI

// MARK: - Access mode

/// The four permission modes, and what each means for the agent at hand:
/// each runs as the agent's own mode (server/agents.js `command`), and what
/// the agent asks comes to you as its card; Bridge adds no asks of its own.
enum AccessMode: String, CaseIterable, Identifiable {
    case plan, manual, acceptEdits, bypassPermissions
    var id: String { rawValue }
    static func of(_ s: String) -> AccessMode { AccessMode(rawValue: s) ?? .bypassPermissions }

    var label: String {
        switch self {
        case .plan: return "Plan mode"
        case .manual: return "Ask before acting"
        case .acceptEdits: return "Accept edits"
        case .bypassPermissions: return "Bypass permissions"
        }
    }
    var short: String {
        switch self {
        case .plan: return "Plan"
        case .manual: return "Ask first"
        case .acceptEdits: return "Accept edits"
        case .bypassPermissions: return "Bypass permissions"
        }
    }
    var icon: String {
        switch self {
        case .plan: return "map"
        case .manual: return "hand.raised"
        case .acceptEdits: return "pencil.and.outline"
        case .bypassPermissions: return "bolt.shield"
        }
    }
    var tint: Color {
        switch self {
        case .plan: return T.purple
        case .manual: return T.text2
        case .acceptEdits: return T.green
        case .bypassPermissions: return T.orange
        }
    }

    func detail(_ a: AgentKind) -> String {
        switch (a, self) {
        case (.claude, .plan): return "Reads and plans, changes nothing. Ends by asking you to approve its plan, then builds it."
        case (.claude, .manual): return "Asks you before every tool call it isn't already allowed to make."
        case (.claude, .acceptEdits): return "Edits files freely. Other tool calls it isn't already allowed to make come to you as Allow / Deny cards."
        case (.claude, .bypassPermissions): return "Runs everything without asking, outward writes too (Slack, PRs, Linear): the agent's own judgment decides."
        case (.codex, .plan): return "Codex's plan mode, read-only: asks what it needs, then asks you to approve its plan and builds it."
        case (.codex, .manual): return "Read-only sandbox: asks you before it edits a file or runs anything that needs more."
        case (.codex, .acceptEdits): return "Workspace-write sandbox: edits and runs commands in the folder, asks you before the network or anything outside it."
        case (.codex, .bypassPermissions): return "No sandbox and no approvals. Bridge's guard doesn't apply to Codex."
        case (.cursor, .plan): return "Cursor's plan mode: analyses and proposes, no edits."
        case (.cursor, .manual): return "Without --force: Cursor refuses commands it isn't allowed to run."
        case (.cursor, .acceptEdits): return "--force: edits and runs commands (Cursor has no edits-only mode)."
        case (.cursor, .bypassPermissions): return "--force: everything runs unless explicitly denied."
        case (.devin, .plan): return "Devin's plan mode: reads and plans, then asks you to approve its plan and builds it."
        case (.devin, .manual): return "Ask mode: reads and answers; it has no tools that change anything."
        case (.devin, .acceptEdits): return "Code mode: edits in the folder run; commands and the rest come to you as Allow / Deny cards."
        case (.devin, .bypassPermissions): return "Bypass mode: every tool runs without asking. Bridge's guard doesn't apply to Devin."
        }
    }

    func flag(_ a: AgentKind) -> String {
        switch (a, self) {
        case (.claude, .bypassPermissions): return "--dangerously-skip-permissions"
        case (.claude, _): return "--permission-mode \(rawValue)"
        case (.codex, .plan): return "plan mode, read-only, approvals on-request"
        case (.codex, .manual): return "sandbox read-only, approvals on-request"
        case (.codex, .acceptEdits): return "sandbox workspace-write, approvals on-request"
        case (.codex, .bypassPermissions): return "sandbox danger-full-access"
        case (.cursor, .plan): return "--mode plan"
        case (.cursor, .manual): return "no --force"
        case (.cursor, _): return "--force"
        case (.devin, .plan): return "session mode plan"
        case (.devin, .manual): return "session mode ask"
        case (.devin, .acceptEdits): return "session mode accept-edits"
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
                Text(m.detail(agent)).font(T.ui(11.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
                Text(m.flag(agent)).font(T.mono(10)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer(minLength: 4.z)
            Image(systemName: "checkmark").font(T.ui(11, .bold)).foregroundStyle(T.accent).opacity(m == mode ? 1 : 0).padding(.top, 7.z)
        }
        .padding(.horizontal, 8.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
    }
}
