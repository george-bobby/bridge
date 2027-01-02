import Foundation
import Observation
import SwiftUI
import UserNotifications

// MARK: - App state

/// One chat's loaded run, observed on its own: a token streaming into one
/// chat, or a chat loaded on hover, redraws only the views showing that chat.
/// It holds the end of the chat (server/pages.js), older messages added as the
/// transcript reads up or jumps there and dropped again when it leaves, so
/// neither its download nor its memory grows with the chat.
@MainActor
@Observable
final class RunBox {
    /// The run's own fields; its `messages` are the chat's from `from` to the end.
    private(set) var run: JSON = .null
    /// The chat-wide index of `run["messages"][0]`.
    private(set) var from = 0
    /// What the whole chat holds beyond the loaded messages.
    private(set) var index = RunIndex()
    /// The run file's stamp it was read at: the next fetch's `have`.
    @ObservationIgnored var stamp = ""
    /// The bytes it came as, for the cache's budget.
    @ObservationIgnored var bytes = 0
    /// Why the last read failed, shown in place of a transcript never read.
    var failed = ""
    /// Bumped with every change: what the derived values below were read at.
    @ObservationIgnored private var version = 0
    @ObservationIgnored private var tasksAt: (Int, [AgentTask])?
    @ObservationIgnored private var promptsAt: (Int, [PromptRef])?

    var messages: [JSON] { run["messages"].array }
    /// Messages in the whole chat.
    var total: Int { from + messages.count }

    func set(_ run: JSON, from: Int? = nil, index: RunIndex? = nil) {
        self.run = run
        if let from { self.from = from }
        if let index { self.index = index }
        version &+= 1
    }

    /// Every subagent and background command, oldest first (Tasks.swift).
    var tasks: [AgentTask] {
        let (r, lo, ix) = (run, from, index)
        if let (v, t) = tasksAt, v == version { return t }
        let t = (ix.tasks.filter { $0.0 < lo }.map(\.1) + r["messages"].array.flatMap { $0["tasks"].array }).map(AgentTask.init)
        tasksAt = (version, t)
        return t
    }

    /// Every prompt in the chat, for the stepper and the Prompts list.
    var prompts: [PromptRef] {
        let (r, lo, ix) = (run, from, index)
        if let (v, p) = promptsAt, v == version { return p }
        let loaded = r["messages"].array.enumerated().compactMap { k, m in
            MessageNav.isPrompt(m) ? PromptRef(index: lo + k, id: m["id"].string, ts: m["ts"].double, text: String(m["text"].string.prefix(RunIndex.promptText))) : nil
        }
        let p = ix.prompts.filter { $0.index < lo } + loaded
        promptsAt = (version, p)
        return p
    }
}

/// A prompt anywhere in a chat: where it is, and enough of it to list.
struct PromptRef: Equatable {
    let index: Int
    let id: String
    let ts: Double
    let text: String
}

/// The whole chat as `GET /api/runs/:id?rows=` indexes it: its prompts and
/// its tasks, each with the index of its message.
struct RunIndex {
    static let promptText = 200
    var prompts: [PromptRef] = []
    var tasks: [(Int, JSON)] = []

    init() {}
    init(_ r: JSON) {
        prompts = r["prompts"].array.map { PromptRef(index: $0["i"].int, id: $0["id"].string, ts: $0["ts"].double, text: $0["text"].string) }
        tasks = r["tasks"].array.map { ($0["i"].int, $0["task"]) }
    }
}

@MainActor
@Observable
final class AppModel {
    var route: Route = .home {
        didSet {
            guard route != oldValue else { return }
            // What streamed while you watched is read: leaving must not light its dot.
            if case .session(let left) = oldValue { Task { _ = try? await API.post("/api/runs/\(API.q(left))/seen") } }
            // The New task page isn't history: Back from its session skips it.
            if !travelling && oldValue != .compose {
                backStack.append(oldValue)
                if backStack.count > 60 { backStack.removeFirst() }
                forwardStack.removeAll()
            }
            if route == .memory && !travelling { memoryTab = "requests" }
            if route == .board || route == .sessions {
                sessionsRoute = route
                UserDefaults.standard.set(route == .board ? "board" : "list", forKey: "sessions.layout")
            }
            followRoute()
        }
    }
    var backStack: [Route] = []
    var forwardStack: [Route] = []
    @ObservationIgnored private var travelling = false
    var sessionsRoute: Route = UserDefaults.standard.string(forKey: "sessions.layout") == "list" ? .sessions : .board
    var connected = false
    var everConnected = false

    var config: JSON = .null
    var running: Set<String> = [] {
        // Keep the Mac awake holds the display on only while a turn runs.
        didSet { Awake.working(!running.isEmpty) }
    }
    /// Running replies, including offscreen chats. A process can wait between
    /// turns, and a cached transcript can still show the previous reply.
    var turns: [String: JSON] = [:]
    func inTurn(_ id: String) -> Bool { turns[id] != nil }
    var awaiting: Set<String> = []
    /// What the server watches for chats (harness.watching: PR wakes, retries); Watches.swift.
    var watchFeed: JSON = .null
    var defaultWorkdir = ""
    var bridgeRoot = ""
    /// The server is the demo (`npm run demo`): snapshot pages that act (an update, a restart) act only on it.
    var demoServer = false
    /// Each agent's own permission modes (server/modes.js), keyed by agent; Access.swift.
    var modes: [String: [AccessMode]] = [:]
    var projects: [Project] = [] {
        didSet { if !projects.isEmpty, project(panelProject) == nil { panelProject = AppModel.rootId } }
    }
    /// The project the Board and Sessions show; nil is every project.
    var projectFilter: String? = nil
    /// The Sessions list shows archived chats instead of the live ones.
    var showArchived = false
    var composeProject: String? = nil

    var usage: JSON = .null
    /// Settings › Health's read (`GET /api/health`): read only while that pane is open.
    var health: JSON = .null
    /// The open Settings section (`SettingsPane`).
    var settingsPane = "general"
    /// A search for the Settings page to apply when it shows (⌘K's Settings results); it clears it.
    var settingsQuery = ""
    /// The page Settings › Docs shows (a guide page id; "" is the first).
    var docsPage = ""
    /// A skill for Settings › Skills to open in its editor (its folder; "" is the first); it clears this.
    var editSkill: String? = nil
    /// The server's `restart`: a pending restart (`plan`: what it waits on) and
    /// what one would apply (`stale`: server/, .env changed since it started).
    var restart: JSON = .null
    /// A restart under way, waiting on chats mid-turn: the sidebar's card above Settings.
    var restartPlan: JSON? { connected && !restart["plan"].isNull ? restart["plan"] : nil }
    var notifyAsks = UserDefaults.standard.object(forKey: "notify.asks") as? Bool ?? true {
        didSet { UserDefaults.standard.set(notifyAsks, forKey: "notify.asks") }
    }
    var notifyOutcomes = UserDefaults.standard.object(forKey: "notify.outcomes") as? Bool ?? true {
        didSet { UserDefaults.standard.set(notifyOutcomes, forKey: "notify.outcomes") }
    }
    var notifyMemory = UserDefaults.standard.object(forKey: "notify.memory") as? Bool ?? true {
        didSet { UserDefaults.standard.set(notifyMemory, forKey: "notify.memory") }
    }
    var showBadge = UserDefaults.standard.object(forKey: "notify.badge") as? Bool ?? true {
        didSet { UserDefaults.standard.set(showBadge, forKey: "notify.badge"); updateBadge() }
    }
    var agentCatalog: JSON = .null
    /// Why the last /api/agents load failed; empty once one succeeds.
    var agentCatalogError = ""
    var commands: [JSON] = []
    /// The chat page's side-by-side panes (Panes.swift). One pane is the plain
    /// chat; the focused one is the route's session and `chatTab`. They hold
    /// `panelProject`'s chats and no other project's (Layouts.swift).
    var panes: [Pane] = [Pane(run: "")] {
        didSet { claimLeftTabs(oldValue); syncLayout() }
    }
    /// The pane that last showed each of a chat's tabs (`run\ttab` to pane id):
    /// side by side, a tab stays in that pane's strip and no other (`tabOwner`).
    @ObservationIgnored var tabHomes: [String: String] = [:]
    var focusedPane = 0 {
        didSet { syncLayout() }
    }
    /// The project the chat page is on: its chats in the panes, its
    /// orchestrator in the panel on the right (`ChatPage` in Panes.swift).
    /// Switching keeps the page you leave and puts back the one you open
    /// (Layouts.swift); the panel's share of the page's width and whether it's
    /// folded to a strip are the window's, not a project's.
    var panelProject = AppModel.lastProject {
        didSet { layoutStore?.set(panelProject, forKey: AppModel.projectKey) }
    }
    /// Each project's chat page, kept as you leave it (Layouts.swift). No view
    /// reads it: the live page is `panes`.
    @ObservationIgnored var layouts: [String: SavedLayout] = AppModel.loadLayouts(AppModel.keepsLayouts ? .standard : nil)
    /// A project switch is putting its panes back: what it changes on the way
    /// isn't kept, and nothing follows the route until it's done.
    @ObservationIgnored var switching = false
    /// Whether `panes` is `panelProject`'s layout: false until one is put up,
    /// so the first chat page of a launch gets the kept one, not an empty row.
    @ObservationIgnored var layoutLive = false
    @ObservationIgnored var layoutSave: Task<Void, Never>? = nil
    @ObservationIgnored var layoutsAdopted = false
    var panelShare: CGFloat = {
        let v = UserDefaults.standard.double(forKey: "panel.share")
        return v > 0 ? min(max(CGFloat(v), panelShareRange.lowerBound), panelShareRange.upperBound) : 0.35
    }() {
        didSet { UserDefaults.standard.set(Double(panelShare), forKey: "panel.share") }
    }
    var panelCollapsed = UserDefaults.standard.bool(forKey: "panel.collapsed") {
        didSet { UserDefaults.standard.set(panelCollapsed, forKey: "panel.collapsed") }
    }
    /// Puts the cursor in the panel's composer once it's on screen (⌘O); it clears this.
    var focusPanel = false
    /// The chat whose composer has the keys, if one does: Explain and Summary's keys act on it.
    var composerFocus: String?
    /// Without an editor, chat shortcuts belong to the selected worker, if visible.
    var composerTarget: String { composerFocus ?? (isChatRoute ? openId : "") }
    /// A session or tab is being dragged: panes show their drop zones.
    var paneDragActive = false
    /// The pane and edge a drag would land on, for the highlight.
    var dropZone: DropZone? = nil
    /// The focused pane's tab: "chat", "changes", "term" or "web-<id>".
    var chatTab: String {
        get { panes.indices.contains(focusedPane) ? panes[focusedPane].tab : "chat" }
        set { if panes.indices.contains(focusedPane) { panes[focusedPane].tab = newValue } }
    }
    /// Runs with an open Terminal tab; the processes live in `terms`.
    var terminalTabs: Set<String> = []
    @ObservationIgnored let terms = TermStore()
    var slack: JSON = .null
    /// What the server worked out (server/identity.js): GitHub, Slack and Linear
    /// identities, and `derived` values for each overridable key.
    var identity: JSON = .null
    func loadIdentity(refresh: Bool = false) async {
        if let out = try? await (refresh ? API.post("/api/identity/refresh") : API.get("/api/identity")) { identity = out }
    }
    var mentions: [Mention] = []
    @ObservationIgnored private var newestMention = 0.0
    @ObservationIgnored var feedStamps: [String: String] = [:]
    /// The newest mention shown on the Slack page; persists so a relaunch doesn't relight them.
    var slackSeen = UserDefaults.standard.double(forKey: "slack.seen") {
        didSet { UserDefaults.standard.set(slackSeen, forKey: "slack.seen") }
    }
    var slackUnread: Int {
        let seen = slackSeen, user = slack["userId"].string
        return mentions.count { $0.ts > seen && $0.user != user }
    }

    /// Match the thread ids Slack already sent, including archived chats and
    /// the numbered siblings created when an archived thread is opened again.
    var mentionsWithoutSession: Int {
        let threads = Set(sessions.map { String($0.id.prefix(while: { $0 != "-" })) })
        return mentions.count { !threads.contains($0.j["threadTs"].string) }
    }
    var slackThread: JSON = .null
    var slackThreadError = ""
    var slackSelected = ""
    var sessions: [Session] = []
    var inbox: JSON = .null
    /// When the newest ask you've seen reached the Inbox (Inbox.swift `markInboxRead`); persists so a relaunch doesn't relight them.
    var inboxSeen = UserDefaults.standard.double(forKey: "inbox.seen") {
        didSet { UserDefaults.standard.set(inboxSeen, forKey: "inbox.seen") }
    }

    /// The PR and Linear feeds, with their rows decoded and indexed once per
    /// fetch: every card's column, status and links look a PR up by URL and an
    /// issue up by key, many times a render.
    var pulls: JSON = .null {
        didSet {
            openPulls = pulls["mine"].array.map(PullRequest.init)
            reviewPulls = pulls["review"].array.map(PullRequest.init)
            mergedPulls = pulls["merged"].array.map(PullRequest.init)
            pullsAccounts = pulls["accounts"].array.map(\.string)
            var byURL: [String: PullRequest] = [:]
            for p in openPulls + reviewPulls + mergedPulls + pulls["closed"].array.map(PullRequest.init) {
                // GitHub returns canonical URLs. Keep normalization for
                // links with a suffix, without filling Memo with every PR.
                let url = p.url
                let key = url.hasSuffix("/") || url.hasPrefix("/") || url.contains("?") || url.contains("#") ? norm(url) : url.lowercased()
                if byURL[key] == nil { byURL[key] = p }
            }
            pullsByIssue = Dictionary(grouping: openPulls + mergedPulls, by: \.issueKey)
            pullsByURL = byURL
            var counts: [String: Int] = [:]
            for list in [openPulls, reviewPulls, mergedPulls] {
                for pr in list { counts[pr.repo, default: 0] += 1 }
            }
            pullRepos = counts.sorted { $0.key < $1.key }
            filterPulls()
        }
    }
    var linear: JSON = .null {
        didSet {
            issues = linear["issues"].array.map(Issue.init)
            var byKey: [String: Issue] = [:]
            for i in issues where byKey[i.key] == nil { byKey[i.key] = i }
            issuesByKey = byKey
        }
    }
    // Only the GitHub page narrows its rows. Home, the sidebar and session
    // links keep the whole feed. Rebuild on a feed or pick change, never a tab switch.
    private(set) var pullRepos: [(key: String, value: Int)] = []
    private(set) var pullList = PullList()
    private var savedRepos = Set(UserDefaults.standard.stringArray(forKey: "pulls.repos") ?? [])

    func selectRepos(_ repos: Set<String>) {
        savedRepos = repos
        UserDefaults.standard.set(repos.sorted(), forKey: "pulls.repos")
        filterPulls()
    }

    private func filterPulls() {
        let selected = savedRepos.intersection(pullRepos.lazy.map(\.key))
        pullList = PullList(selected: selected, mine: openPulls, reviews: reviewPulls, merged: mergedPulls)
    }

    private(set) var openPulls: [PullRequest] = []
    private(set) var reviewPulls: [PullRequest] = []
    private(set) var mergedPulls: [PullRequest] = []
    /// The gh accounts the feed was read as (`accounts`): a PR by any of them is yours.
    private(set) var pullsAccounts: [String] = []
    private(set) var issues: [Issue] = []
    @ObservationIgnored private var pullsByIssue: [String: [PullRequest]] = [:]
    @ObservationIgnored private var pullsByURL: [String: PullRequest] = [:]
    @ObservationIgnored private(set) var issuesByKey: [String: Issue] = [:]
    /// gh's github.com accounts (`/api/github/accounts`): the GitHub page's
    /// account picker and Settings › Feeds' default.
    var githubAccounts: [String] = []
    /// The account the pulls feed reads as for this app session, picked on the
    /// GitHub page: a login, `*` for every account, or "" for the default
    /// (harness `githubAccount`, else every account).
    var pullsAccount = ""
    /// Bumped when the feed's account changes: an answer asked for before it is dropped.
    @ObservationIgnored var pullsGen = 0
    var ports: JSON = .null
    /// Vercel deployments, incident.io incidents, Granola notes, Datadog monitors and errors (Feeds.swift).
    var vercel: JSON = .null
    var incidents: JSON = .null
    var granola: JSON = .null
    var datadog: JSON = .null
    /// Modal apps, containers and spend, through the modal CLI (Feeds.swift `ModalView`).
    var modal: JSON = .null
    /// AWS resources and alarms, through the aws CLI (AWS.swift).
    var aws: JSON = .null
    /// Sources whose CLI login runs in the terminal panel right now (Logins.swift).
    var loggingIn: Set<String> = []
    @ObservationIgnored var loginWatch: [String: Task<Void, Never>] = [:]
    /// Sources hidden from the sidebar (each Settings › Feeds group's "In sidebar").
    var hiddenSources = Sources.hidden
    var loading: Set<String> = []
    var errors: [String: String] = [:]
    /// The error bars closed, by `ErrorBar` id, with the text each said (`reopenErrors`).
    var closedErrors: [String: String] = [:]

    /// Every chat's run by id, each observed on its own (`RunBox`).
    @ObservationIgnored var boxes: [String: RunBox] = [:]
    func box(_ id: String) -> RunBox {
        if let b = boxes[id] { return b }
        let b = RunBox()
        boxes[id] = b
        return b
    }
    func runData(_ id: String) -> JSON { box(id).run }
    func isLoaded(_ id: String) -> Bool { !(boxes[id]?.run.isNull ?? true) }
    /// Loaded task records (report, worktree) by id: the open one and the
    /// ones whose pane shows its details.
    var taskCache: [String: JSON] = [:]
    /// Each on-screen transcript's message navigation, by run (Messages.swift).
    @ObservationIgnored var messageNavs: [String: MessageNav] = [:]
    func taskData(_ id: String) -> JSON { id == openId ? openTask : taskCache[id] ?? .null }

    /// "system", "light" or "dark" (Settings › General › Theme).
    var appearance = Appearance.current {
        didSet { Appearance.save(appearance) }
    }
    /// Settings › General › Hide Done chats: finished ones leave the sidebar's projects (`isHiddenDone`).
    /// Kept under the key of the setting it grew from, so an earlier choice holds.
    var hideDone = UserDefaults.standard.object(forKey: "sidebar.hideMerged") as? Bool ?? true {
        didSet { UserDefaults.standard.set(hideDone, forKey: "sidebar.hideMerged") }
    }
    /// Settings › General › Jump to the latest message when I send (`MessageNav.update`).
    /// How ↩ sends while a turn runs: the way you last sent mid-turn, in every chat (SendKeys).
    var sendMode = SendMode(rawValue: UserDefaults.standard.string(forKey: "chat.sendMode") ?? "") ?? .steer {
        didSet { UserDefaults.standard.set(sendMode.rawValue, forKey: "chat.sendMode") }
    }

    var jumpOnSend = UserDefaults.standard.bool(forKey: "chat.jumpOnSend") {
        didSet { UserDefaults.standard.set(jumpOnSend, forKey: "chat.jumpOnSend") }
    }
    /// Settings › General › Show tool calls in full: off, a run of tool calls
    /// folds into one line (`ToolFold`, Fold.swift).
    var toolsInFull = UserDefaults.standard.bool(forKey: "chat.toolsInFull") {
        didSet {
            UserDefaults.standard.set(toolsInFull, forKey: "chat.toolsInFull")
            // A chat trimmed to the other way's row count may hold too little for this one: its next load reads its end again.
            if oldValue != toolsInFull { for b in boxes.values { b.stamp = "" } }
        }
    }
    /// Settings › General › Keep the Mac awake (`Awake`).
    var keepAwake = UserDefaults.standard.bool(forKey: "mac.keepAwake") {
        didSet { UserDefaults.standard.set(keepAwake, forKey: "mac.keepAwake"); Awake.set(keepAwake) }
    }
    var sidebarHidden = UserDefaults.standard.bool(forKey: "sidebar.hidden") {
        didSet { UserDefaults.standard.set(sidebarHidden, forKey: "sidebar.hidden") }
    }
    /// Width of the sidebar at 100% zoom, dragged from its trailing edge (`SidebarResizer`);
    /// `RootView` shows less when the window can't spare it.
    static let sidebarRange: ClosedRange<CGFloat> = 200...480
    static let sidebarDefault: CGFloat = 264
    var sidebarWidth: CGFloat = {
        let w = UserDefaults.standard.double(forKey: "sidebar.width")
        return w > 0 ? min(max(CGFloat(w), sidebarRange.lowerBound), sidebarRange.upperBound) : sidebarDefault
    }() {
        didSet { UserDefaults.standard.set(Double(sidebarWidth), forKey: "sidebar.width") }
    }
    var inspectorShown = !UserDefaults.standard.bool(forKey: "inspector.hidden") {
        didSet { UserDefaults.standard.set(!inspectorShown, forKey: "inspector.hidden") }
    }
    /// Width of the details column at 100% zoom, dragged from its leading edge (`DetailsResizer`).
    static let detailsRange: ClosedRange<CGFloat> = 260...560
    var detailsWidth: CGFloat = {
        let w = UserDefaults.standard.double(forKey: "details.width")
        return w > 0 ? min(max(CGFloat(w), detailsRange.lowerBound), detailsRange.upperBound) : 312
    }() {
        didSet { UserDefaults.standard.set(Double(detailsWidth), forKey: "details.width") }
    }
    /// GET /api/runs/:id/pr, by PR URL: review state, checks, comments.
    var prActivity: [String: JSON] = [:]
    var prErrors: [String: String] = [:]
    /// ⌘R and ⇧⌘R (Reload.swift): the views on screen with data of their own read it again.
    var reloadTick = ReloadTick()

    func toggleSidebar() { withAnimation(M.snappy) { sidebarHidden.toggle() } }

    func navigate(_ r: Route) {
        if r == .sessions || r == .board { showArchived = false }
        if case .session(let id) = r { open(id) } else { route = r == .sessions ? sessionsRoute : r }
    }

    func back() {
        guard let r = backStack.popLast() else { return }
        travelling = true
        forwardStack.append(route)
        if case .session(let id) = r { open(id) } else { route = r }
        travelling = false
    }

    func forward() {
        guard let r = forwardStack.popLast() else { return }
        travelling = true
        backStack.append(route)
        if case .session(let id) = r { open(id) } else { route = r }
        travelling = false
    }

    // MARK: chat order, drafts, browser tabs

    /// A project's chats grouped by status in the board's order, newest first
    /// within each: Needs you (an ask beats anything), In Progress, In Review,
    /// then Done at the bottom. Finished ones leave it while `hideDone` is on;
    /// Sessions and ⌘K still list them.
    func sidebarSessions(in projectId: String) -> [Session] {
        sessions(in: projectId).filter { !$0.pinned && !(hideDone && isHiddenDone($0)) }
            .map { ($0, attentionRank($0)) }
            .sorted { $0.1 != $1.1 ? $0.1 < $1.1 : $0.0.updatedAt > $1.0.updatedAt }
            .map(\.0)
    }

    /// Its place in the board's order (`ChatStatus.allCases`); a live ask is first whatever its status.
    func attentionRank(_ s: Session) -> Int {
        isAwaiting(s) ? 0 : ChatStatus.allCases.firstIndex(of: s.status) ?? 0
    }

    /// Worker chats in sidebar order (orchestrators live in the panel, not here).
    var chatOrder: [String] {
        var ids = boardSessions.filter(\.pinned).sorted { $0.updatedAt > $1.updatedAt }.map(\.id)
        for p in projects { ids += sidebarSessions(in: p.id).map(\.id) }
        let seen = Set(ids)
        ids += boardSessions.filter { !seen.contains($0.id) }.sorted { $0.updatedAt > $1.updatedAt }.map(\.id)
        return ids
    }

    /// ⌥⌘↑/↓: the chat page's project alone, so stepping never swaps the page
    /// for another project's.
    func stepChat(_ delta: Int) {
        let order = projectChats
        guard !order.isEmpty else { return }
        guard case .session(let id) = route, let i = order.firstIndex(of: id) else { return open(order[0]) }
        let j = i + delta
        guard order.indices.contains(j) else { return }
        open(order[j])
    }

    var drafts: [String: String] = [:]
    /// What you've picked or written for each decision a chat waits on (Decide.swift), by `Decision.key`: kept across chat switches until it's sent.
    var askDrafts: [String: AskDraft] = [:]
    /// A decision to bring into view in its chat's composer (an Inbox row, a notification); the panel opens on it and clears this.
    var askFocus: AskFocus? = nil
    /// Chats whose decision panel is folded to its one-line head.
    var askFolded: Set<String> = []
    /// The decision each chat's panel is on, by run, when it waits on more than one.
    var askShown: [String: String] = [:]
    /// Prompt suggestions as they arrive, by chat (Suggest.swift).
    var suggestions: [String: Suggestion] = [:]
    /// Replies whose suggestion was taken or waved off.
    var waved: Set<String> = []
    /// Chats on screen with an empty composer, and whether the server has heard (Suggest.swift).
    @ObservationIgnored var suggestShown: Set<String> = []
    @ObservationIgnored var suggestPost: Task<Void, Never>? = nil
    @ObservationIgnored var suggestDebounce: Task<Void, Never>? = nil
    var attachments: [String: [Attachment]] = [:]
    /// Messages you queued behind a chat's running turn (server jobs.queueOf).
    var queues: [String: [JSON]] = [:]
    var browserTabs: [String: [BrowserTab]] = [:]
    /// Subagents and background commands open as tabs: task ids by run (Tasks.swift).
    var taskTabs: [String: [String]] = [:]
    /// Artifacts open as tabs: artifact ids by run (Artifacts.swift).
    var artifactTabs: [String: [String]] = [:]
    @ObservationIgnored let web = WebStore()
    @ObservationIgnored let artifactPages = ArtifactStore()
    /// GET /api/share/targets per chat: where its artifacts can be shared, and their links.
    var shareTargets: [String: JSON] = [:]

    /// A browser tab on `url`; one of the chat's already on it (where it is now) comes to the front instead.
    func openBrowser(_ runId: String, url: String) {
        if let want = WebPage.normalize(url)?.absoluteString,
           let open = browserTabs[runId]?.first(where: { t in (web.existing(t.id).map { $0.url } ?? WebPage.normalize(t.url)?.absoluteString) == want }) {
            return showTab("web-\(open.id)", of: runId)
        }
        let tab = BrowserTab(url: url)
        withAnimation(M.snappy) {
            browserTabs[runId, default: []].append(tab)
            showTab("web-\(tab.id)", of: runId)
        }
    }

    func closeBrowser(_ runId: String, _ tabId: String) {
        withAnimation(M.snappy) {
            browserTabs[runId]?.removeAll { $0.id == tabId }
            vacate(runId, "web-\(tabId)")
        }
        web.drop(tabId)
    }

    /// `text` as a quote at the end of a chat's draft, the cursor after it: the
    /// open chat's, or `run`'s (a pane's, the panel's orchestrator).
    func quoteIntoComposer(_ text: String, into run: String? = nil) {
        var id = run ?? ""
        if id.isEmpty, case .session(let open) = route { id = open }
        guard !id.isEmpty else { return }
        let quoted = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false).map { "> \($0)" }.joined(separator: "\n")
        guard !quoted.isEmpty else { return }
        let cur = drafts[id] ?? ""
        drafts[id] = (cur.isEmpty ? "" : cur.hasSuffix("\n") ? cur : cur + "\n\n") + quoted + "\n\n"
        if id == panelRun { focusPanel = true; return }
        showTab("chat", of: id)
        focusComposer += 1
    }

    var focusComposer = 0
    var openTask: JSON = .null
    var openId = ""

    var paletteOpen = false
    /// The New task page is open (setting false leaves it for the previous page).
    var composeOpen: Bool {
        get { route == .compose }
        set {
            if newValue { if route != .compose { route = .compose } }
            else if route == .compose { if backStack.isEmpty { route = .home } else { back() } }
        }
    }
    /// The Import a chat sheet (Import.swift), and the project it imports into.
    var importOpen = false
    var importProject = AppModel.rootId
    /// The project whose settings float over the window (`ProjectSettingsHost`, Automation.swift).
    var projectSettings: String? = nil
    /// The Memory page's tab: requests (every project's proposals) or
    /// memories (one project's). Arriving on the page shows requests.
    var memoryTab = "requests"
    /// Whose memories the Memory page shows ("" until first opened: then the
    /// filtered project, else Default's).
    var memoryProject = ""
    /// A proposal the Memories tab opens once it loads (Edit on a request).
    var memorySelect = ""
    func openMemory(_ project: String, proposal: String = "") {
        memoryProject = project
        memorySelect = proposal.isEmpty ? "" : "p:\(proposal)"
        navigate(.memory)
        memoryTab = "memories"
    }

    /// Approve or discard a request; the inbox event that follows drops its
    /// card.
    func decideMemory(_ p: JSON, approve: Bool) async {
        await act {
            let out = try await API.post("/api/memory/\(approve ? "approve" : "discard")", ["project": p["project"].string, "name": p["name"].string])
            self.say("\(approve ? "Approved" : "Discarded") \(p["name"].string)\(out["trashed"].nonEmpty == nil ? "" : "; what it removed is in the Trash")")
        }
    }
    func openImport(into project: String? = nil) {
        importProject = project ?? (route == .compose ? composeProject : nil) ?? projectFilter ?? AppModel.rootId
        importOpen = true
    }
    /// The MCP editor or tools list, floating over the window (Servers.swift).
    var mcpSheet: MCPSheet? = nil
    /// The archive dialog over the window (Archive.swift).
    var archiveAsk: ArchiveAsk? = nil
    /// The phone pairing dialog over the window (Connect.swift).
    var pairAsk: PairAsk? = nil
    var composeText = ""
    /// Whether the New task page was on "Start it now" when it closed.
    var composeDirect = false
    /// Each `compose` call, and the mode it asked for (nil keeps the page's):
    /// an open New task page takes its project and mode too.
    var composeAsk: (n: Int, direct: Bool?) = (0, nil)
    /// Starts in flight, by their text or issue key: a second click or ↩ on the same one does nothing.
    var starting: Set<String> = []
    var toast: String? = nil
    var toastBad = false
    var toastAction: ToastAction? = nil
    /// Each `say`, so a toast's timer clears only its own toast, not a newer one with the same words.
    @ObservationIgnored private var toastN = 0

    let events = EventStream()
    var refreshPending = false
    var startedServer = false
    var lastStartAttempt = Date.distantPast
    var serverError = ""
    /// No checkout known to start the server from (a downloaded app on first run).
    var needsRoot = API.root.isEmpty

    // MARK: derived

    var boardSessions: [Session] { sessions.filter { !$0.isOrchestrator && !$0.archived } }
    var archivedSessions: [Session] { sessions.filter { $0.archived }.sorted { $0.archivedAt > $1.archivedAt } }

    var servers: [DevServer] { ports["servers"].array.map(DevServer.init) }
    /// The Inbox: Needs you's questions, approvals and stopped workers, live
    /// permission prompts, and your to-dos (`inbox.todos`): what only you can
    /// do, and the asks you moved there to decide later. `relaying`: report
    /// questions the orchestrator is settling, never yours to count.
    var asks: [JSON] { inbox["decisions"].array }
    var relaying: [JSON] { inbox["relaying"].array }
    var permissions: [JSON] { inbox["permissions"].array }
    var todos: [JSON] { inbox["todos"].array }
    /// The to-dos a session left you (a report's For you, the orchestrator's
    /// `bridge todo`), not the asks you put off yourself: they count as needing you.
    var leftForYou: [JSON] { todos.filter { $0["kind"].string == "todo" } }
    /// Memory proposals waiting on approval, in every project, newest first.
    var memoryProposals: [JSON] { inbox["memory"].array }
    /// Turns still running that stopped moving (Inbox › Stuck), and those of
    /// them no orchestrator was told of (relay off): they count as needing you.
    var stuck: [JSON] { inbox["stuck"].array }
    var stuckForYou: [JSON] { stuck.filter { !$0["relay"].bool } }
    /// Sessions waiting on you that no Inbox ask already stands for, so one
    /// wait is counted once; one relay is answering for you waits on relay.
    var needsSessions: [Session] {
        let asked = Set((asks + relaying).map { $0["taskId"].string } + permissions.map { $0["runId"].string } + chatAsks.map(\.id))
        return boardSessions.filter { $0.status == .needs && !asked.contains($0.id) }
    }
    /// Chats waiting on your answer to their questions or your review of their
    /// plan, asked live or (Cursor's) left after the turn: Needs you's chat rows, newest first.
    var chatAsks: [Session] {
        sessions.filter { !$0.archived && Decision.tools.contains($0.j["ask"]["tool"].string) }
            .sorted { $0.j["ask"]["askedAt"].double > $1.j["ask"]["askedAt"].double }
    }
    /// What needs you: Home's card, the Dock badge, the menu-bar dot. To-dos aren't blockers: they count on their own tab.
    /// A stuck turn no orchestrator has is: its chat goes nowhere until someone resumes it.
    var needsCount: Int { needsSessions.count + asks.count + permissions.count + chatAsks.count + stuckForYou.count }

    /// Working right now: live and not waiting on you.
    var runningSessions: [Session] { boardSessions.filter { isLive($0) && $0.status != .needs } }
    var liveCount: Int { runningSessions.count }

    func isLive(_ s: Session) -> Bool { running.contains(s.id) || s.action == "running" || s.j["live"].bool }
    func isAwaiting(_ s: Session) -> Bool { awaiting.contains(s.id) || s.j["awaiting"].bool }

    /// Done because its work ended (marked Done, Linear done, its PR merged,
    /// a worker that ended with no PR), nothing live or waiting on you, and
    /// not one you brought back from the archive.
    func isHiddenDone(_ s: Session) -> Bool {
        s.finished && !s.restored && s.status == .done && !isLive(s) && !isAwaiting(s)
    }

    /// A URL without its query or fragment, trailing slashes or case.
    func norm(_ u: String) -> String {
        Memo.string(Memo.urls, u) {
            let cut = u.firstIndex(where: { $0 == "#" || $0 == "?" }).map { String(u[..<$0]) } ?? u
            return cut.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        }
    }

    func pr(for url: String) -> PullRequest? {
        guard !url.isEmpty else { return nil }
        _ = pulls // observe the feed: the index itself isn't tracked
        return pullsByURL[norm(url)]
    }

    /// Its board column: Pinned whatever its status (its icon still shows it),
    /// else its status's.
    func lane(of s: Session) -> Lane { s.pinned ? .pinned : .status(s.status) }

    // MARK: projects

    /// Default: the root folder for sessions that aren't in any project. Always first.
    static let rootId = "default"
    func project(_ id: String) -> Project? { projects.first { $0.id == id } }
    func inFilter(_ s: Session) -> Bool { projectFilter == nil || s.project == projectFilter }
    func sessions(in projectId: String) -> [Session] { boardSessions.filter { $0.project == projectId } }
    func orchestratorId(_ projectId: String?) -> String {
        guard let p = projectId, p != AppModel.rootId, !p.isEmpty else { return "orchestrator" }
        return "orchestrator-\(p)"
    }

    /// How an orchestrator is titled where a single string has to do:
    /// "Orchestrator · storefront" (just "Orchestrator" when Default is the only project).
    func orchestratorTitle(_ s: Session) -> String {
        guard projects.count > 1, let p = project(s.project) else { return "Orchestrator" }
        return "Orchestrator · \(p.name)"
    }

    /// The agent and model a project's new workers, or its orchestrator, run on
    /// (store.js `jobOpts`): its own pick, else Settings'. A model "" is the agent's own default:
    /// an agent picked with no model runs that, except Claude (no Default), which takes Settings'.
    func projectPick(_ id: String?, orchestrator: Bool = false) -> (agent: AgentKind, model: String, mode: String, allowFast: Bool) {
        let d = config["followup"], global = d["agent"].nonEmpty ?? "claude"
        let own = id.flatMap { project($0)?.j["agents"][orchestrator ? "orchestrator" : "worker"] } ?? .null
        let agent = own["agent"].nonEmpty ?? global
        let value = own["model"].nonEmpty ?? (agent == "claude" ? d["model"].string : own["agent"].nonEmpty == nil && agent == global ? d["agentModel"].string : "")
        return (AgentKind.of(agent), value, own["mode"].string, own["allowFast"].bool)
    }

    func defaultAgent(project id: String?, orchestrator: Bool = false) -> AgentKind { projectPick(id, orchestrator: orchestrator).agent }

    /// A chat's agent: its own pick, else its project's workers'; an orchestrator always its project's.
    func agentFor(_ runId: String) -> AgentKind { AgentKind.of(runOpt(runId, "agent").string) }

    /// A chat's job option as the server runs it (store.js `jobOpts`): its own
    /// pick, over its project's agent and model, over Settings'. An orchestrator's
    /// agent and model are always its project's, and a model goes with its agent.
    func runOpt(_ runId: String, _ key: String) -> JSON {
        let orch = isOrchestratorRun(runId), run = runData(runId)
        let picks = ["agent", "model", "agentModel"].contains(key)
        if !(orch && picks), !run["opts"][key].isNull { return run["opts"][key] }
        guard picks else { return config["followup"][key] }
        // A chat that names its agent but no model for it keeps what it ran: Settings', never its project's.
        let named = !orch && run["opts"]["agent"].nonEmpty != nil
        let pick = projectPick(named ? nil : orch ? project(ofOrchestrator: runId) : run["project"].nonEmpty ?? sessions.first { $0.id == runId }?.project, orchestrator: orch)
        let agent = orch ? pick.agent : run["opts"]["agent"].nonEmpty.map(AgentKind.of) ?? pick.agent
        switch key {
        case "agent": return .str(agent.rawValue)
        case "model": return pick.agent == .claude ? .str(pick.model) : config["followup"]["model"]
        default: return .str(agent == pick.agent && agent != .claude ? pick.model : "")
        }
    }

    /// The project an orchestrator's run id is for (projects.js `orchestratorId`).
    func project(ofOrchestrator run: String) -> String {
        run.hasPrefix("orchestrator-") ? String(run.dropFirst(13)) : AppModel.rootId
    }

    /// Keeps the chat page and its project in step, on every route change and
    /// every `runs` payload: a chat of another project takes the page to that
    /// project's layout, a chat archived or moved away leaves the panes, and
    /// the page as it stands is kept under its project (Layouts.swift).
    func followRoute() {
        guard !switching else { return }
        switch route {
        case .session(let id):
            if let p = projectOf(id) {
                enterProject(p, keepRoute: true)
                placeInPanes(id)
            }
        case .project(let id), .git(let id):
            if project(id) != nil { enterProject(id, keepRoute: true) }
        default: return
        }
        prunePanes()
        syncLayout()
    }

    /// Panes whose chat left the project (archived elsewhere, moved, removed)
    /// go; the focused one stays, since the page is on it.
    private func prunePanes() {
        guard isSplit, !sessions.isEmpty else { return }
        let keep = panes.indices.contains(focusedPane) ? panes[focusedPane].id : ""
        for p in panes where p.id != keep && leftProject(p.run) { closePane(p.id) }
    }

    /// A project picked in the sidebar, the panel or Settings: its page as you
    /// left it, else its latest chat or its empty page, with its orchestrator.
    func selectProject(_ pid: String) { enterProject(pid) }

    /// A project's orchestrator, in the panel: on the chat page of that
    /// project (as `selectProject`, unless it's already showing), unfolded,
    /// with the cursor in its composer when `focus`.
    func showOrchestrator(_ pid: String? = nil, focus: Bool = true) {
        let p = pid ?? contextProject ?? panelProject
        if !onChatPage || panelProject != p { selectProject(p) }
        if panelCollapsed { withAnimation(M.snappy) { panelCollapsed = false } }
        if focus { focusPanel = true }
    }

    /// The panel's orchestrator, started (an empty chat, no agent yet) the
    /// first time a project shows it.
    func ensureOrchestrator(_ pid: String) async {
        guard !sessions.contains(where: { $0.id == orchestratorId(pid) }), !ensuring.contains(pid) else { return }
        ensuring.insert(pid)
        defer { ensuring.remove(pid) }
        // The server's runs broadcast brings it into `sessions`.
        await act { try await API.post("/api/projects/\(API.q(pid))/orchestrator") }
    }
    @ObservationIgnored private var ensuring: Set<String> = []

    func togglePanel() { withAnimation(M.snappy) { panelCollapsed.toggle() } }

    /// The panel's Git button: the project's Source Control in the middle, and back.
    func toggleGit(_ pid: String) {
        guard route == .git(pid) else { return route = .git(pid) }
        if let last = backStack.last, last != route, Self.isChatPage(last) { back() } else { selectProject(pid) }
    }

    /// Relay on a project: its workers' outcomes go to its orchestrator, which
    /// takes their routine approvals, logged in Inbox › Activity; off, they wait for you.
    func setRelay(_ pid: String, _ on: Bool) async {
        func mark(_ v: Bool) {
            guard let i = projects.firstIndex(where: { $0.id == pid }) else { return }
            var o = projects[i].j.object
            o["relay"] = .bool(v)
            projects[i] = Project(j: .obj(o))
        }
        mark(on)
        do { try await API.post("/api/projects/\(API.q(pid))", ["relay": on]) } catch {
            mark(!on)
            say(error.localizedDescription, bad: true)
        }
    }

    func addProject() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        p.prompt = "Add project"
        p.message = "Choose a git checkout"
        guard p.runModal() == .OK, let u = p.url else { return }
        Task { await addProject(path: u.path) }
    }

    @discardableResult
    func addProject(path: String, name: String = "") async -> String? {
        var id: String? = nil
        await act {
            var body: [String: Any] = ["path": path]
            if !name.isEmpty { body["name"] = name }
            let out = try await API.post("/api/projects", body)
            id = out["project"]["id"].string
            self.say("Added \(out["project"]["name"].string)")
        }
        return id
    }

    func updateProject(_ id: String, _ patch: [String: Any]) async { await act { try await API.post("/api/projects/\(API.q(id))", patch) } }
    /// Move a project to `index` in the sidebar; shown at once, then saved.
    /// Default stays first: indexes here count it, the server's don't, and an
    /// index past either end (a drop on Default) lands at the end it names.
    func moveProject(_ id: String, to index: Int) async {
        let first = projects.first?.root == true ? 1 : 0
        guard let from = projects.firstIndex(where: { $0.id == id }), !projects[from].root else { return }
        let to = min(max(index, first), projects.count - 1)
        guard to != from else { return }
        var next = projects
        next.insert(next.remove(at: from), at: to)
        withAnimation(M.snappy) { projects = next }
        await updateProject(id, ["index": to - first])
    }
    func renameProject(_ p: Project) {
        let info = p.root ? "Default is where sessions that aren't in a project run. Leave the name empty to go back to “Default”." : ""
        guard let name = askText("Rename \(p.name)", info: info, value: p.name, button: "Rename") else { return }
        guard p.root || !name.isEmpty else { return }
        Task { await updateProject(p.id, ["name": name]) }
    }

    /// Point Default at another folder (any folder; it needn't be a repo).
    func chooseRootFolder() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        p.prompt = "Use folder"
        p.message = "Sessions that aren't in a project run in this folder"
        if let root = projects.first(where: \.root) { p.directoryURL = URL(fileURLWithPath: root.path) }
        guard p.runModal() == .OK, let u = p.url else { return }
        Task { await updateProject(AppModel.rootId, ["path": u.path]) }
    }

    func confirmRemoveProject(_ p: Project) {
        if confirm("Remove \(p.name) from Bridge?", "Its sessions and files stay; it just leaves the sidebar.", button: "Remove") { Task { await removeProject(p.id) } }
    }

    func removeProject(_ id: String) async {
        await act { try await API.delete("/api/projects/\(API.q(id))") }
        if projectFilter == id { projectFilter = nil }
        forgetLayout(id)
        if panelProject == id || route == .project(id) || route == .git(id) { selectProject(AppModel.rootId) }
    }

    /// Move a chat to another project: the page follows it when it's the one
    /// open, and it leaves the layout of the project it came from. It leaves
    /// Pinned in the same call: the sidebar lists a pinned chat only under
    /// Pinned, so a move that kept the pin would leave it where it was.
    func setProject(_ sessionId: String, _ projectId: String) async {
        if let i = sessions.firstIndex(where: { $0.id == sessionId }) {
            var o = sessions[i].j.object
            o["project"] = .str(projectId)
            o["pinned"] = .bool(false)
            withAnimation(M.snappy) { sessions[i] = Session(j: .obj(o)) }
        }
        dropFromLayouts(sessionId)
        followRoute()
        await act { try await API.post("/api/runs/\(API.q(sessionId))/project", ["project": projectId, "pinned": false]) }
    }

    func setPinned(_ id: String, _ on: Bool) async {
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            var o = sessions[i].j.object
            o["pinned"] = .bool(on)
            withAnimation(M.snappy) { sessions[i] = Session(j: .obj(o)) }
        }
        await act { try await API.post("/api/runs/\(API.q(id))/pin", ["pinned": on]) }
    }

    func renameChat(_ s: Session) {
        let short = s.title.count > 60 ? String(s.title.prefix(59)) + "…" : s.title
        guard let typed = askText("Rename \u{201C}\(short)\u{201D}", info: "", value: s.title, button: "Rename") else { return }
        let name = String(typed.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(80))
        guard !name.isEmpty, name != s.title else { return }
        retitle(s.id, name)
        Task {
            do { try await API.post("/api/runs/\(API.q(s.id))/title", ["title": name]) } catch {
                retitle(s.id, s.title)
                say("Couldn't rename \u{201C}\(short)\u{201D}: \(error.localizedDescription)", bad: true)
            }
        }
    }

    private func retitle(_ id: String, _ title: String) {
        guard let i = sessions.firstIndex(where: { $0.id == id }) else { return }
        var o = sessions[i].j.object
        if sessions[i].isTask {
            var t = sessions[i].task.object
            t["title"] = .str(title)
            o["task"] = .obj(t)
        } else {
            o["title"] = .str(title)
        }
        sessions[i] = Session(j: .obj(o))
    }

    /// `direct` opens it on "Start it now" (a project row's New task button).
    func compose(in projectId: String?, direct: Bool? = nil) {
        composeProject = projectId
        composeAsk = (composeAsk.n + 1, direct)
        composeOpen = true
    }

    /// The project you're looking at: the chat page's, else the filter.
    var contextProject: String? { onChatPage && project(panelProject) != nil ? panelProject : projectFilter }

    // MARK: Slack

    /// `quiet` is the background poll: a failure there waits for the next one.
    /// `fresh` (⇧⌘R) reads who you are and every name again.
    func loadSlack(quiet: Bool = false, fresh: Bool = false) async {
        guard let status = try? await API.get("/api/slack/status\(fresh ? "?refresh=1" : "")") else { return feedRead("slack", ok: false) }
        if slack != status { slack = status }
        guard slack["configured"].bool else {
            if errors["slack"] != nil { errors["slack"] = nil }
            return feedRead("slack", ok: true)
        }
        do {
            let have = feedStamps["slack"] ?? ""
            let out = try await API.get("/api/slack/mentions?have=\(API.q(have))")
            if !out["same"].bool {
                mentions = out["mentions"].array.map(Mention.init)
                newestMention = mentions.lazy.map(\.ts).max() ?? 0
                feedStamps["slack"] = out["stamp"].nonEmpty
            }
        } catch {
            if !quiet && route != .slack { say(error.localizedDescription, bad: true) }
            errors["slack"] = error.localizedDescription
            return feedRead("slack", ok: false)
        }
        if errors["slack"] != nil { errors["slack"] = nil }
        feedRead("slack", ok: true)
        if slackSeen == 0 || (route == .slack && NSApp.isActive) { slackSeen = max(slackSeen, newestMention) }
    }

    /// The Inbox page's tab: asks, decisions or activity.
    var inboxTab = "asks"
    func openThread(_ permalink: String) {
        slackSelected = permalink
        slackThread = .null
        slackThreadError = ""
        route = .slack
        Task {
            do {
                let t = try await API.get("/api/slack/thread?url=\(API.q(permalink))")
                if slackSelected == permalink { slackThread = t }
            } catch {
                if slackSelected == permalink { slackThreadError = error.localizedDescription }
            }
        }
    }

    func replyInThread(_ text: String) async -> Bool {
        var ok = false
        let link = slackSelected
        await act {
            try await API.post("/api/slack/reply", ["url": link, "text": text])
            ok = true
            self.say("Replied in the thread")
            self.slackThread = try await API.get("/api/slack/thread?url=\(API.q(link))")
        }
        return ok
    }

    func session(forPermalink link: String) -> Session? {
        var ts = ""
        if let r = link.range(of: #"thread_ts=\d+\.\d+"#, options: .regularExpression) {
            ts = String(link[r].dropFirst(10))
        } else if let r = link.range(of: #"/p\d{16}"#, options: .regularExpression) {
            let d = String(link[r].dropFirst(2))
            ts = d.prefix(10) + "." + d.suffix(6)
        }
        guard !ts.isEmpty else { return nil }
        // Its live chat: one archived leaves room for `<ts>-2`, … (store.createFromLink).
        let chats = sessions.filter { $0.id == ts || $0.id.hasPrefix("\(ts)-") }
        return chats.first { !$0.archived } ?? chats.first
    }

    /// A worker from text with a Slack thread or Linear issue link in it (New task,
    /// the Slack page's Start): a thread's chat opens rather than a second one, and
    /// what you wrote beside the link goes in its brief, or to a chat that already
    /// ran as your next message (server/index.js `startFromText`).
    @discardableResult
    func startLink(_ text: String, project: String? = nil, opts: [String: Any] = [:]) async -> Bool {
        let key = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !starting.contains(key) else { return false }
        starting.insert(key)
        defer { starting.remove(key) }
        var ok = false
        await act {
            // Answered once the chat is there: reading the thread or issue and its worktree follow in it.
            var body: [String: Any] = ["text": text, "wait": false]
            if let project { body["project"] = project }
            if !opts.isEmpty { body["opts"] = opts }
            let out = try await API.post("/api/runs", body)
            if out["kind"].string == "linear" { if !out["branch"].string.isEmpty { self.say("Worker started on \(out["branch"].string)") } }
            else if out["sent"].bool { self.say("Sent to the thread's chat") }
            else if !out["started"].bool { self.say("This thread already has a chat") }
            self.open(out["runId"].string)
            ok = true
        }
        return ok
    }

    // MARK: environment + self-development

    func saveEnv(_ values: [String: String], restart: Bool) async -> Bool {
        var ok = false
        await act {
            try await API.post("/api/env", ["values": values])
            if restart { await self.restartServer() } else { self.say("Saved. It applies the next time the server restarts: Save & restart, or Check for updates") }
            ok = true
        }
        return ok
    }

    /// Once no turn is running (new ones wait for it), or `now`, cutting them off.
    func restartServer(now: Bool = false) async {
        do {
            let plan = try await API.post("/api/restart", now ? ["now": true] : [:])["plan"]
            let n = plan["waiting"].array.count
            say(now || n == 0 ? "The server is restarting: chats pick up where they left off once it's back" : "The server restarts once \(n == 1 ? "a chat finishes its turn" : "\(n) chats finish their turns"). New messages wait for it")
        } catch {
            say("Couldn't restart the server: \(error.localizedDescription)", bad: true)
        }
    }

    func cancelRestart() async {
        _ = try? await API.delete("/api/restart")
        say("Restart called off: waiting messages go now")
    }

    /// Checking GitHub for a release, then running scripts/update.sh.
    var updateChecking = false
    var updating = false
    /// The step scripts/update.sh is on ("Downloading…"), shown on the button.
    var updateStep = ""
    /// The running app's version (CFBundleShortVersionString).
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""

    /// What `update.sh plan` would do: the latest release, whether it's newer,
    /// commits to pull, how the app is replaced and whether the server restarts.
    func updatePlan() async -> JSON? {
        let root = bridgeRoot
        guard !root.isEmpty else { return nil }
        return await Task.detached {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/zsh")
            p.arguments = ["-lc", "cd \"$BRIDGE_ROOT\" && ./scripts/update.sh plan"]
            p.environment = ProcessInfo.processInfo.environment.merging(["BRIDGE_ROOT": root, "BRIDGE_PORT": API.port, "BRIDGE_APP_DST": API.appPath]) { $1 }
            let pipe = Pipe()
            p.standardOutput = pipe
            p.standardError = FileHandle.nullDevice
            try? p.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            return p.terminationStatus == 0 ? JSON.parse(data) : nil
        }.value
    }

    /// Help › Check for Updates… and Settings' button: only ever on demand.
    /// Up to date says so; a newer release asks first, spelling out what moves.
    func checkForUpdates() {
        guard !updateChecking, !updating else { return }
        guard !bridgeRoot.isEmpty else {
            alert("Couldn't check for updates", "Bridge's folder is unknown until the server answers.")
            return
        }
        updateChecking = true
        Task {
            let plan = await updatePlan()
            updateChecking = false
            guard let plan else {
                alert("Couldn't check for updates", "scripts/update.sh didn't run in \(bridgeRoot).")
                return
            }
            guard plan["ok"].bool else {
                alert("Couldn't check for updates", plan["error"].string.isEmpty ? "GitHub didn't answer." : plan["error"].string)
                return
            }
            // A pending restart (an earlier one failed, say) is offered even
            // with nothing newer, so the server never stays down.
            guard plan["newer"].bool || plan["restart"].bool else {
                alert("Bridge is up to date", "You're on v\(AppModel.version), the latest release is v\(plan["latest"].string).\(accessLine(plan))", style: .informational)
                return
            }
            confirmUpdate(plan)
        }
    }

    private func alert(_ title: String, _ text: String, style: NSAlert.Style = .warning) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        a.alertStyle = style
        a.runModal()
    }

    /// Which gh account the check read GitHub as, and whether it can see the repo.
    private func accessLine(_ plan: JSON) -> String {
        plan["note"].string.isEmpty ? "" : " \(plan["note"].string)."
    }

    private func confirmUpdate(_ plan: JSON) {
        let newer = plan["newer"].bool
        let info = (newer ? "You're on v\(AppModel.version). " : "Bridge is up to date, but its server still runs older code. ") + updateLines(plan).joined(separator: " ") + accessLine(plan)
        if confirm(newer ? "Update Bridge?" : "Restart Bridge's server?", info, button: newer ? "Update and relaunch" : "Restart and relaunch") { update(plan) }
    }

    /// What an update will do, in plain words, one sentence each.
    private func updateLines(_ plan: JSON) -> [String] {
        var lines: [String] = []
        if plan["merge"].bool {
            let n = plan["behind"].int
            lines.append("Brings Bridge's folder up to date (\(n == 1 ? "1 new change" : "\(n) new changes")).")
        } else if plan["behind"].int > 0, !plan["reason"].string.isEmpty {
            lines.append("Leaves Bridge's folder as it is, since it has work of your own (\(plan["reason"].string)).")
        } else if plan["reason"].string.hasPrefix("git fetch") {
            lines.append("Couldn't look for new changes to Bridge's folder: \(plan["reason"].string).")
        }
        switch plan["install"].string {
        case "dmg": lines.append("Downloads Bridge v\(plan["latest"].string) and replaces this app.")
        case "build": lines.append("Rebuilds the app.")
        default: break
        }
        if plan["restart"].bool {
            let mid = sessions.filter { running.contains($0.id) }.map { sessionTitle($0.id) }
            lines.append(mid.isEmpty
                ? "Restarts the server; no chat is mid-turn."
                : "Restarts the server once \(mid.count == 1 ? "this chat finishes its turn" : "these \(mid.count) chats finish their turns"): \(mid.joined(separator: ", ")). New messages wait for it, and nothing is lost.")
        } else if !plan["serverUp"].bool {
            lines.append("The server stays down.")
        }
        return lines
    }

    /// What the update just did, said once the app it relaunched connects.
    func sayUpdated() {
        guard let done = UserDefaults.standard.string(forKey: "update.done") else { return }
        UserDefaults.standard.removeObject(forKey: "update.done")
        say(done)
    }

    /// The relaunched app's line: what the confirmed `plan` did.
    private func updatedLine(_ plan: JSON) -> String {
        var did: [String] = []
        if plan["merge"].bool { did.append("brought its folder up to date") }
        switch plan["install"].string {
        case "dmg": did.append("installed v\(plan["latest"].string)")
        case "build": did.append("rebuilt the app")
        default: break
        }
        if plan["restart"].bool { did.append("restarted the server") }
        let list = did.count > 1 ? did.dropLast().joined(separator: ", ") + " and " + did.last! : did.first ?? "checked everything"
        return "Bridge is up to date: it \(list)"
    }

    /// Move the clone and the app to the release, restart the server if what
    /// it runs changed and reopen: scripts/update.sh does it all and logs to
    /// logs/update.log. It waits this process out before `open`, so the app
    /// exits the moment the script reaches "step reopen".
    /// `plan` is the confirmed `update.sh plan`: the run stops untouched if a
    /// newer release or a different restart decision turns up.
    func update(_ plan: JSON) {
        guard !bridgeRoot.isEmpty, !updating else { return }
        updating = true
        updateStep = "Updating…"
        let root = bridgeRoot
        let pid = ProcessInfo.processInfo.processIdentifier
        let confirmed = ["BRIDGE_UPDATE_TAG": "v" + plan["latest"].string, "BRIDGE_UPDATE_HEAD": plan["head"].string, "BRIDGE_UPDATE_RESTART": plan["restart"].bool ? "1" : "0"]
        Task.detached {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/zsh")
            p.arguments = ["-lc", "cd \"$BRIDGE_ROOT\" && ./scripts/update.sh"]
            p.environment = ProcessInfo.processInfo.environment.merging(["BRIDGE_ROOT": root, "BRIDGE_PORT": API.port, "BRIDGE_APP_PID": String(pid), "BRIDGE_APP_DST": API.appPath].merging(confirmed) { $1 }) { $1 }
            let pipe = Pipe()
            p.standardOutput = pipe
            p.standardError = pipe
            var tail = ""
            var buffer = ""
            try? p.run()
            let handle = pipe.fileHandleForReading
            while true {
                let data = handle.availableData
                if data.isEmpty { break }
                let s = String(data: data, encoding: .utf8) ?? ""
                tail = (tail + s).split(separator: "\n", omittingEmptySubsequences: false).suffix(12).joined(separator: "\n")
                buffer += s
                while let nl = buffer.range(of: "\n") {
                    let line = String(buffer[..<nl.lowerBound])
                    buffer = String(buffer[nl.upperBound...])
                    guard line.hasPrefix("step ") else { continue }
                    let step = String(line.dropFirst(5))
                    Task { @MainActor in
                        self.updateStep = ["updating": "Updating…", "downloading": "Downloading…", "building": "Building…", "waiting": "Waiting for chats…", "restarting": "Restarting…", "reopen": "Reopening…"][step] ?? "Updating…"
                        if step == "reopen" {
                            UserDefaults.standard.set(self.updatedLine(plan), forKey: "update.done")
                            NSApp.terminate(nil)
                        }
                    }
                }
            }
            p.waitUntilExit()
            let ok = p.terminationStatus == 0
            let tailText = tail.trimmingCharacters(in: .whitespacesAndNewlines)
            await MainActor.run {
                self.updating = false
                self.updateStep = ""
                guard ok else {
                    self.alert("The update failed", tailText.isEmpty ? "See \(root)/logs/update.log" : tailText)
                    return
                }
                // The script should have waited this process out and opened
                // the new app; if it somehow didn't, leave anyway.
                NSApp.terminate(nil)
            }
        }
    }

    func session(forPR p: PullRequest) -> Session? {
        let n = norm(p.url)
        return boardSessions.first { !$0.prUrl.isEmpty && norm($0.prUrl) == n } ?? boardSessions.first { !$0.branch.isEmpty && $0.branch == p.branch }
    }

    func session(forIssue key: String) -> Session? { boardSessions.first { $0.issueKey == key } }

    func pulls(forIssue key: String) -> [PullRequest] {
        _ = pulls
        return pullsByIssue[key] ?? []
    }

    func servers(for s: Session) -> [DevServer] {
        let dir = s.task["worktree"].nonEmpty ?? (s.j["workdir"].string != defaultWorkdir ? s.j["workdir"].string : "")
        guard !dir.isEmpty else { return [] }
        return servers.filter { $0.cwd == dir || $0.cwd.hasPrefix(dir + "/") }
    }

    func servers(forBranch branch: String) -> [DevServer] {
        guard !branch.isEmpty else { return [] }
        let tail = branch.split(separator: "/").last.map(String.init) ?? branch
        let flat = branch.replacingOccurrences(of: "/", with: "-")
        return servers.filter { $0.cwd.contains("/" + flat) || $0.cwd.contains("/" + tail + "/") || $0.cwd.hasSuffix("/" + tail) }
    }

    /// Pids being stopped right now (their stop buttons spin).
    var stoppingServers: Set<Int> = []

    /// Stop a dev server (SIGTERM, then SIGKILL on the server) and refresh the list. Asks first.
    func stopServer(_ sv: DevServer) async {
        guard !stoppingServers.contains(sv.id) else { return }
        let label = sv.ports.first.map { ":\($0)" } ?? sv.command
        guard confirm(sv.ports.isEmpty ? "Stop \(sv.command)?" : "Stop the dev server on \(sv.ports.map { ":\($0)" }.joined(separator: ", "))?", "\(sv.command) (pid \(sv.id)) in \(sv.folder) gets SIGTERM, then SIGKILL if it's still running after 4 seconds.", button: "Stop server", destructive: true) else { return }
        stoppingServers.insert(sv.id)
        defer { stoppingServers.remove(sv.id) }
        do {
            try await API.post("/api/servers/\(sv.id)/stop")
            say("Stopped \(label)")
        } catch {
            say("Couldn't stop \(label): \(error.localizedDescription)", bad: true)
        }
        await load("ports")
    }

    // MARK: polling and streaming (Polling.swift, Streaming.swift)

    @ObservationIgnored var readAt: [String: Date] = [:]
    @ObservationIgnored var failures: [String: Int] = [:]
    /// Since when no Bridge window has been on screen: what's held for chats
    /// nobody can see is let go after a while (Polling.swift).
    @ObservationIgnored var hiddenSince: Date?
    @ObservationIgnored var memoryPressure: DispatchSourceMemoryPressure?

    /// Deltas received per run since its last snapshot, for replay over a
    /// snapshot fetched mid-stream (one taken before them doesn't hold them).
    @ObservationIgnored var deltaLog: [String: [JSON]] = [:]
    /// Runs to re-fetch on the next refresh, and whether their task too.
    @ObservationIgnored var staleRuns: [String: Bool] = [:]
    @ObservationIgnored var runOrder: [String] = []
    @ObservationIgnored var loadingOlder: Set<String> = []
    @ObservationIgnored var prefetching: Set<String> = []

    // MARK: sessions

    /// A worker's chat in the focused pane; an orchestrator opens in the panel.
    /// A chat of another project takes the page there first, so it opens in its
    /// own project's panes (Layouts.swift).
    func open(_ id: String) {
        if isOrchestratorRun(id) { return showOrchestrator(project(ofOrchestrator: id), focus: false) }
        if let p = projectOf(id) { enterProject(p, keepRoute: true) }
        placeInPanes(id)
        route = .session(id)
        guard openId != id else { return }
        openId = id
        openTask = taskCache[id] ?? .null
        Task {
            await refreshOpen()
            // Passed on the way to another chat: leaving it marked it seen
            // (`route`), and its neighbours aren't the next ones any more.
            guard openId == id else { return }
            _ = try? await API.post("/api/runs/\(API.q(id))/seen")
            // ⌥⌘↑/↓ step to these: loaded before they're asked for.
            let order = projectChats
            if let i = order.firstIndex(of: id) {
                for j in [i - 1, i + 1] where order.indices.contains(j) { prefetch(order[j]) }
            }
        }
    }

    /// Every result is checked against the chat that asked for it: switching
    /// chats mid-request must never show one chat's run or report in another.
    func refreshOpen(task: Bool = true) async {
        let id = openId
        guard !id.isEmpty, let r = await read(id), id == openId else { return }
        adopt(id, r)
        await refreshPanes()
        guard task else { return }
        let kind = runData(id)["kind"].string
        guard kind == "task" || kind == "slack" || kind.isEmpty else { return }
        let task = (try? await API.get("/api/tasks/\(API.q(id))")) ?? .null
        if id == openId { openTask = task; taskCache[id] = task }
    }

    @discardableResult
    func send(_ text: String, to id: String, mode: SendMode = .steer) async -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        let orchestrator = sessions.first(where: { $0.id == id })?.isOrchestrator == true
        if t == "/clear", orchestrator { return await clearChat(id) }
        let words = t.split(separator: " ")
        if orchestrator, words.first == "/brief", words.count <= 2 {
            let since = words.count == 2 ? String(words[1]) : "8h"
            if since.range(of: #"^\d{1,3}[mhd]$"#, options: .regularExpression) != nil { await brief(id, since: since); return true }
        }
        let live = inTurn(id)
        var ok = false
        await act {
            // Idle: every mode is a plain send (queued if a turn starts first).
            let m = live ? mode.rawValue : "queue"
            let out = try await API.post("/api/runs/\(API.q(id))/followup", ["text": t, "mode": m])
            ok = true
            if live, mode == .steer, out["queued"].bool { self.say("Queued: this agent can't take a message mid-turn") }
        }
        await refreshOpen()
        return ok
    }

    /// `text`: a message the call would send, as you edited it (server/asks.js `message`).
    func answer(run: String, askId: String, behavior: String, message: String = "", answers: [String: String]? = nil, always: Bool = false, text: String? = nil) async {
        var body: [String: Any] = ["askId": askId, "behavior": behavior, "message": message]
        if let answers { body["answers"] = answers }
        if always { body["always"] = true }
        if let text { body["text"] = text }
        await act { try await API.post("/api/runs/\(API.q(run))/answer", body) }
        await refreshOpen()
    }

    func setOpts(_ id: String, _ patch: [String: Any]) async {
        await act { try await API.post("/api/runs/\(API.q(id))/opts", ["opts": patch]) }
        await refreshOpen()
    }

    /// Pick a chat's status by hand, or nil for Automatic (`POST
    /// /api/runs/:id/status`): a drag, Properties › Status, Set Status.
    /// Shown at once; the runs broadcast brings the server's answer.
    /// `unpin`: dragged out of Pinned, which the same write undoes, so the
    /// card moves once.
    func move(_ id: String, to status: ChatStatus?, unpin: Bool = false) async {
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            var o = sessions[i].j.object
            o["pick"] = .str(status?.rawValue ?? "")
            o["status"] = .str((status ?? sessions[i].statusAuto).rawValue)
            if status != nil { o["statusFrom"] = .str("manual") }
            if unpin { o["pinned"] = .bool(false) }
            withAnimation(M.snappy) { sessions[i] = Session(j: .obj(o)) }
        }
        var body: [String: Any] = ["status": status?.rawValue ?? ""]
        if unpin { body["pinned"] = false }
        await act { try await API.post("/api/runs/\(API.q(id))/status", body) }
    }

    func stop(_ id: String) async { await act { try await API.post("/api/runs/\(API.q(id))/stop") } }
    /// A Stuck card's Stop: only the turn it showed (`turn`, its reply's id); one that started since is left running.
    func stop(_ id: String, turn: String) async { await act { try await API.post("/api/runs/\(API.q(id))/stop", ["turn": turn]) } }
    func start(_ id: String) async { await act { try await API.post("/api/runs/\(API.q(id))/start") } }

    /// Every Archive goes through the dialog: it asks the server what the
    /// chat's worktree holds, then offers to delete it along with archiving.
    func confirmArchive(_ id: String) {
        archiveAsk = ArchiveAsk(id: id, title: sessions.first { $0.id == id }?.title ?? "Session")
        Task {
            let w = (try? await API.get("/api/runs/\(API.q(id))/archive"))?["worktree"] ?? JSON.null
            guard archiveAsk?.id == id else { return }
            archiveAsk?.fill(w)
        }
    }

    /// Archive a chat (its open questions and to-dos are dismissed; the chat
    /// is kept), optionally deleting the worktree Bridge made for it, or bring
    /// it back. Use `confirmArchive` to archive from the UI. The chat moves at
    /// once and the server's part (deleting a worktree can take minutes) runs
    /// behind it: only a failure comes back, with the chat put back.
    func setArchived(_ id: String, _ on: Bool, deleteWorktree: Bool = false, force: Bool = false) async {
        let title = sessions.first { $0.id == id }?.title ?? "Session"
        let short = "\u{201C}\(title.count > 40 ? String(title.prefix(39)) + "…" : title)\u{201D}"
        markArchived(id, on)
        if on {
            // Off the archived chat only; the board stays the board.
            if case .session(let r) = route, r == id { navigate(.sessions) }
            if openId == id { openId = "" }
            forgetPanes(of: id)
            dropFromLayouts(id)
            say("Archived \(short)\(deleteWorktree ? "; deleting its worktree" : ""). Find it under Sessions › Archived")
        } else {
            say("Unarchived \(short)")
        }
        do {
            _ = try await API.request("POST", "/api/runs/\(API.q(id))/archive", ["archived": on, "deleteWorktree": deleteWorktree, "force": force], timeout: 600)
        } catch {
            markArchived(id, !on)
            say("Couldn't \(on ? "archive" : "unarchive") \(short): \(error.localizedDescription)", bad: true)
        }
    }

    private func markArchived(_ id: String, _ on: Bool) {
        guard let i = sessions.firstIndex(where: { $0.id == id }) else { return }
        var o = sessions[i].j.object
        o["archived"] = .bool(on)
        o["archivedAt"] = .num(on ? Date().timeIntervalSince1970 : 0)
        withAnimation(M.snappy) { sessions[i] = Session(j: .obj(o)) }
    }

    /// The chat page's focused worker, if one is open.
    var focusedWorker: String? {
        guard isChatRoute, !openId.isEmpty, !isOrchestratorRun(openId) else { return nil }
        return openId
    }

    /// Who Explain and Summary from a key, a menu or ⌘K ask: the chat whose
    /// composer has the keys (a worker itself, an orchestrator for its own
    /// scope), else the focused worker, else the page's project orchestrator.
    enum AskTarget: Equatable { case chat(String), orchestrator(String) }
    var askTarget: AskTarget {
        if let c = composerFocus { return isOrchestratorRun(c) ? .orchestrator(c) : .chat(c) }
        if let w = focusedWorker { return .chat(w) }
        return .orchestrator(orchestratorId(contextProject ?? panelProject))
    }

    /// The project an orchestrator chat belongs to: Default's is "orchestrator".
    func projectOf(orchestrator run: String) -> String {
        run.hasPrefix("orchestrator-") ? String(run.dropFirst("orchestrator-".count)) : AppModel.rootId
    }

    /// What an orchestrator's Explain and Summary cover, in words: its
    /// project's work, or every project's for Default's.
    func askScope(_ orchestrator: String) -> String {
        let pid = projectOf(orchestrator: orchestrator)
        if pid == AppModel.rootId { return "every project" }
        return project(pid).map { "the \($0.name) project" } ?? "this project"
    }

    /// Explain: the orchestrator explains the work in its own scope in plain
    /// words (after its turn, if one runs).
    func explain(orchestrator: String) async {
        await act {
            let out = try await API.post("/api/explain", ["orchestrator": orchestrator])
            self.open(out["runId"].nonEmpty ?? orchestrator)
            if out["queued"].bool { self.say("Queued: the orchestrator explains \(self.askScope(orchestrator)) when its current turn ends") }
            await self.refreshOpen()
        }
    }

    /// A chat's own Explain or Summary, asked in it as your message (queued
    /// behind a running turn): it explains itself, or says where its work stands.
    func ask(_ chat: String, explain: Bool) async {
        await act { try await API.post(explain ? "/api/explain" : "/api/brief", ["runId": chat]) }
        await refreshOpen()
    }

    /// Summary: the server gathers where things stand in the orchestrator's
    /// scope and the catch-up of the last `since`, and hands it to it in one turn.
    func brief(_ orchestrator: String, since: String = "8h") async {
        await act {
            let out = try await API.post("/api/brief", ["since": since, "orchestrator": orchestrator])
            self.open(out["runId"].nonEmpty ?? orchestrator)
            if out["queued"].bool { self.say("Queued: the orchestrator sums up \(self.askScope(orchestrator)) when its current turn ends") }
            await self.refreshOpen()
        }
    }

    /// Start an orchestrator over: its transcript and agent session go, the
    /// chat stays. Asks first; there's no undo. A Terminal tab resuming the
    /// old session closes with it.
    @discardableResult
    func clearChat(_ id: String) async -> Bool {
        guard confirm("Clear the orchestrator's chat?", "Every message goes and its next turn starts a fresh session. Workers and their tasks aren't touched.", button: "Clear chat", destructive: true) else { return false }
        var ok = false
        await act {
            try await API.post("/api/runs/\(API.q(id))/clear")
            ok = true
            if self.terminalTabs.contains(id) { self.closeTerminalTab(id) }
            self.say("Cleared the orchestrator's chat")
        }
        await refreshOpen()
        return ok
    }

    // MARK: retry, fork, resume

    /// "a.swift, b.js and 3 more": the files a rewind would touch, for its alert.
    private static func fileList(_ p: JSON) -> String {
        let names = p["files"].array.prefix(3).map { ($0["path"].string as NSString).lastPathComponent }
        let more = p["count"].int - names.count
        return names.joined(separator: ", ") + (more > 0 ? " and \(more) more" : "")
    }

    /// Redo a prompt (or the prompt behind a reply) from where it was sent.
    /// Asks only what it has to: whether to put back the files changed since
    /// (when any did), else whether to drop the later prompts (when any).
    func retry(_ runId: String, message: String) async {
        await act {
            let p = try await API.get("/api/runs/\(API.q(runId))/rewind?message=\(API.q(message))")
            let later = p["later"].int, count = p["count"].int, commits = p["commits"].int
            let drops = later > 0 ? " The \(Fmt.plural(later, "later prompt")) and \(later == 1 ? "its reply leave" : "their replies leave") this chat." : ""
            var revert = false
            if count > 0 {
                let a = NSAlert()
                a.messageText = "Put back the files it changed?"
                a.informativeText = "Since this prompt, \(Fmt.plural(count, "file")) changed: \(Self.fileList(p)). Reverting puts every one back as it was before it ran, changes you made yourself included.\(commits > 0 ? " The \(Fmt.plural(commits, "commit")) made since stay on the branch." : "")\(drops)"
                a.addButton(withTitle: "Revert and retry")
                a.addButton(withTitle: "Keep files and retry")
                a.addButton(withTitle: "Cancel")
                let r = a.runModal()
                guard r != .alertThirdButtonReturn else { return }
                revert = r == .alertFirstButtonReturn
            } else if later > 0 {
                guard confirm("Retry from here?", String(drops.dropFirst()), button: "Retry") else { return }
            }
            let out = try await API.post("/api/runs/\(API.q(runId))/retry", ["message": message, "revert": revert])
            if out["queued"].bool { self.say("Queued: it retries once Bridge's server has restarted") }
        }
        await refreshOpen()
    }

    /// A worker's chat carried on as a new one in its own worktree, from
    /// `message` (the end when empty). From an earlier point whose files have
    /// changed since, asks which files the fork starts with.
    func fork(_ runId: String, message: String = "") async {
        await act {
            var files = "now"
            if !message.isEmpty {
                let p = try await API.get("/api/runs/\(API.q(runId))/rewind?message=\(API.q(message))&mode=fork")
                if p["count"].int > 0 {
                    let a = NSAlert()
                    a.messageText = "Which files should the fork start with?"
                    a.informativeText = "Since this point, \(Fmt.plural(p["count"].int, "file")) changed: \(Self.fileList(p)). The fork gets a worktree of its own either way; this chat keeps its files."
                    a.addButton(withTitle: "As they are now")
                    a.addButton(withTitle: "As they were then")
                    a.addButton(withTitle: "Cancel")
                    let r = a.runModal()
                    guard r != .alertThirdButtonReturn else { return }
                    if r == .alertSecondButtonReturn { files = "then" }
                }
            }
            let out = try await API.post("/api/runs/\(API.q(runId))/fork", ["message": message, "files": files])
            self.open(out["taskId"].string)
            self.focusComposer += 1
            self.say(out["branch"].nonEmpty.map { "Forked onto \($0): your next message carries on" } ?? "Forked: your next message carries on")
        }
    }

    /// Carry on after a turn that stopped or failed partway, or a stuck one
    /// still running (Inbox › Stuck: it's stopped first), with an optional note.
    func resume(_ runId: String, note: String = "", turn: String = "") async {
        var body: [String: Any] = [:]
        if !note.isEmpty { body["note"] = note }
        if !turn.isEmpty { body["turn"] = turn }
        await act { try await API.post("/api/runs/\(API.q(runId))/resume", body) }
        await refreshOpen()
    }

    /// Leave a stuck turn running: Inbox › Stuck doesn't list it again.
    func dismissStuck(_ runId: String, turn: String) async {
        await act { try await API.post("/api/inbox/stuck", ["runId": runId, "action": "dismiss", "turn": turn]) }
    }

    /// A hung turn's command (Inbox › Stuck, the strip): its own processes
    /// stop, the call fails and the turn goes on.
    func stopCommand(_ runId: String, turn: String) async {
        await act { try await API.post("/api/inbox/stuck", ["runId": runId, "action": "stop-command", "turn": turn]) }
    }

    // MARK: creating work

    func askOrchestrator(_ text: String) async {
        await act {
            try await API.post("/api/runs/orchestrator/followup", ["text": text, "mode": "queue"])
            self.say("Sent to the orchestrator")
        }
    }

    func startIssue(_ issue: Issue, agent: AgentKind? = nil) async {
        guard !starting.contains(issue.key) else { return }
        starting.insert(issue.key)
        defer { starting.remove(issue.key) }
        await postIssue(issue, agent: agent)
    }

    private func postIssue(_ issue: Issue, branch: String? = nil, agent: AgentKind? = nil) async {
        let brief = [
            "Linear issue \(issue.key): \(issue.title)", issue.url, "",
            issue.description.isEmpty ? "(no description)" : issue.description, "",
            "Read the issue and its comments through the Linear connector before starting. Build it, verify it, and open a PR that references the issue key.",
        ].joined(separator: "\n")
        var body: [String: Any] = ["title": "\(issue.key) \(issue.title)", "brief": brief, "wait": false]
        let br = branch ?? issue.branch
        if !br.isEmpty { body["branch"] = br }
        if let agent { body["opts"] = ["agent": agent.rawValue] }
        do {
            let out = try await API.post("/api/tasks", body)
            if !out["branch"].string.isEmpty { say("Worker started on \(out["branch"].string)") }
            open(out["taskId"].string)
        } catch {
            // Linear's branch already exists here: let the server name one.
            if error.localizedDescription.contains("already exists"), branch == nil, !issue.branch.isEmpty {
                await postIssue(issue, branch: "", agent: agent)
            } else {
                say(error.localizedDescription, bad: true)
            }
        }
    }

    // MARK: inbox + settings

    func decide(_ id: String, action: String, answer: String = "") async {
        await act { try await API.post("/api/decisions/\(API.q(id))", ["action": action, "answer": answer]) }
    }

    func tickOff(_ t: JSON) async {
        let key = t["key"].string, text = (t["question"].nonEmpty ?? t["text"].string).replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "`", with: "")
        let short = "\u{201C}\(text.count > 48 ? String(text.prefix(47)) + "…" : text)\u{201D}"
        do {
            try await API.post("/api/todos/done", ["key": key])
            say("Done: \(short)", action: ToastAction(label: "Undo") { [weak self] in
                Task { await self?.act { try await API.post("/api/todos/undo", ["key": key]) } }
            })
        } catch {
            say(error.localizedDescription, bad: true)
        }
    }

    /// False when the server refused it (said in a toast).
    @discardableResult func saveConfig(_ patch: [String: Any]) async -> Bool {
        do {
            try await API.post("/api/config", patch)
            if let s = try? await API.get("/api/state") { applyState(s) }
            return true
        } catch {
            say(error.localizedDescription, bad: true)
            return false
        }
    }

    // MARK: feedback

    func act(_ work: @escaping () async throws -> Void) async {
        do { try await work() } catch { say(error.localizedDescription, bad: true) }
    }

    func say(_ text: String, bad: Bool = false, action: ToastAction? = nil) {
        toast = text
        toastBad = bad
        toastAction = action
        toastN += 1
        let n = toastN
        Task {
            try? await Task.sleep(nanoseconds: action == nil ? 3_200_000_000 : 8_000_000_000)
            if toastN == n { toast = nil; toastAction = nil }
        }
    }

    // MARK: notifications + badge

    var canNotify: Bool { Bundle.main.bundleIdentifier != nil && Bundle.main.bundlePath.hasSuffix(".app") }

    func requestNotifications() {
        guard canNotify else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    /// `ask`: the ask a click brings into view in its chat's composer (`openAsk`).
    func notify(title: String, body: String, runId: String, page: String = "", id: String = "", ask: String = "") {
        guard canNotify else { return }
        if NSApp.isActive, !runId.isEmpty, openId == runId { return }
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        c.sound = .default
        c.userInfo = ["runId": runId, "page": page, "askId": ask]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id.isEmpty ? "ask-\(runId)" : id, content: c, trigger: nil))
    }

    /// One notification for new Inbox items: a question under `ask-<chat>`, which
    /// Mark All as Read takes back with the rest, or a chat's to-dos.
    func notifyItem(kind: String, taskId: String, title: String, texts: [String]) {
        guard let first = texts.first else { return }
        let from = title.isEmpty ? "A session" : title
        let head = kind == "todo" ? (texts.count == 1 ? "To-do from \(from)" : "\(texts.count) to-dos from \(from)") : "\(from) asks you"
        notify(title: head, body: texts.count == 1 ? first : texts.joined(separator: "\n"), runId: taskId, id: kind == "todo" ? "todo-\(taskId)" : "ask-\(taskId)")
    }

    @ObservationIgnored private var badgeShown: Int? = nil

    func updateBadge() {
        let n = showBadge ? needsCount : 0
        guard n != badgeShown else { return }
        badgeShown = n
        NSApp?.dockTile.badgeLabel = n > 0 ? "\(n)" : nil
    }
}

/// A Linear issue or Slack thread link in New task's text, found as the server
/// finds it (store.js `linkIn`): the first issue, else the first thread (a
/// channel's link is none). `key` is the issue's ("WEB-131"), "" for a thread;
/// `alone` when the text is only the link.
struct TaskLink: Equatable {
    let key: String
    let alone: Bool
    var slack: Bool { key.isEmpty }

    static func find(in text: String) -> TaskLink? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let issue = t.range(of: #"https://linear\.app/[\w-]+/issue/[A-Za-z][A-Za-z0-9]*-\d+(/[\w-]*)?[^\s<>|()\[\]"'`]*"#, options: .regularExpression)
        guard let r = issue ?? t.range(of: #"https://[\w.-]*slack\.com/archives/[A-Z0-9]+/p\d{16}(\?[^\s<>|()\[\]"'`]*)?"#, options: .regularExpression) else { return nil }
        let url = String(t[r]).replacingOccurrences(of: #"[.,;:!?]+$"#, with: "", options: .regularExpression)
        var rest = t
        if let u = rest.range(of: url) { rest.removeSubrange(u) }
        let tail = url.components(separatedBy: "/issue/").last ?? ""
        let key = issue == nil ? "" : tail.range(of: #"^[A-Za-z][A-Za-z0-9]*-\d+"#, options: .regularExpression).map { tail[$0].uppercased() } ?? ""
        return TaskLink(key: key, alone: rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
}
