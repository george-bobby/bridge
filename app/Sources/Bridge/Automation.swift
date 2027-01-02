import SwiftUI

/// A project's settings over the window, opened from its gear in the sidebar,
/// its ⋯ menu or ⌘K; a click outside or Esc closes it. Nothing without one.
struct ProjectSettingsHost: View {
    @Environment(AppModel.self) var model

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .top) {
                if let id = model.projectSettings, let p = model.project(id) {
                    T.shade.opacity(0.32).ignoresSafeArea().onTapGesture { model.projectSettings = nil }.transition(.opacity)
                    ProjectSettingsSheet(project: p, maxHeight: max(240.z, geo.size.height - 220.z)).id(p.id).padding(.top, 80.z).transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .allowsHitTesting(model.projectSettings != nil)
        .animation(M.snappy, value: model.projectSettings)
    }
}

struct ProjectSettingsSheet: View {
    @Environment(AppModel.self) var model
    let project: Project
    let maxHeight: CGFloat
    /// The settings' own height: the scroll takes it, up to what the window leaves.
    @StateObject private var content = Box<CGFloat>(0)

    /// What finds a project's settings in ⌘K (the context project's) by what's on them.
    static let entries: [(title: String, words: String)] = [
        ("Project settings", "project settings agent model orchestrator workers github account linear team mcp servers"),
        ("Relay", "relay orchestrator outcomes approvals activity workers automation"),
        ("Send completion reports to orchestrator", "send completion reports to orchestrator relay tokens cost ready for review workers"),
        ("Automation", "automation auto merge review resolve rebase decide workers"),
        ("Heavy commands", "heavy commands lane slots queue test gates builds load swap"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Hairline()
            ScrollView {
                ProjectAutomation(project: project).padding(.horizontal, 18.z).padding(.top, 18.z)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { content.v = $0 }
            }
            .scrollIndicators(.never)
            .frame(height: min(content.v, maxHeight))
        }
        .frame(width: 600.z)
        .floatingPanel()
    }

    var header: some View {
        HStack(spacing: 10.z) {
            ProjectBadge(project: project, size: 24)
            VStack(alignment: .leading, spacing: 2.z) {
                Text(project.name).font(T.ui(14, .semibold)).foregroundStyle(T.text).lineLimit(1)
                Text(verbatim: project.path).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 8.z)
            IconButton(icon: "xmark", help: "Close") { model.projectSettings = nil }
        }
        .padding(.leading, 18.z).padding(.trailing, 12.z).padding(.vertical, 14.z)
    }
}

/// One project's settings, then its Automation, how far its workers go on
/// their own (`agents`, `auto` on /api/projects). The server renders the enabled ones into
/// each worker's prompt; auto-merge also makes a merge routine to relay.
struct ProjectAutomation: View {
    @Environment(AppModel.self) var model
    let project: Project
    /// Switches flipped here, shown until the server's copy catches up.
    @StateObject private var pending = Box([String: Bool]())
    /// The accounts `gh` is logged in to (`/api/github/accounts`), nil until read.
    @StateObject private var accounts = Box<[JSON]?>(nil)
    @ObservedObject private var mcp = MCPStore.shared

    static let toggles: [(key: String, title: String, detail: String, on: Bool)] = [
        ("merge", "Merge PRs when green", "Needs passing CI and a mergeable PR, never an admin merge", false),
        ("review", "Review PRs", "The review flow (/review where installed) after opening one", false),
        ("resolve", "Resolve review comments", "Fix the real ones and reply to every thread", false),
        ("rebase", "Rebase before every push", "Onto origin/main; off, only for conflicts", true),
        ("decide", "Take small decisions", "Ask only about costly ones", false),
    ]

    func value(_ p: Project, _ t: (key: String, title: String, detail: String, on: Bool)) -> Bool {
        if let v = pending.v["\(p.id).\(t.key)"] { return v }
        let j = p.j["auto"][t.key]
        return j.isNull ? t.on : j.bool
    }

    var body: some View {
        let p = project
        VStack(alignment: .leading, spacing: 0) {
            SSection(title: "Project settings") {
                agentRows(p)
                identityRows(p)
                mcpRows(p)
                HeavyRow(project: p)
            }
            automation(p)
        }
        .onChange(of: model.projects) { pending.v = [:] }
        .task(id: p.id) { await mcp.loadPickable(project: p.id) }
        .task {
            if let out = try? await API.get("/api/github/accounts") { accounts.v = out["accounts"].array }
            if model.identity.isNull { await model.loadIdentity() }
        }
        .onReload { fresh in
            await mcp.loadPickable(project: p.id, refresh: fresh)
            if let out = try? await API.get("/api/github/accounts\(fresh ? "?refresh=1" : "")") { accounts.v = out["accounts"].array }
        }
    }

    /// Relay (also the orchestrator panel's switch), then what workers do without asking.
    func automation(_ p: Project) -> some View {
        SSection(title: "Automation", detail: "What workers do without asking; Slack, Linear and new threads stay drafts") {
            SRow(title: "Relay", detail: "The orchestrator takes routine approvals, logged in Inbox › Activity") {
                SToggle(on: Binding(get: { p.relay }, set: { v in Task { await model.setRelay(p.id, v) } }))
            }
            if p.relay { reportsRow(p) }
            failoverRow(p)
            ForEach(Self.toggles, id: \.key) { t in
                SRow(title: t.title, detail: t.detail) {
                    SToggle(on: Binding(get: { value(p, t) }, set: { v in
                        pending.v["\(p.id).\(t.key)"] = v
                        Task { await model.updateProject(p.id, ["auto": [t.key: v]]) }
                    }))
                }
            }
        }
    }

    /// With relay on: whether a routine report (ready for review or a pushed follow-up, asking
    /// nothing) is an orchestrator turn. Off, it only notifies you; asks, blockers and errors still go.
    func reportsRow(_ p: Project) -> some View {
        SRow(title: "Send completion reports to orchestrator", detail: "Each report costs a turn; off, only questions, blockers and errors go") {
            SToggle(on: Binding(get: { pending.v["\(p.id).reports"] ?? p.reports }, set: { v in
                pending.v["\(p.id).reports"] = v
                Task { await model.updateProject(p.id, ["reports": v]) }
            }))
        }
    }

    /// Whether its chats move to another agent when theirs runs out of usage, or Settings' choice; its orchestrator always does.
    func failoverRow(_ p: Project) -> some View {
        let global = model.config["harness"]["failover"].bool
        let value = p.failover.map { $0 ? "on" : "off" } ?? ""
        return SRow(title: "Fail over when usage runs out", detail: "Workers move to the next agent in Settings › Agents; the orchestrator always does") {
            SSelect(value: value, choices: [("", "Default (\(global ? "On" : "Off"))"), ("on", "On"), ("off", "Off")]) { v in
                Task { await model.updateProject(p.id, ["failover": v.isEmpty ? NSNull() : v == "on"]) }
            }
        }
    }

    /// The agent and model its orchestrator and its new workers run on, each picked on its own
    /// (`agents`); a pick in its orchestrator's composer is the Orchestrator row's too.
    @ViewBuilder func agentRows(_ p: Project) -> some View {
        SRow(title: "Orchestrator", detail: "Also set in its chat") { RolePicker(project: p, orchestrator: true) }
        SRow(title: "Workers", detail: "Default for new workers") { RolePicker(project: p, orchestrator: false) }
    }

    /// The MCP servers its orchestrator and workers load (Claude and Codex sessions), over Settings › Servers'.
    @ViewBuilder func mcpRows(_ p: Project) -> some View {
        ForEach(MCPRolesSection.roles, id: \.id) { r in mcpRow(p, r.id, title: r.id == "orchestrator" ? "Orchestrator's MCP servers" : "Workers' MCP servers") }
    }

    func mcpRow(_ p: Project, _ role: String, title: String) -> some View {
        let servers = mcp.pickable(project: p.id)
        let own = p.j["mcp"][role], global = MCPPick(model.config["harness"]["mcp"][role])
        let pick = own.isNull ? global : MCPPick(own)
        let cost = MCPRolesSection.cost(pick, servers)
        return SRow(title: title, detail: cost.prefix(1).uppercased() + cost.dropFirst()) {
            MCPPickButton(role: "\(p.id)-\(role)", pick: pick, servers: servers, checking: mcp.pickChecking(project: p.id), inherited: global, follows: own.isNull,
                          follow: { Task { await model.updateProject(p.id, ["mcp": [role: NSNull()]]) } }) { v in
                Task { await model.updateProject(p.id, ["mcp": [role: v.value]]) }
            }
        }
    }

    /// GitHub account (commits, gh and pushes) and Linear team for the project.
    @ViewBuilder func identityRows(_ p: Project) -> some View {
        SRow(title: "GitHub account", detail: githubDetail(p), tint: githubMissing(p) ? T.red : nil) {
            SSelect(value: githubValue(p.j["github"]), choices: githubChoices(p)) { v in
                guard v != githubValue(p.j["github"]) else { return }
                let a = ghAccounts.first { githubValue($0) == v }
                let pick: Any = a.map { ["login": $0["login"].string, "host": $0["host"].string] as Any } ?? ""
                Task { await model.updateProject(p.id, ["github": pick]) }
            }
        }
        SRow(title: "Linear team", detail: "Issues and branch names; None takes the project off Linear") {
            SSelect(value: p.j["linear"].string, choices: linearChoices(p)) { v in
                Task { await model.updateProject(p.id, ["linear": v]) }
            }
        }
    }

    /// An account as a choice: "login@host" (`""` is Default), shown as the login, with its host off github.com.
    func githubValue(_ a: JSON) -> String {
        a["login"].string.isEmpty ? "" : "\(a["login"].string)@\(a["host"].string.isEmpty ? "github.com" : a["host"].string)"
    }
    func githubName(_ a: JSON) -> String {
        let host = a["host"].string
        return host.isEmpty || host == "github.com" ? a["login"].string : "\(a["login"].string) · \(host)"
    }
    var ghAccounts: [JSON] { accounts.v ?? [] }
    /// The project's account isn't one gh is signed in to: its Git and GitHub work stops (server/accounts.js).
    func githubMissing(_ p: Project) -> Bool {
        let cur = githubValue(p.j["github"])
        return accounts.v != nil && !cur.isEmpty && !ghAccounts.contains { githubValue($0) == cur }
    }

    func githubDetail(_ p: Project) -> String {
        let login = p.j["github"]["login"].string
        if login.isEmpty { return "Default is gh's active account; pick one for this project only" }
        if githubMissing(p) { return "gh isn't signed in to \(login): pushes, pulls and PRs here stop until you run gh auth login" }
        return "Git and gh here run as \(login); gh's active account stays"
    }

    func githubChoices(_ p: Project) -> [(String, String)] {
        let active = ghAccounts.first { $0["active"].bool && $0["host"].string == "github.com" }
        var out: [(String, String)] = [("", active.map { "Default (gh's active account, \($0["login"].string))" } ?? "Default (gh's active account)")]
        for a in ghAccounts { out.append((githubValue(a), githubName(a))) }
        if githubMissing(p) { out.append((githubValue(p.j["github"]), "\(githubName(p.j["github"])) (not signed in)")) }
        return out
    }

    func linearChoices(_ p: Project) -> [(String, String)] {
        var out: [(String, String)] = [("", "Default (any team)"), ("none", "None (no Linear tickets)")]
        for t in model.identity["linear"]["teams"].array { out.append((t["key"].string, "\(t["name"].string) · \(t["key"].string)")) }
        let cur = p.j["linear"].string
        if !cur.isEmpty && !out.contains(where: { $0.0 == cur }) { out.append((cur, cur)) }
        return out
    }
}

/// The project's heavy commands (`heavy`, server/lane.js): its sessions run them only
/// through `bridge lane`, a few at a time. Return or leaving the sheet saves.
struct HeavyRow: View {
    @Environment(AppModel.self) var model
    let project: Project
    @StateObject private var draft = Box<String?>(nil)

    var saved: String { project.heavy.joined(separator: ", ") }

    var body: some View {
        SRow(title: "Heavy commands", detail: "Sessions run these only in the lane (Settings › General); a last * takes any arguments") {
            SInput(placeholder: "npm test, ./scripts/gate.sh *", text: Binding(get: { draft.v ?? saved }, set: { draft.v = $0 }), mono: true)
                .onSubmit(save)
        }
        .onDisappear(perform: save)
    }

    func save() {
        guard let text = draft.v, text != saved else { return }
        let list = text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        Task {
            await model.updateProject(project.id, ["heavy": list])
            draft.v = nil
        }
    }
}

/// A project role's agent and model in Settings' face, picked in the composer's
/// panel (`ModelPanel`) below Settings › Agents' default.
struct RolePicker: View {
    @Environment(AppModel.self) var model
    let project: Project
    let orchestrator: Bool
    @StateObject private var open = Box(false)
    @StateObject private var hover = Box(false)
    @ObservedObject private var data = ComposerData.shared

    var role: String { orchestrator ? "orchestrator" : "worker" }
    var roleJSON: JSON { project.j["agents"][role] }
    var adaptive: String { roleJSON["mode"].string }
    var follows: Bool { adaptive.isEmpty && roleJSON["agent"].string.isEmpty }

    /// "Claude · Opus", "Devin · Claude Opus 5.5", or "Cursor" on its own default.
    func name(_ pick: (agent: AgentKind, model: String, mode: String, allowFast: Bool)) -> String {
        let m = model.modelLabel(pick.agent, pick.model)
        return m == pick.agent.label ? m : "\(pick.agent.label) · \(m)"
    }

    var body: some View {
        let pick = model.projectPick(project.id, orchestrator: orchestrator)
        // The agent's mark and the model, as the composer's chip shows them.
        let m = model.modelLabel(pick.agent, pick.model)
        let face = adaptive == "adaptive-agent" ? "Adaptive agent" : adaptive == "adaptive-model" ? "\(pick.agent.label) · Adaptive model" : follows ? "Default (\(m))" : m
        Button { open.v.toggle() } label: {
            SelectFace(text: face, hover: hover.v, open: open.v) { AgentMark(agent: pick.agent, size: 14) }
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
        .help(adaptive.isEmpty ? name(pick) : "\(face). Bridge picks for each task")
        .popover(isPresented: $open.v, arrowEdge: .bottom) { panel(pick) }
        .onChange(of: data.snapshotOpen) { open.v = data.snapshotOpen == "role-\(role)" }
        .task { if data.snapshotOpen == "role-\(role)" { try? await Task.sleep(nanoseconds: 600_000_000); open.v = true } }
    }

    func panel(_ pick: (agent: AgentKind, model: String, mode: String, allowFast: Bool)) -> some View {
        VStack(spacing: 0) {
            Button { save(nil) } label: {
                PickRow(title: "Same as Settings › Agents", subtitle: name(model.projectPick(nil)), checked: follows) {
                    Image(systemName: "gearshape").font(T.ui(13)).foregroundStyle(T.text2)
                } trail: { EmptyView() }
            }
            .buttonStyle(.plain)
            .padding(6.z)
            Hairline()
            VStack(spacing: 1) {
                Button { saveAdaptive("adaptive-agent") } label: {
                    PickRow(title: "Adaptive agent", subtitle: "Bridge picks the agent, model and thinking for each task", checked: adaptive == "adaptive-agent") {
                        Image(systemName: "wand.and.stars").font(T.ui(13)).foregroundStyle(T.accent)
                    } trail: { EmptyView() }
                }
                .buttonStyle(.plain)
                Menu {
                    ForEach(AgentKind.allCases.filter { model.installed($0) }) { a in
                        Button(a.label) { saveAdaptive("adaptive-model", agent: a) }
                    }
                } label: {
                    PickRow(title: "Adaptive model", subtitle: "Pick the agent; Bridge picks its model and thinking", checked: adaptive == "adaptive-model") {
                        AgentMark(agent: pick.agent, size: 16)
                    } trail: {
                        Text(pick.agent.label).font(T.ui(11.5, .medium)).foregroundStyle(T.text2)
                    }
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
            }
            .padding(6.z)
            if !adaptive.isEmpty {
                Hairline()
                HStack(spacing: 10.z) {
                    VStack(alignment: .leading, spacing: 2.z) {
                        Text("Allow fast variants").font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                        Text("Off by default; adaptive choices otherwise use standard speed").font(T.ui(11)).foregroundStyle(T.text3)
                    }
                    Spacer()
                    SToggle(on: Binding(get: { roleJSON["allowFast"].bool }, set: { saveFast($0) }))
                }
                .padding(.horizontal, 12.z).frame(height: 52.z)
            }
            Hairline()
            ModelPanel(agent: pick.agent, modelId: pick.model, effort: "", fast: false, window: "", pick: { a, m, _ in save((a, m)) }, tune: { _ in }, close: { open.v = false }, tuning: false, checks: !follows)
        }
        .frame(width: 460.z)
        .background(T.raised)
        .environment(model)
    }

    func save(_ pick: (AgentKind, String)?) {
        open.v = false
        let v: Any = pick.map { ["agent": $0.0.rawValue, "model": $0.1] } ?? NSNull()
        Task { await model.updateProject(project.id, ["agents": [role: v]]) }
    }

    func saveAdaptive(_ mode: String, agent: AgentKind? = nil) {
        open.v = false
        var value: [String: Any] = ["mode": mode]
        if mode == "adaptive-model" { value["agent"] = (agent ?? model.projectPick(project.id, orchestrator: orchestrator).agent).rawValue }
        if roleJSON["allowFast"].bool { value["allowFast"] = true }
        Task { await model.updateProject(project.id, ["agents": [role: value]]) }
    }

    func saveFast(_ on: Bool) {
        var value: [String: Any] = ["mode": adaptive, "allowFast": on]
        if adaptive == "adaptive-model" { value["agent"] = model.projectPick(project.id, orchestrator: orchestrator).agent.rawValue }
        Task { await model.updateProject(project.id, ["agents": [role: value]]) }
    }
}
