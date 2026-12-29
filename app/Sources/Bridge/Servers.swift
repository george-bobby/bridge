import AppKit
import SwiftUI

// MCP servers for the four agents (server/mcp.js): the Settings pane, the
// editor and tools sheets, and the composer's MCP menu. Every change is
// written by the server into the agent's own config; env and header values
// never come back, so an edit that leaves one blank keeps it.

// MARK: - Data

struct MCPServer: Identifiable, Hashable {
    let j: JSON
    var id: String { "\(agent.rawValue)|\(name)" }
    var name: String { j["name"].string }
    var agent: AgentKind { AgentKind.of(j["agent"].string) }
    var type: String { j["type"].string }
    var remote: Bool { type != "stdio" }
    var command: String { j["command"].string }
    var args: [String] { j["args"].array.map(\.string) }
    var url: String { j["url"].string }
    var envKeys: [String] { j["envKeys"].array.map(\.string) }
    var headerKeys: [String] { j["headerKeys"].array.map(\.string) }
    var bearerEnv: String { j["bearerEnv"].string }
    var scope: String { j["scope"].string }
    var source: String { j["source"].string }
    var enabled: Bool { j["enabled"].bool }
    var editable: Bool { j["editable"].bool }
    var removable: Bool { j["removable"].bool }
    var toggleable: Bool { j["toggleable"].bool }
    var sharedWith: [AgentKind] { j["sharedWith"].array.map { AgentKind.of($0.string) } }
    var note: String { j["note"].string }
    var status: String { j["status"].string }
    var error: String { j["error"].string }
    var toolCount: Int? { j["toolCount"].isNull ? nil : j["toolCount"].int }
    /// A check runs for this row now; every other row keeps what it showed.
    var checking: Bool { j["checking"].bool }
    /// Its sign-in can't work until the provider gives this agent a client ID.
    var noClient: Bool { j["noClient"].bool }
    /// Bridge can check it on its own: Claude's through Claude, a repo's own command or an SSE server not.
    var testable: Bool { enabled && (agent == .claude || !((scope == "project" && !remote) || type == "sse")) }
    /// What its tool names cost a Claude session on every API call, roughly.
    var tokens: Int? { j["tokens"].isNull ? nil : j["tokens"].int }
    var toolNames: [String] { j["tools"].array.map { $0["name"].string } }

    /// The command line or URL, the way you'd type it.
    var line: String {
        if remote { return url }
        return ([command] + args.map { $0.contains(" ") ? "\"\($0)\"" : $0 }).joined(separator: " ")
    }

    var group: String {
        switch scope {
        case "project": return "In this project"
        case "plugin": return "From plugins"
        case "claudeai": return "claude.ai connectors"
        default: return "Yours"
        }
    }
}

enum MCPStatus {
    static func tone(_ s: String) -> Color {
        switch s {
        case "connected", "signed-in": return T.green
        case "needs-auth": return T.orange
        case "failed": return T.red
        case "pending", "checking": return T.yellow
        default: return T.text3
        }
    }

    /// One wording for every agent. Connected: a live check saw its tools.
    /// Signed in: the agent holds a sign-in, but Bridge can't list tools as it.
    static func label(_ s: MCPServer, busy: Bool) -> String {
        if busy { return "Checking…" }
        switch s.status {
        case "connected": return s.toolCount.map { $0 == 1 ? "Connected · 1 tool" : "Connected · \($0) tools" } ?? "Connected"
        case "signed-in": return "Signed in · tools not verified"
        default: return short(s, busy: false)
        }
    }

    /// The same states in a word, for the Across agents grid.
    static func short(_ s: MCPServer?, busy: Bool) -> String {
        guard let s else { return "Not set up" }
        if busy { return "Checking…" }
        switch s.status {
        case "connected": return "Connected"
        case "signed-in": return "Signed in"
        case "needs-auth": return s.noClient ? "Needs client ID" : "Needs sign-in"
        case "failed": return "Can't connect"
        case "disabled": return "Off"
        case "pending": return "Checking…"
        default: return "Not checked"
        }
    }
}

@MainActor
final class MCPStore: ObservableObject {
    static let shared = MCPStore()

    /// By agent (Settings, the default repo), "agent|run" (a chat's worktree) or "agent@project" (a project's folder).
    @Published var lists: [String: JSON] = [:]
    @Published var loading: Set<String> = []
    @Published var busy: Set<String> = []
    @Published var tools: [String: JSON] = [:]
    /// Rows a Test is checking now.
    @Published var testing: Set<String> = []
    /// Switches on their way, by row: the state asked for last. One request
    /// per row at a time; the last click wins and is what a reload shows.
    private var wanted: [String: Bool] = [:]
    private var sending: Set<String> = []
    /// Clicks per row, so a Test that overlapped one can't put back what the row was before it.
    private var switches: [String: Int] = [:]
    /// A save an agent refused, by its editor (`MCPSheet.draft`): that editor opens on it.
    var unsaved: [String: MCPForm] = [:]
    /// Loads that failed outright (the server's unreachable), by list key.
    @Published var errors: [String: String] = [:]
    /// The newest load per key: an older answer landing late is dropped.
    private var seq: [String: Int] = [:]
    @Published var selected = UserDefaults.standard.string(forKey: "mcp.agent") ?? "claude" {
        didSet { UserDefaults.standard.set(selected, forKey: "mcp.agent") }
    }

    static func key(_ agent: AgentKind, _ run: String?, project: String? = nil) -> String {
        run.map { "\(agent.rawValue)|\($0)" } ?? project.map { "\(agent.rawValue)@\($0)" } ?? agent.rawValue
    }
    static func query(_ run: String?, project: String? = nil, refresh: Bool = false) -> String {
        var q: [String] = []
        if let run { q.append("run=\(API.q(run))") } else if let project { q.append("project=\(API.q(project))") }
        if refresh { q.append("refresh=1") }
        return q.isEmpty ? "" : "?" + q.joined(separator: "&")
    }

    func list(_ agent: AgentKind, run: String? = nil, project: String? = nil) -> JSON { lists[Self.key(agent, run, project: project)] ?? .null }
    func servers(_ agent: AgentKind, run: String? = nil, project: String? = nil) -> [MCPServer] { list(agent, run: run, project: project)["servers"].array.map(MCPServer.init) }
    func checking(_ agent: AgentKind, run: String? = nil, project: String? = nil) -> Bool {
        list(agent, run: run, project: project)["checking"].bool || loading.contains(Self.key(agent, run, project: project))
    }

    /// Show this row as Checking: a Test on it, or a check that hasn't answered yet.
    func isChecking(_ s: MCPServer) -> Bool { testing.contains(s.id) || (s.enabled && s.checking && (s.status == "unknown" || s.status == "pending")) }

    /// Change one row of a list in place; the others stay as they are.
    private func patch(_ k: String, _ name: String, _ change: (inout [String: JSON]) -> Void) {
        guard var o = lists[k]?.object, var arr = o["servers"]?.array, let i = arr.firstIndex(where: { $0["name"].string == name }) else { return }
        var row = arr[i].object
        change(&row)
        arr[i] = .obj(row)
        o["servers"] = .arr(arr)
        lists[k] = .obj(o)
    }

    /// A switch not yet saved shows as asked, whatever an earlier read says,
    /// in the agents that share its file too.
    private func pending(_ out: JSON, _ agent: AgentKind) -> JSON {
        guard !wanted.isEmpty else { return out }
        func asked(_ r: JSON) -> Bool? {
            let n = r["name"].string
            return wanted["\(agent.rawValue)|\(n)"] ?? r["sharedWith"].array.lazy.compactMap { self.wanted["\($0.string)|\(n)"] }.first
        }
        var o = out.object
        guard let arr = o["servers"]?.array, arr.contains(where: { asked($0) != nil }) else { return out }
        o["servers"] = .arr(arr.map { r in
            guard let on = asked(r), r["enabled"].bool != on else { return r }
            var row = r.object
            row["enabled"] = .bool(on)
            row["status"] = .str(on ? "unknown" : "disabled")
            row["checking"] = .bool(on)
            return .obj(row)
        })
        return .obj(o)
    }

    /// Why the agent's list couldn't be read, if it couldn't: no answer, or the agent's CLI failed.
    func error(_ agent: AgentKind, run: String? = nil) -> String? {
        errors[Self.key(agent, run)] ?? list(agent, run: run)["error"].nonEmpty
    }

    @discardableResult
    func load(_ agent: AgentKind, run: String? = nil, project: String? = nil, refresh: Bool = false) async -> Bool {
        let k = Self.key(agent, run, project: project)
        seq[k, default: 0] += 1
        let mine = seq[k]!
        if refresh { loading.insert(k) }
        defer { if refresh && seq[k] == mine { loading.remove(k) } }
        do {
            let out = pending(try await API.get("/api/mcp/\(agent.rawValue)\(Self.query(run, project: project, refresh: refresh))"), agent)
            guard seq[k] == mine else { return true }
            errors[k] = nil
            if lists[k] != out { lists[k] = out }
            return true
        } catch {
            guard seq[k] == mine else { return false }
            errors[k] = error.localizedDescription
            return false
        }
    }

    func loadAll(refresh: Bool = false) async {
        await withTaskGroup(of: Void.self) { g in
            for a in AgentKind.allCases { g.addTask { await self.load(a, refresh: refresh) } }
        }
    }

    /// The server's `mcp` event: a check finished or a config changed. Lists
    /// for chats no longer on screen are dropped; their composer reloads one.
    func changed(_ agent: String, live: Set<String>) {
        let a = AgentKind.of(agent)
        for k in lists.keys where k == a.rawValue || k.hasPrefix("\(a.rawValue)|") || k.hasPrefix("\(a.rawValue)@") {
            let run = k.contains("|") ? String(k.split(separator: "|", maxSplits: 1)[1]) : nil
            let project = k.contains("@") ? String(k.split(separator: "@", maxSplits: 1)[1]) : nil
            if let run, !live.contains(run) { lists[k] = nil; continue }
            Task { await load(a, run: run, project: project) }
        }
    }

    /// Tools are per server and per folder: a repo can override a server.
    static func toolKey(_ s: MCPServer, _ run: String?) -> String { "\(s.id)|\(run ?? "")" }

    /// The switch moves at once, on this row and on the same server in the
    /// agents that load its file; only this row is sent, the latest click
    /// last, and a refusal shows the row as the server has it.
    func setEnabled(_ s: MCPServer, _ on: Bool, run: String?, model: AppModel) async {
        wanted[s.id] = on
        switches[s.id, default: 0] += 1
        // Each agent's own row before this click (shared rows can differ): a failed save and reread puts it back.
        let before = Dictionary(uniqueKeysWithValues: ([s.agent] + s.sharedWith).map { a in (a, list(a, run: run)["servers"].array.first { $0["name"].string == s.name }) })
        for a in [s.agent] + s.sharedWith {
            patch(Self.key(a, run), s.name) { row in
                row["enabled"] = .bool(on)
                row["status"] = .str(on ? "unknown" : "disabled")
                row["checking"] = .bool(on)
            }
        }
        // One on its way sends this click when it's back.
        guard sending.insert(s.id).inserted else { return }
        var saved = s.enabled
        var refused: (on: Bool, why: String)? = nil
        while let want = wanted[s.id], want != saved {
            do {
                try await API.post("/api/mcp/\(s.agent.rawValue)/\(API.q(s.name))/enabled\(Self.query(run))", ["enabled": want])
                saved = want
            } catch {
                refused = (want, error.localizedDescription)
                break
            }
        }
        wanted[s.id] = nil
        sending.remove(s.id)
        if let refused { model.say("Couldn't turn \(s.name) \(refused.on ? "on" : "off") for \(s.agent.label): \(refused.why)", bad: true) }
        else if saved != s.enabled { model.say(saved ? "Turned on \(s.name) for \(s.agent.label)" : "Turned off \(s.name) for \(s.agent.label)") }
        for a in [s.agent] + s.sharedWith where !(await load(a, run: run)) {
            // Neither saved nor reread (the server's gone): the row as the server last had it, not checking.
            patch(Self.key(a, run), s.name) { row in
                // Only what the switch changed: an edit saved meanwhile keeps its fields.
                if saved == s.enabled, let b = before[a] ?? nil {
                    row["enabled"] = b["enabled"]
                    row["status"] = b["status"]
                } else {
                    row["enabled"] = .bool(saved)
                    row["status"] = .str(saved ? "unknown" : "disabled")
                }
                row["checking"] = .bool(false)
            }
        }
        if run != nil { await load(s.agent) }
    }

    /// Test one row: a connection check, never a tool call or a sign-in. Only that row shows Checking.
    func test(_ s: MCPServer, run: String?, model: AppModel) async {
        guard testing.insert(s.id).inserted else { return }
        defer { testing.remove(s.id) }
        let clicks = switches[s.id, default: 0], switching = wanted[s.id] != nil
        do {
            let row = try await API.post("/api/mcp/\(s.agent.rawValue)/\(API.q(s.name))/test\(Self.query(run))")["server"]
            // A switch before it answered wins: its row is newer than this one.
            if !switching, wanted[s.id] == nil, switches[s.id, default: 0] == clicks, !row.isNull { patch(Self.key(s.agent, run), s.name) { $0 = row.object } }
        } catch {
            model.say("Couldn't test \(s.name) for \(s.agent.label): \(error.localizedDescription)", bad: true)
        }
    }

    func remove(_ s: MCPServer, model: AppModel) async {
        let a = NSAlert()
        a.messageText = "Remove \(s.name) from \(s.agent.label)?"
        a.informativeText = s.sharedWith.isEmpty ? "It's deleted from \(s.source)." : "It's deleted from \(s.source), which \(s.sharedWith.map(\.label).joined(separator: " and ")) loads too."
        a.addButton(withTitle: "Remove")
        a.addButton(withTitle: "Cancel")
        a.buttons.first?.hasDestructiveAction = true
        guard a.runModal() == .alertFirstButtonReturn else { return }
        busy.insert(s.id)
        defer { busy.remove(s.id) }
        await model.act {
            try await API.delete("/api/mcp/\(s.agent.rawValue)/\(API.q(s.name))")
            model.say("Removed \(s.name) from \(s.agent.label)")
        }
        await load(s.agent)
    }

    func login(_ s: MCPServer, model: AppModel) async {
        await model.act {
            try await API.post("/api/mcp/\(s.agent.rawValue)/\(API.q(s.name))/login")
            model.say("\(s.agent.label) opened the sign-in for \(s.name) in your browser")
        }
    }

    func loadTools(_ s: MCPServer, run: String?, refresh: Bool = false) async {
        let k = Self.toolKey(s, run)
        if tools[k] != nil && !refresh { return }
        if refresh { tools[k] = nil }
        do {
            tools[k] = try await API.get("/api/mcp/\(s.agent.rawValue)/\(API.q(s.name))/tools\(Self.query(run, refresh: refresh))")
        } catch {
            tools[k] = .obj(["tools": .arr([]), "error": .str(error.localizedDescription)])
        }
    }
}

/// What the overlay sheet shows: the editor (add or edit) or a tools list.
enum MCPSheet: Equatable {
    case add(AgentKind)
    case edit(MCPServer)
    case tools(MCPServer, run: String?)

    /// Which editor a refused save's draft belongs to.
    var draft: String {
        switch self {
        case .add(let a): return "add|\(a.rawValue)"
        case .edit(let s): return "edit|\(s.id)"
        case .tools: return ""
        }
    }
}

// MARK: - Shared pieces

/// The transport mark with a status dot on its corner.
struct MCPMark: View {
    let server: MCPServer
    var busy = false
    var size: CGFloat = 30

    var body: some View {
        let tone = busy ? T.yellow : MCPStatus.tone(server.status)
        RoundedRectangle(cornerRadius: size.z * 0.27, style: .continuous)
            .fill(T.raised)
            .overlay(RoundedRectangle(cornerRadius: size.z * 0.27, style: .continuous).stroke(T.line, lineWidth: 1))
            .overlay(Image(systemName: server.scope == "claudeai" ? "cloud" : server.remote ? "globe" : "terminal").font(T.ui(size * 0.42, .medium)).foregroundStyle(server.enabled ? T.text2 : T.text3))
            .overlay(alignment: .bottomTrailing) {
                Circle().fill(tone).frame(width: size.z * 0.3, height: size.z * 0.3)
                    .overlay(Circle().stroke(T.panel, lineWidth: 2))
                    .offset(x: 2.z, y: 2.z)
                    .opacity(server.status == "unknown" && !busy ? 0.6 : 1)
            }
            .frame(width: size.z, height: size.z)
            .opacity(server.enabled ? 1 : 0.7)
    }
}

/// "Connected · 12 tools", tinted by health; why, when it can't connect.
struct MCPStatusLine: View {
    let server: MCPServer
    var busy = false

    var body: some View {
        let s = server
        HStack(spacing: 5.z) {
            Circle().fill(busy ? T.yellow : MCPStatus.tone(s.status)).frame(width: 6.z, height: 6.z)
            Text(MCPStatus.label(s, busy: busy)).font(T.ui(11.5, .medium))
                .foregroundStyle(busy ? T.text3 : s.status == "failed" ? T.red : s.status == "needs-auth" ? T.orange : T.text3)
            if !busy && !s.error.isEmpty && s.enabled {
                Text(s.error).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail).help(s.error)
            }
        }
    }
}

struct ScopeChips: View {
    let server: MCPServer
    var body: some View {
        HStack(spacing: 4.z) {
            if server.scope == "local" { Chip(text: "This project") }
            if server.scope == "project" { Chip(text: "Repo file") }
            if !server.sharedWith.isEmpty {
                Chip(text: "Shared with \(server.sharedWith.map(\.label).joined(separator: ", "))", icon: "link")
                    .help(server.note)
            }
        }
    }
}

// MARK: - Settings pane

struct MCPSettings: View {
    @Environment(AppModel.self) var model
    @ObservedObject var store = MCPStore.shared
    let q: String

    var agent: AgentKind { AgentKind.of(store.selected) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MCPRolesSection(q: q)
            if q.isEmpty {
                AgentCards(store: store)
                    .padding(.bottom, 24.z)
                MCPAcross(store: store)
                agentHeader
                AgentServers(agent: agent, q: "")
                    .id(agent)
            } else {
                ForEach(AgentKind.allCases) { a in AgentServers(agent: a, q: q) }
            }
        }
        .task { await store.loadAll() }
        .onReload { await store.loadAll(refresh: $0) }
    }

    var agentHeader: some View {
        let l = store.list(agent)
        let files = l["files"].array.map(\.string)
        return HStack(alignment: .center, spacing: 10.z) {
            AgentMark(agent: agent, size: 22)
            VStack(alignment: .leading, spacing: 2.z) {
                Text("\(agent.label)'s servers").font(T.ui(13, .semibold)).foregroundStyle(T.text)
                if !files.isEmpty {
                    Text(files.joined(separator: "  ·  ")).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                }
            }
            Spacer()
            Button { model.mcpSheet = .add(agent) } label: { Label("Add server", systemImage: "plus") }
                .buttonStyle(LButton(.primary, small: true))
                .disabled(!l["installed"].bool && !l.isNull)
        }
        .padding(.horizontal, 2.z)
        .padding(.bottom, 12.z)
    }
}

/// The four agents side by side (two by two in a narrow column): how many
/// servers each loads and how they're doing.
struct AgentCards: View {
    @ObservedObject var store: MCPStore

    var body: some View {
        let all = AgentKind.allCases
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10.z) { cards(all, min: 130) }
            VStack(spacing: 10.z) {
                HStack(spacing: 10.z) { cards(Array(all.prefix(2))) }
                HStack(spacing: 10.z) { cards(Array(all.dropFirst(2))) }
            }
        }
    }

    func cards(_ agents: [AgentKind], min: CGFloat? = nil) -> some View {
        ForEach(agents) { a in
            AgentCard(agent: a, list: store.list(a), failed: store.error(a) != nil, checking: store.checking(a), on: store.selected == a.rawValue) {
                store.selected = a.rawValue
            }
            .frame(minWidth: min?.z)
        }
    }
}

struct AgentCard: View {
    let agent: AgentKind
    let list: JSON
    let failed: Bool
    let checking: Bool
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        let servers = list["servers"].array.map(MCPServer.init)
        let enabled = servers.filter(\.enabled)
        let bad = enabled.filter { $0.status == "failed" || $0.status == "needs-auth" }.count
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10.z) {
                HStack(spacing: 8.z) {
                    AgentMark(agent: agent, size: 20)
                    Text(agent.label).font(T.ui(13, .semibold)).foregroundStyle(T.text)
                    Spacer(minLength: 0)
                    if checking { ProgressView().controlSize(.mini.z).transition(.opacity) }
                }
                summary(servers: servers, enabled: enabled.count, bad: bad)
                health(enabled)
            }
            .padding(12.z)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(on ? T.selected : hover.v ? T.hover : T.raised.opacity(0.6)))
            .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(on ? T.accent.opacity(0.7) : T.line, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
        .animation(M.snappy, value: on)
    }

    @ViewBuilder func summary(servers: [MCPServer], enabled: Int, bad: Int) -> some View {
        if list.isNull && failed {
            Text("Couldn't load").font(T.ui(11.5)).foregroundStyle(T.orange)
        } else if list.isNull {
            Text("Loading…").font(T.ui(11.5)).foregroundStyle(T.text3)
        } else if !list["installed"].bool {
            Text("Not installed").font(T.ui(11.5)).foregroundStyle(T.text3)
        } else {
            HStack(spacing: 4.z) {
                Text(verbatim: "\(enabled) of \(servers.count) on").foregroundStyle(T.text2)
                Spacer(minLength: 4.z)
                if bad > 0 {
                    HStack(spacing: 3.z) {
                        Image(systemName: "exclamationmark.circle.fill").font(T.ui(9.5))
                        Text(verbatim: "\(bad)")
                    }
                    .foregroundStyle(T.orange)
                    .help(bad == 1 ? "1 server needs you" : "\(bad) servers need you")
                }
            }
            .font(T.ui(11.5, .medium)).monospacedDigit().lineLimit(1)
        }
    }

    /// One segment per enabled server, coloured by health.
    func health(_ enabled: [MCPServer]) -> some View {
        HStack(spacing: 2.z) {
            if enabled.isEmpty {
                Capsule().fill(T.line).frame(height: 4.z)
            } else {
                ForEach(enabled) { s in
                    Capsule().fill(MCPStore.shared.isChecking(s) ? T.yellow.opacity(0.5) : MCPStatus.tone(s.status).opacity(s.status == "unknown" ? 0.4 : 0.9)).frame(height: 4.z)
                }
            }
        }
    }
}

/// Each server set up in more than one agent, with what every agent makes
/// of it: which connect, which hold a sign-in, which need one. A cell opens
/// that agent's list below.
struct MCPAcross: View {
    @ObservedObject var store: MCPStore
    static let cell: CGFloat = 118

    var body: some View {
        let agents = AgentKind.allCases
        let rows = agents.flatMap { a in store.servers(a).filter { $0.scope != "claudeai" } }
        let names = Dictionary(grouping: rows, by: \.name).filter { Set($0.value.map(\.agent)).count > 1 }.keys.sorted()
        if !names.isEmpty {
            SSection(title: "Across agents", detail: "Servers in more than one agent, and how each connects") {
                header(agents)
                ForEach(names, id: \.self) { n in line(n, agents) }
            }
        }
    }

    func header(_ agents: [AgentKind]) -> some View {
        HStack(spacing: 8.z) {
            Text("Server").frame(maxWidth: .infinity, alignment: .leading)
            ForEach(agents) { a in
                HStack(spacing: 5.z) {
                    AgentMark(agent: a, size: 12)
                    Text(a.label).lineLimit(1)
                    Spacer(minLength: 0)
                }
                .frame(width: Self.cell.z)
            }
        }
        .font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
        .padding(.horizontal, 16.z).padding(.vertical, 8.z)
    }

    func line(_ name: String, _ agents: [AgentKind]) -> some View {
        HStack(spacing: 8.z) {
            Text(name).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1).truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(agents) { a in cell(a, name, store.servers(a).first { $0.name == name && $0.scope != "claudeai" }) }
        }
        .padding(.horizontal, 16.z).padding(.vertical, 9.z)
    }

    func cell(_ a: AgentKind, _ name: String, _ s: MCPServer?) -> some View {
        let busy = s.map(store.isChecking) ?? false
        let tone = s.map { busy ? T.yellow : MCPStatus.tone($0.status) } ?? T.line
        let ink = s.map { busy ? T.text2 : $0.status == "needs-auth" ? T.orange : $0.status == "failed" ? T.red : T.text2 } ?? T.text3
        let why = s.map { "\(a.label): \(MCPStatus.label($0, busy: busy))\($0.error.isEmpty ? "" : ". \($0.error)")" } ?? "\(a.label) doesn't load \(name)"
        return Button { store.selected = a.rawValue } label: {
            HStack(spacing: 5.z) {
                Circle().fill(tone).frame(width: 6.z, height: 6.z)
                Text(MCPStatus.short(s, busy: busy)).font(T.ui(11.5, .medium)).foregroundStyle(ink).lineLimit(1)
                Spacer(minLength: 0)
            }
            .frame(width: Self.cell.z)
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .help(why)
    }
}

/// One agent's servers, as cards grouped by where they come from.
struct AgentServers: View {
    @Environment(AppModel.self) var model
    @ObservedObject var store = MCPStore.shared
    let agent: AgentKind
    let q: String

    var body: some View {
        let l = store.list(agent)
        let servers = store.servers(agent).filter { Prefs.hit(q, $0.name, $0.line, $0.source, agent.label, "mcp server tools") }
        let groups = ["Yours", "In this project", "From plugins", "claude.ai connectors"]
        VStack(alignment: .leading, spacing: 0) {
            if q.isEmpty, let err = store.error(agent) {
                LoadError(title: "Couldn't load the servers", message: err) { Task { await store.load(agent, refresh: true) } }.padding(.bottom, 28.z)
            } else if q.isEmpty && l.isNull {
                ProgressView().controlSize(.small.z).frame(maxWidth: .infinity).padding(40.z)
            } else if q.isEmpty && !l["installed"].bool {
                notInstalled
            } else if q.isEmpty && servers.isEmpty {
                empty
            }
            ForEach(groups, id: \.self) { g in
                let rows = servers.filter { $0.group == g }
                SSection(title: q.isEmpty ? g : "\(agent.label) · \(g)", detail: q.isEmpty ? blurb(g) : "") {
                    ForEach(rows) { s in MCPRow(server: s) }
                }
            }
        }
    }

    func blurb(_ g: String) -> String {
        switch g {
        case "In this project": return "Checked into the repo; edit the file to change them"
        case "From plugins": return agent == .devin ? "Installed with Devin plugins. Turning one off adds an override to ~/.config/devin/mcp_config.json" : "Installed with \(agent.label) plugins"
        case "claude.ai connectors": return "Connected on claude.ai. On/off applies to this project"
        default: return agent == .claude || agent == .cursor ? "Turning one off moves it out of \(agent.label)'s config until you turn it back on" : ""
        }
    }

    var notInstalled: some View {
        HStack(spacing: 12.z) {
            AgentMark(agent: agent, size: 28)
            VStack(alignment: .leading, spacing: 2.z) {
                Text("\(agent.label) isn't installed").font(T.ui(13, .medium)).foregroundStyle(T.text)
                Text("Install its CLI and it shows up here with the servers it loads.").font(T.ui(12)).foregroundStyle(T.text3)
            }
            Spacer()
        }
        .padding(16.z).card(radius: 10).padding(.bottom, 28.z)
    }

    var empty: some View {
        VStack(spacing: 10.z) {
            Image(systemName: "puzzlepiece.extension").font(T.ui(22, .light)).foregroundStyle(T.text3)
                .frame(width: 48.z, height: 48.z).background(Circle().fill(T.raised))
            Text("\(agent.label) has no MCP servers").font(T.ui(13, .medium)).foregroundStyle(T.text2)
            Text("Add one to give its sessions more tools: a database, a browser, your issue tracker.").font(T.ui(12)).foregroundStyle(T.text3).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity).padding(32.z).card(radius: 10).padding(.bottom, 28.z)
    }
}

/// One server: mark, name and command, status, then the same slots on
/// every row of every agent (its action, its tools, the switch, the menu),
/// so they line up down the list.
struct MCPRow: View {
    @Environment(AppModel.self) var model
    @ObservedObject var store = MCPStore.shared
    let server: MCPServer
    @StateObject private var hover = Box(false)

    var body: some View {
        let s = server
        let busy = store.isChecking(s)
        HStack(alignment: .center, spacing: 12.z) {
            MCPMark(server: s, busy: busy)
            VStack(alignment: .leading, spacing: 4.z) {
                HStack(spacing: 6.z) {
                    Text(s.name).font(T.ui(13, .medium)).foregroundStyle(s.enabled ? T.text : T.text2).lineLimit(1)
                    ScopeChips(server: s)
                }
                Text(s.line.isEmpty ? s.source : s.line).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle).help(s.line)
                MCPStatusLine(server: s, busy: busy)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .padding(.horizontal, 16.z).padding(.vertical, 11.z)
        .background(hover.v ? T.hover.opacity(0.45) : .clear)
        .contentShape(Rectangle())
        .hoverBox(hover)
        .contextMenu { menuItems }
    }

    var trailing: some View {
        let s = server
        return HStack(spacing: 8.z) {
            action.frame(width: 76.z, alignment: .trailing)
            toolsButton.frame(width: 72.z, alignment: .trailing)
            SToggle(on: Binding(get: { s.enabled }, set: { v in Task { await store.setEnabled(s, v, run: nil, model: model) } }))
                .disabled(!s.toggleable || store.busy.contains(s.id))
                .help(s.toggleable ? (s.enabled ? "Turn off" : "Turn on") : s.note)
            MoreMenu(size: B.small) { menuItems }
        }
    }

    /// Sign in when it needs one, Retry when it can't connect, else Test.
    @ViewBuilder var action: some View {
        let s = server
        if s.enabled && s.status == "needs-auth" && s.remote && !s.noClient {
            Button("Sign in") { Task { await store.login(s, model: model) } }.buttonStyle(LButton(small: true))
                .help("Opens \(s.agent.label)'s own sign-in in your browser")
        } else if s.testable {
            Button(s.status == "failed" ? "Retry" : "Test") { Task { await store.test(s, run: nil, model: model) } }
                .buttonStyle(LButton(s.status == "failed" ? .secondary : .ghost, small: true))
                .disabled(store.testing.contains(s.id))
                .help("Check the connection now. Runs no tool and starts no sign-in")
        }
    }

    /// Its tool count. Dimmed when only another agent's connection listed them.
    @ViewBuilder var toolsButton: some View {
        let s = server
        if let n = s.toolCount, s.enabled {
            Button { model.mcpSheet = .tools(s, run: nil) } label: {
                HStack(spacing: 4.z) {
                    Image(systemName: "wrench.and.screwdriver").font(T.ui(10, .medium))
                    Text(verbatim: "\(n)").monospacedDigit()
                }
                .opacity(s.status == "connected" ? 1 : 0.55)
            }
            .buttonStyle(LButton(small: true))
            .help(s.status == "connected" ? "Show its tools" : "Show its tools, as another connection listed them. Not verified for \(s.agent.label)")
        }
    }

    @ViewBuilder var menuItems: some View {
        let s = server
        Button { model.mcpSheet = .edit(s) } label: { Label("Edit…", systemImage: "pencil") }.disabled(!s.editable)
        Button { model.mcpSheet = .tools(s, run: nil) } label: { Label("Show Tools", systemImage: "wrench.and.screwdriver") }
        Button { Task { await store.test(s, run: nil, model: model) } } label: { Label("Test Connection", systemImage: "bolt.horizontal") }.disabled(!s.testable)
        if s.remote && !s.noClient { Button { Task { await store.login(s, model: model) } } label: { Label("Sign In…", systemImage: "person.badge.key") } }
        Divider()
        if !s.line.isEmpty { Button { copyToPasteboard(s.line) } label: { Label(s.remote ? "Copy URL" : "Copy Command", systemImage: "doc.on.doc") } }
        if !s.note.isEmpty { Text(s.note) }
        Divider()
        Button(role: .destructive) { Task { await store.remove(s, model: model) } } label: { Label("Remove…", systemImage: "trash") }.disabled(!s.removable)
    }
}

/// A load that failed: what, why, and a way to try again, in place of what
/// never came. `compact` stacks Retry under the message, for a narrow column
/// (the Details panel) where a button beside it would squeeze the text.
struct LoadError: View {
    let title: String
    let message: String
    var compact = false
    let retry: () -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: compact ? 9.z : 10.z, style: .continuous)
        HStack(alignment: compact ? .firstTextBaseline : .center, spacing: compact ? 8.z : 12.z) {
            Image(systemName: "exclamationmark.triangle.fill").font(T.ui(compact ? 11.5 : 13)).foregroundStyle(T.orange)
            VStack(alignment: .leading, spacing: 2.z) {
                Text(title).font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                Text(message).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(compact ? nil : 3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                if compact { Button("Retry", action: retry).buttonStyle(LButton(small: true)).padding(.top, 8.z) }
            }
            Spacer(minLength: 8.z)
            if !compact { Button("Retry", action: retry).buttonStyle(LButton()) }
        }
        .padding(compact ? 12.z : 14.z)
        .background(shape.fill(T.orange.opacity(0.06)))
        .overlay(shape.stroke(T.orange.opacity(0.25), lineWidth: 1))
    }
}

// MARK: - Editor

struct KV: Identifiable, Equatable {
    let id = UUID()
    var key: String
    var value: String
    /// Set on the server: blank keeps it.
    var stored = false
}

@MainActor
final class MCPForm: ObservableObject {
    @Published var name = ""
    @Published var type = "stdio"
    @Published var command = ""
    @Published var args: [KV] = []
    @Published var env: [KV] = []
    @Published var url = ""
    @Published var headers: [KV] = []
    @Published var bearerEnv = ""
    @Published var targets: Set<AgentKind> = []
    @Published var error = ""

    func fill(_ s: MCPServer) {
        name = s.name
        type = s.type == "sse" ? "sse" : s.remote ? "http" : "stdio"
        command = s.command
        args = s.args.map { KV(key: $0, value: "") }
        env = s.envKeys.map { KV(key: $0, value: "", stored: true) }
        url = s.url
        headers = s.headerKeys.map { KV(key: $0, value: "", stored: true) }
        bearerEnv = s.bearerEnv
        targets = [s.agent]
    }

    /// `npx -y pkg --flag "a b"` pasted whole into Command: split it up.
    func splitCommand() {
        let raw = command.trimmingCharacters(in: .whitespaces)
        // A real path with a space in it ("/Applications/My App/bin/mcp") is one command.
        guard args.isEmpty, raw.contains(" "), !FileManager.default.isExecutableFile(atPath: (raw as NSString).expandingTildeInPath) else { return }
        var parts: [String] = []
        var cur = ""
        var quote: Character? = nil
        for ch in command {
            if let q = quote { if ch == q { quote = nil } else { cur.append(ch) } }
            else if ch == "\"" || ch == "'" { quote = ch }
            else if ch == " " { if !cur.isEmpty { parts.append(cur); cur = "" } }
            else { cur.append(ch) }
        }
        if !cur.isEmpty { parts.append(cur) }
        guard parts.count > 1 else { return }
        command = parts[0]
        args = parts.dropFirst().map { KV(key: $0, value: "") }
    }

    var body: [String: Any] {
        var f: [String: Any] = ["type": type]
        if type == "stdio" {
            f["command"] = command.trimmingCharacters(in: .whitespaces)
            f["args"] = args.map(\.key)
            f["env"] = env.filter { !$0.key.isEmpty }.map { ["key": $0.key, "value": $0.value] }
        } else {
            f["url"] = url.trimmingCharacters(in: .whitespaces)
            f["headers"] = headers.filter { !$0.key.isEmpty }.map { ["key": $0.key, "value": $0.value] }
            if !bearerEnv.isEmpty { f["bearerEnv"] = bearerEnv }
        }
        return f
    }
}

struct MCPEditor: View {
    @Environment(AppModel.self) var model
    let sheet: MCPSheet
    @StateObject private var form: MCPForm

    init(sheet: MCPSheet) {
        self.sheet = sheet
        _form = StateObject(wrappedValue: MCPStore.shared.unsaved[sheet.draft] ?? MCPForm())
    }

    var editing: MCPServer? { if case .edit(let s) = sheet { return s }; return nil }
    var firstAgent: AgentKind { if case .add(let a) = sheet { return a }; return editing?.agent ?? .claude }

    var body: some View {
        VStack(spacing: 0) {
            header
            Hairline()
            ScrollView { fields.padding(20.z) }
                .scrollIndicators(.never)
                .frame(maxHeight: 520.z)
            Hairline()
            footer
        }
        .frame(width: 620.z)
        .floatingPanel()
        .onAppear {
            if MCPStore.shared.unsaved.removeValue(forKey: sheet.draft) == nil { if let s = editing { form.fill(s) } else { form.targets = [firstAgent] } }
        }
        .onKeyPress(.escape) { model.mcpSheet = nil; return .handled }
    }

    var header: some View {
        HStack(spacing: 10.z) {
            Image(systemName: "puzzlepiece.extension").font(T.ui(13, .medium)).foregroundStyle(T.accent)
                .frame(width: 28.z, height: 28.z).background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.accentSoft))
            VStack(alignment: .leading, spacing: 1) {
                Text(editing == nil ? "Add an MCP server" : "Edit \(editing!.name)").font(T.ui(14, .semibold)).foregroundStyle(T.text)
                Text(editing?.source ?? "Written to each agent's own config").font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer()
            IconButton(icon: "xmark", help: "Close (Esc)") { model.mcpSheet = nil }
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
    }

    var fields: some View {
        VStack(alignment: .leading, spacing: 18.z) {
            if editing == nil { targetPicker }
            FormField(label: "Name", hint: editing == nil ? "How the agent refers to it: tools show up as mcp__name__tool" : "") {
                SInput(placeholder: "github", text: $form.name, width: .infinity, mono: true).disabled(editing != nil).opacity(editing == nil ? 1 : 0.6)
            }
            FormField(label: "Transport") {
                SlidingTabs(tabs: [
                    .init(id: "stdio", label: "Local command", icon: "terminal"),
                    .init(id: "http", label: "Remote (HTTP)", icon: "globe"),
                    .init(id: "sse", label: "Remote (SSE)", icon: "dot.radiowaves.left.and.right"),
                ], selection: $form.type)
            }
            if form.type == "stdio" { stdioFields.transition(.opacity) } else { remoteFields.transition(.opacity) }
        }
        .animation(M.snappy, value: form.type)
    }

    var targetPicker: some View {
        FormField(label: "Add to", hint: "Pick several to set the same server up for each agent") {
            HStack(spacing: 8.z) {
                ForEach(AgentKind.allCases) { a in
                    let on = form.targets.contains(a)
                    Button {
                        withAnimation(M.snappy) { if on { if form.targets.count > 1 { form.targets.remove(a) } } else { form.targets.insert(a) } }
                    } label: {
                        HStack(spacing: 6.z) {
                            AgentMark(agent: a, size: 16)
                            Text(a.label).font(T.ui(12.5, .medium)).foregroundStyle(on ? T.text : T.text2)
                            Image(systemName: on ? "checkmark.circle.fill" : "circle").font(T.ui(11)).foregroundStyle(on ? T.accent : T.text3)
                        }
                        .padding(.horizontal, 10.z).frame(height: 30.z)
                        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.accentSoft : T.raised))
                        .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(on ? T.accent.opacity(0.5) : T.line, lineWidth: 1))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(Pressable())
                }
            }
        }
    }

    var stdioFields: some View {
        VStack(alignment: .leading, spacing: 18.z) {
            FormField(label: "Command", hint: "Paste a whole command line and it's split into arguments") {
                SInput(placeholder: "npx", text: $form.command, width: .infinity, mono: true)
            }
            FormField(label: "Arguments") {
                ListEditor(rows: $form.args, single: true, keyPlaceholder: "-y", addLabel: "Add argument")
            }
            FormField(label: "Environment", hint: editing == nil ? "" : "Values are never shown. Leave one blank to keep it") {
                ListEditor(rows: $form.env, keyPlaceholder: "API_KEY", valuePlaceholder: "value", addLabel: "Add variable")
            }
        }
    }

    var remoteFields: some View {
        VStack(alignment: .leading, spacing: 18.z) {
            FormField(label: "URL") {
                SInput(placeholder: "https://mcp.example.com/mcp", text: $form.url, width: .infinity, mono: true)
            }
            FormField(label: "Headers", hint: "For servers that take a key. OAuth servers sign in through the agent instead: use Sign In after adding") {
                ListEditor(rows: $form.headers, keyPlaceholder: "Authorization", valuePlaceholder: "Bearer …", addLabel: "Add header")
            }
            if form.targets.contains(.codex) {
                FormField(label: "Bearer token variable", hint: "Codex reads the token from this environment variable") {
                    SInput(placeholder: "GITHUB_TOKEN", text: $form.bearerEnv, width: .infinity, mono: true)
                }
            }
        }
    }

    var footer: some View {
        HStack(spacing: 10.z) {
            if !form.error.isEmpty {
                Label(form.error, systemImage: "exclamationmark.triangle.fill").font(T.ui(12)).foregroundStyle(T.red).lineLimit(2)
                    .transition(.opacity)
            } else {
                Text("Takes effect from each session's next turn").font(T.ui(11.5)).foregroundStyle(T.text3)
            }
            Spacer()
            Button("Cancel") { model.mcpSheet = nil }.buttonStyle(LButton())
            Button { save() } label: {
                Text(editing == nil ? (form.targets.count > 1 ? "Add to \(form.targets.count) agents" : "Add server") : "Save")
            }
            .buttonStyle(LButton(.primary))
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(form.name.trimmingCharacters(in: .whitespaces).isEmpty || (form.type == "stdio" ? form.command.isEmpty : form.url.isEmpty))
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
        .background(T.panel.opacity(0.35))
        .animation(M.snappy, value: form.error)
    }

    func save() {
        if form.type == "stdio" { form.splitCommand() }
        form.error = ""
        let name = form.name.trimmingCharacters(in: .whitespaces)
        let picked = form.targets
        let targets = AgentKind.allCases.filter { picked.contains($0) }
        let original = editing?.name ?? ""
        let (model, form, sheet, editing, body) = (model, form, sheet, editing, form.body)
        model.mcpSheet = nil
        Task {
            var done: [AgentKind] = []
            for a in targets {
                do {
                    try await API.post("/api/mcp/\(a.rawValue)", ["name": name, "original": original, "form": body])
                    done.append(a)
                } catch {
                    form.error = "\(a.label): \(error.localizedDescription)"
                }
            }
            for a in done { await MCPStore.shared.load(a) }
            guard !form.error.isEmpty else {
                return model.say(editing != nil ? "Saved \(name)" : "Added \(name) to \(done.map(\.label).joined(separator: ", "))")
            }
            // A retry after a partial failure only tries the agents still missing it.
            if editing == nil { for a in done { form.targets.remove(a) } }
            MCPStore.shared.unsaved[sheet.draft] = form
            // Another editor is open by now: this one opens on the draft next time.
            guard model.mcpSheet == nil else { return model.say("\(form.error). Open it again to retry: what you entered is kept", bad: true) }
            model.mcpSheet = sheet
        }
    }
}

struct FormField<Content: View>: View {
    let label: String
    var hint = ""
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 7.z) {
            Text(label).font(T.ui(12, .semibold)).foregroundStyle(T.text2)
            content()
            if !hint.isEmpty { Text(hint).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true) }
        }
    }
}

/// Rows of one field (arguments) or a key and a value (env, headers).
struct ListEditor: View {
    @Binding var rows: [KV]
    var single = false
    var keyPlaceholder = ""
    var valuePlaceholder = ""
    let addLabel: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            ForEach($rows) { $row in
                HStack(spacing: 6.z) {
                    if single {
                        Image(systemName: "line.3.horizontal").font(T.ui(10)).foregroundStyle(T.text3).frame(width: 14.z)
                    }
                    SInput(placeholder: keyPlaceholder, text: $row.key, width: single ? .infinity : 200, mono: true)
                    if !single {
                        SInput(placeholder: row.stored ? "•••••• unchanged" : valuePlaceholder, text: $row.value, secure: true, width: .infinity, mono: true)
                    }
                    IconButton(icon: "minus.circle", help: "Remove", size: B.small) {
                        withAnimation(M.snappy) { rows.removeAll { $0.id == row.id } }
                    }
                }
                .transition(.opacity)
            }
            Button {
                withAnimation(M.snappy) { rows.append(KV(key: "", value: "")) }
            } label: {
                Label(addLabel, systemImage: "plus").font(T.ui(12, .medium)).foregroundStyle(T.text2)
                    .padding(.horizontal, 8.z).frame(height: 26.z)
                    .background(RoundedRectangle(cornerRadius: 6.z, style: .continuous).stroke(T.line, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
                    .contentShape(Rectangle())
            }
            .buttonStyle(Pressable())
        }
    }
}

// MARK: - Tools

struct MCPToolsSheet: View {
    @Environment(AppModel.self) var model
    @ObservedObject var store = MCPStore.shared
    let server: MCPServer
    let run: String?
    @StateObject private var query = Box("")
    @StateObject private var open = Box<Set<String>>([])

    var data: JSON? { store.tools[MCPStore.toolKey(server, run)] }
    /// Fits a short list; scrolls past a screenful.
    var height: CGFloat {
        guard let d = data, !d["tools"].array.isEmpty else { return 300 }
        return min(520, max(220, CGFloat(d["tools"].array.count) * 62 + 44))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Hairline()
            content.frame(height: height.z)
            if let note = data?["note"].nonEmpty {
                Hairline()
                Label(note, systemImage: "info.circle").font(T.ui(11.5)).foregroundStyle(T.text3)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16.z).padding(.vertical, 10.z)
            }
        }
        .frame(width: 640.z)
        .floatingPanel()
        .task { await store.loadTools(server, run: run) }
        .onReload { await store.loadTools(server, run: run, refresh: $0) }
        .onKeyPress(.escape) { model.mcpSheet = nil; return .handled }
    }

    var header: some View {
        HStack(spacing: 10.z) {
            MCPMark(server: server, size: 28)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6.z) {
                    Text(server.name).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                    AgentMark(agent: server.agent, size: 14)
                    Text(server.agent.label).font(T.ui(12)).foregroundStyle(T.text3)
                }
                Text(server.line).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
            }
            Spacer()
            SearchField(placeholder: "Filter tools", text: $query.v).frame(width: 180.z)
            IconButton(icon: "xmark", help: "Close (Esc)") { model.mcpSheet = nil }
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
    }

    @ViewBuilder var content: some View {
        if let d = data {
            let tools = d["tools"].array.filter { Prefs.hit(query.v, $0["name"].string, $0["description"].string, $0["title"].string) }
            if d["tools"].array.isEmpty {
                VStack(spacing: 12.z) {
                    EmptyState(icon: d["status"].string == "needs-auth" ? "person.badge.key" : "wrench.and.screwdriver", title: d["status"].string == "needs-auth" ? "Sign in to see its tools" : "No tools listed", detail: d["error"].string)
                    if d["status"].string == "needs-auth" || server.remote {
                        Button("Sign in through \(server.agent.label)") { Task { await store.login(server, model: model) } }.buttonStyle(LButton(.primary)).padding(.bottom, 40.z)
                    }
                }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text(verbatim: tools.count == d["tools"].array.count ? "\(tools.count) tools" : "\(tools.count) of \(d["tools"].array.count) tools")
                                .font(T.ui(11.5, .medium)).foregroundStyle(T.text3).monospacedDigit()
                            Spacer()
                        }
                        .padding(.horizontal, 16.z).padding(.vertical, 8.z)
                        ForEach(Array(tools.enumerated()), id: \.offset) { i, t in
                            if i > 0 { Hairline().padding(.leading, 16.z) }
                            ToolRow(tool: t, open: open.v.contains(t["name"].string)) {
                                let n = t["name"].string
                                withAnimation(M.snappy) { if open.v.contains(n) { open.v.remove(n) } else { open.v.insert(n) } }
                            }
                        }
                    }
                    .padding(.bottom, 8.z)
                }
                .scrollIndicators(.never)
            }
        } else {
            VStack(spacing: 10.z) {
                ProgressView().controlSize(.small.z)
                Text("Asking \(server.name) for its tools…").font(T.ui(12)).foregroundStyle(T.text3)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

struct ToolRow: View {
    let tool: JSON
    let open: Bool
    let toggle: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        let params = tool["params"].array
        VStack(alignment: .leading, spacing: 6.z) {
            HStack(spacing: 8.z) {
                Text(tool["name"].string).font(T.mono(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
                if tool["readOnly"].bool { Chip(text: "read-only", tint: T.green) }
                if tool["destructive"].bool { Chip(text: "destructive", tint: T.red) }
                Spacer(minLength: 8.z)
                if !params.isEmpty || tool["description"].string.count > 140 {
                    Image(systemName: "chevron.right").font(T.ui(8.5, .bold)).foregroundStyle(T.text3)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
            }
            if !tool["description"].string.isEmpty {
                Text(tool["description"].string).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(open ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            if open && !params.isEmpty { paramTable(params).transition(.opacity) }
        }
        .padding(.horizontal, 16.z).padding(.vertical, 10.z)
        .background(hover.v ? T.hover.opacity(0.45) : .clear)
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
        .hoverBox(hover)
    }

    func paramTable(_ params: [JSON]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(params.enumerated()), id: \.offset) { i, p in
                if i > 0 { Hairline() }
                HStack(alignment: .firstTextBaseline, spacing: 10.z) {
                    HStack(spacing: 2.z) {
                        Text(p["name"].string).font(T.mono(11.5, .medium)).foregroundStyle(T.text)
                        if p["required"].bool { Text("*").font(T.mono(11.5, .bold)).foregroundStyle(T.orange).help("Required") }
                    }
                    .frame(width: 150.z, alignment: .leading)
                    Text(p["type"].string).font(T.mono(11)).foregroundStyle(T.purple).frame(width: 60.z, alignment: .leading)
                    Text(p["description"].string).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10.z).padding(.vertical, 6.z)
            }
        }
        .card(radius: 7)
    }
}

/// The overlay the editor and tools sheets float in.
struct MCPSheetHost: View {
    @Environment(AppModel.self) var model
    let sheet: MCPSheet

    var body: some View {
        Group {
            switch sheet {
            case .add, .edit: MCPEditor(sheet: sheet)
            case .tools(let s, let run): MCPToolsSheet(server: s, run: run)
            }
        }
        .padding(.top, 72.z)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
}
