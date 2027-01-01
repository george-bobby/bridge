import AppKit
import SwiftUI
import UserNotifications

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    let model = AppModel()

    func applicationWillFinishLaunching(_ notification: Notification) {
        Appearance.apply(model.appearance)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Prompts are code: `--flag` must not become an em dash, nor "x" curly quotes.
        for k in ["NSAutomaticDashSubstitutionEnabled", "NSAutomaticQuoteSubstitutionEnabled", "NSAutomaticTextReplacementEnabled", "NSAutomaticPeriodSubstitutionEnabled"] {
            UserDefaults.standard.set(false, forKey: k)
        }
        if Bundle.main.bundlePath.hasSuffix(".app") { UNUserNotificationCenter.current().delegate = self }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        model.boot()
        if let dir = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_DIR"] { snapshots(to: dir) }
    }

    /// The decision panel's snapshot pages: picks and the review filled in, folded, narrow, the plan open.
    @MainActor private func snapshotDecide(_ name: String, _ id: String) async {
        model.panes = [Pane(run: id)]
        model.focusedPane = 0
        model.open(id)
        if name == "decide-narrow" { model.splitRight(); model.splitRight(); model.focusPane(0) }
        model.askFolded = name == "decide-folded" ? [id] : []
        for _ in 0..<20 where model.decisions(id).isEmpty { try? await Task.sleep(nanoseconds: 250_000_000) }
        guard let d = model.decisions(id).first else { return }
        var draft = AskDraft()
        if name == "decide-review" {
            for q in d.questions {
                if let r = q.recommended { draft.picks[q.id] = [r.id] } else { draft.picks[q.id] = Array(q.options.prefix(2).map(\.id)) }
            }
            draft.step = d.questions.count
        }
        draft.planOpen = name == "decide-plan"
        model.askDrafts[d.key] = draft
    }

    /// Dev aid: render every page of the window to PNGs, for checking the UI
    /// without screen-recording permission. `BRIDGE_SNAPSHOT_DIR=/tmp/x Bridge`.
    private func snapshots(to dir: String) {
        var list: [(String, Route)] = [("home", .home), ("board", .board), ("sessions", .sessions), ("archived", .sessions), ("artifacts", .artifacts), ("pulls", .pulls), ("linear", .linear), ("vercel", .vercel), ("incidents", .incidents), ("granola", .granola), ("datadog", .datadog), ("modal", .modal), ("aws", .aws), ("inbox", .inbox)]
        // Inbox tabs: `inbox` (the first), `inbox-<tab>` for each after it.
        list += InboxTab.allCases.dropFirst().map { ("inbox-\($0.rawValue)", .inbox) }
        list += [("memory", .memory), ("memory-project", .memory), ("schedules", .schedules), ("schedule-edit", .schedules), ("schedule-new", .schedules), ("project-settings", .home), ("project-settings-agents", .home), ("slack", .slack), ("usage", .usage), ("settings", .settings), ("compose", .compose), ("settings-general", .settings), ("settings-agents", .settings), ("agents-updating", .settings), ("agents-restarting", .settings), ("agent-config", .settings), ("agent-config-error", .settings), ("agent-config-changed", .settings), ("settings-rules", .settings), ("settings-servers", .settings), ("settings-skills", .settings), ("skill-edit", .settings), ("settings-plugins", .settings), ("settings-tokens", .settings), ("settings-savers", .settings), ("servers-mcp", .settings), ("mcp-tools", .settings), ("mcp-add", .settings), ("settings-sources", .settings), ("settings-connect", .settings), ("connect-qr", .settings), ("settings-shortcuts", .settings), ("settings-health", .settings), ("settings-docs", .settings), ("settings-changelog", .settings), ("health-open", .settings), ("restart", .settings)]
        let routes = list
        let browser = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_URL"]
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            var pages = routes
            let chat = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_CHAT"]
            if let s = model.boardSessions.first(where: { $0.id == chat }) ?? model.boardSessions.first(where: { $0.worked }) { pages.append(("chat", .session(s.id))) }
            pages.append(("palette", .board))
            pages += [("vercel-out", .vercel), ("modal-out", .modal), ("aws-out", .aws), ("sources-out", .settings), ("vercel-sso", .vercel), ("aws-partial", .aws), ("sources-sso", .settings), ("aws-error", .aws), ("aws-error-closed", .aws), ("aws-error-again", .aws)]
            pages.append(("import", .home))
            pages.append(("memory-type", .memory))
            pages += [("archive-dialog", .sessions), ("archive-dirty", .sessions)]
            if let last = pages.first(where: { $0.0 == "chat" }) {
                pages.append(("collapsed", last.1))
                if browser != nil { pages.append(("browser", last.1)) }
                pages.append(("preview", last.1))
                pages += [("split", last.1), ("split-tabs", last.1), ("split-back", last.1), ("split-details", last.1), ("split-wide", last.1), ("split4", last.1), ("project-layout", last.1), ("project-other", last.1), ("messages", last.1), ("messages-split", last.1), ("messages-list", last.1), ("quote", last.1), ("drop", last.1), ("terminal", last.1), ("console", last.1), ("task", last.1), ("task-live", last.1), ("task-bash", last.1), ("tasks", last.1), ("panel-collapsed", last.1), ("panel-narrow", last.1), ("split-props", last.1)]
            }
            // A worker's Changes tree; a project's page with no chat open and its Source Control (the panel's Git).
            if let last = pages.first(where: { $0.0 == "chat" }) { pages.append(("changes", last.1)) }
            // The Apple Pay chat's (or BRIDGE_SNAPSHOT_CHAT's) files outside its checkout, `changes-<ext>` previewing the first with that extension, when BRIDGE_SNAPSHOT_PAGES asks.
            if let s = model.sessions.first(where: { $0.id == chat }) ?? model.sessions.first(where: { $0.id.contains("web-124") }) {
                let asked = (ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_PAGES"] ?? "").split(separator: ",").map(String.init).filter { $0.hasPrefix("changes-") }
                pages += asked.map { ($0, .session(s.id)) }
            }
            // The CSV chat's table, hovered: Copy table and Copy as image.
            if let csv = model.sessions.first(where: { $0.id.contains("1732530001") }) { pages.append(("table", .session(csv.id))) }
            // Tool calls folded: the rate-limit chat's long run, one of its folds opened, every step in full; the VAT chat's call still running.
            if let s = model.sessions.first(where: { $0.id.contains("web-131") }) { pages += ["tools", "tools-open", "tools-full"].map { ($0, .session(s.id)) } }
            if let s = model.sessions.first(where: { $0.id.contains("1732530002") }) { pages.append(("tools-live", .session(s.id))) }
            // What Bridge watches (Watches.swift): the Apple Pay chat's PR, its strip's list open; then its orchestrator's, the project's.
            let watched: Session? = model.sessions.first { $0.id == chat } ?? model.sessions.first { $0.id.contains("web-124") }
            if let id = watched?.id {
                let route: Route = .session(id)
                pages += [("watches", route), ("watches-panel", route)]
            }
            // Decisions over the composer (Decide.swift): Cursor's questions left after its turn, then picked and
            // reviewed, folded, and in the first of three panes; its plan alone, open; the rate-limit report's question.
            if let s = model.sessions.first(where: { $0.id.contains("web-135") }) { pages += ["decide", "decide-review", "decide-folded", "decide-narrow"].map { ($0, .session(s.id)) } }
            if let s = model.sessions.first(where: { $0.id.contains("web-136") }) { pages.append(("decide-plan", .session(s.id))) }
            if let s = model.sessions.first(where: { $0.id.contains("web-131") }) { pages.append(("decide-report", .session(s.id))) }
            // The demo search chat's artifacts (or BRIDGE_SNAPSHOT_CHAT's): its cards, each format in its tab, one beside the chat,
            // one edited while open; `artifact-<format>` (svg, image, pdf), `artifact-code` (its source), `artifact-version` (its first version), `artifact-explain` (the panel orchestrator's latest,
            // opened from its card into this chat), `artifacts-open` (each of its cards on the Artifacts page clicked in turn, back on
            // the page each time, another chat in front and this one beside it) and `artifact-arrives` (a real stub turn shows a new one while the chat is open) when BRIDGE_SNAPSHOT_PAGES asks.
            if let s = model.sessions.first(where: { $0.id == chat }) ?? model.sessions.first(where: { $0.id.contains("1732530004") }) {
                let asked = (ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_PAGES"] ?? "").split(separator: ",").map(String.init).filter { ["artifact-svg", "artifact-image", "artifact-pdf", "artifact-explain", "artifacts-open", "artifact-arrives", "artifact-code", "artifact-version"].contains($0) }
                pages += (["artifact-card", "artifact", "artifact-mermaid", "artifact-markdown", "artifact-split", "artifact-edit"] + asked).map { ($0, .session(s.id)) }
            }
            if let o = model.sessions.filter(\.isOrchestrator).max(by: { $0.j["messages"].int < $1.j["messages"].int }) { pages += [("project", .project(o.project)), ("git", .git(o.project))] }
            let hidden = model.sidebarHidden
            let folded = model.panelCollapsed
            let share = model.panelShare
            let restart = model.restart
            let feeds = (model.vercel, model.modal, model.aws)
            let chatRoute = pages.first { $0.0 == "chat" }?.1
            let inFull = model.toolsInFull
            if let only = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_PAGES"]?.split(separator: ",").map(String.init) {
                // Every walkthrough's steps, only when asked for by name.
                if only.contains("walkthrough") { pages.append(("walkthrough", .home)) }
                pages = pages.filter { only.contains($0.0) }
            }
            for (name, route) in pages {
                model.paletteOpen = name == "palette"
                model.importOpen = name == "import"
                model.sidebarHidden = name == "collapsed"
                model.showArchived = name == "archived"
                if route == .inbox { model.inboxTab = name.hasPrefix("inbox-") ? String(name.dropFirst(6)) : "asks" }
                if route == .settings { model.settingsPane = name.hasPrefix("settings-") ? String(name.dropFirst(9)) : "general" }
                model.panelCollapsed = name == "panel-collapsed"
                // The orchestrator panel at its narrowest.
                model.panelShare = name == "panel-narrow" ? AppModel.panelShareRange.lowerBound : share
                if name == "browser", case .session(let id) = route, let browser { model.open(id); model.openBrowser(id, url: browser) }
                // A PR's preview deployment, opened the way a click on it does.
                if name == "preview", case .session(let id) = route, let s = model.sessions.first(where: { $0.id == id }), let p = model.previews(for: s).first {
                    model.openPreview(p.url, run: id); model.openPreview(p.url, run: id)   // twice: the second reuses the tab
                }
                let onePane: Bool = name == "tasks" || ["split", "messages", "panel", "artifact", "tools", "watches", "project-"].contains { (p: String) -> Bool in name.hasPrefix(p) }
                if onePane, case .session(let id) = route { model.panes = [Pane(run: id)]; model.focusedPane = 0 }
                let full = name == "tools-full" ? true : name.hasPrefix("tools") ? false : inFull
                if model.toolsInFull != full { model.toolsInFull = full }
                // A fresh transcript, so the first fold to appear opens.
                if name == "tools-open" { model.route = .home; try? await Task.sleep(nanoseconds: 300_000_000); ToolFold.snapshotOpen = true }
                // The details drawer asked for from the second of two panes of one chat: it unfolds under the first, once.
                if name == "split-props", case .session(let id) = route { model.open(id); model.splitRight(); model.toggleDetails(model.panes.last?.id) }
                if case .session(let id) = route { model.open(id) } else { model.route = route }
                // Memory's Requests (memory-type: the newest request's type picker open, memory-type-pop.png); memory-project: Edit on the newest request, its project's Memories with it open (Default's without one).
                if name == "memory" || name == "memory-type" { model.memoryTab = "requests" }
                if name == "memory-type" || ComposerData.shared.snapshotOpen == "memory-type" { ComposerData.shared.snapshotOpen = name == "memory-type" ? name : "" }
                if name == "memory-project" { let p = model.memoryProposals.first; model.openMemory(p?["project"].string ?? AppModel.rootId, proposal: p?["name"].string ?? "") }
                // The schedule sheet: the first schedule open, and a new task schedule.
                ScheduleStore.shared.draft = name == "schedule-edit" ? ScheduleStore.shared.list.first.map { ScheduleDraft($0) } : name == "schedule-new" ? ScheduleDraft(project: model.projects.last?.id ?? AppModel.rootId) : nil
                if name == "split" { model.splitRight(); model.splitRight() }
                // A browser tab dragged from the chat's strip to its right, then an artifact dropped into that pane:
                // each tab in one strip, the second pane sharing the first's title row.
                // `split-back`: then both dragged back onto the chat's pane, which takes them, and the pane beside goes.
                if name == "split-tabs" || name == "split-back", case .session(let id) = route {
                    model.openBrowser(id, url: browser ?? "")
                    if let a = model.artifacts(id).first { model.openArtifact(id, a.id) }
                    model.showTab("chat", of: id)
                    if let web = model.browserTabs[id]?.last, let first = model.panes.first {
                        model.dropInPane(run: id, tab: "web-\(web.id)", at: first.id, edge: .trailing)
                        if let a = model.artifactTabs[id]?.last, let beside = model.panes.last { model.dropInPane(run: id, tab: "art-\(a)", at: beside.id, edge: .center) }
                        if name == "split-back" {
                            model.dropInPane(run: id, tab: "web-\(web.id)", at: first.id, edge: .center)
                            if let a = model.artifactTabs[id]?.last { model.dropInPane(run: id, tab: "art-\(a)", at: first.id, edge: .center) }
                        }
                    }
                }
                if name == "split4" { for _ in 0..<3 { model.splitRight() } }
                // Two sessions side by side, the first with its details drawer.
                if name == "split-details", case .session(let id) = route {
                    let order = model.chatOrder
                    if let i = order.firstIndex(of: id), i + 1 < order.count { model.openToSide(order[i + 1]) }
                    model.toggleDetails(model.panes[0].id)
                }
                // A wide pane with its details drawer, a minimized one, and a third.
                if name == "split-wide" {
                    model.splitRight(); model.splitRight()
                    model.panes[0].weight = 2
                    model.collapsePane(model.panes[1].id)
                    model.toggleDetails(model.panes[0].id)
                    model.focusPane(2)
                }
                // Panes are one project's: a split built in one is left behind
                // when another project's chat is opened (`project-other`, as
                // ⌘K or the Inbox opens one) and comes back when that project
                // is picked again (`project-layout`); Layouts.swift.
                if name == "project-layout" || name == "project-other" {
                    model.splitRight()
                    let mine = model.panelProject
                    let other = model.projects.filter { $0.id != mine }.compactMap { model.sidebarSessions(in: $0.id).first?.id }.first
                    if let other {
                        model.open(other)
                        try? await Task.sleep(nanoseconds: 1_200_000_000)
                        if name == "project-layout" { model.selectProject(mine) }
                    }
                }
                // A drag in flight over the last pane's middle, to check the drop highlight.
                if name == "drop" { model.paneDragActive = true; model.dropZone = model.panes.last.map { DropZone(pane: $0.id, edge: model.isSplit ? .center : .trailing) } }
                else if model.paneDragActive { model.paneDragActive = false; model.dropZone = nil }
                if name == "terminal", case .session(let id) = route { model.openTerminalTab(id) }
                if name == "changes", case .session(let id) = route { model.panes = [Pane(run: id)]; model.focusedPane = 0; model.open(id); model.showTab("changes", of: id) }
                if name.hasPrefix("changes-"), case .session(let id) = route {
                    // A fresh Changes tab, which previews the written file with that extension first.
                    model.route = .home
                    try? await Task.sleep(nanoseconds: 300_000_000)
                    ChangesView.snapshotPick = String(name.dropFirst(8))
                    model.panes = [Pane(run: id)]; model.focusedPane = 0; model.open(id); model.showTab("changes", of: id)
                }
                // The VS Code-style panel under the chat, with two shells.
                if name == "console" {
                    if ConsoleStore.shared.shells.isEmpty { ConsoleStore.shared.add(model.contextFolder); ConsoleStore.shared.add(NSHomeDirectory()) }
                    ConsoleStore.shared.show()
                } else if ConsoleStore.shared.open { ConsoleStore.shared.hide() }
                // A finished subagent, a running one and a background command, each in its tab.
                if name == "task" || name.hasPrefix("task-"), case .session(let id) = route {
                    let tasks = model.agentTasks(id)
                    let pick = name == "task-bash" ? tasks.first { !$0.isAgent } : name == "task-live" ? tasks.first { $0.isAgent && $0.running } : tasks.first { $0.isAgent && !$0.running }
                    if let t = pick { model.openTaskTab(id, t.id) }
                }
                if name == "slack", let m = model.mentions.first { model.openThread(m.permalink) }
                // A restart waiting on two chats mid-turn (the sidebar's card).
                if name == "restart" {
                    let now = Date().timeIntervalSince1970 * 1000
                    let busy = model.boardSessions.filter { !$0.isOrchestrator }.prefix(2).map { ["runId": $0.id, "title": model.sessionTitle($0.id), "awaiting": false] as [String: Any] }
                    model.restart = JSON(any: ["plan": ["since": now, "deadline": now + 600_000, "ready": false, "forced": false, "scripted": false, "waiting": busy, "held": 1] as [String: Any], "stale": [".env"]] as [String: Any])
                } else { model.restart = restart }
                // The sources on a CLI's login signed out, or a Vercel team needing SSO and an AWS profile signed out (Logins.swift).
                model.snapshotLogins(name, feeds)
                if name == "sources-out" || name == "sources-sso" { model.settingsPane = "sources" }
                if name == "mcp-tools" || name == "mcp-add" { model.settingsPane = "servers" }
                // Settings › Servers with the Workers' MCP picker open; Projects with the Workers' agent and model picker open.
                if name == "servers-mcp" { model.settingsPane = "servers" }
                // A project's settings over Home (the demo's last project), the second with the Workers' agent and model picker open.
                model.projectSettings = name.hasPrefix("project-settings") ? model.projects.last?.id : nil
                if name == "project-settings-agents" || ComposerData.shared.snapshotOpen == "role-worker" { ComposerData.shared.snapshotOpen = name == "project-settings-agents" ? "role-worker" : "" }
                if name == "servers-mcp" || ComposerData.shared.snapshotOpen == "mcp-worker" { ComposerData.shared.snapshotOpen = name == "servers-mcp" ? "mcp-worker" : "" }
                // Settings › Agents with Claude's config open in its editor (Config.swift `snapshot`).
                if name.hasPrefix("agent-config") { model.settingsPane = "agents"; Task { await AgentConfigStore.shared.snapshot(name, model) } } else if AgentConfigStore.shared.open != nil { AgentConfigStore.shared.close() }
                // Settings › Agents with Claude's update under way (the demo plays one out, demo.upgrades): only on the demo, never a real install.
                if name == "agents-updating" { model.settingsPane = "agents"; if model.demoServer { Task { await UpgradeStore.shared.install(.claude) } } }
                // Settings › Agents with Devin restarting for the chat that predates its MCP change (demo.upgrades): only on the demo, never real sessions.
                if name == "agents-restarting" { model.settingsPane = "agents"; if model.demoServer { Task { await UpgradeStore.shared.restart(.devin) } } }
                // Settings › Health with its first error and crash report unfolded.
                HealthSettings.snapshotOpen = name == "health-open"
                if name == "health-open" { model.settingsPane = "health" }
                // Settings › Skills with a skill open in its editor.
                if name == "skill-edit" { model.settingsPane = "skills"; model.editSkill = "" }
                model.mcpSheet = name == "mcp-add" ? .add(.claude) : nil
                // Settings › Remote with the pairing dialog open on its QR code.
                if name == "connect-qr" { model.settingsPane = "connect"; model.openPairing() } else { model.pairAsk = nil }
                // The archive dialog: a clean worktree (box on), then one with work that isn't pushed (box off, warning).
                if name.hasPrefix("archive-"), let s = model.sessions.first(where: { $0.id.contains(name == "archive-dirty" ? "web-131" : "web-124") }) { model.confirmArchive(s.id) } else { model.archiveAsk = nil }
                if name == "mcp-tools", let s = MCPStore.shared.servers(.claude).first(where: { $0.toolCount != nil }) { model.mcpSheet = .tools(s, run: nil) }
                // The background strip's list, open over the chat (a popover: tasks-pop.png, watches-pop.png).
                if name == "tasks" || name.hasPrefix("watches") {
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    ComposerData.shared.snapshotOpen = name
                } else if ComposerData.shared.snapshotOpen == "tasks" || ComposerData.shared.snapshotOpen.hasPrefix("watches") { ComposerData.shared.snapshotOpen = "none" }
                if name == "walkthrough" { await walkthroughShots(dir, chat: chatRoute); continue }
                var wait: UInt64 = 2_500_000_000
                // A long chat stepped back six prompts, caught mid-flash;
                // split: the long chat beside another, stepped in its pane.
                if name.hasPrefix("messages"), let long = model.sessions.first(where: { $0.id.contains("web-124") }) {
                    model.panes = [Pane(run: long.id)]; model.focusedPane = 0
                    model.open(long.id)
                    if name == "messages-split", case .session(let id) = route { model.openToSide(id); model.focusPane(0) }
                    try? await Task.sleep(nanoseconds: 2_500_000_000)
                    for _ in 0..<6 { model.messageNavs[long.id]?.step(-1); try? await Task.sleep(nanoseconds: 450_000_000) }
                    if name == "messages-list" { model.messageNavs[long.id]?.list.show() }
                    wait = 500_000_000
                }
                if name.hasPrefix("decide"), case .session(let id) = route { await snapshotDecide(name, id) }
                if name == "table" {
                    try? await Task.sleep(nanoseconds: 2_500_000_000)
                    hoverTable()
                    wait = 800_000_000
                }
                // Text selected in the transcript, its chip (Quote in reply, Copy) over it.
                if name == "quote" {
                    model.messageNavs.values.forEach { $0.list.close() }
                    try? await Task.sleep(nanoseconds: 2_500_000_000)
                    selectInTranscript()
                    wait = 800_000_000
                }
                if name.hasPrefix("artifact"), name != "artifacts", case .session(let id) = route {
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    if name == "artifact-card" { model.messageNavs[id]?.toEnd(); wait = 1_200_000_000 }
                    if name == "artifact-explain", let a = model.artifacts(model.panelRun).last { model.openArtifact(model.panelRun, a.id); try? await Task.sleep(nanoseconds: 5_000_000_000) }
                    // Every row of its group clicked in turn from the page, with another chat in the front pane and this one's
                    // Chat tab beside it: the front pane switches to this chat's artifacts, the pane beside keeps its Chat tab.
                    if name == "artifacts-open", let s = model.sessions.first(where: { $0.id == id }) {
                        if let other = model.boardSessions.first(where: { $0.id != id && $0.worked }) { model.open(other.id); model.openToSide(id); model.focusPane(0) }
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                        for a in s.artifacts {
                            model.route = .artifacts
                            try? await Task.sleep(nanoseconds: 400_000_000)
                            model.showArtifact(id, a.id)
                            try? await Task.sleep(nanoseconds: 400_000_000)
                        }
                        try? await Task.sleep(nanoseconds: 5_000_000_000)
                    }
                    if name == "artifact-arrives" {
                        _ = await model.send("Chart it.\nstub:artifact", to: id)
                        for _ in 0..<100 where !model.panes.contains(where: { $0.tab.hasPrefix("art-") }) { try? await Task.sleep(nanoseconds: 200_000_000) }
                        try? await Task.sleep(nanoseconds: 3_000_000_000)
                    }
                    let format = ["artifact", "artifact-split", "artifact-edit", "artifact-code", "artifact-version"].contains(name) ? "html" : String(name.dropFirst(9))
                    if name != "artifact-card", name != "artifact-explain", let a = model.artifacts(id).first(where: { $0.format == format }) {
                        if name == "artifact-split" { model.openArtifactBeside(id, a.id) } else { model.openArtifact(id, a.id) }
                        try? await Task.sleep(nanoseconds: 5_000_000_000)   // CDN libraries load
                        if name == "artifact-edit" { editDemoArtifact(a); try? await Task.sleep(nanoseconds: 2_000_000_000) }
                        // Its source (Code), and its first version picked (the funnel chat has two: BRIDGE_SNAPSHOT_CHAT=t-241127-checkout-funnel).
                        if let page = model.artifactPages.existing(id, a.id) {
                            if name == "artifact-code" { page.setCode(true); try? await Task.sleep(nanoseconds: 3_000_000_000) }
                            if name == "artifact-version", let first = page.versions.first { page.pick(first.n); try? await Task.sleep(nanoseconds: 3_000_000_000) }
                        }
                        // What Share and Open in Browser hand out, beside the PNG.
                        if let url = ArtifactDocument.standalone(a), url.pathExtension == "html" { try? FileManager.default.removeItem(atPath: "\(dir)/\(name).html"); try? FileManager.default.copyItem(at: url, to: URL(fileURLWithPath: "\(dir)/\(name).html")) }
                    }
                }
                try? await Task.sleep(nanoseconds: wait)
                // A chat's transcript draws a beat after the rest of the page
                // (the run is fetched, then its lazy stack lays out): catching
                // it early writes a blank center, which the smoke check fails.
                // Recapture until the center holds real content — bounded, so a
                // genuinely blank chat still fails rather than hanging the run.
                // Written only once it does, so the check never sees an early
                // blank file.
                var rep: NSBitmapImageRep?
                let transcript = name == "chat" || name == "artifact-card" || name.hasPrefix("tools")
                for _ in 0..<(transcript ? 20 : 1) {
                    guard let (capture, view) = await windowShot() else { break }
                    rep = capture
                    if !transcript || transcriptFilled(view) { break }
                    if case .session(let id) = route { model.messageNavs[id]?.toEnd() }
                    try? await Task.sleep(nanoseconds: 500_000_000)
                }
                if let rep { try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/\(name).png")) }
                // A popover is a window of its own.
                if name == "servers-mcp" || name == "tasks" || name.hasPrefix("watches") || name == "memory-type" || name == "project-settings-agents" {
                    for w in NSApp.windows where w.isVisible && w.frame.width <= 800 {
                        guard let v = w.contentView?.superview ?? w.contentView, v.bounds.width > 200, let r = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { continue }
                        v.cacheDisplay(in: v.bounds, to: r)
                        try? r.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/\(name)-pop.png"))
                    }
                }
            }
            model.sidebarHidden = hidden
            model.panelCollapsed = folded
            model.panelShare = share
            if model.toolsInFull != inFull { model.toolsInFull = inFull }
            // The sidebar's usage popover lives in its own window: render it directly.
            let dark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let card = ImageRenderer(content: UsageCard(providers: model.usageProviders) {}.background(T.raised).environment(\.colorScheme, dark ? .dark : .light))
            card.scale = 2
            var image: NSImage?
            NSApp.effectiveAppearance.performAsCurrentDrawingAppearance { image = card.nsImage }
            if let img = image, let tiff = img.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
                try? png.write(to: URL(fileURLWithPath: "\(dir)/usage-popover.png"))
            }
        }
    }

    /// The main window as a 2x bitmap, web views painted in.
    private func windowShot() async -> (NSBitmapImageRep, NSView)? {
        guard let content = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil && $0.frame.width > 800 })?.contentView,
              let view = content.superview ?? Optional(content),
              let capture = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width * 2), pixelsHigh: Int(view.bounds.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        capture.size = view.bounds.size
        view.cacheDisplay(in: view.bounds, to: capture)
        await WebShot.paint(view, onto: capture)
        return (capture, view)
    }

    /// Snapshot page `walkthrough`: every tour on its page, a PNG per step it
    /// shows (`walkthrough-<tour>-<n>.png`) and one after its Try it
    /// (`walkthrough-<tour>-try.png`). Nothing is saved as seen (snapshot runs
    /// never save it), and what Try it filled in is put back.
    private func walkthroughShots(_ dir: String, chat: Route?) async {
        let w = Walkthrough.shared
        let chatId: String? = { if case .session(let s) = chat { return s } else { return nil } }()
        // An open New task page hands its draft to `composeText` only as it leaves: leave it first.
        model.route = .home
        try? await Task.sleep(nanoseconds: 500_000_000)
        let compose = model.composeText
        func write(_ name: String) async {
            try? (await windowShot())?.0.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
        }
        let tours: [(String, Route?)] = [("home", .home), ("sessions", .board), ("schedules", .schedules), ("inbox", .inbox), ("memory", .memory), ("compose", .compose), ("chat", chat)]
        for (id, route) in tours {
            guard let route else { continue }
            if case .session(let s) = route { model.panes = [Pane(run: s)]; model.focusedPane = 0; model.open(s) } else { model.route = route }
            model.inboxTab = "asks"
            model.memoryTab = "requests"
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            w.start(id)
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            var n = 1
            while w.tour != nil {
                await write("walkthrough-\(id)-\(n)")
                if w.isLast { break }
                w.next(model)
                n += 1
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            let tries = w.tour?.tryIt != nil
            let draft = chatId.flatMap { model.drafts[$0] }
            w.next(model)
            guard tries else { continue }
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            await write("walkthrough-\(id)-try")
            ScheduleStore.shared.draft = nil
            if let s = chatId { model.drafts[s] = draft }
        }
        model.route = .home
        // After New task (the last tour without a chat) has handed its text over on leaving.
        try? await Task.sleep(nanoseconds: 500_000_000)
        model.composeText = compose
    }

    /// The main window's first text view that passes `test`, depth first.
    private func firstText(_ test: (RichTextView) -> Bool) -> RichTextView? {
        func find(_ v: NSView) -> RichTextView? {
            if let t = v as? RichTextView, test(t) { return t }
            for sub in v.subviews { if let t = find(sub) { return t } }
            return nil
        }
        return NSApp.windows.first(where: { $0.isVisible && $0.frame.width > 800 })?.contentView.flatMap(find)
    }

    /// The first table in the window, scrolled into view and hovered.
    private func hoverTable() {
        guard let t = firstText({ !$0.tableRanges.isEmpty }) else { return }
        t.scrollToVisible(t.bounds)
        t.hoveredTable = 0
    }

    /// A few words of the first reply fully in view, selected as a drag would.
    private func selectInTranscript() {
        guard let t = firstText({ $0.transcript != nil && $0.string.count > 120 && $0.visibleRect.height >= $0.bounds.height - 1 }) else { return }
        t.window?.makeFirstResponder(t)
        t.setSelectedRange(t.selectionRange(forProposedRange: NSRange(location: 12, length: 60), granularity: .selectByWord))
    }

    /// Snapshot page `artifact-edit`: the open demo chart changed on disk the
    /// way an agent's edit lands (a whole new file); only in the demo's folder.
    private func editDemoArtifact(_ a: Artifact) {
        var data = a.path as NSString
        for _ in 0..<4 { data = data.deletingLastPathComponent as NSString }
        guard FileManager.default.fileExists(atPath: data.appendingPathComponent(".bridge-demo")), let text = try? String(contentsOfFile: a.path, encoding: .utf8) else { return }
        let (from, to) = text.contains("all regions") ? ("all regions", "EU only") : ("EU only", "all regions")
        try? text.replacingOccurrences(of: from, with: to).write(toFile: a.path, atomically: true, encoding: .utf8)
    }

    /// The smoke check's own test, in-process: the window's center quarter
    /// (scripts/smoke.sh's crop), blank until the transcript lays out.
    private func transcriptFilled(_ view: NSView) -> Bool {
        let w = view.bounds.width / 2, h = view.bounds.height / 2
        let y = view.isFlipped ? view.bounds.height / 5 : view.bounds.height - view.bounds.height / 5 - h
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(w * 2), pixelsHigh: Int(h * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return true }
        rep.size = NSSize(width: w, height: h)
        view.cacheDisplay(in: NSRect(x: view.bounds.width / 4, y: y, width: w, height: h), to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return true }
        return png.count >= Int(view.bounds.width * 2) * Int(view.bounds.height * 2) / 100
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// The layout is written a beat after it changes (Layouts.swift): a quit
    /// inside that beat takes the last change with it otherwise.
    func applicationWillTerminate(_ notification: Notification) { model.writeLayouts() }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let id = info["runId"] as? String ?? "", page = info["page"] as? String ?? "", ask = info["askId"] as? String ?? ""
        Task { @MainActor in
            NSApp.activate(ignoringOtherApps: true)
            NSApp.windows.first { $0.canBecomeMain }?.makeKeyAndOrderFront(nil)
            if page == "memory" { self.model.navigate(.memory); self.model.memoryTab = "requests" } else if !id.isEmpty { self.model.openAsk(id, ask) }
        }
        done()
    }
}

@main
struct BridgeApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var delegate

    var body: some Scene {
        WindowGroup("Bridge", id: "main") {
            RootView()
                .environment(delegate.model)
                .frame(minWidth: 1040, minHeight: 640)
        }
        .windowStyle(.hiddenTitleBar)
        .windowBackgroundDragBehavior(.enabled)
        .defaultSize(width: 1480, height: 920)
        .commands { BridgeCommands(model: delegate.model); PaneCommands(model: delegate.model); ConsoleCommands(model: delegate.model) }

        MenuBarExtra(isInserted: .constant(MenuGlyph.shown)) {
            MenuBarPanel().environment(delegate.model)
        } label: {
            Image(nsImage: delegate.model.needsCount > 0 ? MenuGlyph.badged : MenuGlyph.plain)
        }
        .menuBarExtraStyle(.window)
    }
}

let navOrder: [(label: String, icon: String, route: Route)] = [
    ("Home", "house", .home),
    ("Inbox", "tray", .inbox),
    ("Sessions", "rectangle.stack", .sessions),
    ("Memory", "book.closed", .memory),
] + SourceKind.allCases.map { ($0.label, $0.icon, $0.route) } + [
    // After the sources: ⌘1…⌘9 keep the pages they had.
    ("Schedules", "clock", .schedules),
    ("Usage", "gauge.with.dots.needle.50percent", .usage),
    ("Artifacts", ArtifactsView.icon, .artifacts),
]

/// The menus. Each item with a key is a `HotkeyItem`: the key is Settings ›
/// Shortcuts' (Keys.swift runs it), the menu only shows it.
struct BridgeCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .appSettings) {
            HotkeyItem(model: model, id: "settings", title: "Settings…", icon: "gearshape")
        }
        CommandGroup(after: .help) {
            Button { model.checkForUpdates() } label: { Label("Check for Updates…", systemImage: "arrow.down.circle") }
                .disabled(model.updating || model.updateChecking)
        }
        CommandGroup(replacing: .newItem) {
            HotkeyItem(model: model, id: "new-task", title: "New Task…", icon: "square.and.pencil")
            HotkeyItem(model: model, id: "browser-tab", title: "New Browser Tab", icon: "globe")
            HotkeyItem(model: model, id: "import", title: "Import Chat…", icon: "square.and.arrow.down.on.square")
        }
        CommandGroup(after: .pasteboard) {
            Divider()
            HotkeyItem(model: model, id: "quote", title: "Quote in Reply", icon: "text.quote")
        }
        CommandGroup(before: .toolbar) {
            HotkeyItem(model: model, id: "reload", title: "Reload Page", icon: "arrow.clockwise")
            HotkeyItem(model: model, id: "reload-fresh", title: "Reload Page Without Cache", icon: "arrow.triangle.2.circlepath")
            Divider()
        }
        CommandGroup(before: .sidebar) {
            HotkeyItem(model: model, id: "sidebar", title: "Toggle Sidebar", icon: "sidebar.left")
            HotkeyItem(model: model, id: "details", title: "Toggle Details", icon: "sidebar.right")
            Divider()
            let zoom = Zoom.shared.percent
            HotkeyItem(model: model, id: "zoom-reset", title: "Actual Size", icon: "1.magnifyingglass").disabled(zoom == 100)
            HotkeyItem(model: model, id: "zoom-in", title: "Zoom In", icon: "plus.magnifyingglass").disabled(zoom == Zoom.steps.last)
            HotkeyItem(model: model, id: "zoom-out", title: "Zoom Out", icon: "minus.magnifyingglass").disabled(zoom == Zoom.steps.first)
            Divider()
        }
        CommandMenu("Go") {
            HotkeyItem(model: model, id: "palette", title: "Command Menu…", icon: "command")
            Divider()
            ForEach(navOrder, id: \.label) { item in
                HotkeyItem(model: model, id: Hotkey.navId(item.label), title: item.label, icon: item.icon)
            }
            Menu {
                ForEach(InboxTab.allCases, id: \.self) { t in HotkeyItem(model: model, id: t.hotkey, title: t.menuTitle, icon: t.icon) }
            } label: { Label("Inbox Tabs", systemImage: "tray") }
            Divider()
            HotkeyItem(model: model, id: "back", title: "Back", icon: "chevron.left")
            HotkeyItem(model: model, id: "forward", title: "Forward", icon: "chevron.right")
            HotkeyItem(model: model, id: "prev-chat", title: "Previous Chat", icon: "chevron.up")
            HotkeyItem(model: model, id: "next-chat", title: "Next Chat", icon: "chevron.down")
            Divider()
            HotkeyItem(model: model, id: "orchestrator", title: "Ask the Orchestrator", icon: "point.3.connected.trianglepath.dotted")
            HotkeyItem(model: model, id: "brief", title: "Ask for a Summary", icon: ChatAsks.summaryIcon)
            HotkeyItem(model: model, id: "explain", title: "Explain", icon: "text.magnifyingglass")
            Divider()
            Button { model.addProject() } label: { Label("Add Project…", systemImage: "folder.badge.plus") }
        }
    }
}

// MARK: - Root

struct RootView: View {
    @Environment(AppModel.self) var model
    @StateObject private var windowWidth = Box<CGFloat>(0)

    /// What the page keeps beside the sidebar, at least: a chat with the orchestrator as a strip, and its Details when open.
    var pageMin: CGFloat {
        let details = model.isChatRoute && model.showsDetails && !model.isSplit
        return 560.z + (details ? model.detailsWidth.z + 1 : 0)
    }

    /// The widest the sidebar may be in this window, in points at 100%.
    var sidebarMost: CGFloat {
        let f = Zoom.shared.factor, range = AppModel.sidebarRange
        guard windowWidth.v > 0 else { return range.upperBound }
        return min(max((windowWidth.v - pageMin - T.panelInset) / f, range.lowerBound), range.upperBound)
    }

    var body: some View {
        HStack(spacing: 0) {
            if !model.sidebarHidden {
                Sidebar()
                    .frame(width: min(model.sidebarWidth, sidebarMost).z)
                    .overlay(alignment: .trailing) { SidebarResizer(most: sidebarMost) }
                    .zIndex(1)
                    .transition(.move(edge: .leading).combined(with: .opacity))
            }
            Workbench {
                ZStack {
                    T.panel
                    detail.id(model.pageId)
                }
            }
            .background(T.panel)
            // A page's own minimum width must never grow the window.
            .frame(minWidth: 0, maxWidth: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(T.line.opacity(0.9), lineWidth: 1))
            .shadow(color: T.shade.opacity(0.25), radius: 6, y: 1)
            .padding(.vertical, T.panelInset)
            .padding(.trailing, T.panelInset)
            .padding(.leading, model.sidebarHidden ? T.panelInset : 0)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { windowWidth.v = $0 }
        .onAppear { Keys.install(model); ConsoleStore.shared.model = model }
        .onReceive(NotificationCenter.default.publisher(for: .richDocLink)) { model.openDocs($0.object as? String ?? "") }
        .background(T.bg)
        .background(WindowChrome(center: Chrome.center(sidebarHidden: model.sidebarHidden)))
        .contentShape(Rectangle())
        .gesture(SpatialTapGesture(count: 2).onEnded { if $0.location.y <= T.headerHeight + T.panelInset { titleBarDoubleClick() } })
        .ignoresSafeArea()
        .overlay(alignment: .topLeading) {
            HStack(spacing: 2.z) {
                IconButton(icon: "sidebar.left", help: "\(model.sidebarHidden ? "Show" : "Hide") sidebar (\(KeyMap.shared.label("sidebar")))") { model.toggleSidebar() }
                IconButton(icon: "chevron.left", help: "Back (\(KeyMap.shared.label("back")))") { model.back() }
                    .disabled(model.backStack.isEmpty)
                IconButton(icon: "chevron.right", help: "Forward (\(KeyMap.shared.label("forward")))") { model.forward() }
                    .disabled(model.forwardStack.isEmpty)
            }
            .frame(height: 28.z)
            .padding(.leading, Chrome.buttonsLeft).padding(.top, Chrome.center(sidebarHidden: model.sidebarHidden) - 14.z)
            .ignoresSafeArea()
        }
        .overlay {
            if model.paletteOpen || model.importOpen || model.mcpSheet != nil || model.archiveAsk != nil || model.pairAsk != nil {
                T.shade.opacity(0.32).ignoresSafeArea()
                    .onTapGesture { model.paletteOpen = false; model.importOpen = false; model.mcpSheet = nil; model.archiveAsk = nil; model.pairAsk = nil }
                    .transition(.opacity)
            }
        }
        .overlay { if model.paletteOpen { CommandPalette().transition(.opacity) } }
        .overlay { if model.importOpen { ImportSheet().transition(.opacity) } }
        .overlay { if let s = model.mcpSheet { MCPSheetHost(sheet: s).transition(.opacity) } }
        .overlay { if let a = model.archiveAsk { ArchiveSheet(ask: a).padding(.top, 120.z).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top).transition(.opacity) } }
        .overlay { if let a = model.pairAsk { PairSheet(ask: a).padding(.top, 120.z).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top).transition(.opacity) } }
        .overlay { ScheduleSheetHost() }
        .overlay { ProjectSettingsHost() }
        .overlay(alignment: .bottom) { ToastView() }
        .overlay { if !model.connected && !model.everConnected { ConnectingView().transition(.opacity) } }
        .modifier(WalkthroughHost())
        .animation(M.snappy, value: model.paletteOpen)
        .animation(M.snappy, value: model.importOpen)
        .animation(M.snappy, value: model.mcpSheet)
        .animation(M.snappy, value: model.archiveAsk?.id)
        .animation(M.snappy, value: model.pairAsk == nil)
        .animation(M.snappy, value: model.everConnected)
    }

    @ViewBuilder var detail: some View {
        switch model.route {
        case .home: HomeView()
        case .inbox: InboxView()
        case .slack: SlackView()
        case .usage: UsageView()
        case .board: BoardView()
        case .sessions: SessionsView()
        case .artifacts: ArtifactsView()
        case .pulls: PullsView()
        case .linear: LinearView()
        case .vercel: VercelView()
        case .incidents: IncidentsView()
        case .granola: GranolaView()
        case .datadog: DatadogView()
        case .modal: ModalView()
        case .aws: AWSView()
        case .memory: MemoryView()
        case .schedules: SchedulesView()
        case .settings: SettingsView()
        case .compose: ComposePage()
        case .session, .project, .git: ChatPage()
        }
    }
}

/// The hidden title bar leaves the header bars covering where AppKit would
/// catch a title-bar double-click, so honor the system setting ourselves.
@MainActor func titleBarDoubleClick() {
    guard let window = NSApp.keyWindow ?? NSApp.windows.first(where: { $0.isVisible && $0.canBecomeMain }) else { return }
    switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
    case "None": break
    case "Minimize": window.miniaturize(nil)
    default: window.zoom(nil)
    }
}

/// A sidebar row's fill: selected, hovered or none, changing at once.
struct NavHighlight: View {
    let on: Bool
    let hover: Bool
    var body: some View {
        RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.sideSelected : hover ? T.sideHover : .clear)
    }
}

struct ConnectingView: View {
    @Environment(AppModel.self) var model
    var body: some View {
        ZStack {
            T.bg
            VStack(spacing: 14.z) {
                Logo(size: 56).padding(.bottom, 4.z)
                if model.needsRoot { locate } else { starting }
                if !model.serverError.isEmpty {
                    Text(model.serverError).font(T.ui(12)).foregroundStyle(T.orange).multilineTextAlignment(.center).frame(maxWidth: 420.z).textSelection(.enabled)
                }
            }
        }
        .ignoresSafeArea()
    }

    private var starting: some View {
        VStack(spacing: 14.z) {
            Text("Starting Bridge…").font(T.ui(13, .medium)).foregroundStyle(T.text2)
            ProgressView().controlSize(.small.z)
        }
    }

    private var locate: some View {
        VStack(spacing: 12.z) {
            Text("Bridge's server runs from a clone of its repo").font(T.ui(13, .medium)).foregroundStyle(T.text2)
            Text(verbatim: "git clone https://github.com/george-bobby/bridge.git").font(T.mono(12)).foregroundStyle(T.text3).textSelection(.enabled)
            Button("Choose folder…") { model.chooseRoot() }.buttonStyle(LButton(.primary))
        }
    }
}

/// The app icon's squircle and bridge mark (scripts/icon.swift draws the
/// same geometry into icon.png).
struct Logo: View {
    var size: CGFloat = 20
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size.z * 0.225, style: .continuous)
        // Heavier strokes and no hangers at sidebar sizes, as the icon does at 16/32px.
        let small = size < 24
        ZStack {
            shape.fill(LinearGradient(colors: [.white, Color(red: 0.94, green: 0.94, blue: 0.97)],
                                      startPoint: UnitPoint(x: 0.15, y: 0), endPoint: UnitPoint(x: 0.85, y: 1)))
            BridgeMark(weight: small ? 1.35 : 1, hangers: !small)
                .scale(small ? 1.15 : 1, anchor: UnitPoint(x: 0.5, y: 0.55))
                .fill(LinearGradient(colors: [Color(red: 0.48, green: 0.51, blue: 0.94), T.accent, Color(red: 0.23, green: 0.17, blue: 0.61)], startPoint: .top, endPoint: .bottom))
        }
        .overlay(shape.strokeBorder(Color.black.opacity(0.08), lineWidth: max(0.5, size * 0.012)))
        .frame(width: size.z, height: size.z)
    }
}

/// Arch, deck, piers and hangers in unit space across the icon body.
struct BridgeMark: Shape {
    var weight: CGFloat = 1
    var hangers = true
    func path(in r: CGRect) -> Path {
        let w = r.width
        func U(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * w, y: r.minY + y * r.height) }
        let deckY: CGFloat = 0.615, archR: CGFloat = 0.255, stroke = 0.068 * weight * w
        var out = Path()
        func add(_ width: CGFloat, _ build: (inout Path) -> Void) {
            var p = Path(); build(&p)
            out.addPath(p.strokedPath(StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)))
        }
        add(stroke) { $0.addArc(center: U(0.5, deckY), radius: archR * w, startAngle: .degrees(180), endAngle: .degrees(0), clockwise: false) }
        add(stroke) { $0.move(to: U(0.17, deckY)); $0.addLine(to: U(0.83, deckY)) }
        for x in [0.5 - archR, 0.5 + archR] { add(stroke) { $0.move(to: U(x, deckY)); $0.addLine(to: U(x, 0.76)) } }
        if hangers {
            for dx: CGFloat in [-0.125, 0, 0.125] {
                let top = deckY - (archR * archR - dx * dx).squareRoot()
                add(0.03 * weight * w) { $0.move(to: U(0.5 + dx, top)); $0.addLine(to: U(0.5 + dx, deckY)) }
            }
        }
        return out
    }
}

// MARK: - Sidebar

/// A sidebar group's label, with what sits at its end (Projects' +). One that
/// folds (Feeds, Pinned) does it as a project does: a click on the label,
/// its chevron shown on hover and while it's folded.
struct SideHeader<Trailing: View>: View {
    let text: String
    /// nil: the group doesn't fold.
    var folded: Bool?
    var toggle: () -> Void
    @ViewBuilder var trailing: () -> Trailing
    @StateObject private var hover = Box(false)

    init(_ text: String, folded: Bool? = nil, toggle: @escaping () -> Void = {}, @ViewBuilder trailing: @escaping () -> Trailing) {
        self.text = text
        self.folded = folded
        self.toggle = toggle
        self.trailing = trailing
    }

    var body: some View {
        if let folded {
            Button { withAnimation(M.snappy) { toggle() } } label: { row }
                .buttonStyle(Pressable())
                .help(folded ? "Show \(text)" : "Hide \(text)")
        } else {
            row
        }
    }

    var row: some View {
        HStack(spacing: 3.z) {
            Text(text).font(T.ui(11.5, .semibold)).foregroundStyle(T.text3)
            if let folded {
                Image(systemName: "chevron.right").font(T.ui(8, .bold)).foregroundStyle(T.text3)
                    .rotationEffect(.degrees(folded ? 0 : 90))
                    .frame(width: 16.z, height: 20.z)
                    .opacity(folded || hover.v ? 1 : 0)
            }
            Spacer(minLength: 4.z)
            trailing()
        }
        .frame(minHeight: 24.z)
        .padding(.leading, 10.z).padding(.trailing, 3.z).padding(.top, 15.z).padding(.bottom, 1.z)
        .contentShape(Rectangle())
        .hoverBox(hover)
        .accessibilityAddTraits(.isHeader)
    }
}

extension SideHeader where Trailing == EmptyView {
    init(_ text: String) { self.init(text) { EmptyView() } }
}

struct NavItem: View {
    @Environment(AppModel.self) var model
    let icon: String
    let label: String
    let route: Route
    var also: [Route] = []
    var badge: Int = 0
    var count: Int = 0
    var hot = false
    /// Quiet words in place of the counts ("Signed out").
    var note = ""
    @StateObject private var hover = Box(false)

    var body: some View {
        let on = model.route == route || also.contains(model.route)
        Button { model.route = route } label: {
            HStack(spacing: 10.z) {
                NavIcon(icon: icon).frame(width: 18.z)
                    .foregroundStyle(on ? T.accent : T.text2)
                Text(label).font(T.ui(13.5, on ? .medium : .regular)).foregroundStyle(on ? T.text : T.text2)
                Spacer()
                if badge > 0 {
                    Text(verbatim: "\(badge)").font(T.ui(10.5, .semibold)).foregroundStyle(.white).monospacedDigit()
                        .padding(.horizontal, 5.z).frame(minWidth: 17.z, minHeight: 16.z)
                        .background(Capsule().fill(hot ? T.orange : T.text3))
                } else if count > 0 {
                    HStack(spacing: 4.z) {
                        if hot { Circle().fill(T.red).frame(width: 5.z, height: 5.z) }
                        Text(verbatim: "\(count)").font(T.ui(11.5)).foregroundStyle(T.text3).monospacedDigit()
                    }
                } else if !note.isEmpty {
                    Text(note).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
                }
            }
            .padding(.horizontal, 10.z)
            .frame(height: 32.z)
            .background(NavHighlight(on: on, hover: hover.v))
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
    }
}

struct SessionNavItem: View {
    @Environment(AppModel.self) var model
    let session: Session
    /// How far its icon and title sit in, under a project's name; the fill
    /// and the trailing markers keep the sidebar's full width.
    var indent: CGFloat = 0
    @StateObject private var hover = Box(false)
    @StateObject private var card = HoverIntent(delay: 0.6)

    var body: some View {
        let on = model.route == .session(session.id)
        let pr = model.pr(for: session.prUrl)
        let twoLine = subtitle != nil || pr != nil || !session.prUrl.isEmpty
        HStack(alignment: twoLine ? .top : .center, spacing: 10.z) {
            SessionIcon(session: session).frame(width: 18.z, height: 18.z)
            VStack(alignment: .leading, spacing: 2.z) {
                Text(session.title).font(T.ui(13, on ? .medium : .regular)).foregroundStyle(on ? T.text : T.text2).lineLimit(1)
                metaLine(pr)
            }
            Spacer(minLength: 4.z)
            marker(twoLine)
        }
        .padding(.leading, (10 + indent).z).padding(.trailing, 10.z)
        .padding(.vertical, twoLine ? 6.z : 0)
        .frame(minHeight: 30.z)
        .background(NavHighlight(on: on, hover: hover.v))
        .contentShape(Rectangle())
        // A tap, not a Button: a Button tracks the mouse itself and a drag
        // never starts. ⌥-click opens the chat beside the focused pane.
        .onTapGesture {
            card.close()
            if NSEvent.modifierFlags.contains(.option) { model.openToSide(session.id) } else { model.open(session.id) }
        }
        .hoverBox(hover)
        // A pointer that rests on a chat loads it, so the click opens it drawn.
        // The short wait skips rows the pointer only passes over.
        .task(id: hover.v) {
            guard hover.v else { return }
            try? await Task.sleep(nanoseconds: 120_000_000)
            if !Task.isCancelled { model.prefetch(session.id) }
        }
        .onHover { inside in if pr != nil { card.hover(inside) } }
        .popover(isPresented: Binding(get: { card.open && pr != nil }, set: { if !$0 { card.hover(false) } }), arrowEdge: .trailing) {
            if let pr { SessionHoverCard(session: session, pr: pr) }
        }
        .onDrag { NSItemProvider(object: session.id as NSString) }
        .help("⌥-click or drag onto the chat to open side by side")
        .contextMenu { SessionMenu(session: session) }
    }


    @ViewBuilder func marker(_ twoLine: Bool) -> some View {
        if model.isAwaiting(session) { PulseDot(color: T.orange).padding(.top, twoLine ? 6.z : 0) }
        else if session.unread && !model.isLive(session) && model.route != .session(session.id) { Circle().fill(T.accent).frame(width: 6.z, height: 6.z).padding(.top, twoLine ? 6.z : 0) }
    }

    /// Under the title, only what the icon can't say: the question a waiting
    /// chat asks, else its PR (state, number, CI) the way GitHub shows it.
    @ViewBuilder func metaLine(_ pr: PullRequest?) -> some View {
        if let meta = subtitle {
            Text(meta.0).font(T.ui(11.5)).foregroundStyle(meta.1).lineLimit(1)
        } else if let pr {
            PRMetaLine(pr: pr, run: session.id)
        } else if !session.prUrl.isEmpty {
            HStack(spacing: 3.z) {
                Image(systemName: "arrow.triangle.pull").font(T.ui(10, .semibold))
                Text(verbatim: session.prNumber).font(T.ui(11.5)).monospacedDigit()
            }
            .foregroundStyle(T.text3)
        }
    }

    var subtitle: (String, Color)? {
        model.isAwaiting(session) && !session.askedFor.isEmpty ? (session.askedFor, T.orange) : nil
    }
}

/// "⇄ 12 Merged · ✓ passed" under a sidebar session, with the diff size
/// while the PR is open.
struct PRMetaLine: View {
    let pr: PullRequest
    var run: String? = nil
    var body: some View {
        // Project rows have 28pt less room than pins. Keep exact counts
        // alongside CI when possible, then give them their own line.
        ViewThatFits(in: .horizontal) {
            line(extras: true)
            if showDiff {
                line(extras: false)
                VStack(alignment: .leading, spacing: 2.z) {
                    badges
                    diff
                }
            } else {
                badges
            }
        }
    }

    private var showDiff: Bool {
        pr.open && (pr.additions > 0 || pr.deletions > 0)
    }

    private var badges: some View {
        ViewThatFits(in: .horizontal) {
            line(extras: false, stacked: true)
            PRBadge(pr: pr)
        }
    }

    private var diff: some View {
        HStack(spacing: 4.z) {
            Text(verbatim: "+\(pr.additions)").foregroundStyle(T.green)
            Text(verbatim: "−\(pr.deletions)").foregroundStyle(T.red)
        }
        .font(T.ui(11)).monospacedDigit().fixedSize()
    }

    private func line(extras: Bool, stacked: Bool = false) -> some View {
        HStack(spacing: 5.z) {
            PRBadge(pr: pr)
            if ChecksBadge(pr: pr).look != nil {
                if extras || stacked { Text("·").font(T.ui(11.5)).foregroundStyle(T.text3) }
                ChecksBadge(pr: pr)
            }
            if extras, pr.open && pr.review == "APPROVED" {
                Text("·").font(T.ui(11.5)).foregroundStyle(T.text3)
                Text("approved").font(T.ui(11.5)).foregroundStyle(T.green)
            }
            if extras, pr.open, let p = pr.preview {
                Text("·").font(T.ui(11.5)).foregroundStyle(T.text3)
                PreviewChip(preview: p, run: run, compact: true)
            }
            Spacer(minLength: 0)
            if showDiff && !stacked { diff }
        }
        .lineLimit(1)
    }
}

/// A session's status (`Session.status`) as Linear draws it; live ones spin.
struct SessionIcon: View {
    @Environment(AppModel.self) var model
    let session: Session
    var size: CGFloat = 14

    var body: some View {
        if model.isLive(session) && !model.isAwaiting(session) {
            LiveIcon(size: size)
        } else {
            StatusIcon(kind: session.status.kind, size: size)
        }
    }
}

/// A faint ring with a third of it turning clockwise once a second, round a dot.
struct LiveIcon: View {
    var size: CGFloat = 14
    var body: some View { LayerIcon(kind: .live).frame(width: size.z, height: size.z).allowsHitTesting(false) }
}

/// A dot with a ring swelling out of it and fading, every 1.4 s.
struct PulseDot: View {
    let color: Color
    var size: CGFloat = 6
    var body: some View { LayerIcon(kind: .pulse(NSColor(color))).frame(width: size.z, height: size.z).allowsHitTesting(false) }
}

/// LiveIcon and PulseDot, turned by Core Animation in the render server: a
/// SwiftUI repeatForever animation re-renders the window's whole display list
/// every frame, a third of a core while a session shows live or waiting.
struct LayerIcon: NSViewRepresentable {
    enum Kind { case live, pulse(NSColor) }
    let kind: Kind
    func makeNSView(context: Context) -> LayerIconView { LayerIconView(kind) }
    func updateNSView(_ v: LayerIconView, context: Context) { v.kind = kind }
}

final class LayerIconView: NSView {
    var kind: LayerIcon.Kind {
        didSet {
            switch (kind, oldValue) {
            case (.live, .live): break
            case (.pulse, .pulse): paint()
            default:
                ring.removeAllAnimations()
                arc.removeAllAnimations()
                needsLayout = true
            }
        }
    }
    private let ring = CAShapeLayer(), arc = CAShapeLayer(), dot = CAShapeLayer()

    init(_ kind: LayerIcon.Kind) {
        self.kind = kind
        super.init(frame: .zero)
        wantsLayer = true
        clipsToBounds = false
        for l in [ring, arc, dot] {
            l.fillColor = nil
            l.lineWidth = 1.5
            layer?.addSublayer(l)
        }
        arc.lineCap = .round
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    // Clicks and drags belong to the SwiftUI row or button around the icon.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        let b = bounds, r = min(b.width, b.height) / 2, c = CGPoint(x: b.midX, y: b.midY)
        let circle = { (r: CGFloat) in CGPath(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r), transform: nil) }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for l in [ring, arc, dot] {
            l.transform = CATransform3DIdentity
            l.frame = b
            l.contentsScale = window?.backingScaleFactor ?? 2
        }
        ring.path = circle(r)
        switch kind {
        case .live:
            let path = CGMutablePath()
            path.addArc(center: c, radius: r, startAngle: 0, endAngle: -0.6 * .pi, clockwise: true)
            arc.path = path
            dot.path = circle(r * 0.36)
            ring.opacity = 1
        case .pulse:
            arc.path = nil
            dot.path = circle(r)
            // At rest the ring sits where each pulse ends: grown and faded.
            ring.transform = CATransform3DMakeScale(2.4, 2.4, 1)
            ring.opacity = 0
        }
        CATransaction.commit()
        paint()
        animate()
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { needsLayout = true }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        needsLayout = true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        paint()
    }

    private func paint() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        effectiveAppearance.performAsCurrentDrawingAppearance {
            switch kind {
            case .live:
                ring.strokeColor = NT.yellow.withAlphaComponent(0.3).cgColor
                arc.strokeColor = NT.yellow.cgColor
                dot.fillColor = NT.yellow.cgColor
            case .pulse(let color):
                ring.strokeColor = color.cgColor
                dot.fillColor = color.cgColor
            }
        }
        CATransaction.commit()
    }

    private func animate() {
        switch kind {
        case .live where arc.animation(forKey: "turn") == nil:
            let turn = CABasicAnimation(keyPath: "transform.rotation.z")
            turn.fromValue = 0
            turn.toValue = -2 * Double.pi
            turn.duration = 1
            turn.repeatCount = .infinity
            turn.isRemovedOnCompletion = false
            arc.add(turn, forKey: "turn")
        case .pulse where ring.animation(forKey: "pulse") == nil:
            let grow = CABasicAnimation(keyPath: "transform.scale")
            grow.fromValue = 1
            grow.toValue = 2.4
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0.8
            fade.toValue = 0
            let pulse = CAAnimationGroup()
            pulse.animations = [grow, fade]
            pulse.duration = 1.4
            pulse.timingFunction = CAMediaTimingFunction(name: .easeOut)
            pulse.repeatCount = .infinity
            pulse.isRemovedOnCompletion = false
            ring.add(pulse, forKey: "pulse")
        default: break
        }
    }
}

// MARK: - Toast

struct ToastAction {
    let label: String
    let run: () -> Void
}

struct ToastView: View {
    @Environment(AppModel.self) var model
    var body: some View {
        Group {
            if let t = model.toast {
                HStack(spacing: 8.z) {
                    Image(systemName: model.toastBad ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(model.toastBad ? T.red : T.green)
                    Text(t).font(T.ui(12.5)).foregroundStyle(T.text).lineLimit(2)
                    if let a = model.toastAction {
                        LinkButton(a.label) {
                            model.toast = nil
                            model.toastAction = nil
                            a.run()
                        }
                    }
                }
                .padding(.horizontal, 14.z).padding(.vertical, 9.z)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().stroke(T.line, lineWidth: 1))
                .shadow(color: T.shade.opacity(0.35), radius: 18, y: 6)
                .padding(.bottom, 22.z)
                .transition(.opacity)
            }
        }
        .animation(M.snappy, value: model.toast)
    }
}

// MARK: - Menu bar

struct MenuBarPanel: View {
    @Environment(AppModel.self) var model
    @Environment(\.openWindow) var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Logo(size: 16)
                Text("Bridge").font(T.ui(13, .semibold))
                Spacer()
                Text(verbatim: "\(model.liveCount) running").font(T.ui(11.5)).foregroundStyle(T.text3)
            }
            .padding(12.z)
            Hairline()
            let needs = model.boardSessions.filter { $0.status == .needs }
            let live = model.runningSessions
            if needs.isEmpty && live.isEmpty {
                Text("Nothing running, nothing waiting.").font(T.ui(12)).foregroundStyle(T.text3).padding(12.z)
            }
            ForEach(needs + live) { s in
                Button { show(s.id) } label: {
                    HStack(spacing: 8.z) {
                        SessionIcon(session: s)
                        Text(s.title).font(T.ui(12.5)).lineLimit(1)
                        Spacer()
                        Text(Fmt.ago(s.updatedAt)).font(T.ui(11)).foregroundStyle(T.text3)
                    }
                    .padding(.horizontal, 12.z).frame(height: 30.z).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Hairline()
            Button { show(nil) } label: {
                HStack { Text("Open Bridge").font(T.ui(12.5)); Spacer() }
                    .padding(.horizontal, 12.z).frame(height: 32.z).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .frame(width: 320.z)
        .background(T.panel)
    }

    func show(_ id: String?) {
        NSApp.activate(ignoringOtherApps: true)
        if let w = NSApp.windows.first(where: { $0.identifier?.rawValue.hasPrefix("main") ?? false }) { w.makeKeyAndOrderFront(nil) }
        else { openWindow(id: "main") }
        if let id { model.open(id) }
    }
}
