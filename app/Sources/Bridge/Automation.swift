import SwiftUI

/// Settings › Projects, below the list: one project's settings (picked in the
/// first section's header), then its Automation, how far its workers go on
/// their own (`agents`, `auto` on /api/projects). The server renders the enabled ones into
/// each worker's prompt; auto-merge also makes a merge routine to relay.
struct ProjectAutomation: View {
    @Environment(AppModel.self) var model
    let q: String
    @StateObject private var picked = Box("default")
    /// Switches flipped here, shown until the server's copy catches up.
    @StateObject private var pending = Box([String: Bool]())
    /// The accounts `gh` is logged in to (`/api/github/accounts`).
    @StateObject private var accounts = Box([JSON]())
    @ObservedObject private var mcp = MCPStore.shared

    static let toggles: [(key: String, title: String, detail: String, on: Bool)] = [
        ("merge", "Merge PRs when green", "Once CI passes and it's mergeable; never an admin merge", false),
        ("review", "Review PRs", "The review flow (/review where installed) after opening one", false),
        ("resolve", "Resolve review comments", "Fix the real ones and reply to every thread", false),
        ("rebase", "Rebase before every push", "Onto origin/main; off, only for conflicts", true),
        ("decide", "Take small decisions", "The recommended option instead of asking; costly calls still ask", false),
    ]

    var project: Project? { model.projects.first { $0.id == picked.v } ?? model.projects.first }

    func value(_ p: Project, _ t: (key: String, title: String, detail: String, on: Bool)) -> Bool {
        if let v = pending.v["\(p.id).\(t.key)"] { return v }
        let j = p.j["auto"][t.key]
        return j.isNull ? t.on : j.bool
    }

    var body: some View {
        if let p = project {
            VStack(alignment: .leading, spacing: 0) {
                SSection(title: "Project settings") {
                    agentRows(p)
                    identityRows(p)
                    mcpRows(p)
                } trailing: {
                    SSelect(value: p.id, choices: model.projects.map { ($0.id, $0.name) }) { picked.v = $0 }
                }
                automation(p)
            }
            .onChange(of: model.projects) { pending.v = [:] }
            .task(id: p.id) { if mcp.list(.claude, project: p.id).isNull { await mcp.load(.claude, project: p.id) } }
            .task {
                if let out = try? await API.get("/api/github/accounts") { accounts.v = out["accounts"].array }
                if model.identity.isNull { await model.loadIdentity() }
            }
            .onReload { fresh in
                _ = await mcp.load(.claude, project: p.id, refresh: fresh)
                if let out = try? await API.get("/api/github/accounts\(fresh ? "?refresh=1" : "")") { accounts.v = out["accounts"].array }
            }
        }
    }

    /// Relay (also the orchestrator panel's switch), then what workers do without asking.
    func automation(_ p: Project) -> some View {
        SSection(title: "Automation", detail: "What \(p.name)'s workers do without asking; Slack, Linear and new threads stay drafts") {
            if Prefs.hit(q, "relay orchestrator outcomes approvals activity workers automation") {
                SRow(title: "Relay", detail: "The orchestrator handles workers' routine approvals, logged in Inbox › Activity; off, they wait for you") {
                    SToggle(on: Binding(get: { p.relay }, set: { v in Task { await model.setRelay(p.id, v) } }))
                }
            }
            if p.relay, Prefs.hit(q, "send completion reports to orchestrator relay tokens cost ready for review workers") { reportsRow(p) }
            ForEach(Self.toggles.filter { Prefs.hit(q, $0.title, $0.detail, "automation auto merge review resolve rebase decide workers") }, id: \.key) { t in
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
        SRow(title: "Send completion reports to orchestrator", detail: "Each one is a paid orchestrator turn. Off, a finished worker that asks nothing only notifies you, and its PR waits for you unless Merge PRs when green is on; questions, blockers and errors still go") {
            SToggle(on: Binding(get: { pending.v["\(p.id).reports"] ?? p.reports }, set: { v in
                pending.v["\(p.id).reports"] = v
                Task { await model.updateProject(p.id, ["reports": v]) }
            }))
        }
    }

    /// The agent and model its orchestrator and its new workers run on, each picked on its own
    /// (`agents`); a pick in its orchestrator's composer is the Orchestrator row's too.
    @ViewBuilder func agentRows(_ p: Project) -> some View {
        if Prefs.hit(q, "project settings orchestrator agent model default claude codex cursor devin") {
            SRow(title: "Orchestrator", detail: "Its agent and model; a pick in its chat sets this too") { RolePicker(project: p, orchestrator: true) }
        }
        if Prefs.hit(q, "project settings workers agent model default claude codex cursor devin") {
            SRow(title: "Workers", detail: "New workers start on it; one picked for a worker wins") { RolePicker(project: p, orchestrator: false) }
        }
    }

    /// The MCP servers its orchestrator and workers load (Claude sessions), over Settings › Servers'.
    @ViewBuilder func mcpRows(_ p: Project) -> some View {
        if Prefs.hit(q, "project settings mcp servers tools tokens orchestrator workers") {
            ForEach(MCPRolesSection.roles, id: \.id) { r in mcpRow(p, r.id, title: r.id == "orchestrator" ? "Orchestrator's MCP servers" : "Workers' MCP servers") }
        }
    }

    func mcpRow(_ p: Project, _ role: String, title: String) -> some View {
        let servers = mcp.servers(.claude, project: p.id).filter { $0.enabled }
        let own = p.j["mcp"][role], global = MCPPick(model.config["harness"]["mcp"][role])
        let pick = own.isNull ? global : MCPPick(own)
        let cost = MCPRolesSection.cost(pick, servers)
        return SRow(title: title, detail: cost.prefix(1).uppercased() + cost.dropFirst()) {
            MCPPickButton(role: "\(p.id)-\(role)", pick: pick, servers: servers, checking: mcp.checking(.claude, project: p.id), inherited: global, follows: own.isNull,
                          follow: { Task { await model.updateProject(p.id, ["mcp": [role: NSNull()]]) } }) { v in
                Task { await model.updateProject(p.id, ["mcp": [role: v.value]]) }
            }
        }
    }

    /// GitHub account (commits, gh and pushes) and Linear team for the project.
    @ViewBuilder func identityRows(_ p: Project) -> some View {
        if Prefs.hit(q, "project settings github account commit push gh") {
            SRow(title: "GitHub account", detail: "Workers commit, push and use gh as it; your active account stays") {
                SSelect(value: p.j["github"]["login"].string, choices: githubChoices(p)) { v in
                    Task { await model.updateProject(p.id, ["github": v]) }
                }
            }
        }
        if Prefs.hit(q, "project settings linear team key issues branches") {
            SRow(title: "Linear team", detail: "Issues and branch names; None takes the project off Linear") {
                SSelect(value: p.j["linear"].string, choices: linearChoices(p)) { v in
                    Task { await model.updateProject(p.id, ["linear": v]) }
                }
            }
        }
    }

    func githubChoices(_ p: Project) -> [(String, String)] {
        var out: [(String, String)] = [("", "Default (gh's active account)")]
        for a in accounts.v { out.append((a["login"].string, a["login"].string)) }
        let cur = p.j["github"]["login"].string
        if !cur.isEmpty && !out.contains(where: { $0.0 == cur }) { out.append((cur, cur)) }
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
    var follows: Bool { project.j["agents"][role]["agent"].string.isEmpty }

    /// "Claude · Opus", "Devin · Claude Opus 5.5", or "Cursor" on its own default.
    func name(_ pick: (agent: AgentKind, model: String)) -> String {
        let m = model.modelLabel(pick.agent, pick.model)
        return m == pick.agent.label ? m : "\(pick.agent.label) · \(m)"
    }

    var body: some View {
        let pick = model.projectPick(project.id, orchestrator: orchestrator)
        // The agent's mark and the model, as the composer's chip shows them.
        let m = model.modelLabel(pick.agent, pick.model)
        Button { open.v.toggle() } label: {
            SelectFace(text: follows ? "Default (\(m))" : m, hover: hover.v, open: open.v) { AgentMark(agent: pick.agent, size: 14) }
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
        .help(name(pick))
        .popover(isPresented: $open.v, arrowEdge: .bottom) { panel(pick) }
        .onChange(of: data.snapshotOpen) { open.v = data.snapshotOpen == "role-\(role)" }
        .task { if data.snapshotOpen == "role-\(role)" { try? await Task.sleep(nanoseconds: 600_000_000); open.v = true } }
    }

    func panel(_ pick: (agent: AgentKind, model: String)) -> some View {
        VStack(spacing: 0) {
            Button { save(nil) } label: {
                PickRow(title: "Same as Settings › Agents", subtitle: name(model.projectPick(nil)), checked: follows) {
                    Image(systemName: "gearshape").font(T.ui(13)).foregroundStyle(T.text2)
                } trail: { EmptyView() }
            }
            .buttonStyle(.plain)
            .padding(6.z)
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
}
