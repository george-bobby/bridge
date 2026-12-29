import Foundation
import Observation
import SwiftUI
import UserNotifications

// MARK: - Typed views over the payloads

struct Session: Identifiable, Hashable {
    let j: JSON
    var id: String { j["runId"].string }
    var kind: String { j["kind"].string }
    var isTask: Bool { kind == "task" }
    var isOrchestrator: Bool { kind == "orchestrator" }
    var task: JSON { j["task"] }
    var taskStatus: String { task["status"].string }
    var branch: String { task["branch"].string }
    var title: String { (isTask ? task["title"].nonEmpty : nil) ?? j["title"].nonEmpty ?? j["who"].nonEmpty ?? "Session" }
    var who: String { j["who"].string }
    var channel: String { j["channel"].string }
    var text: String { j["text"].string }
    var lastText: String { j["lastText"].string }
    var action: String { j["action"].string }
    var prUrl: String { j["prUrl"].string }
    var linearUrl: String { j["linearUrl"].string }
    /// Every PR it links, its own first, then its Linear issue's (server/status.js), less the ones you removed.
    var prUrls: [String] { j["prUrls"].array.map(\.string) }
    /// The links you set by hand: `prs`, `hidden`, and `linear` ("" removed; absent follows the work).
    var links: JSON { j["links"] }
    var linearSet: Bool { !links["linear"].isNull }
    var permalink: String { j["permalink"].string }
    /// Where it stands, decided once by the server (server/status.js) and
    /// read everywhere: the sidebar, the board, the list, Home, ⌘K, Properties.
    var status: ChatStatus { ChatStatus(rawValue: j["status"].string) ?? .done }
    /// The status you picked by hand; nil follows its work.
    var pick: ChatStatus? { ChatStatus(rawValue: j["pick"].string) }
    /// What Automatic (or Follow Linear) would give.
    var statusAuto: ChatStatus { ChatStatus(rawValue: j["statusAuto"].string) ?? status }
    /// Its status came from its Linear issue.
    var fromLinear: Bool { j["statusFrom"].string == "linear" }
    /// Linear's own name for its issue's state ("In Review", "Code Review"), when the feed has the issue.
    var linearState: String { j["linearState"].string }
    var pinned: Bool { j["pinned"].bool }
    var archived: Bool { j["archived"].bool }
    var archivedAt: Double { j["archivedAt"].double }
    var project: String { j["project"].string }
    var updatedAt: Double { j["updatedAt"].double }
    var createdAt: Double { j["createdAt"].double }
    var worked: Bool { j["worked"].bool }
    /// Done because its work ended, not just never started (server/status.js `finished`).
    var finished: Bool { j["finished"].bool }
    /// Brought back from the archive by hand: Hide Done chats and auto-archive leave it alone.
    var restored: Bool { j["restored"].bool }
    var unread: Bool { j["unread"].bool }
    var askedFor: String { j["askedFor"].string }
    var statusLine: String { task["declared"]["text"].nonEmpty ?? task["phase"].string }
    var worktree: String { task["worktree"].nonEmpty ?? j["workdir"].string }
    var prNumber: String {
        guard let r = prUrl.range(of: #"/pull/(\d+)"#, options: .regularExpression) else { return "" }
        return String(prUrl[r].dropFirst(6))
    }
    var snippet: String {
        let s = isTask ? (lastText.isEmpty ? text : lastText) : text
        return Session.plain(Session.preview(s))
    }

    /// Text without the attachment lines the composer adds, a pasted file path
    /// on its own line or a Markdown heading (a brief's repeats its title): a
    /// preview shows the words, never a saved file's path.
    static func preview(_ s: String) -> String {
        guard s.contains("/") || s.contains("#") else { return s }
        return Memo.string(Memo.plain, "preview:" + s) {
            s.split(separator: "\n", omittingEmptySubsequences: false).filter { line in
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.hasPrefix("[Attached ") || t.hasPrefix("[Referenced session ") { return false }
                if t.range(of: #"^#{1,6} "#, options: .regularExpression) != nil { return false }
                return t.range(of: #"^["']?(file://|~/|/)\S.*\.[A-Za-z0-9]{1,5}["']?$"#, options: .regularExpression) == nil
            }.joined(separator: "\n")
        }
    }

    /// The Linear key this session is about (server/status.js: a link you set,
    /// its own link, its branch, title or first message); "" in a project off Linear.
    var issueKey: String { j["issueKey"].string }

    /// Slack mrkdwn to plain text: `<url|label>` to label, `<@U123>` dropped.
    /// Five regex passes, memoised: every sidebar row and card calls it per render.
    static func plain(_ s: String) -> String {
        Memo.string(Memo.plain, s) {
            var t = s.replacingOccurrences(of: #"<([^|>]+)\|([^>]+)>"#, with: "$2", options: .regularExpression)
            t = t.replacingOccurrences(of: #"<[@#!][^>]+>"#, with: "", options: .regularExpression)
            t = t.replacingOccurrences(of: #"<(https?://[^>]+)>"#, with: "$1", options: .regularExpression)
            t = t.replacingOccurrences(of: #"(\*\*|__|`)"#, with: "", options: .regularExpression)
            return t.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        }
    }
}

/// Small string-to-string caches for derived text that's pure in its input.
enum Memo {
    static let plain = make()
    static let urls = make()

    private static func make() -> NSCache<NSString, NSString> {
        let c = NSCache<NSString, NSString>()
        c.countLimit = 5000
        return c
    }

    static func string(_ cache: NSCache<NSString, NSString>, _ key: String, _ make: () -> String) -> String {
        let k = key as NSString
        if let hit = cache.object(forKey: k) { return hit as String }
        let v = make()
        cache.setObject(v as NSString, forKey: k)
        return v
    }
}

struct Project: Identifiable, Hashable {
    let j: JSON
    var id: String { j["id"].string }
    var name: String { j["name"].nonEmpty ?? id }
    var path: String { j["path"].string }
    /// Default: not a repo, the root folder general sessions run in.
    var root: Bool { j["root"].bool }
    /// Its workers' outcomes go to its orchestrator (`AppModel.setRelay`).
    var relay: Bool { j["relay"].bool }
    /// With relay on, its workers' routine reports go to its orchestrator too (on unless set off).
    var reports: Bool { j["reports"].isNull || j["reports"].bool }
    /// Its Linear team set to None: no tickets, no issue affordances on its sessions.
    var noLinear: Bool { j["linear"].string == "none" }
    var shortPath: String { path.hasPrefix(NSHomeDirectory()) ? "~" + path.dropFirst(NSHomeDirectory().count) : path }
}

struct Mention: Identifiable, Hashable {
    let j: JSON
    var id: String { j["ts"].string + j["channelId"].string }
    var who: String { j["who"].string }
    var avatar: String { j["avatar"].string }
    var channel: String { j["channel"].string }
    var text: String { j["text"].string }
    var permalink: String { j["permalink"].string }
    var user: String { j["user"].string }
    var ts: Double { j["ts"].double }
}

struct PullRequest: Identifiable, Hashable {
    let j: JSON
    var id: String { url }
    var url: String { j["url"].string }
    var number: Int { j["number"].int }
    var title: String { j["title"].string }
    var repo: String { j["repo"].string }
    var repoName: String { repo.split(separator: "/").last.map(String.init) ?? repo }
    var author: String { j["author"].string }
    var avatar: String { j["avatar"].string }
    var draft: Bool { j["draft"].bool }
    var state: String { j["state"].string }
    var review: String { j["review"].string }
    var checks: String { j["checks"].string }
    var mergeable: String { j["mergeable"].string }
    var branch: String { j["branch"].string }
    var additions: Int { j["additions"].int }
    var deletions: Int { j["deletions"].int }
    var comments: Int { j["comments"].int }
    var updatedAt: Double { Fmt.iso(j["mergedAt"].nonEmpty ?? j["updatedAt"].string) }
    var issueKey: String { j["issueKey"].string }
    var open: Bool { state == "OPEN" }
    var failing: Bool { checks == "FAILURE" || checks == "ERROR" }
    var running: Bool { checks == "PENDING" || checks == "EXPECTED" }
    var passCount: Int { j["checkCounts"]["pass"].int }
    var failCount: Int { j["checkCounts"]["fail"].int }
    var pendingCount: Int { j["checkCounts"]["pending"].int }
    var skippedCount: Int { j["checkCounts"]["skipped"].int }
    var stateLabel: String { state == "MERGED" ? "Merged" : state == "CLOSED" ? "Closed" : draft ? "Draft" : "Open" }
    var needsAttention: Bool { open && (failing || review == "CHANGES_REQUESTED" || mergeable == "CONFLICTING") }
}

struct PullList {
    let selected: Set<String>
    let open, attention, other, reviews, merged: [PullRequest]
    var total: Int { open.count + reviews.count + merged.count }

    init(selected: Set<String> = [], mine: [PullRequest] = [], reviews: [PullRequest] = [], merged: [PullRequest] = []) {
        func matching(_ rows: [PullRequest]) -> [PullRequest] {
            selected.isEmpty ? rows : rows.filter { selected.contains($0.repo) }
        }
        self.selected = selected
        open = matching(mine)
        self.reviews = matching(reviews)
        self.merged = matching(merged)
        attention = open.filter(\.needsAttention)
        other = open.filter { !$0.needsAttention }
    }
}

struct ChildIssue: Identifiable, Hashable {
    let j: JSON
    var id: String { key }
    var key: String { j["key"].string }
    var title: String { j["title"].string }
    var url: String { j["url"].string }
    var priority: Int { j["priority"].int }
    var state: String { j["state"].string }
    var stateType: String { j["stateType"].string }
    var stateColor: String { j["stateColor"].string }
    var assignee: String { j["assignee"].string }
    var assigneeAvatar: String { j["assigneeAvatar"].string }
    var mine: Bool { j["mine"].bool }
    var status: StatusKind { StatusKind.linear(type: stateType, name: state) }
}

struct Issue: Identifiable, Hashable {
    let j: JSON
    var id: String { key }
    var key: String { j["key"].string }
    var title: String { j["title"].string }
    var url: String { j["url"].string }
    var priority: Int { j["priority"].int }
    var priorityLabel: String { j["priorityLabel"].string }
    var branch: String { j["branch"].string }
    var state: String { j["state"].string }
    var stateType: String { j["stateType"].string }
    var stateColor: String { j["stateColor"].string }
    var statePos: Double { j["statePos"].double }
    /// The Slack thread the issue came from (an attachment or a link in its description).
    var slackUrl: String { j["slackUrl"].string }
    /// The GitHub PRs attached to the issue.
    var prs: [String] { j["prs"].array.map(\.string) }
    var team: String { j["team"].string }
    var project: String { j["project"].string }
    var cycle: Int? { j["cycle"].isNull ? nil : j["cycle"].int }
    var labels: [(String, String)] { j["labels"].array.map { ($0["name"].string, $0["color"].string) } }
    var description: String { j["description"].string }
    var updatedAt: Double { Fmt.iso(j["updatedAt"].string) }
    var assignee: String { j["assignee"].string }
    var assigneeAvatar: String { j["assigneeAvatar"].string }
    var parentKey: String { j["parent"]["key"].string }
    var parentTitle: String { j["parent"]["title"].string }
    var children: [ChildIssue] { j["children"].array.map(ChildIssue.init) }
    var childrenDone: Int { children.filter { $0.stateType == "completed" || $0.stateType == "canceled" }.count }
    var status: StatusKind { StatusKind.linear(type: stateType, name: state) }
    var active: Bool { stateType != "completed" && stateType != "canceled" }
}

struct DevServer: Identifiable, Hashable {
    let j: JSON
    var id: Int { j["pid"].int }
    var command: String { j["command"].string }
    var cwd: String { j["cwd"].string }
    var ports: [Int] { j["ports"].array.map(\.int) }
    var folder: String { cwd.split(separator: "/").suffix(3).joined(separator: "/") }
}

// MARK: - Statuses

/// Where a chat stands, in Linear's words (Needs you is Bridge's own), in the
/// order the board, the list and the sidebar show them after Pinned. The
/// server decides it (server/status.js `STATUSES`); this only names it.
enum ChatStatus: String, CaseIterable, Identifiable {
    case needs, progress, review, done
    var id: String { rawValue }
    var label: String {
        switch self {
        case .needs: return "Needs you"
        case .progress: return "In Progress"
        case .review: return "In Review"
        case .done: return "Done"
        }
    }
    /// In a menu (Set Status, the Details panel's Status), Title Case.
    var menuLabel: String { self == .needs ? "Needs You" : label }
    var kind: StatusKind {
        switch self {
        case .needs: return .attention
        case .progress: return .progress
        case .review: return .review
        case .done: return .done
        }
    }
}

/// The board's columns and the list's groups: your pinned chats (the
/// sidebar's Pinned), then each status for the rest.
enum Lane: Hashable, Identifiable {
    case pinned
    case status(ChatStatus)
    static let all: [Lane] = [.pinned] + ChatStatus.allCases.map { .status($0) }
    var id: String { label }
    var label: String {
        switch self {
        case .pinned: return "Pinned"
        case .status(let c): return c.label
        }
    }
}

let statusLabels: [String: String] = [
    "ready-for-review": "Ready", "needs-input": "Needs input", "blocked": "Blocked", "pushed-follow-up": "Pushed",
    "idle-without-report": "No report", "worker-gone": "Lost", "usage-limit": "Usage limit", "agent-error": "Agent error",
    "working": "Working", "retrying": "Retrying", "cleaned": "Cleaned up", "stopped": "Stopped", "idle": "Replied",
]

// MARK: - Routes

enum Route: Hashable {
    case home, inbox, slack, board, sessions, artifacts, pulls, linear, vercel, incidents, granola, datadog, modal, aws, memory, schedules, usage, settings
    /// New task: the composer as its own page, like a fresh chat.
    case compose
    case session(String)
    /// A project with no chat open: its empty page beside its orchestrator.
    case project(String)
    /// A project's Source Control (its checkout), beside its orchestrator.
    case git(String)

    var title: String {
        switch self {
        case .home: return "Home"
        case .inbox: return "Inbox"
        case .slack: return "Slack"
        case .usage: return "Usage"
        case .board: return "Board"
        case .sessions: return "Sessions"
        case .artifacts: return "Artifacts"
        case .pulls: return "GitHub"
        case .linear: return "Linear"
        case .vercel: return "Vercel"
        case .incidents: return "incident.io"
        case .granola: return "Granola"
        case .datadog: return "Datadog"
        case .modal: return "Modal"
        case .aws: return "AWS"
        case .memory: return "Memory"
        case .schedules: return "Schedules"
        case .settings: return "Settings"
        case .compose: return "New task"
        case .session: return "Session"
        case .project: return "Project"
        case .git: return "Source control"
        }
    }
}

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
    @ObservationIgnored private var planAt: (Int, Plan)?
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

    /// The agent's task list (Plan.swift): the to-do calls before the loaded
    /// messages, then theirs; read once per change rather than per render.
    var plan: Plan {
        let (r, lo, ix) = (run, from, index)
        if let (v, p) = planAt, v == version { return p }
        let p = Plan.replay(ix.plan.filter { $0.0 < lo }.map(\.1) + Plan.calls(r["messages"].array))
        planAt = (version, p)
        return p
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

/// The whole chat as `GET /api/runs/:id?rows=` indexes it: its prompts, the
/// to-do calls a replay of the task list needs, and its tasks, each with
/// the index of its message.
struct RunIndex {
    static let promptText = 200
    var prompts: [PromptRef] = []
    var plan: [(Int, String)] = []
    var tasks: [(Int, JSON)] = []

    init() {}
    init(_ r: JSON) {
        prompts = r["prompts"].array.map { PromptRef(index: $0["i"].int, id: $0["id"].string, ts: $0["ts"].double, text: $0["text"].string) }
        plan = r["plan"].array.map { ($0["i"].int, $0["raw"].string) }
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
    var running: Set<String> = []
    /// Running replies, including offscreen chats. A process can wait between
    /// turns, and a cached transcript can still show the previous reply.
    private(set) var turns: [String: JSON] = [:]
    func inTurn(_ id: String) -> Bool { turns[id] != nil }
    var awaiting: Set<String> = []
    var defaultWorkdir = ""
    var bridgeRoot = ""
    /// The server is the demo (`npm run demo`): snapshot pages that act (an update, a restart) act only on it.
    var demoServer = false
    var projects: [Project] = [] {
        didSet { if !projects.isEmpty, project(panelProject) == nil { panelProject = AppModel.rootId } }
    }
    /// The project the Board and Sessions show; nil is every project.
    var projectFilter: String? = nil
    /// The Sessions list shows archived chats instead of the live ones.
    var showArchived = false
    var composeProject: String? = nil

    var usage: JSON = .null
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
    /// The `stale` list Later was clicked on: the banner stays away until it changes.
    var restartLater: [String] = []
    var restartPlan: JSON? { connected && !restart["plan"].isNull ? restart["plan"] : nil }
    var serverStale: [String] { restart["stale"].array.map(\.string) }
    /// Settings' restart banner: something to apply, no restart under way, not put off.
    var restartOwed: Bool { !serverStale.isEmpty && serverStale != restartLater && restartPlan == nil }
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
    /// chat; the focused one is the route's session and `chatTab`.
    var panes: [Pane] = [Pane(run: "")]
    var focusedPane = 0
    /// The project the chat page is on (the open chat's, or the one picked in
    /// the sidebar): its orchestrator is the panel on the right (`ChatPage` in
    /// Panes.swift). The panel's share of the page's width and whether it's
    /// folded to a strip are kept across launches.
    var panelProject = AppModel.rootId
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
    @ObservationIgnored private var feedStamps: [String: String] = [:]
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
    @ObservationIgnored private var pullsGen = 0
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
    @ObservationIgnored private var boxes: [String: RunBox] = [:]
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

    func stepChat(_ delta: Int) {
        let order = chatOrder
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

    func openBrowser(_ runId: String, url: String) {
        let tab = BrowserTab(url: url)
        withAnimation(M.snappy) {
            browserTabs[runId, default: []].append(tab)
            chatTab = "web-\(tab.id)"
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

    private let events = EventStream()
    private var refreshPending = false
    private var startedServer = false
    private var lastStartAttempt = Date.distantPast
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
    func projectPick(_ id: String?, orchestrator: Bool = false) -> (agent: AgentKind, model: String) {
        let d = config["followup"], global = d["agent"].nonEmpty ?? "claude"
        let own = id.flatMap { project($0)?.j["agents"][orchestrator ? "orchestrator" : "worker"] } ?? .null
        let agent = own["agent"].nonEmpty ?? global
        return (AgentKind.of(agent), own["model"].nonEmpty ?? (agent == "claude" ? d["model"].string : own["agent"].nonEmpty == nil && agent == global ? d["agentModel"].string : ""))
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

    /// The chat page's project follows what it shows: the open chat's project,
    /// or the project page's.
    func followRoute() {
        let p: String?
        switch route {
        case .session(let id): p = sessions.first { $0.id == id }?.project
        case .project(let id), .git(let id): p = id
        default: p = nil
        }
        if let p, project(p) != nil, p != panelProject { panelProject = p }
    }

    /// A project picked in the sidebar or the panel: its latest chat, or its
    /// empty page when it has none, with its orchestrator beside it.
    func selectProject(_ pid: String) {
        if let s = sidebarSessions(in: pid).max(by: { $0.updatedAt < $1.updatedAt }) { return open(s.id) }
        route = .project(pid)
    }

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
    /// Default stays first: indexes here count it, the server's don't.
    func moveProject(_ id: String, to index: Int) async {
        let first = projects.first?.root == true ? 1 : 0
        guard let from = projects.firstIndex(where: { $0.id == id }), !projects[from].root, index >= first, index < projects.count, index != from else { return }
        var next = projects
        next.insert(next.remove(at: from), at: index)
        withAnimation(M.snappy) { projects = next }
        await updateProject(id, ["index": index - first])
    }
    func renameProject(_ p: Project) {
        let a = NSAlert()
        a.messageText = "Rename \(p.name)"
        if p.root { a.informativeText = "Default is where sessions that aren't in a project run. Leave the name empty to go back to “Default”." }
        let f = NSTextField(string: p.name)
        f.frame = NSRect(x: 0, y: 0, width: 260, height: 24)
        a.accessoryView = f
        a.addButton(withTitle: "Rename")
        a.addButton(withTitle: "Cancel")
        a.window.initialFirstResponder = f
        guard a.runModal() == .alertFirstButtonReturn else { return }
        let name = f.stringValue.trimmingCharacters(in: .whitespaces)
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
        let a = NSAlert()
        a.messageText = "Remove \(p.name) from Bridge?"
        a.informativeText = "Its sessions and files stay; it just leaves the sidebar."
        a.addButton(withTitle: "Remove")
        a.addButton(withTitle: "Cancel")
        if a.runModal() == .alertFirstButtonReturn { Task { await removeProject(p.id) } }
    }

    func removeProject(_ id: String) async {
        await act { try await API.delete("/api/projects/\(API.q(id))") }
        if projectFilter == id { projectFilter = nil }
        if route == .project(id) || route == .git(id) { selectProject(AppModel.rootId) }
    }

    func setProject(_ sessionId: String, _ projectId: String) async {
        if let i = sessions.firstIndex(where: { $0.id == sessionId }) {
            var o = sessions[i].j.object
            o["project"] = .str(projectId)
            withAnimation(M.snappy) { sessions[i] = Session(j: .obj(o)) }
        }
        await act { try await API.post("/api/runs/\(API.q(sessionId))/project", ["project": projectId]) }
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
            if restart { await self.restartServer() } else { self.say("Saved to .env. Restart the server to apply it") }
            ok = true
        }
        return ok
    }

    /// Once no turn is running (new ones wait for it), or `now`, cutting them off.
    func restartServer(now: Bool = false) async {
        do {
            let plan = try await API.post("/api/restart", now ? ["now": true] : [:])["plan"]
            let n = plan["waiting"].array.count
            say(now || n == 0 ? "The server is restarting" : "The server restarts once \(n) chat\(n == 1 ? "" : "s") finish\(n == 1 ? "es" : "")")
        } catch {
            say("Couldn't restart the server: \(error.localizedDescription)", bad: true)
        }
    }

    func cancelRestart() async {
        _ = try? await API.delete("/api/restart")
        say("Restart called off: held turns start now")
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
        var lines: [String] = []
        if plan["merge"].bool {
            let n = plan["behind"].int
            lines.append("Pulls \(n) new commit\(n == 1 ? "" : "s") into \(bridgeRoot).")
        } else if !plan["reason"].string.isEmpty {
            lines.append("Git left alone: \(plan["reason"].string).")
        }
        switch plan["install"].string {
        case "dmg": lines.append("Downloads Bridge-\(plan["latest"].string).dmg and replaces this app.")
        case "build": lines.append("The app will be rebuilt.")
        default: lines.append("The app is already up to date.")
        }
        if plan["restart"].bool {
            let mid = sessions.filter { running.contains($0.id) }.map { sessionTitle($0.id) }
            lines.append(mid.isEmpty
                ? "The server will restart; no chat is mid-turn."
                : "The server will restart once \(mid.count == 1 ? "this chat finishes its turn" : "these \(mid.count) chats finish their turns"): \(mid.joined(separator: ", ")). New turns wait for it.")
        } else if !plan["serverUp"].bool {
            lines.append("The server stays down.")
        } else {
            lines.append(serverStale.isEmpty ? "The server keeps running." : "The server keeps running; \(serverStale.joined(separator: " and ")) changed since it started, which a restart applies.")
        }
        let a = NSAlert()
        let newer = plan["newer"].bool
        a.messageText = newer ? "Update to v\(plan["latest"].string)?" : "Restart Bridge's server?"
        a.informativeText = (newer ? "You're on v\(AppModel.version). " : "You're on the latest release, v\(AppModel.version), but the server needs a restart. ") + lines.joined(separator: " ") + accessLine(plan)
        a.addButton(withTitle: newer ? "Update and relaunch" : "Restart and relaunch")
        a.addButton(withTitle: "Cancel")
        if a.runModal() == .alertFirstButtonReturn { update(plan) }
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
                        if step == "reopen" { NSApp.terminate(nil) }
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
        let a = NSAlert()
        a.messageText = sv.ports.isEmpty ? "Stop \(sv.command)?" : "Stop the dev server on \(sv.ports.map { ":\($0)" }.joined(separator: ", "))?"
        a.informativeText = "\(sv.command) (pid \(sv.id)) in \(sv.folder) gets SIGTERM, then SIGKILL if it's still running after 4 seconds."
        a.addButton(withTitle: "Stop server")
        a.addButton(withTitle: "Cancel")
        a.buttons.first?.hasDestructiveAction = true
        guard a.runModal() == .alertFirstButtonReturn else { return }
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

    // MARK: lifecycle

    func boot() {
        requestNotifications()
        Awake.set(keepAwake)
        events.start({ [weak self] name, data in self?.handle(name, data) }, onConnect: { [weak self] up in
            guard let self else { return }
            self.connected = up
            if up {
                self.everConnected = true
                self.startedServer = false
                self.serverError = ""
                Task { await self.loadAll() }
                // A restart sends no `mobile` event: Settings › Mobile reads the browser Inbox again.
                Task { await ConnectStore.shared.load() }
            } else if !self.startedServer && Date().timeIntervalSince(self.lastStartAttempt) > 15 {
                self.startedServer = true
                self.lastStartAttempt = Date()
                self.startServer()
            }
        })
        Task {
            while true {
                try? await Task.sleep(for: .seconds(5))
                pollDue()
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.pollDue() }
        }
    }

    // MARK: polling

    /// Seconds between reads of each feed while Bridge is on screen: about each
    /// one's server cache, longer for what changes slowly or costs CLI runs.
    static let pollEvery: [String: Double] = ["ports": 15, "pulls": 60, "linear": 120, "vercel": 60, "incidents": 60, "datadog": 120, "granola": 300, "modal": 180, "aws": 300, "slack": 120, "usage": 240]
    @ObservationIgnored private var readAt: [String: Date] = [:]
    @ObservationIgnored private var failures: [String: Int] = [:]

    /// GitHub and Linear always (every session's column reads them), the other sources while they're in the sidebar.
    private func polled(_ feed: String) -> Bool {
        switch feed {
        case "ports", "pulls", "linear", "usage": return true
        default: return SourceKind(rawValue: feed).map(sourceShown) ?? false
        }
    }

    /// Reads every feed that's due, never while no Bridge window is on screen.
    /// A failing feed waits twice as long per failure (up to 16×). Runs every
    /// few seconds and when Bridge comes to the front, so coming back catches
    /// up on whatever went stale.
    func pollDue() {
        guard NSApp.occlusionState.contains(.visible) else { return }
        let now = Date()
        for (feed, every) in Self.pollEvery where polled(feed) {
            let wait = every * Double(1 << min(failures[feed] ?? 0, 4))
            guard now.timeIntervalSince(readAt[feed] ?? .distantPast) >= wait else { continue }
            readAt[feed] = now
            Task {
                switch feed {
                case "slack": await loadSlack(quiet: true)
                case "usage": await loadUsage()
                default: await load(feed)
                }
            }
        }
    }

    /// When `feed` is next due: a read resets its clock, a failure backs it off.
    func feedRead(_ feed: String, ok: Bool) {
        readAt[feed] = Date()
        failures[feed] = ok ? 0 : (failures[feed] ?? 0) + 1
        reopenErrors(feed)
    }

    /// Point a downloaded app at the Bridge clone it runs the server from,
    /// then start it there (a fresh clone gets .env from .env.example).
    func chooseRoot() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.message = "Choose the folder you cloned Bridge into"
        panel.prompt = "Choose"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let fm = FileManager.default
        guard fm.isExecutableFile(atPath: url.appendingPathComponent("scripts/install.sh").path) else {
            serverError = "\(url.path) isn't a Bridge clone (no scripts/install.sh)."
            return
        }
        let env = url.appendingPathComponent(".env")
        if !fm.fileExists(atPath: env.path) {
            try? fm.copyItem(at: url.appendingPathComponent(".env.example"), to: env)
        }
        UserDefaults.standard.set(url.path, forKey: "bridge.root")
        needsRoot = false
        serverError = ""
        startedServer = true
        lastStartAttempt = Date()
        startServer()
    }

    /// Same path as `npm start`: launchd owns the server, so it outlives the app.
    /// It runs under this app's BridgeServer, so macOS asks for its privacy access as Bridge.
    private func startServer() {
        guard !API.root.isEmpty else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "cd \"$BRIDGE_ROOT\" && ./scripts/install.sh start"]
        p.environment = ProcessInfo.processInfo.environment.merging(["BRIDGE_ROOT": API.root, "BRIDGE_APP": API.appPath]) { $1 }
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        // A failed start allows another attempt (after a pause) instead of
        // leaving the app on "Starting Bridge…" for good.
        p.terminationHandler = { proc in
            let status = proc.terminationStatus
            Task { @MainActor in
                if status != 0 {
                    self.startedServer = false
                    self.serverError = "npm start failed (exit \(status)). See \(API.root)/logs/dashboard.err.log"
                }
            }
        }
        do { try p.run() } catch {
            startedServer = false
            serverError = "Couldn't run npm start: \(error.localizedDescription)"
        }
    }

    /// On connecting: what the live stream doesn't carry (it opens with the
    /// state, the sessions and the Inbox). ⌘R and ⇧⌘R are `reload` (Reload.swift).
    func loadAll() async {
        Task { await loadSlack() }
        Task { await loadUsage() }
        Task { await loadAgents() }
        await loadSources(refresh: false)
        if !openId.isEmpty { await refreshOpen() }
        await refreshPanes(all: true)
        updateBadge()
    }

    func loadAgents(refresh: Bool = false) async {
        do {
            agentCatalog = try await API.get(refresh ? "/api/agents?refresh=1" : "/api/agents")
            agentCatalogError = ""
        } catch {
            agentCatalogError = error.localizedDescription
        }
    }

    func loadSources(refresh: Bool) async {
        await withTaskGroup(of: Void.self) { g in
            for feed in Self.pollEvery.keys where polled(feed) && feed != "slack" && feed != "usage" {
                g.addTask { await self.load(feed, refresh: refresh) }
            }
        }
    }

    func load(_ name: String, refresh: Bool = false) async {
        if loading.contains(name) { return }
        loading.insert(name)
        defer { loading.remove(name) }
        let account = name == "pulls" ? pullsAccount : "", gen = pullsGen
        let have = feedStamps[name] ?? ""
        let query = ["have=\(API.q(have))", refresh ? "refresh=1" : "", account.isEmpty ? "" : "account=\(API.q(account))"].filter { !$0.isEmpty }.joined(separator: "&")
        // The account changed while this feed was on its way: read the new one instead.
        let switched = { name == "pulls" && gen != self.pullsGen }
        do {
            // A CLI-login source runs its CLI a dozen times a load: a big Modal workspace takes over 30 seconds.
            let out = try await API.request("GET", "/api/sources/\(name)?\(query)", timeout: SourceKind(rawValue: name)?.cli == nil ? 30 : 120)
            if switched() { Task { await self.load(name) }; return }
            if out["same"].bool {
                // Mutating even a missing key invalidates every page observing errors.
                if errors[name] != nil { errors[name] = nil }
                feedRead(name, ok: true)
                return
            }
            // A stale answer must keep reporting the error until a good read.
            feedStamps[name] = out["stale"].nonEmpty == nil ? out["stamp"].nonEmpty : nil
            switch name {
            case "pulls": pulls = out
            case "linear": linear = out
            case "vercel": vercel = out
            case "incidents": incidents = out
            case "granola": granola = out
            case "datadog": datadog = out
            case "modal": modal = out
            case "aws": aws = out
            default: ports = out
            }
            errors[name] = out["stale"].nonEmpty
            feedRead(name, ok: errors[name] == nil)
        } catch {
            if switched() { Task { await self.load(name) }; return }
            errors[name] = error.localizedDescription
            feedRead(name, ok: false)
        }
    }

    func loadGithubAccounts(refresh: Bool = false) async {
        guard let out = try? await API.get("/api/github/accounts\(refresh ? "?refresh=1" : "")") else { return }
        let logins = out["accounts"].array.filter { $0["host"].string == "github.com" }.map { $0["login"].string }
        if logins != githubAccounts { githubAccounts = logins }
    }

    /// The GitHub page (and the PRs every chat links to) as one of gh's accounts, or `*` all of them, for this app session.
    func readPulls(as login: String) {
        guard login != pullsAccount else { return }
        pullsAccount = login
        pullsGen += 1
        Task { await load("pulls") }
    }

    /// Settings › Feeds › GitHub's default account ("" is every account); once
    /// saved, the GitHub page goes back to it (a refused pick leaves the page as it was).
    func setDefaultGithubAccount(_ login: String) async {
        guard await saveConfig(["harness": ["githubAccount": login]]) else { return }
        pullsAccount = ""
        pullsGen += 1
        await load("pulls")
    }

    private func applyState(_ s: JSON) {
        config = s["config"]
        running = Set(s["jobs"]["running"].array.map(\.string))
        awaiting = Set(s["jobs"]["awaiting"].array.map(\.string))
        defaultWorkdir = s["meta"]["workdir"].string
        bridgeRoot = s["meta"]["root"].string
        demoServer = s["meta"]["demo"].bool
        if !bridgeRoot.isEmpty {
            UserDefaults.standard.set(bridgeRoot, forKey: "bridge.root")
            needsRoot = false
        }
        projects = s["meta"]["projects"].array.map(Project.init)
        restart = s["restart"]
    }

    func handle(_ name: String, _ d: JSON) {
        switch name {
        case "state":
            applyState(d)
            turns = d["jobs"]["turns"].object
            postSuggestFocus()
        case "restart": restart = d
        case "runs":
            // Animate only when a row arrives, so the list makes room for it;
            // updates, moves and removals land at once, never sliding rows around.
            let next = d["runs"].array.map(Session.init)
            guard next != sessions else { break }
            let known = Set(sessions.map(\.id))
            if next.allSatisfy({ known.contains($0.id) }) { sessions = next } else { withAnimation(M.snappy) { sessions = next } }
            followRoute()
        case "jobs":
            let r = Set(d["running"].array.map(\.string)), a = Set(d["awaiting"].array.map(\.string))
            if r != running || a != awaiting { running = r; awaiting = a }
        case "inbox":
            let was = Self.askKeys(inbox)
            withAnimation(M.snappy) { inbox = d }
            // A chat on screen whose report asks moved (settled, released, dismissed) reads its cards again.
            for id in Set(was.symmetricDifference(Self.askKeys(d)).map { String($0.split(separator: " ")[0]) }) {
                if id == openId { scheduleRefresh(id, task: true) } else if paneRuns.contains(id) { Task { await loadTask(id) } }
            }
        case "projects": projects = d["projects"].array.map(Project.init)
        // A feed the server read again after its own write (a PR it opened, pushed to or merged).
        case "feed":
            let f = d["name"].string
            if Self.pollEvery[f] != nil, f != "slack", f != "usage" { Task { await load(f) } }
        case "mcp": MCPStore.shared.changed(d["agent"].string, live: paneRuns.union([openId]))
        case "upgrades": if UpgradeStore.shared.changed(d) { Task { await loadAgents(refresh: true) } }
        case "identity": identity = d
        case "mobile": ConnectStore.shared.changed(d)
        case "schedules": ScheduleStore.shared.changed(d)
        case "queue": withAnimation(M.snappy) { queues[d["runId"].string] = d["queue"].array }
        case "suggestion": suggestions[d["runId"].string] = Suggestion(msgId: d["msgId"].string, text: d["text"].string)
        case "delta":
            // Tokens stream at dozens a second: patched into the chat held
            // here, never a re-fetch, and no badge recount.
            onDelta(d)
            return
        case "message":
            let id = d["runId"].string, msg = d["message"]
            if msg["role"].string == "assistant", msg["state"].string == "running" {
                turns[id] = .obj(["id": msg["id"], "agent": msg["agent"]])
            }
            if id == openId || paneRuns.contains(id) {
                appendLocally(id, msg)
                scheduleRefresh(id, task: true)
            }
        case "run-updated":
            let id = d["runId"].string
            if id == openId || paneRuns.contains(id) { scheduleRefresh(id, task: true) }
        // Relay marks what its orchestrator handles `notify: false`.
        case "ask" where notifyAsks && (d["notify"].isNull || d["notify"].bool):
            notify(title: "\(d["who"].nonEmpty ?? "A session") needs you", body: d["summary"].nonEmpty ?? "Waiting on your answer", runId: d["runId"].string, ask: d["ask"]["id"].string)
        case "outcome":
            let st = d["status"].string, todos = d["todos"].array.map(\.string)
            // A report's new to-dos ride on its notification, or go alone when it sends none (relay on): relay can't do them.
            if notifyOutcomes, d["notify"].isNull || d["notify"].bool, ["needs-input", "blocked", "ready-for-review", "worker-gone", "usage-limit"].contains(st) || d["name"].string != "report" {
                let label = statusLabels[st] ?? d["name"].string.replacingOccurrences(of: "-", with: " ")
                notify(title: d["title"].nonEmpty ?? d["taskId"].string, body: todos.isEmpty ? label : "\(label) · \(Fmt.plural(todos.count, "to-do")) for you: \(todos.joined(separator: "; "))", runId: d["taskId"].string)
            } else if notifyAsks, !todos.isEmpty {
                notifyItem(kind: "todo", taskId: d["taskId"].string, title: d["title"].string, texts: todos)
            }
            if d["taskId"].string == openId { Task { await refreshOpen() } }
        // A turn that stopped moving, once; relay's goes to its orchestrator instead.
        case "stuck" where notifyAsks && (d["notify"].isNull || d["notify"].bool):
            notify(title: "\(d["title"].nonEmpty ?? "A session") is stuck", body: d["text"].string, runId: d["taskId"].string, id: "stuck-\(d["taskId"].string)")
        // A new Inbox item no outcome announced: the orchestrator's ask or to-do, a chat's question.
        case "item" where notifyAsks:
            notifyItem(kind: d["kind"].string, taskId: d["taskId"].string, title: d["title"].string, texts: d["texts"].array.map(\.string))
        case "memory" where notifyMemory:
            notify(title: "Memory to review in \(d["projectName"].nonEmpty ?? d["project"].string)", body: d["desc"].nonEmpty ?? d["title"].string, runId: "", page: "memory", id: "memory-\(d["project"].string)/\(d["name"].string)")
        default: break
        }
        // Only these change what the badge counts.
        if ["state", "runs", "jobs", "inbox"].contains(name) { updateBadge() }
    }

    // MARK: streaming

    /// Deltas received per run since its last snapshot, for replay over a
    /// snapshot fetched mid-stream (one taken before them doesn't hold them).
    @ObservationIgnored private var deltaLog: [String: [JSON]] = [:]
    /// Runs to re-fetch on the next refresh, and whether their task too.
    @ObservationIgnored private var staleRuns: [String: Bool] = [:]

    private func onDelta(_ d: JSON) {
        let id = d["runId"].string
        if d["done"].bool, turns[id]?["id"].string == d["msgId"].string { turns[id] = nil }
        guard id == openId || paneRuns.contains(id) else { return }
        var log = deltaLog[id] ?? []
        log.append(d)
        if log.count > 6000 { log.removeFirst(log.count - 6000) }
        deltaLog[id] = log
        let cur = runData(id)
        // Not loaded yet: the fetch in flight answers with it, replayed.
        guard !cur.isNull else { return }
        let shown = d["blockStart"]["step"], new = shown["kind"].string == "artifact" && artifact(id, shown["id"].string) == nil
        if let next = Delta.apply(d, to: cur) { setRun(id, next) } else { scheduleRefresh(id, task: false) }
        if new { artifactArrived(id, shown["id"].string) }
    }

    /// A message the server just added (yours, or the reply starting): shown
    /// now rather than after the re-fetch it also triggers.
    private func appendLocally(_ id: String, _ msg: JSON) {
        let cur = runData(id)
        guard case .obj(var r) = cur, !msg["id"].string.isEmpty else { return }
        var msgs = r["messages"]?.array ?? []
        guard !msgs.contains(where: { $0["id"].string == msg["id"].string }) else { return }
        msgs.append(msg)
        r["messages"] = .arr(msgs)
        setRun(id, .obj(r))
    }

    private func setRun(_ id: String, _ run: JSON) { box(id).set(run) }

    /// A fetched run (`{run, stamp, seq}`, merged off the main thread), with
    /// the deltas that came after it replayed; `same` keeps the one held.
    private func adopt(_ id: String, _ r: JSON) {
        let b = box(id)
        let seq = r["seq"].int
        if r["same"].bool {
            // Dropped from the cache while the answer was on its way: read it whole.
            guard !b.run.isNull else {
                Task { await fetchRun(id) }
                return
            }
            // Every delta up to `seq` is in the run held (it was on screen
            // for them, or the file would have changed).
            deltaLog[id]?.removeAll { $0["seq"].int <= seq }
        } else {
            var run = r["run"]
            if var log = deltaLog[id] {
                log.removeAll { $0["seq"].int <= seq }
                for d in log { if let next = Delta.apply(d, to: run) { run = next } }
                deltaLog[id] = log.isEmpty ? nil : log
            }
            b.stamp = r["stamp"].string
            b.bytes = r["bytes"].int
            b.set(run, from: r["from"].int, index: RunIndex(r))
        }
        queues[id] = r["queue"].array
        runOrder.removeAll { $0 == id }
        runOrder.append(id)
        trimRunCache()
    }

    /// Chats opened earlier stay loaded so switching back is instant, up to
    /// a budget of the bytes they came as (a decoded transcript is several
    /// times that); the least recently opened go first, never one on screen.
    private func trimRunCache() {
        let keep = paneRuns.union([openId])
        var total = runOrder.reduce(0) { $0 + (boxes[$1]?.bytes ?? 0) }
        for k in runOrder where !keep.contains(k) && (total > 64_000_000 || runOrder.count > 40) {
            guard let b = boxes[k] else { continue }
            total -= b.bytes
            // Freed off the main thread: a big transcript is a lot of nodes.
            let old = b.run
            DispatchQueue.global(qos: .utility).async { withExtendedLifetime(old) {} }
            b.set(.null, from: 0, index: RunIndex())
            b.stamp = ""
            b.bytes = 0
            deltaLog[k] = nil
            taskCache[k] = nil
            runOrder.removeAll { $0 == k }
        }
    }
    @ObservationIgnored private var runOrder: [String] = []

    private func scheduleRefresh(_ id: String, task: Bool) {
        staleRuns[id] = (staleRuns[id] ?? false) || task
        guard !refreshPending else { return }
        refreshPending = true
        Task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            refreshPending = false
            let ids = staleRuns
            staleRuns = [:]
            if let task = ids[openId] { await refreshOpen(task: task) }
            for id in ids.keys where id != openId && paneRuns.contains(id) { await fetchRun(id) }
        }
    }

    func fetchRun(_ id: String) async {
        if let r = await read(id) { adopt(id, r) }
    }

    /// `load`, keeping why it failed on the box (cleared by the next read that works).
    private func read(_ id: String) async -> JSON? {
        let b = box(id)
        do {
            let r = try await Self.load(id, b)
            if !b.failed.isEmpty { b.failed = "" }
            return r
        } catch {
            let why = error.localizedDescription
            if b.failed != why { b.failed = why }
            return nil
        }
    }

    /// Read a chat's run again (⌘R, ⇧⌘R). `hard` first drops what's held
    /// (its messages, the pages loaded above them, its index and stamp) and
    /// fetches the end fresh, without `have`; otherwise only a run whose file
    /// changed comes back.
    func reloadRun(_ id: String, hard: Bool) async {
        if hard, let b = boxes[id] {
            let old = b.run
            DispatchQueue.global(qos: .utility).async { withExtendedLifetime(old) {} }
            b.set(.null, from: 0, index: RunIndex())
            b.stamp = ""
            b.bytes = 0
        }
        if id == openId { await refreshOpen() } else { await fetchRun(id) }
    }

    /// The end of the chat (`GET /api/runs/:id?rows=`), fetched and merged off
    /// the main thread with what the box holds: `have` its stamp, which comes
    /// back `same` when the file hasn't changed. A changed one keeps the
    /// older messages loaded when the chat only grew, and the held copy of
    /// every message that didn't change, so the views comparing them stop at
    /// the first pointer and the duplicates are freed here.
    static func load(_ id: String, _ b: RunBox) async throws -> JSON {
        let held = b.run, heldFrom = b.from, heldBytes = b.bytes
        let have = held.isNull ? "" : "&have=\(API.q(b.stamp))"
        let answer = try await API.fetch("/api/runs/\(API.q(id))?rows=\(TranscriptWindow.budget)\(have)")
        return await merged(answer, held: held, heldFrom: heldFrom, heldBytes: heldBytes)
    }

    nonisolated private static func merged(_ answer: (JSON, Int), held: JSON, heldFrom: Int, heldBytes: Int) async -> JSON {
        let (r, bytes) = answer
        guard case .obj(var out) = r, !r["same"].bool, case .obj(var run) = r["run"], case .arr(var msgs)? = run["messages"] else { return r }
        var from = r["from"].int, size = bytes
        let old = held["messages"].array
        if heldFrom < from, let first = msgs.first, let p = old.firstIndex(where: { $0["id"].string == first["id"].string }), heldFrom + p == from {
            msgs = Array(old[..<p]) + msgs
            from = heldFrom
            size += heldBytes
        }
        for k in msgs.indices {
            let j = from + k - heldFrom
            if j >= 0, j < old.count, msgs[k] == old[j] { msgs[k] = old[j] }
        }
        run["messages"] = .arr(msgs)
        out["run"] = .obj(run)
        out["from"] = .num(Double(from))
        out["bytes"] = .num(Double(size))
        return .obj(out)
    }

    /// Older messages, off the main thread: up to message `target` (a jump),
    /// else about a window's worth before the first one loaded. A chat that
    /// lost that message (a rewind, a clear) is read again from its end.
    func loadOlder(_ id: String, to target: Int? = nil) async {
        let b = box(id)
        guard b.from > 0, let first = b.messages.first?["id"].nonEmpty, !loadingOlder.contains(id) else { return }
        loadingOlder.insert(id)
        defer { loadingOlder.remove(id) }
        let page = target.map { "count=\(max(1, b.from - $0))" } ?? "rows=\(TranscriptWindow.budget)"
        guard let answer = try? await API.fetch("/api/runs/\(API.q(id))?before=\(API.q(first))&\(page)") else { return }
        let (r, bytes) = answer
        if r["gone"].bool { return await fetchRun(id) }
        guard b.messages.first?["id"].string == first, case .obj(var run) = b.run else { return }
        run["messages"] = .arr(r["messages"].array + b.messages)
        b.bytes += bytes
        b.set(.obj(run), from: r["from"].int)
    }
    @ObservationIgnored private var loadingOlder: Set<String> = []

    /// Back to the end of the chat alone, once the transcript no longer shows
    /// what's above it (it left, or jumped to the end): what was loaded for
    /// reading up is freed, off the main thread.
    func dropOlder(_ id: String) {
        guard let b = boxes[id], case .obj(var run) = b.run else { return }
        let msgs = b.messages
        let k = TranscriptWindow.start(msgs, before: msgs.count, full: toolsInFull)
        guard k > 0 else { return }
        let old = Array(msgs[..<k])
        DispatchQueue.global(qos: .utility).async { withExtendedLifetime(old) {} }
        run["messages"] = .arr(Array(msgs[k...]))
        b.bytes = b.bytes * (msgs.count - k) / max(1, msgs.count)
        b.set(.obj(run), from: b.from + k)
    }

    /// Hovering a chat in the sidebar loads it, so the click opens it already
    /// drawn (the cache is refreshed again on open).
    func prefetch(_ id: String) {
        guard !id.isEmpty, id != openId, !isLoaded(id), !prefetching.contains(id) else { return }
        prefetching.insert(id)
        Task {
            await fetchRun(id)
            prefetching.remove(id)
        }
    }
    @ObservationIgnored private var prefetching: Set<String> = []

    // MARK: sessions

    /// A worker's chat in the focused pane; an orchestrator opens in the panel.
    func open(_ id: String) {
        if isOrchestratorRun(id) { return showOrchestrator(project(ofOrchestrator: id), focus: false) }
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
            let order = chatOrder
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

    func answer(run: String, askId: String, behavior: String, message: String = "", answers: [String: String]? = nil, always: Bool = false) async {
        var body: [String: Any] = ["askId": askId, "behavior": behavior, "message": message]
        if let answers { body["answers"] = answers }
        if always { body["always"] = true }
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
        let a = NSAlert()
        a.messageText = "Clear the orchestrator's chat?"
        a.informativeText = "Every message goes and its next turn starts a fresh session. Workers and their tasks aren't touched."
        a.addButton(withTitle: "Clear chat")
        a.addButton(withTitle: "Cancel")
        a.buttons.first?.hasDestructiveAction = true
        guard a.runModal() == .alertFirstButtonReturn else { return false }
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
                let a = NSAlert()
                a.messageText = "Retry from here?"
                a.informativeText = String(drops.dropFirst())
                a.addButton(withTitle: "Retry")
                a.addButton(withTitle: "Cancel")
                guard a.runModal() == .alertFirstButtonReturn else { return }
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

    /// Each open ask as "<chat> <id> <who has it>", to see which chats' asks moved.
    private static func askKeys(_ inbox: JSON) -> Set<String> {
        Set(inbox["decisions"].array.map { "\($0["taskId"].string) \($0["id"].string) you" } + inbox["relaying"].array.map { "\($0["taskId"].string) \($0["id"].string) relay" })
    }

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

    private func requestNotifications() {
        guard canNotify else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    /// `ask`: the ask a click brings into view in its chat's composer (`openAsk`).
    private func notify(title: String, body: String, runId: String, page: String = "", id: String = "", ask: String = "") {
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
    private func notifyItem(kind: String, taskId: String, title: String, texts: [String]) {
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
