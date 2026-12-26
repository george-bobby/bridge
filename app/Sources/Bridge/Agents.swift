import AppKit
import SwiftUI

// MARK: - Agents

enum AgentKind: String, CaseIterable, Identifiable {
    case claude, codex, cursor, devin
    var id: String { rawValue }
    var label: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .cursor: return "Cursor"
        case .devin: return "Devin"
        }
    }
    /// The mark's colour: Anthropic's Clay for Claude's spark; the others' kits ship them in one colour.
    var color: Color { self == .claude ? Color(red: 0xD9 / 255, green: 0x77 / 255, blue: 0x57 / 255) : T.text }
    var hint: String {
        switch self {
        case .claude: return "Claude Code, in its own permission modes. Bridge's guard only refuses printing secrets, killing by pattern and writes to Bridge."
        case .codex: return "OpenAI Codex CLI. Uses its own sandbox and approvals, which come to you; Bridge's guard doesn't apply."
        case .cursor: return "Cursor's agent CLI. Uses its own permissions and asks nobody headless; Bridge's guard doesn't apply."
        case .devin: return "Devin CLI. Uses its own permission modes, which come to you; Bridge's guard doesn't apply."
        }
    }
    static func of(_ s: String) -> AgentKind { AgentKind(rawValue: s) ?? .claude }
}

/// Each agent's own mark (`AgentShape`, Brand.swift), bare, at chat-avatar size or inline.
struct AgentMark: View {
    let agent: AgentKind
    let size: CGFloat
    var body: some View {
        AgentShape(agent: agent).fill(agent.color, style: agent.markFill).frame(width: size.z, height: size.z)
    }
}

// MARK: - Usage

struct UsageWindow: Identifiable, Hashable {
    let j: JSON
    var id: String { j["id"].string }
    var label: String { j["label"].string }
    var short: String { j["short"].string }
    var used: Double? { j["usedPct"].isNull ? nil : j["usedPct"].double }
    var resetsAt: Double? { j["resetsAt"].isNull ? nil : j["resetsAt"].double / 1000 }
    var duration: Double? { j["duration"].isNull ? nil : j["duration"].double }
    /// What the percent is of ("$310.40 of $1,000.00"), shown beside it.
    var amount: String { j["amount"].string }
    var percent: String { used.map { "\(Int($0.rounded()))%" } ?? "—" }

    /// An empty meter, hidden, that holds a row's place in a shorter card.
    static let blank = UsageWindow(j: .obj(["label": .str(" ")]))

    var tone: Color {
        guard let u = used else { return T.text3 }
        return u >= 90 ? T.red : u >= 70 ? T.orange : T.green
    }

    /// When it runs out at the current pace, if that's before the reset.
    var runsOut: Double? {
        guard let u = used, u > 0, u < 100, let r = resetsAt, let d = duration else { return nil }
        let now = Date().timeIntervalSince1970
        let elapsed = d - (r - now)
        guard elapsed > 600 else { return nil }
        let eta = now + (100 - u) / (u / elapsed)
        return eta < r ? eta : nil
    }
}

enum Countdown {
    static func until(_ t: Double?) -> String {
        guard let t else { return "" }
        let s = Int(t - Date().timeIntervalSince1970)
        if s <= 0 { return "now" }
        let d = s / 86400, h = (s % 86400) / 3600, m = (s % 3600) / 60
        return d > 0 ? "\(d)d \(h)h" : h > 0 ? "\(h)h \(m)m" : "\(max(m, 1))m"
    }

    private static let dayClock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "EEE h:mm a"; return f }()
    private static let shortClock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "h:mm a"; return f }()

    static func clock(_ t: Double) -> String {
        let date = Date(timeIntervalSince1970: t)
        return (date.timeIntervalSinceNow > 86400 ? dayClock : shortClock).string(from: date)
    }
}

/// One line of a provider's windows section: a window, or a note in its place.
enum UsageSlot {
    case window(UsageWindow)
    case note(String, Color)
}

struct UsageProvider: Identifiable {
    let j: JSON
    var id: String { j["id"].string }
    var agent: AgentKind { AgentKind.of(id) }
    var ok: Bool { j["status"].string == "ok" }
    var windows: [UsageWindow] { j["windows"].array.map(UsageWindow.init) }
    /// The window closest to its limit: what the status bar shows.
    var tightest: UsageWindow? { windows.filter { $0.used != nil }.max { ($0.used ?? 0) < ($1.used ?? 0) } }
    var plan: String { j["plan"].string }
    var account: String { j["account"].string }
    var reason: String { j["reason"].string }
    /// Facts to list as label/value rows.
    var facts: [JSON] { j["details"].array.filter { !$0["info"].bool } }
    /// Explanations shown as a note rather than a row ("no plan limits published").
    var notes: [String] { j["details"].array.filter { $0["info"].bool }.map { $0["value"].string } }
    /// How loud a problem is: a missing login is just information; a
    /// rejected login or a failed request is something to fix.
    var problemTone: Color {
        if j["status"].string == "error" { return T.red }
        let r = reason.lowercased()
        return r.contains("rejected") || r.contains("expired") || r.contains("rate limited") ? T.orange : T.text3
    }
    /// The windows section, top to bottom: a problem, notes, then each window.
    var slots: [UsageSlot] {
        var out: [UsageSlot] = ok ? [] : [.note(reason, problemTone)]
        out += notes.map { .note($0, T.text3) }
        out += windows.map { .window($0) }
        return out.isEmpty ? [.note("No plan limits published", T.text3)] : out
    }
}

extension AppModel {
    var usageProviders: [UsageProvider] { usage["providers"].array.map(UsageProvider.init) }

    func loadUsage(refresh: Bool = false) async {
        do {
            usage = try await API.get("/api/usage\(refresh ? "?refresh=1" : "")")
            errors["usage"] = nil
        } catch {
            errors["usage"] = error.localizedDescription
        }
        feedRead("usage", ok: errors["usage"] == nil)
    }
}

struct UsageGauge: View {
    let provider: UsageProvider
    let window: UsageWindow

    var body: some View {
        let used = min(max((window.used ?? 0) / 100, 0), 1)
        HStack(spacing: 5.z) {
            ZStack {
                Circle().stroke(T.line, lineWidth: 2.2)
                Circle().trim(from: 0, to: used)
                    .stroke(window.tone, style: StrokeStyle(lineWidth: 2.2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                AgentMark(agent: provider.agent, size: 7)
            }
            .frame(width: 16.z, height: 16.z)
            Text(verbatim: window.percent).font(T.ui(11, .semibold)).foregroundStyle(window.tone).monospacedDigit().lineLimit(1)
        }
        .help("\(provider.agent.label) · \(window.label) · resets in \(Countdown.until(window.resetsAt))")
    }
}

/// Every agent's windows, compactly: the sidebar's usage popover. Each
/// provider is the page's card in short: its name and plan, then a row per
/// window, with label, bar, percent and countdown in columns that line up.
struct UsageCard: View {
    let providers: [UsageProvider]
    var open: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Plan usage").font(T.ui(13, .semibold)).foregroundStyle(T.text)
                Spacer()
                if let t = providers.map({ $0.j["fetchedAt"].double }).max(), t > 0 {
                    Text("Updated \(Fmt.since(t / 1000))").font(T.ui(11)).foregroundStyle(T.text3)
                }
            }
            .padding(.horizontal, 16.z).padding(.top, 14.z).padding(.bottom, 10.z)
            ForEach(providers) { p in
                Hairline()
                UsageCardRow(provider: p)
            }
            if let open {
                Hairline()
                Button(action: open) {
                    HStack(spacing: 6.z) {
                        Text("Open Usage")
                        Image(systemName: "arrow.right").font(T.ui(10, .semibold))
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(LButton())
                .padding(12.z)
            }
        }
        .frame(width: 340.z, alignment: .leading)
    }
}

struct UsageCardRow: View {
    let provider: UsageProvider

    var body: some View {
        VStack(alignment: .leading, spacing: 8.z) {
            HStack(spacing: 7.z) {
                AgentMark(agent: provider.agent, size: 16)
                Text(provider.agent.label).font(T.ui(12.5, .semibold)).foregroundStyle(T.text).fixedSize()
                if !provider.plan.isEmpty { Text(provider.plan).font(T.ui(11)).foregroundStyle(T.text3).lineLimit(1) }
            }
            ForEach(Array(provider.slots.enumerated()), id: \.offset) { _, slot in
                switch slot {
                case .window(let w): UsageCardWindow(window: w)
                case .note(let text, let tone): UsageNote(text: text, tone: tone)
                }
            }
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
    }
}

struct UsageCardWindow: View {
    let window: UsageWindow
    var body: some View {
        HStack(spacing: 10.z) {
            Text(window.label).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(1).frame(width: 96.z, alignment: .leading)
            UsageBar(window: window, height: 4)
            Text(verbatim: window.percent).font(T.ui(11.5, .semibold)).foregroundStyle(window.used == nil ? T.text3 : window.tone).monospacedDigit()
                .frame(width: 36.z, alignment: .trailing)
            Text(window.resetsAt == nil ? "—" : Countdown.until(window.resetsAt)).font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit()
                .lineLimit(1).frame(width: 48.z, alignment: .trailing)
        }
    }
}

/// A one-line explanation: info in grey, problems tinted.
struct UsageNote: View {
    let text: String
    var tone: Color = T.text3
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6.z) {
            Image(systemName: tone == T.text3 ? "info.circle" : "exclamationmark.triangle").font(T.ui(10.5, .medium))
            Text(text).font(T.ui(11.5)).fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(tone == T.text3 ? T.text2 : tone)
    }
}

struct UsageBar: View {
    let window: UsageWindow
    var height: CGFloat = 5
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(T.line)
                Capsule().fill(window.tone).frame(width: max(height.z, g.size.width * CGFloat((window.used ?? 0) / 100)))
                    .opacity(window.used == nil ? 0 : 1)
            }
        }
        .frame(height: height.z)
    }
}

/// The Usage page: plan windows per agent, and what Bridge ran on each.
/// Cards go two to a row when they fit; a row's cards share one shape.
struct UsageView: View {
    @Environment(AppModel.self) var model
    @StateObject private var width = Box<CGFloat>(0)

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Usage", icon: "gauge.with.dots.needle.50percent")
            ScrollView { content }
        }
    }

    var content: some View {
        VStack(alignment: .leading, spacing: 18.z) {
            if model.usageProviders.isEmpty {
                if let e = model.errors["usage"] {
                    LoadError(title: "Couldn't read plan usage", message: e) { Task { await model.loadUsage() } }
                } else {
                    ProgressView().controlSize(.small.z).frame(maxWidth: .infinity).padding(40.z)
                }
            }
            grid
            HStack(spacing: 6.z) {
                Image(systemName: "lock").font(T.ui(10, .medium))
                Text("Read with each agent's own login on this Mac. Bridge never stores those tokens.")
            }
            .font(T.ui(11.5)).foregroundStyle(T.text3)
        }
        .padding(28.z)
        .frame(maxWidth: 1000.z)
        .frame(maxWidth: .infinity)
    }

    var grid: some View {
        let all = model.usageProviders
        let columns = width.v >= 736.z ? 2 : 1
        let rows = stride(from: 0, to: all.count, by: columns).map { Array(all[$0 ..< min($0 + columns, all.count)]) }
        return VStack(spacing: 16.z) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in UsageRow(providers: row, columns: columns) }
        }
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width.v = $0 }
    }
}

/// What every card in a row makes room for, so their sections line up.
struct UsageShape {
    let slots: Int
    let facts: Int
    let acu: Bool
    init(_ providers: [UsageProvider]) {
        slots = providers.map(\.slots.count).max() ?? 0
        facts = providers.map(\.facts.count).max() ?? 0
        acu = providers.contains { $0.agent == .devin }
    }
}

struct UsageRow: View {
    let providers: [UsageProvider]
    let columns: Int
    var body: some View {
        let shape = UsageShape(providers)
        HStack(alignment: .top, spacing: 16.z) {
            ForEach(providers) { ProviderCard(provider: $0, shape: shape) }
            ForEach(0 ..< max(0, columns - providers.count), id: \.self) { _ in Color.clear.frame(maxWidth: .infinity, maxHeight: 1) }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// One agent: who and which plan, its windows (or what stands in for them),
/// its facts, then what Bridge ran on it. Every card has all four, each padded
/// to its row's `shape` with hidden rows.
struct ProviderCard: View {
    let provider: UsageProvider
    let shape: UsageShape

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(16.z)
            Hairline()
            windows.padding(16.z)
            if shape.facts > 0 {
                Hairline()
                facts.padding(.horizontal, 16.z).padding(.vertical, 4.z)
            }
            Spacer(minLength: 0)
            Hairline()
            local
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .card()
    }

    var header: some View {
        HStack(spacing: 10.z) {
            AgentMark(agent: provider.agent, size: 24)
            VStack(alignment: .leading, spacing: 2.z) {
                HStack(spacing: 6.z) {
                    Text(provider.agent.label).font(T.ui(14, .semibold)).foregroundStyle(T.text).fixedSize()
                    if !provider.plan.isEmpty { Chip(text: provider.plan) }
                }
                .frame(height: 22.z)
                Text(provider.account.isEmpty ? " " : provider.account).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer(minLength: 8.z)
            status
        }
    }

    @ViewBuilder var status: some View {
        if !provider.ok {
            Chip(text: provider.j["status"].string == "error" ? "Error" : "Unavailable", dot: provider.problemTone == T.text3 ? T.text3 : provider.problemTone)
        } else if let stale = provider.j["stale"].nonEmpty {
            Chip(text: "Stale", dot: T.orange).help(stale)
        }
    }

    var windows: some View {
        let slots = provider.slots
        return VStack(alignment: .leading, spacing: 14.z) {
            ForEach(Array(slots.enumerated()), id: \.offset) { _, slot in UsageSlotView(slot: slot) }
            ForEach(0 ..< max(0, shape.slots - slots.count), id: \.self) { _ in WindowMeter(window: .blank).hidden() }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    var facts: some View {
        let rows = provider.facts
        return VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { i, d in FactRow(label: d["label"].string, value: d["value"].string, first: i == 0) }
            ForEach(rows.count ..< max(rows.count, shape.facts), id: \.self) { i in FactRow(label: " ", value: " ", first: i == 0).hidden() }
        }
    }

    var local: some View {
        HStack(alignment: .top, spacing: 0) {
            LocalStat(title: "7 days", b: provider.j["local"]["week"], acu: provider.agent == .devin, room: shape.acu)
            LocalStat(title: "30 days", b: provider.j["local"]["month"], acu: provider.agent == .devin, room: shape.acu)
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
        .background(T.bg.opacity(0.35))
    }
}

/// A window, or a note at a window's height so the rows below stay level.
struct UsageSlotView: View {
    let slot: UsageSlot
    var body: some View {
        switch slot {
        case .window(let w): WindowMeter(window: w)
        case .note(let text, let tone):
            ZStack(alignment: .topLeading) {
                WindowMeter(window: .blank).hidden()
                UsageNote(text: text, tone: tone)
            }
        }
    }
}

/// Three lines, always: label, what it's of and the percent; the bar; the reset.
struct WindowMeter: View {
    let window: UsageWindow
    var body: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            top
            UsageBar(window: window, height: 6)
            bottom
        }
    }

    var top: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8.z) {
            Text(window.label).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            Spacer(minLength: 8.z)
            if !window.amount.isEmpty { Text(window.amount).font(T.ui(11.5)).foregroundStyle(T.text3).monospacedDigit().lineLimit(1) }
            Text(verbatim: window.percent).font(T.ui(12.5, .semibold)).foregroundStyle(window.used == nil ? T.text3 : window.tone).monospacedDigit()
                .frame(minWidth: 36.z, alignment: .trailing)
        }
    }

    var bottom: some View {
        HStack(spacing: 4.z) {
            Text(window.resetsAt.map { "Resets in \(Countdown.until($0)) · \(Countdown.clock($0))" } ?? "No reset time published").lineLimit(1)
            Spacer(minLength: 8.z)
            if let out = window.runsOut {
                Label("Runs out \(Countdown.clock(out))", systemImage: "exclamationmark.triangle.fill").foregroundStyle(T.orange).lineLimit(1)
            }
        }
        .font(T.ui(11)).foregroundStyle(T.text3)
    }
}

struct FactRow: View {
    let label: String
    let value: String
    var first = false
    var body: some View {
        VStack(spacing: 0) {
            if !first { Hairline() }
            HStack(alignment: .firstTextBaseline) {
                Text(label).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(1)
                Spacer(minLength: 12.z)
                Text(value).font(T.ui(12, .medium)).foregroundStyle(T.text).monospacedDigit().lineLimit(1).truncationMode(.middle).help(value)
            }
            .padding(.vertical, 8.z)
        }
    }
}

/// What Bridge ran on the agent over a period; `room` keeps an ACU line's
/// place when another card in the row has one.
struct LocalStat: View {
    let title: String
    let b: JSON
    let acu: Bool
    let room: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 3.z) {
            Text("Through Bridge · \(title)").font(T.ui(11)).foregroundStyle(T.text3)
            HStack(spacing: 4.z) {
                Text(verbatim: Fmt.plural(b["turns"].int, "turn"))
                Text("·").foregroundStyle(T.text3)
                Text(verbatim: "\(Fmt.tokens(b["tokens"].int)) tokens")
            }
            if acu || room { Text(String(format: "%.2f ACUs", b["acu"].double)).opacity(acu ? 1 : 0) }
        }
        .font(T.ui(12, .medium)).foregroundStyle(T.text2).monospacedDigit().lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Agent catalog

extension AppModel {
    func models(for agent: AgentKind) -> [JSON] {
        agentCatalog["agents"].array.first { $0["id"].string == agent.rawValue }?["models"].array ?? []
    }
    func installed(_ agent: AgentKind) -> Bool {
        let a = agentCatalog["agents"].array.first { $0["id"].string == agent.rawValue }
        return a.map { $0["installed"].bool } ?? (agent == .claude)
    }
}
