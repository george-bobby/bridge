import SwiftUI
import AppKit

// Settings › Tokens: what the agents on this Mac spent (CodeBurn reads their
// local session logs and prices them), which MCP servers Bridge's sessions
// load (harness `mcp`), and the token savers that can be switched on for them
// (RTK, Caveman, Ponytail). Server: server/tokens.js, server/jobs.js.

struct TokensSettings: View {
    let q: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SpendSection(q: q)
            MCPRolesSection(q: q)
            SaversSection(q: q)
        }
    }
}

// MARK: MCP servers in Bridge sessions

/// A role's MCP servers: every one of yours, none, or a list.
enum MCPPick: Equatable {
    case all, none, only([String])

    init(_ j: JSON) {
        if case .arr(let a) = j { self = .only(a.map(\.string)) } else { self = j.string == "none" ? .none : .all }
    }

    var value: Any {
        switch self {
        case .all: return "all"
        case .none: return "none"
        case .only(let l): return l
        }
    }

    var label: String {
        switch self {
        case .all: return "All"
        case .none: return "None"
        case .only(let l): return l.count == 1 ? l[0] : "\(l.count) servers"
        }
    }

    func loads(_ name: String) -> Bool {
        switch self {
        case .all: return true
        case .none: return false
        case .only(let l): return l.contains(name)
        }
    }
}

/// Which of your Claude MCP servers the orchestrator's and the workers' sessions load.
struct MCPRolesSection: View {
    let q: String
    @Environment(AppModel.self) var model
    @ObservedObject private var store = MCPStore.shared

    static let roles: [(id: String, title: String, detail: String)] = [
        ("orchestrator", "Orchestrator", "It delegates, so work that needs a server goes to a worker"),
        ("worker", "Workers", "Task and Slack chats"),
    ]

    var body: some View {
        SSection(title: "MCP servers in Bridge sessions", detail: "A session sends the tool names of every server it loads with each API call. Claude sessions only; their next turn picks a change up") {
            ForEach(Self.roles, id: \.id) { r in
                if Prefs.hit(q, "mcp servers tools tokens bridge sessions orchestrator workers", r.title, r.detail) { row(r) }
            }
        }
        .task { if store.list(.claude).isNull { await store.load(.claude) } }
    }

    var servers: [MCPServer] { store.servers(.claude).filter { $0.enabled } }

    func row(_ r: (id: String, title: String, detail: String)) -> some View {
        let pick = MCPPick(model.config["harness"]["mcp"][r.id])
        return SRow(title: r.title, detail: r.detail + cost(pick)) {
            MCPPickButton(role: r.id, pick: pick, servers: servers, checking: store.checking(.claude)) { p in
                Task { await model.saveConfig(["harness": ["mcp": [r.id: p.value]]]) }
            }
        }
    }

    /// " · ~54k tokens a call" for the servers a pick loads, once their tools are known.
    func cost(_ pick: MCPPick) -> String {
        let loaded = servers.filter { pick.loads($0.name) }
        let known = loaded.compactMap(\.tokens)
        if loaded.isEmpty { return " · no MCP tools" }
        if known.isEmpty { return "" }
        return " · \(MCPPickButton.approx(known.reduce(0, +))) tokens a call"
    }
}

/// The chip and its panel: All, None, or only the servers you tick.
struct MCPPickButton: View {
    let role: String
    let pick: MCPPick
    let servers: [MCPServer]
    let checking: Bool
    let save: (MCPPick) -> Void
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    static func approx(_ n: Int) -> String { n >= 1000 ? "~\(Int((Double(n) / 1000).rounded()))k" : "~\(n)" }

    var body: some View {
        Button { open.v.toggle() } label: {
            PickerChip(text: pick.label, open: open.v) { Image(systemName: "puzzlepiece.extension").font(.system(size: 11, weight: .medium)).foregroundStyle(T.text3) }
        }
        .buttonStyle(Pressable(scale: 0.97))
        .popover(isPresented: $open.v, arrowEdge: .bottom) { panel }
        .onChange(of: data.snapshotOpen) { open.v = data.snapshotOpen == "mcp-\(role)" }
        .task { if data.snapshotOpen == "mcp-\(role)" { try? await Task.sleep(nanoseconds: 600_000_000); open.v = true } }
    }

    var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            choice("All servers", "Whatever Claude loads for you", pick == .all) { save(.all) }
            choice("None", "No MCP tools in these sessions", pick == .none) { save(.none) }
            Hairline()
            Text("Only these").font(T.ui(11, .semibold)).foregroundStyle(T.text3).padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 4)
            if servers.isEmpty {
                Text(checking ? "Reading Claude's servers…" : "No MCP servers on for Claude").font(T.ui(12)).foregroundStyle(T.text3).padding(.horizontal, 14).padding(.bottom, 10)
            }
            ForEach(servers) { s in server(s) }
        }
        .padding(.vertical, 6)
        .frame(width: 340)
    }

    func choice(_ title: String, _ detail: String, _ on: Bool, _ act: @escaping () -> Void) -> some View {
        Button { act(); open.v = false } label: {
            HStack(spacing: 10) {
                Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(T.accent).opacity(on ? 1 : 0)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                    Text(detail).font(T.ui(11)).foregroundStyle(T.text3)
                }
                Spacer()
            }
            .padding(.horizontal, 14).padding(.vertical, 6).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    func server(_ s: MCPServer) -> some View {
        let on: Bool = { if case .only(let l) = pick { return l.contains(s.name) }; return false }()
        return Button { toggle(s.name) } label: {
            HStack(spacing: 10) {
                Image(systemName: on ? "checkmark.square.fill" : "square").font(.system(size: 13)).foregroundStyle(on ? T.accent : T.text3)
                Text(s.name).font(T.ui(12.5)).foregroundStyle(T.text).lineLimit(1)
                Spacer(minLength: 8)
                Text(verbatim: facts(s)).font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit().lineLimit(1)
            }
            .padding(.horizontal, 14).padding(.vertical, 5).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// "2,147 tools · ~52k tokens", as far as Bridge knows them.
    func facts(_ s: MCPServer) -> String {
        guard let n = s.toolCount else { return s.status == "needs-auth" ? "needs sign-in" : "tools unknown" }
        let tools = n == 1 ? "1 tool" : "\(String(n).grouped) tools"
        return s.tokens.map { "\(tools) · \(Self.approx($0)) tokens" } ?? tools
    }

    /// Ticking a server switches to a list; none left is None.
    func toggle(_ name: String) {
        var l: [String] = { if case .only(let l) = pick { return l }; return [] }()
        if let i = l.firstIndex(of: name) { l.remove(at: i) } else { l.append(name) }
        save(l.isEmpty ? .none : .only(l))
    }
}

// MARK: Spend

struct SpendSection: View {
    let q: String
    @StateObject private var data = Box<JSON?>(nil)
    @StateObject private var period = Box("30days")
    @StateObject private var loading = Box(false)

    static let periods = [("today", "Today"), ("week", "7 days"), ("30days", "30 days"), ("month", "This month")]

    var d: JSON { data.v ?? .null }

    var body: some View {
        SSection(title: "Spend", detail: detail) {
            if Prefs.hit(q, "spend cost usage codeburn tokens calls sessions agent model project") {
                if data.v == nil || (loading.v && d["cost"].isNull) {
                    SRow(title: "Reading session logs…", detail: "CodeBurn's first run on a long history can take a minute") { ProgressView().controlSize(.small) }
                } else if !d["installed"].bool && d["ok"].bool {
                    SRow(title: "CodeBurn isn't installed", detail: "It reads each agent's local session logs and prices them", key: d["install"].string) { EmptyView() }
                } else if !d["ok"].bool {
                    SRow(title: "CodeBurn failed", detail: d["error"].string) { EmptyView() }
                } else {
                    SpendHeadline(d: d)
                    SpendTokens(d: d)
                    Breakdown(title: "By agent", rows: d["providers"].array, unit: "calls", count: "calls", currency: d["currency"].string)
                    Breakdown(title: "By model", rows: d["models"].array, unit: "calls", count: "calls", currency: d["currency"].string)
                    Breakdown(title: "By project", rows: d["projects"].array, unit: "sessions", count: "sessions", currency: d["currency"].string)
                    Breakdown(title: "By activity", rows: d["activities"].array, unit: "turns", count: "turns", currency: d["currency"].string)
                }
            }
        } trailing: {
            HStack(spacing: 6) {
                SSelect(value: period.v, choices: Self.periods) { p in period.v = p; load() }
                IconButton(icon: "arrow.clockwise", help: "Read the logs again", spinning: loading.v, size: B.small) { load(refresh: true) }
                    .disabled(loading.v)
            }
        }
        .task { load() }
    }

    var detail: String {
        var s = "From CodeBurn, which reads each agent's session logs on this Mac and prices them at list rates"
        if d["installed"].bool, let v = d["version"].nonEmpty { s += " (v\(v))" }
        return s
    }

    func load(refresh: Bool = false) {
        loading.v = true
        let p = period.v
        Task {
            var j: JSON
            do { j = try await API.request("GET", "/api/tokens/codeburn?period=\(p)\(refresh ? "&refresh=1" : "")", timeout: 330) }
            catch { j = .obj(["ok": .bool(false), "installed": .bool(true), "error": .str(error.localizedDescription)]) }
            if period.v == p { data.v = j }
            loading.v = false
        }
    }
}

enum Burn {
    static func money(_ v: Double, _ sym: String = "$") -> String {
        let s = sym.isEmpty ? "$" : sym
        if v >= 1000 { return s + String(format: "%.0f", v).grouped }
        return s + String(format: "%.2f", v)
    }
    static func count(_ v: Int) -> String {
        let d = Double(v)
        if d >= 1e9 { return String(format: "%.1fB", d / 1e9) }
        if d >= 1e6 { return String(format: "%.1fM", d / 1e6) }
        if d >= 1e4 { return String(format: "%.0fK", d / 1e3) }
        return String(v).grouped
    }
}

private extension String {
    /// 12345 → 12,345 without the locale (Text(verbatim:) everywhere here).
    var grouped: String {
        var out = ""
        for (i, c) in reversed().enumerated() {
            if i > 0 && i % 3 == 0 { out.append(",") }
            out.append(c)
        }
        return String(out.reversed())
    }
}

struct SpendHeadline: View {
    let d: JSON
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: Burn.money(d["cost"].double, d["currency"].string)).font(T.ui(26, .semibold)).foregroundStyle(T.text).monospacedDigit()
                Text(verbatim: "\(d["label"].string) · \(Burn.count(d["calls"].int)) calls · \(Burn.count(d["sessions"].int)) sessions")
                    .font(T.ui(12)).foregroundStyle(T.text3)
            }
            Spacer()
            HStack(spacing: 18) {
                ForEach(SpendSection.periods, id: \.0) { p in
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(p.1).font(T.ui(11)).foregroundStyle(T.text3)
                        Text(verbatim: Burn.money(d["totals"][p.0]["cost"].double, d["currency"].string)).font(T.ui(13, .medium)).foregroundStyle(T.text2).monospacedDigit()
                    }
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
    }
}

struct SpendTokens: View {
    let d: JSON
    var body: some View {
        let t = d["tokens"]
        HStack(spacing: 0) {
            stat("Input", Burn.count(t["input"].int))
            stat("Output", Burn.count(t["output"].int))
            stat("Cache read", Burn.count(t["cacheRead"].int))
            stat("Cache write", Burn.count(t["cacheWrite"].int))
            stat("Cache hit", "\(d["cacheHit"].int)%")
            stat("One-shot edits", "\(d["oneShot"].int)%")
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    func stat(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(T.ui(11)).foregroundStyle(T.text3)
            Text(verbatim: value).font(T.ui(13, .medium)).foregroundStyle(T.text).monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// One group (agents, models…): name, a bar scaled to the top row, cost.
struct Breakdown: View {
    let title: String
    let rows: [JSON]
    let unit: String
    let count: String
    let currency: String

    var body: some View {
        let peak = max(rows.map { $0["cost"].double }.max() ?? 0, 0.01)
        HStack(alignment: .top, spacing: 16) {
            Text(title).font(T.ui(13, .medium)).foregroundStyle(T.text).frame(width: 96, alignment: .leading)
            VStack(spacing: 7) {
                if rows.isEmpty { Text("Nothing in this period").font(T.ui(12)).foregroundStyle(T.text3).frame(maxWidth: .infinity, alignment: .leading) }
                ForEach(Array(rows.enumerated()), id: \.offset) { _, r in
                    HStack(spacing: 10) {
                        Text(r["name"].string).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(1).frame(width: 130, alignment: .leading)
                        GeometryReader { g in
                            Capsule().fill(T.accent.opacity(0.55)).frame(width: max(3, g.size.width * r["cost"].double / peak), height: 6)
                                .frame(maxHeight: .infinity, alignment: .center)
                        }
                        .frame(height: 14)
                        Text(verbatim: "\(Burn.count(r[count].int)) \(unit)").font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit().frame(width: 92, alignment: .trailing)
                        Text(verbatim: Burn.money(r["cost"].double, currency)).font(T.ui(12, .medium)).foregroundStyle(T.text).monospacedDigit().frame(width: 70, alignment: .trailing)
                    }
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}

// MARK: Token savers

struct SaversSection: View {
    let q: String
    @Environment(AppModel.self) var model
    @StateObject private var savers = Box<[JSON]>([])
    @StateObject private var busy = Box("")

    var body: some View {
        // SSection hides itself with no rows, so the load hangs off a wrapper that is always there.
        VStack(alignment: .leading, spacing: 0) {
            SSection(title: "Token savers", detail: "Off unless you turn them on. Each switch runs the commands its project documents, shown to you first; new sessions pick up the change") {
                ForEach(savers.v, id: \.self["id"].string) { s in
                    if Prefs.hit(q, "token savers reduce", s["name"].string, s["blurb"].string) { row(s) }
                }
            }
        }
        .task { await load() }
    }

    func row(_ s: JSON) -> some View {
        let id = s["id"].string
        var detail = s["blurb"].string
        if let stats = s["stats"].nonEmpty { detail += "\n\(stats)" }
        return SRow(title: s["name"].string, detail: detail) {
            HStack(spacing: 10) {
                ForEach(s["agents"].array, id: \.self["agent"].string) { a in
                    Chip(text: a["agent"].string, dot: a["on"].bool ? T.green : T.text3.opacity(0.4))
                }
                Chip(text: s["installed"].bool ? "Installed" : "Not installed")
                if let u = URL(string: s["url"].string) {
                    IconButton(icon: "arrow.up.right.square", help: s["url"].string, size: B.small) { NSWorkspace.shared.open(u) }
                }
                if busy.v == id { ProgressView().controlSize(.small) }
                SToggle(on: Binding(get: { s["enabled"].bool }, set: { on in flip(s, on) }))
                    .disabled(!busy.v.isEmpty)
            }
        }
    }

    func load() async {
        if let j = try? await API.get("/api/tokens/savers") { savers.v = j["savers"].array }
    }

    /// Shows the exact commands and what they touch, then runs them.
    func flip(_ s: JSON, _ on: Bool) {
        let cmds = s[on ? "enable" : "disable"].array.map { $0.array.map(\.string).joined(separator: " ") }
        let a = NSAlert()
        a.messageText = "\(on ? "Turn on" : "Turn off") \(s["name"].string)?"
        a.informativeText = "Bridge will run:\n\n" + cmds.joined(separator: "\n") + "\n\n" + s["changes"].string
        a.addButton(withTitle: on ? "Turn on" : "Turn off")
        a.addButton(withTitle: "Cancel")
        guard a.runModal() == .alertFirstButtonReturn else { return }
        let id = s["id"].string
        busy.v = id
        Task {
            await model.act {
                _ = try await API.request("POST", "/api/tokens/savers", ["id": id, "on": on], timeout: 900)
                model.say("\(s["name"].string) \(on ? "on" : "off") for new sessions")
            }
            await load()
            busy.v = ""
        }
    }
}
