import AppKit
import SwiftUI

// MARK: - The chat page

/// The chat page: in the middle a chat's panes, a project's empty page or its
/// Source Control; on the right, always, that project's orchestrator. Drag the
/// panel's edge to resize it (a share of the page, kept) or fold it to a strip.
/// Opening chats, stepping them (⌥⌘↑/↓) and splitting never replace it.
struct ChatPage: View {
    @Environment(AppModel.self) var model

    static var minWidth: CGFloat { 320.z }
    /// What the middle keeps, at least; narrower, the panel is a strip.
    static var mainMin: CGFloat { 420.z }

    var body: some View {
        GeometryReader { g in
            let room = g.size.width - Self.mainMin >= Self.minWidth
            let w = min(max(g.size.width * model.panelShare, Self.minWidth), g.size.width - Self.mainMin)
            HStack(spacing: 0) {
                main.frame(maxWidth: .infinity)
                    .environment(\.panelShown, !model.panelCollapsed && room)
                if model.panelCollapsed || !room {
                    Rectangle().fill(T.line).frame(width: 1)
                    PanelStrip().frame(width: PaneArea.stripWidth)
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                } else {
                    PanelDivider(total: g.size.width)
                    OrchestratorPanel().frame(width: w).tourAnchor("chat.panel")
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .animation(M.snappy, value: model.panelCollapsed)
        }
        // Quote in Reply from a text view's menu: the chat it's in (a pane, the panel), else the open one.
        .onReceive(NotificationCenter.default.publisher(for: .richQuote)) { n in
            if let t = n.object as? String { model.quoteIntoComposer(t, into: n.userInfo?["run"] as? String) }
        }
    }

    /// A chat, a project page and Source Control swap at once; moving
    /// between chats is the panes' business.
    var main: some View {
        Group {
            switch model.route {
            case .session(let id): ChatView(id: id)
            case .git(let p): GitPage(projectId: p)
            case .project(let p): ProjectPage(projectId: p)
            default: Color.clear
            }
        }
        .id(mainKey)
    }

    var mainKey: String {
        switch model.route {
        case .project(let p): return "project-\(p)"
        case .git(let p): return "git-\(p)"
        default: return "chat"
        }
    }
}

/// The project's orchestrator: its header (project, Git, Relay), then its chat
/// and composer, with Explain and Summary on the composer's top edge. Like every
/// orchestrator chat it has no tabs or Details.
struct OrchestratorPanel: View {
    @Environment(AppModel.self) var model

    var body: some View {
        let pid = model.panelProject
        VStack(spacing: 0) {
            PanelHeader(projectId: pid)
            if let s = model.panelSession {
                // Its own composer per project: switching starts fresh.
                PaneContent(run: s.id, tab: "chat").id(s.id)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView().controlSize(.small.z).frame(maxWidth: .infinity, maxHeight: .infinity)
                    .task(id: "\(pid)|\(model.connected)") { if model.connected { await model.ensureOrchestrator(pid) } }
            }
        }
        .background(T.panel)
        .clipped()
    }
}

struct PanelHeader: View {
    @Environment(AppModel.self) var model
    let projectId: String

    var body: some View {
        let s = model.panelSession
        let live = s.map { model.inTurn($0.id) && !model.isAwaiting($0) } ?? false
        HStack(spacing: 8.z) {
            ZStack {
                if live { LiveIcon(size: 11) } else { Image(systemName: "point.3.connected.trianglepath.dotted").font(T.ui(12)).foregroundStyle(T.purple) }
            }
            .frame(width: 14.z)
            .help(live ? "The orchestrator is working" : "Orchestrator")
            // Narrow, the Git button and the relay switch drop their labels.
            ViewThatFits(in: .horizontal) {
                controls(compact: false)
                controls(compact: true)
            }
            Spacer(minLength: 0)
            if let s { MoreMenu(size: B.small) { SessionMenu(session: s) } }
            IconButton(icon: "arrow.right.to.line", help: "Collapse (\(KeyMap.shared.label("panel")))", size: B.small) { model.togglePanel() }
        }
        .padding(.leading, 14.z).padding(.trailing, 8.z)
        .frame(height: T.headerHeight)
        .overlay(alignment: .bottom) { Rectangle().fill(T.line).frame(height: 1) }
        .animation(M.snappy, value: live)
    }

    func controls(compact: Bool) -> some View {
        HStack(spacing: 8.z) {
            OrchestratorProjectPicker(projectId: projectId)
            GitButton(projectId: projectId, compact: compact)
            RelaySwitch(projectId: projectId, compact: compact).tourAnchor("chat.relay")
        }
    }
}

/// The project the panel's orchestrator runs for; another pick opens that
/// project (its latest chat or its page) with its orchestrator.
struct OrchestratorProjectPicker: View {
    @Environment(AppModel.self) var model
    let projectId: String
    @StateObject private var open = Box(false)

    var body: some View {
        if model.projects.count > 1, let p = model.project(projectId) {
            Button { open.v.toggle() } label: {
                PickerChip(text: p.name, open: open.v) { ProjectBadge(project: p, size: 14) }
            }
            .buttonStyle(Pressable())
            .help("Pick a project")
            .popover(isPresented: $open.v, arrowEdge: .bottom) {
                ProjectPanel(current: p.id) { id in open.v = false; model.selectProject(id) } add: { open.v = false; model.addProject() }
                    .environment(model)
            }
        } else {
            Text("Orchestrator").font(T.ui(13.5, .semibold)).foregroundStyle(T.text).fixedSize()
        }
    }
}

/// The project's Source Control in the middle of the chat page, and back.
struct GitButton: View {
    @Environment(AppModel.self) var model
    let projectId: String
    var compact = false

    var body: some View {
        let on = model.route == .git(projectId)
        Button { model.toggleGit(projectId) } label: {
            if compact { Image(systemName: "arrow.triangle.branch") } else { Label("Git", systemImage: "arrow.triangle.branch") }
        }
        .buttonStyle(LButton(on ? .secondary : .ghost, small: true, square: compact))
        .fixedSize()
        .help(on ? "Back to the chat" : "Source control")
    }
}

/// Relay on or off for the panel's project (`AppModel.setRelay`).
struct RelaySwitch: View {
    @Environment(AppModel.self) var model
    let projectId: String
    var compact = false

    static let help = "On: the orchestrator handles its workers' routine approvals, logged in Inbox › Activity"

    var body: some View {
        let on = model.project(projectId)?.relay ?? false
        HStack(spacing: 6.z) {
            if !compact { Text("Relay").font(T.ui(12, .medium)).foregroundStyle(on ? T.text : T.text2) }
            SToggle(on: Binding(get: { on }, set: { v in Task { await model.setRelay(projectId, v) } }))
        }
        .fixedSize()
        .help(Self.help)
    }
}

/// The folded panel: a strip with the orchestrator's mark; click to unfold.
struct PanelStrip: View {
    @Environment(AppModel.self) var model
    @StateObject private var hover = Box(false)

    var body: some View {
        let s = model.panelSession
        VStack(spacing: 10.z) {
            IconButton(icon: "arrow.left.to.line", help: "Expand the orchestrator (\(KeyMap.shared.label("panel")))", size: B.small) { model.togglePanel() }
                .padding(.top, 10.z)
            ZStack {
                if let s, model.inTurn(s.id) && !model.isAwaiting(s) { LiveIcon(size: 11) }
                else { Image(systemName: "point.3.connected.trianglepath.dotted").font(T.ui(12)).foregroundStyle(T.purple) }
            }
            .overlay(alignment: .topTrailing) {
                if let s, s.unread && !model.isLive(s) { Circle().fill(T.accent).frame(width: 6.z, height: 6.z).offset(x: 4.z, y: -3.z) }
            }
            GeometryReader { g in
                Text(s.map(model.orchestratorTitle) ?? "Orchestrator")
                    .font(T.ui(12.5, .medium)).foregroundStyle(hover.v ? T.text : T.text2)
                    .lineLimit(1)
                    .frame(width: g.size.height, height: 20.z, alignment: .leading)
                    .rotationEffect(.degrees(90))
                    .frame(width: g.size.width, height: g.size.height)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(hover.v ? T.hover.opacity(0.5) : T.bg.opacity(0.35))
        .contentShape(Rectangle())
        .onTapGesture { model.togglePanel() }
        .hoverBox(hover)
        .help("Expand the orchestrator (\(KeyMap.shared.label("panel")))")
    }
}

/// The panel's leading hairline: drag to resize, double-click for the default.
struct PanelDivider: View {
    @Environment(AppModel.self) var model
    let total: CGFloat
    @StateObject private var hover = Box(false)
    @StateObject private var start = Box<CGFloat?>(nil)

    var body: some View {
        Rectangle().fill(hover.v || start.v != nil ? T.accent.opacity(0.7) : T.line)
            .frame(width: 1)
            .overlay {
                Color.clear.frame(width: 9.z).contentShape(Rectangle())
                    .onHover { inside in
                        hover.v = inside
                        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
                    }
                    .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                        .onChanged { v in
                            if start.v == nil { start.v = model.panelShare }
                            let r = AppModel.panelShareRange
                            model.panelShare = min(max((start.v ?? 0.35) - v.translation.width / max(total, 1), r.lowerBound), r.upperBound)
                        }
                        .onEnded { _ in start.v = nil })
                    .onTapGesture(count: 2) { withAnimation(M.snappy) { model.panelShare = 0.35 } }
            }
            .help("Drag to resize; double-click to reset")
            .zIndex(1)
    }
}

// MARK: - A project's pages

/// A project with no chat open: the way in is its orchestrator, beside it.
struct ProjectPage: View {
    @Environment(AppModel.self) var model
    let projectId: String

    var body: some View {
        let p = model.project(projectId)
        VStack(spacing: 0) {
            PageHeader(title: p?.name ?? "Project", subtitle: p?.shortPath ?? "", icon: p?.root == true ? "house" : "folder") {
                Button { model.compose(in: projectId) } label: { Label("New task", systemImage: "square.and.pencil") }.buttonStyle(LButton())
                    .help("New task (\(KeyMap.shared.label("new-task")))")
            }
            // Its chats can all be hidden (merged, with Hide chats once their PR merges on): then it has some, just none open.
            let none = model.sessions(in: projectId).isEmpty
            EmptyState(icon: "bubble.left.and.text.bubble.right", title: none ? "No chats yet" : "No chat open", detail: none ? "" : "Open one from the sidebar or Sessions, or ask the orchestrator for a new one") {
                Button { model.showOrchestrator(projectId) } label: { Label("Ask the orchestrator", systemImage: "point.3.connected.trianglepath.dotted") }
                    .buttonStyle(LButton())
                    .help("Ask the orchestrator (\(KeyMap.shared.label("orchestrator")))")
            }
        }
    }
}

/// A project's Source Control, from the panel's Git button: its checkout,
/// read through its orchestrator's run (which works there).
struct GitPage: View {
    @Environment(AppModel.self) var model
    let projectId: String

    var body: some View {
        let p = model.project(projectId)
        let run = model.orchestratorId(projectId)
        VStack(spacing: 0) {
            PageHeader(title: "Source control", subtitle: p.map { "\($0.name) · \($0.shortPath)" } ?? "", icon: "arrow.triangle.branch") {
                IconButton(icon: "xmark", help: "Back to the chat") { model.toggleGit(projectId) }
            }
            if model.sessions.contains(where: { $0.id == run }) {
                SourceControlView(runId: run)
            } else {
                ProgressView().controlSize(.small.z).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

// MARK: - Explain and Summary over the composer

/// Explain and Summary over a chat's composer, at its right edge. A chat asks
/// itself, as your message (queued behind a running turn): Explain has it
/// explain itself in plain words, Summary say where its work stands. The
/// orchestrator's Explain is about the chat open beside it (`/api/explain`),
/// and its Summary is the server's catch-up (`/api/brief`) of the last 8
/// hours, or of the window its chevron picks.
private struct PanelShownKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    /// The orchestrator panel is open beside the chat page's middle.
    var panelShown: Bool {
        get { self[PanelShownKey.self] }
        set { self[PanelShownKey.self] = newValue }
    }
}

struct ChatAsks: View {
    @Environment(AppModel.self) var model
    @Environment(\.paneNarrow) var narrow
    @Environment(\.panelShown) var panelShown
    let runId: String

    static let windows = [("3h", "Summary of the Last 3 Hours"), ("8h", "Summary of the Last 8 Hours"), ("24h", "Summary of the Last 24 Hours"), ("3d", "Summary of the Last 3 Days")]
    static let summaryIcon = "text.alignleft"
    static let parts = "what it is, whether a PR is open, the fix and what changes for users, in plain words. Runs your /explain skill when there is one"
    static func explainHelp(_ title: String) -> String {
        let t = title.count > 40 ? String(title.prefix(39)) + "…" : title
        return "Explain “\(t)”: \(parts) (\(KeyMap.shared.label("explain")))"
    }
    static var summaryHelp: String {
        "Summary: where things stand right now and a catch-up on the last 8 hours. Bridge gathers what's waiting on you, to-dos, what each worker is doing and what moved, and the orchestrator sums them up in a few lines (\(KeyMap.shared.label("brief")))"
    }

    var orchestrator: Bool { model.isOrchestratorRun(runId) }

    /// One pair on screen: with the panel open beside a chat, its Explain
    /// (about the focused chat) and Summary stand for the chat's own, which
    /// show only while the panel is folded (⇧⌘U and ⇧⌘B still ask the chat
    /// whose composer has the keys).
    @ViewBuilder var body: some View {
        if orchestrator || !panelShown {
            HStack(spacing: 6.z) {
                Spacer(minLength: 0)
                HStack(spacing: 6.z) {
                    if orchestrator {
                        aboutChat
                        catchUp
                    } else {
                        ownExplain
                        ownSummary
                    }
                }
                .tourAnchor("chat.asks")
            }
            // In line with the composer's frame (inset 32, 12 in a narrow pane; 8 above it).
            .padding(.horizontal, narrow ? 12.z : 32.z).padding(.top, 6.z).padding(.bottom, -2.z)
            .frame(maxWidth: 920.z)
            .frame(maxWidth: .infinity)
        }
    }

    /// A narrow pane shows the icon alone; the tooltip says the rest.
    @ViewBuilder func label(_ title: String, _ icon: String) -> some View {
        if narrow { Image(systemName: icon) } else { Label(title, systemImage: icon) }
    }

    /// The chat explains itself.
    var ownExplain: some View {
        Button { Task { await model.ask(runId, explain: true) } } label: { label("Explain", "text.magnifyingglass") }
            .buttonStyle(LButton(small: true, square: narrow))
            .tooltip("Explain this chat: \(Self.parts) (\(KeyMap.shared.label("explain")))")
    }

    /// Where the chat's work stands; nothing to say before its first turn.
    var ownSummary: some View {
        let worked = model.sessions.first { $0.id == runId }?.worked ?? false
        return Button { Task { await model.ask(runId, explain: false) } } label: { label("Summary", Self.summaryIcon) }
            .buttonStyle(LButton(small: true, square: narrow))
            .disabled(!worked)
            .tooltip(worked ? "Summary: where this chat's work stands: what's done, what's in flight, what's waiting on you and its links (\(KeyMap.shared.label("brief")))" : "Nothing to sum up before its first turn")
    }

    /// The orchestrator explains the chat open beside the panel; off on a project's page.
    var aboutChat: some View {
        let chat = model.explainTarget
        return Button { if let chat { Task { await model.explain(orchestrator: runId, chat: chat) } } } label: { label("Explain", "text.magnifyingglass") }
            .buttonStyle(LButton(small: true, square: narrow))
            .disabled(chat == nil)
            .tooltip(chat.map { Self.explainHelp(model.sessionTitle($0)) } ?? "Open a chat to explain it")
    }

    /// The project's catch-up and its window, one split button: the chevron
    /// only ever changes how far back the summary goes.
    var catchUp: some View {
        let shape = RoundedRectangle(cornerRadius: B.radius(B.small).z, style: .continuous)
        return HStack(spacing: 0) {
            Button { Task { await model.brief(runId) } } label: { label("Summary", Self.summaryIcon) }
                .buttonStyle(LButton(.ghost, small: true, square: narrow))
                .tooltip(Self.summaryHelp)
            Rectangle().fill(T.line).frame(width: 1, height: 14.z)
            MoreMenu(help: "", size: B.small, icon: "chevron.down") {
                ForEach(Self.windows, id: \.0) { w in
                    Button(w.1) { Task { await model.brief(runId, since: w.0) } }
                }
            }
            .tooltip("How far back the summary goes: 3 hours, 8 hours, 24 hours or 3 days")
        }
        .background(shape.fill(T.raised))
        .clipShape(shape)
        .overlay(shape.stroke(T.line, lineWidth: 1))
        .fixedSize()
    }
}
