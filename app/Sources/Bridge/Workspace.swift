import AppKit
import SwiftUI

// MARK: - Sidebar

struct Sidebar: View {
    @Environment(AppModel.self) var model
    /// The groups folded shut ("sources", "pinned"); projects keep their own.
    @AppStorage("sidebar.folded") private var foldedRaw = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Clears the traffic lights and the sidebar/back/forward row.
            Color.clear.frame(height: Chrome.top + 20.z)

            ScrollView {
                VStack(alignment: .leading, spacing: 2.z) {
                    ActionRow(icon: "square.and.pencil", label: "New task", keys: KeyMap.shared.label("new-task"), on: model.route == .compose) { model.compose(in: model.contextProject) }
                        .tourAnchor("side.new")
                    ActionRow(icon: "magnifyingglass", label: "Search", keys: KeyMap.shared.label("palette")) { model.paletteOpen = true }
                        .tourAnchor("side.search")

                    SideHeader("Overview")
                    NavItem(icon: "house", label: "Home", route: .home)
                    let unread = model.inboxUnread.count
                    NavItem(icon: "tray", label: "Inbox", route: .inbox, badge: unread, count: model.asks.count + model.permissions.count + model.leftForYou.count + model.stuckForYou.count, hot: unread > 0)
                        .contextMenu { InboxMenu() }
                        .tourAnchor("side.inbox")
                    NavItem(icon: "rectangle.stack", label: "Sessions", route: model.sessionsRoute, also: [.board, .sessions],
                            count: model.boardSessions.filter { model.inFilter($0) && $0.status != .done }.count)
                        .tourAnchor("side.sessions")
                    NavItem(icon: ArtifactsView.icon, label: "Artifacts", route: .artifacts)
                        .tourAnchor("side.artifacts")
                    NavItem(icon: "clock", label: "Schedules", route: .schedules)
                        .tourAnchor("side.schedules")
                    NavItem(icon: "book.closed", label: "Memory", route: .memory, count: model.memoryProposals.count)
                        .contextMenu { MemoryMenu() }
                        .tourAnchor("side.memory")

                    sourcesGroup
                    pinnedGroup

                    SideHeader("Projects") {
                        IconButton(icon: "plus", help: "Add a project", size: B.small) { model.addProject() }
                    }
                    .tourAnchor("side.projects")
                    ForEach(model.projects) { p in ProjectSection(project: p) }
                }
                .padding(.horizontal, 10.z)
                .padding(.bottom, 16.z)
            }
            .scrollIndicators(.never)

            Spacer(minLength: 0)
            if let plan = model.restartPlan {
                RestartCard(plan: plan).padding(.horizontal, 10.z).transition(.opacity)
            }
            NavItem(icon: "gearshape", label: "Settings", route: .settings)
                .overlay(alignment: .trailing) { ServerStatus().padding(.trailing, 10.z).allowsHitTesting(false) }
                .help(model.connected ? "\(model.liveCount) running · the server at \(API.base.host ?? "localhost"):\(String(API.base.port ?? 80))" : "Offline: the server isn't answering")
                .tourAnchor("side.settings")
                .padding(.horizontal, 10.z).padding(.top, 6.z)
            SidebarFooter()
        }
        .animation(M.snappy, value: model.restartPlan == nil)
    }

    var folded: Set<String> { Set(foldedRaw.split(separator: ",").map(String.init)) }

    func fold(_ id: String) {
        var set = folded
        if set.contains(id) { set.remove(id) } else { set.insert(id) }
        foldedRaw = set.sorted().joined(separator: ",")
    }

    /// Folded, a dot says one of the hidden sources has something hot.
    @ViewBuilder var sourcesGroup: some View {
        let sources = SourceKind.allCases.filter(model.sourceShown)
        if !sources.isEmpty {
            let shut = folded.contains("sources")
            SideHeader("Feeds", folded: shut, toggle: { fold("sources") }) {
                if shut && sources.contains(where: { !model.signedOut($0) && sourceHot($0) }) {
                    Circle().fill(T.red).frame(width: 5.z, height: 5.z).padding(.trailing, 7.z)
                }
            }
            if !shut { ForEach(sources) { k in sourceItem(k).transition(.opacity) } }
        }
    }

    /// Folded, it says how many chats it holds, as a folded project does.
    @ViewBuilder var pinnedGroup: some View {
        let pinned = model.boardSessions.filter(\.pinned).sorted { $0.updatedAt > $1.updatedAt }
        if !pinned.isEmpty {
            let shut = folded.contains("pinned")
            SideHeader("Pinned", folded: shut, toggle: { fold("pinned") }) {
                if shut { Text(verbatim: "\(pinned.count)").font(T.ui(11.5)).foregroundStyle(T.text3).padding(.trailing, 7.z) }
            }
            if !shut { ForEach(pinned) { s in SessionNavItem(session: s).transition(.opacity) } }
        }
    }

    /// A source's row: what needs you as the badge, what's open as the count;
    /// "Signed out" in place of both when its CLI login ended.
    @ViewBuilder func sourceItem(_ k: SourceKind) -> some View {
        if model.signedOut(k) {
            NavItem(icon: k.icon, label: k.label, route: k.route, note: "Signed out")
        } else {
            liveItem(k)
        }
    }

    /// What lights a source's row: something failing or waiting on you there.
    func sourceHot(_ k: SourceKind) -> Bool {
        switch k {
        case .slack: return model.slackUnread > 0
        // Not GitHub: most PRs need attention most of the time, so the dot would never go quiet.
        case .github: return false
        case .vercel: return model.vercelDeployments.prefix(10).contains { $0["state"].string == "failed" }
        case .incidents: return !model.liveIncidents.isEmpty
        case .datadog: return !model.alertingMonitors.isEmpty
        case .aws: return !model.awsAlarms.isEmpty
        case .linear, .modal, .granola: return false
        }
    }

    @ViewBuilder func liveItem(_ k: SourceKind) -> some View {
        let hot = sourceHot(k)
        switch k {
        case .slack:
            NavItem(icon: k.icon, label: k.label, route: k.route, badge: model.slackUnread, count: model.mentionsWithoutSession, hot: hot)
        case .github:
            NavItem(icon: k.icon, label: k.label, route: k.route, count: model.openPulls.count)
        case .linear:
            NavItem(icon: k.icon, label: k.label, route: k.route, count: model.issues.filter(\.active).count)
        case .vercel:
            let building = model.vercelDeployments.filter { $0["state"].string == "building" }.count
            NavItem(icon: k.icon, label: k.label, route: k.route, count: building, hot: hot)
        case .incidents:
            NavItem(icon: k.icon, label: k.label, route: k.route, badge: model.liveIncidents.count, hot: hot)
        case .datadog:
            NavItem(icon: k.icon, label: k.label, route: k.route, badge: model.alertingMonitors.count, count: model.datadog["issues"].array.count, hot: hot)
        case .modal:
            NavItem(icon: k.icon, label: k.label, route: k.route, count: model.modal["containers"].array.count)
        case .aws:
            let running = model.aws["counts"].object.values.flatMap { $0.object.values }.reduce(0) { $0 + $1["running"].int }
            NavItem(icon: k.icon, label: k.label, route: k.route, badge: model.awsAlarms.count, count: running, hot: hot)
        case .granola:
            let today = Calendar.current.dateInterval(of: .day, for: Date())
            let count = model.granolaNotes.count { note in
                guard let today else { return false }
                let date = Fmt.iso(note["createdAt"].string)
                return date >= today.start.timeIntervalSince1970 && date < today.end.timeIntervalSince1970
            }
            NavItem(icon: k.icon, label: k.label, route: k.route, count: count)
        }
    }
}

struct ActionRow: View {
    let icon: String
    let label: String
    let keys: String
    var on = false
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10.z) {
                Image(systemName: icon).font(T.ui(13.5, .medium)).foregroundStyle(T.text2).frame(width: 18.z)
                Text(label).font(T.ui(13.5)).foregroundStyle(T.text2)
                Spacer()
                Text(keys).font(T.ui(11.5)).foregroundStyle(T.text3).opacity(hover.v ? 1 : 0)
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

/// A restart under way (Check for updates, Save & restart, `npm restart`)
/// waiting for chats mid-turn (server/restart.js): what it waits on, that
/// nothing is lost (jobs.resumeHeld), and when it goes anyway; Don't restart
/// lets the held turns start, Restart now stops the running ones, which pick
/// up after it.
struct RestartCard: View {
    @Environment(AppModel.self) var model
    let plan: JSON

    var body: some View {
        let ready = plan["ready"].bool
        VStack(alignment: .leading, spacing: 6.z) {
            HStack(spacing: 7.z) {
                Image(systemName: "arrow.triangle.2.circlepath").font(T.ui(11, .semibold)).foregroundStyle(T.orange)
                Text(ready ? "Restarting the server…" : "Server restart waiting").font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            }
            Text(ready ? "Chats pick up where they left off once it's back." : detail).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(5).fixedSize(horizontal: false, vertical: true)
            if !ready { buttons }
        }
        .padding(10.z)
        .frame(maxWidth: .infinity, alignment: .leading)
        .warningBox(radius: 8)
    }

    var buttons: some View {
        HStack(spacing: 6.z) {
            Spacer(minLength: 0)
            Button("Don't restart") { Task { await model.cancelRestart() } }.buttonStyle(LButton(small: true))
                .help("Call the restart off: waiting messages go now")
            Button("Restart now") { Task { await model.restartServer(now: true) } }.buttonStyle(LButton(.primary, small: true))
                .help("Restart now: chats mid-turn stop and pick up where they left off after it")
        }
    }

    var detail: String {
        let names = plan["waiting"].array.map { $0["title"].string + ($0["awaiting"].bool ? " (asking you)" : "") }
        return "Waiting for \(names.joined(separator: ", ")) to finish. New messages wait too; nothing is lost. Goes anyway at \(Fmt.clock(plan["deadline"].double / 1000))."
    }
}

/// At the Settings row's end: the workers running and a green dot, or a red
/// dot and Offline while the server doesn't answer.
struct ServerStatus: View {
    @Environment(AppModel.self) var model

    var body: some View {
        let n = model.liveCount, up = model.connected
        HStack(spacing: 6.z) {
            if !up { Text("Offline").font(T.ui(11.5)).foregroundStyle(T.text3) }
            else if n > 0 { Text(verbatim: "\(n)").font(T.ui(11.5)).foregroundStyle(T.text3).monospacedDigit() }
            Circle().fill(up ? T.green : T.red).frame(width: 7.z, height: 7.z)
        }
    }
}

/// The plan usage gauges, when an agent reports any; a click shows them all.
struct SidebarFooter: View {
    @Environment(AppModel.self) var model
    @StateObject private var usageOpen = Box(false)

    var body: some View {
        let providers = model.usageProviders.filter { $0.ok && $0.tightest != nil }
        if !providers.isEmpty {
            usageButton(providers)
                .padding(.horizontal, 12.z).padding(.top, 8.z).padding(.bottom, 12.z)
        } else {
            Color.clear.frame(height: 8.z)
        }
    }

    func usageButton(_ providers: [UsageProvider]) -> some View {
        Button { usageOpen.v.toggle() } label: {
            HStack(spacing: 0) {
                ForEach(providers) { p in
                    if let w = p.tightest { UsageGauge(provider: p, window: w).frame(maxWidth: .infinity, alignment: .leading) }
                }
            }
            .padding(.horizontal, 10.z).frame(height: 34.z)
            .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(usageOpen.v || model.route == .usage ? T.sideSelected : T.sideHover))
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .help("Plan usage")
        .popover(isPresented: $usageOpen.v, arrowEdge: .trailing) {
            UsageCard(providers: model.usageProviders) { usageOpen.v = false; model.route = .usage }
        }
    }
}

/// "Open Settings" at a given section, for setup screens elsewhere.
struct OpenSettingsButton: View {
    @Environment(AppModel.self) var model
    var pane = SettingsPane.general
    var label = "Open Settings"
    var body: some View {
        Button { model.openSettings(pane) } label: { Text(label) }.buttonStyle(LButton())
    }
}


/// One repo in the sidebar: its chats under a header that opens it, with its
/// panes and orchestrator as you left them (Layouts.swift), or its latest chat
/// or its page the first time; the chevron folds it, the book opens its
/// Memory. Drop a session (from Pinned, the sidebar or the Board) anywhere on
/// it to move it here, or another project to put that one in this one's place.
struct ProjectSection: View {
    @Environment(AppModel.self) var model
    let project: Project
    static let dragPrefix = "bridge-project:"
    /// The badge and its gap: a chat's icon sits under the project's name.
    static let indent: CGFloat = 28
    @AppStorage("sidebar.collapsed") private var collapsedRaw = ""
    @StateObject private var targeted = Box(false)
    @StateObject private var hover = Box(false)
    @StateObject private var showAll = Box(false)

    var collapsed: Bool { collapsedRaw.split(separator: ",").contains(Substring(project.id)) }

    var body: some View {
        let sessions = model.sidebarSessions(in: project.id)
        let on = model.route == .project(project.id) || model.route == .git(project.id)
        // The project the chat page is on: its chats are in the panes and its
        // orchestrator in the panel, so its name reads as the current one.
        let current = on || (model.onChatPage && model.panelProject == project.id)
        VStack(alignment: .leading, spacing: 1) {
            // The badge and name sit on the icon and label columns of every
            // other row; the chevron follows the name.
            HStack(spacing: 10.z) {
                ProjectBadge(project: project)
                HStack(spacing: 3.z) {
                    Text(project.name).font(T.ui(13.5, .medium)).foregroundStyle(current || model.projectFilter == project.id ? T.text : T.text2).lineLimit(1)
                    chevron
                }
                Spacer(minLength: 4.z)
                if !sessions.isEmpty {
                    Text(verbatim: "\(sessions.count)").font(T.ui(11.5)).foregroundStyle(T.text3)
                }
                // Memory, archived chats and the rest are in the right-click menu.
                IconButton(icon: "gearshape", help: "\(project.name) settings", size: B.small, on: model.projectSettings == project.id) {
                    model.projectSettings = project.id
                }
                IconButton(icon: "square.and.pencil", help: "New task in \(project.name)", size: B.small, on: model.route == .compose && model.composeProject == project.id) {
                    model.compose(in: project.id, direct: true)
                }
            }
            .padding(.leading, 10.z).padding(.trailing, 3.z)
            .frame(height: 32.z)
            .background(NavHighlight(on: on, hover: hover.v))
            .contentShape(Rectangle())
            .hoverBox(hover)
            .onTapGesture { model.selectProject(project.id) }
            .help(sessions.isEmpty ? "Open \(project.name) with its orchestrator" : "Open \(project.name) where you left it")
            // Drag a project header onto another to reorder the sidebar (Default stays first).
            .onDrag { NSItemProvider(object: (project.root ? "" : ProjectSection.dragPrefix + project.id) as NSString) }
            .contextMenu { ProjectMenu(project: project) }

            if !collapsed {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(showAll.v ? sessions : Array(sessions.prefix(8))) { s in
                        SessionNavItem(session: s, indent: Self.indent).transition(.opacity)
                    }
                    if sessions.count > 8 {
                        // On the chats' titles: past the indent, a chat's icon and its gap.
                        LinkButton(showAll.v ? "Show less" : "Show \(sessions.count - 8) more") { withAnimation(M.snappy) { showAll.v.toggle() } }.padding(.leading, (10 + Self.indent + 28).z).frame(height: 24.z)
                    }
                }
                .transition(.opacity)
            }
        }
        // The whole block takes the drop, not just its header: a project lands
        // wherever you let go over it, and a chat joins the project it's over.
        .background { if targeted.v { RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.accentSoft) } }
        .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(targeted.v ? T.accent.opacity(0.6) : .clear, lineWidth: 1))
        .dropDestination(for: String.self) { ids, _ in drop(ids.first) } isTargeted: { targeted.v = $0 }
    }

    /// What a drop here means: another project takes this one's place in the
    /// sidebar (on Default, the top), or a chat moves into this project.
    func drop(_ id: String?) -> Bool {
        guard let id else { return false }
        if id.hasPrefix(Self.dragPrefix) {
            let moved = String(id.dropFirst(Self.dragPrefix.count))
            guard moved != project.id, let to = model.projects.firstIndex(where: { $0.id == project.id }) else { return false }
            Task { await model.moveProject(moved, to: to) }
            return true
        }
        guard model.sessions.contains(where: { $0.id == id }) else { return false }
        Task { await model.setProject(id, project.id) }
        return true
    }

    /// Folds the project's chats; shown on hover, and while folded.
    var chevron: some View {
        Image(systemName: "chevron.right").font(T.ui(8, .bold)).foregroundStyle(T.text3)
            .rotationEffect(.degrees(collapsed ? 0 : 90))
            .frame(width: 16.z, height: 20.z)
            .contentShape(Rectangle())
            .onTapGesture { withAnimation(M.snappy) { toggle() } }
            .opacity(collapsed || hover.v ? 1 : 0)
            .help(collapsed ? "Show its chats" : "Hide its chats")
    }

    func toggle() {
        var set = Set(collapsedRaw.split(separator: ",").map(String.init))
        if set.contains(project.id) { set.remove(project.id) } else { set.insert(project.id) }
        collapsedRaw = set.sorted().joined(separator: ",")
    }
}

/// A project's right-click menu: everything its header doesn't show.
struct ProjectMenu: View {
    @Environment(AppModel.self) var model
    let project: Project
    var body: some View {
        Section {
            Button { model.compose(in: project.id, direct: true) } label: { Label("New Task in \(project.name)…", systemImage: "square.and.pencil") }
            Button { model.openImport(into: project.id) } label: { Label("Import Chat…", systemImage: "square.and.arrow.down.on.square") }
            Button { model.showOrchestrator(project.id) } label: { Label("Ask the Orchestrator", systemImage: "point.3.connected.trianglepath.dotted") }
        }
        Section {
            Button { model.projectSettings = project.id } label: { Label("Project Settings…", systemImage: "gearshape") }
        }
        Section {
            Button { model.openMemory(project.id) } label: { Label("Memory", systemImage: "book.closed") }
            let archived = model.archivedSessions.filter { $0.project == project.id }.count
            Button {
                model.projectFilter = project.id
                model.showArchived = true
                model.route = .sessions
            } label: { Label(archived == 0 ? "Archived Sessions" : "Archived Sessions (\(archived))", systemImage: "archivebox") }
            .disabled(archived == 0)
            let only = model.projectFilter == project.id
            Button {
                model.projectFilter = only ? nil : project.id
                if model.route != .board && model.route != .sessions { model.navigate(.sessions) }
            } label: { Label(only ? "Show All Projects" : "Show Only \(project.name)", systemImage: only ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle") }
        }
        if !project.root {
            Section {
                let i = model.projects.firstIndex(where: { $0.id == project.id }) ?? 0
                let first = model.projects.first?.root == true ? 1 : 0
                let last = model.projects.count - 1
                Button { Task { await model.moveProject(project.id, to: i - 1) } } label: { Label("Move Up", systemImage: "arrow.up") }
                    .disabled(i <= first)
                Button { Task { await model.moveProject(project.id, to: i + 1) } } label: { Label("Move Down", systemImage: "arrow.down") }
                    .disabled(i >= last)
                Button { Task { await model.moveProject(project.id, to: first) } } label: { Label("Move to Top", systemImage: "arrow.up.to.line") }
                    .disabled(i <= first)
                Button { Task { await model.moveProject(project.id, to: last) } } label: { Label("Move to Bottom", systemImage: "arrow.down.to.line") }
                    .disabled(i >= last)
            }
        }
        Section {
            Button { model.renameProject(project) } label: { Label("Rename…", systemImage: "pencil") }
            if project.root { Button { model.chooseRootFolder() } label: { Label("Change Folder…", systemImage: "folder.badge.gearshape") } }
            Button { showFolder(project.path) } label: { Label("Reveal in Finder", systemImage: "folder") }
            Button { copyToPasteboard(project.path) } label: { Label("Copy Path", systemImage: "doc.on.doc") }
        }
        if !project.root {
            Section {
                Button(role: .destructive) { model.confirmRemoveProject(project) } label: { Label("Remove from Bridge…", systemImage: "trash") }
            }
        }
    }
}

/// A project's square: its initial on a color, or a house for Default.
struct ProjectBadge: View {
    let project: Project
    var size: CGFloat = 18
    var body: some View {
        RoundedRectangle(cornerRadius: size.z * 0.28, style: .continuous).fill(project.root ? T.text3.opacity(0.75) : Avatar.color(for: project.name))
            .overlay {
                if project.root { Image(systemName: "house.fill").font(T.ui(size * 0.5, .semibold)).foregroundStyle(.white) }
                else { Text(project.name.prefix(1).uppercased()).font(T.ui(size * 0.58, .bold)).foregroundStyle(.white) }
            }
            .frame(width: size.z, height: size.z)
    }
}

/// The project scope of the Board and Sessions, in their header.
struct ProjectFilterMenu: View {
    @Environment(AppModel.self) var model
    var body: some View {
        if model.projects.count > 1 {
            Menu {
                Button { model.projectFilter = nil } label: { Label("All Projects", systemImage: model.projectFilter == nil ? "checkmark" : "square.stack.3d.up") }
                Divider()
                ForEach(model.projects) { p in
                    Button { model.projectFilter = p.id } label: { Label(p.name, systemImage: model.projectFilter == p.id ? "checkmark" : "folder") }
                }
            } label: {
                HeaderPill(icon: "folder", text: model.projectFilter.flatMap { model.project($0)?.name } ?? "All projects", active: model.projectFilter != nil, chevron: true)
            }
            .chipMenu()
        }
    }
}

struct ProjectChip: View {
    @Environment(AppModel.self) var model
    let session: Session
    var body: some View {
        if model.projects.count > 1, model.projectFilter == nil, let p = model.project(session.project) {
            Text(p.name).font(T.ui(10.5, .medium)).foregroundStyle(T.text3)
        }
    }
}

// MARK: - Slack

struct SlackView: View {
    @Environment(AppModel.self) var model
    @StateObject private var reply = Box("")
    @StateObject private var sending = Box(false)

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Slack", subtitle: model.slack["configured"].bool ? "\(model.slack["team"].string) · mentions of @\(model.slack["user"].string)" : "", icon: SourceKind.slack.icon)
            if !model.slack["configured"].bool {
                SourceSetup(kind: .slack, how: "Bridge reads Slack as you, with a user token: nothing to invite or add to a channel. Create its small Slack app from Settings, install it to yourself and paste its User OAuth Token.")
            } else {
                ErrorBar(id: "slack")
                HStack(spacing: 0) {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            if model.mentions.isEmpty { EmptyState(icon: "at", title: "No mentions") }
                            ForEach(model.mentions) { m in MentionRow(mention: m, selected: model.slackSelected == m.permalink) }
                        }
                    }
                    .frame(width: 420.z)
                    Rectangle().fill(T.line).frame(width: 1)
                    thread
                }
            }
        }
        .onAppear { Task { await model.loadSlack() } }
    }

    @ViewBuilder var thread: some View {
        if model.slackSelected.isEmpty {
            EmptyState(icon: "bubble.left.and.bubble.right", title: "Pick a thread")
        } else if model.slackThread.isNull && !model.slackThreadError.isEmpty {
            LoadError(title: "Couldn't load the thread", message: model.slackThreadError) { model.openThread(model.slackSelected) }
                .frame(maxWidth: 460.z).padding(24.z).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if model.slackThread.isNull {
            ProgressView().controlSize(.small.z).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            VStack(spacing: 0) {
                HStack(spacing: 8.z) {
                    Text(model.slackThread["channel"].string).font(T.ui(13, .medium))
                    Text(verbatim: "\(model.slackThread["messages"].array.count) messages").font(T.ui(12)).foregroundStyle(T.text3)
                    Spacer()
                    Button { openURL(model.slackSelected) } label: { Label("Open in Slack", systemImage: "arrow.up.right") }.buttonStyle(LButton())
                    if let s = model.session(forPermalink: model.slackSelected) {
                        Button { model.open(s.id) } label: { Label("Open session", systemImage: "bubble.left.and.text.bubble.right") }.buttonStyle(LButton())
                    } else if model.starting.contains(model.slackSelected) {
                        Button {} label: { Label("Starting…", systemImage: "play") }.buttonStyle(LButton(.primary)).disabled(true)
                    } else {
                        Menu {
                            ForEach(model.projects) { p in Button(p.name) { Task { await model.startLink(model.slackSelected, project: p.id) } } }
                        } label: { Label("Start session", systemImage: "play") } primaryAction: {
                            Task { await model.startLink(model.slackSelected, project: model.projectFilter) }
                        }
                        .menuStyle(.button).buttonStyle(LButton(.primary)).fixedSize()
                    }
                }
                .padding(.horizontal, 16.z).frame(height: 48.z)
                Hairline()
                ScrollView {
                    VStack(alignment: .leading, spacing: 16.z) {
                        ForEach(Array(model.slackThread["messages"].array.enumerated()), id: \.offset) { _, m in
                            HStack(alignment: .top, spacing: 10.z) {
                                Avatar(name: m["who"].string, url: m["avatar"].string, size: 28)
                                VStack(alignment: .leading, spacing: 3.z) {
                                    HStack(spacing: 7.z) {
                                        Text(m["who"].string).font(T.ui(13, .semibold))
                                        Text(Fmt.clock(m["ts"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
                                    }
                                    MarkdownText(text: m["text"].string, size: 13, color: NT.text)
                                    ForEach(m["files"].array, id: \.self) { f in Chip(text: f.string, icon: "paperclip") }
                                }
                            }
                        }
                    }
                    .padding(20.z)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .defaultScrollAnchor(.bottom)
                HStack(spacing: 8.z) {
                    LField(placeholder: "Reply in the thread as @\(model.slack["user"].string)…", text: $reply.v) { send() }
                    Button("Reply") { send() }.buttonStyle(LButton(.primary)).disabled(reply.v.trimmingCharacters(in: .whitespaces).isEmpty || sending.v)
                }
                .padding(12.z)
                .overlay(alignment: .top) { Hairline() }
            }
        }
    }

    func send() {
        let t = reply.v
        guard !t.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        sending.v = true
        Task {
            if await model.replyInThread(t) { reply.v = "" }
            sending.v = false
        }
    }
}

struct MentionRow: View {
    @Environment(AppModel.self) var model
    let mention: Mention
    let selected: Bool

    var body: some View {
        HoverRow(selected: selected, height: 64) {
            HStack(alignment: .top, spacing: 10.z) {
                Avatar(name: mention.who, url: mention.avatar, size: 24).padding(.top, 2.z)
                VStack(alignment: .leading, spacing: 3.z) {
                    HStack(spacing: 6.z) {
                        Text(mention.who).font(T.ui(12.5, .semibold)).foregroundStyle(T.text)
                        Text(mention.channel).font(T.ui(11.5)).foregroundStyle(T.text3)
                        Spacer()
                        if let s = model.session(forPermalink: mention.permalink) { SessionIcon(session: s, size: 12) }
                        Text(Fmt.ago(mention.ts)).font(T.ui(11)).foregroundStyle(T.text3)
                    }
                    Text(mention.text).font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(2)
                }
            }
            .padding(.vertical, 8.z)
        }
        .onTapGesture { model.openThread(mention.permalink) }
        .contextMenu {
            Button { model.openThread(mention.permalink) } label: { Label("Read Thread", systemImage: "text.bubble") }
            if let s = model.session(forPermalink: mention.permalink) {
                Button { model.open(s.id) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") }
            }
            Button { openURL(mention.permalink) } label: { Label("Open in Slack", systemImage: "number") }
            Divider()
            Button { copyToPasteboard(mention.permalink) } label: { Label("Copy Link", systemImage: "link") }
        }
    }
}

