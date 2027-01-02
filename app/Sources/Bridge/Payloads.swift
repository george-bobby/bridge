import Foundation
import SwiftUI

// MARK: - Typed views over the payloads

struct Session: Identifiable, Hashable {
    let j: JSON
    var id: String { j["runId"].string }
    var kind: String { j["kind"].string }
    var isTask: Bool { kind == "task" }
    var isOrchestrator: Bool { kind == "orchestrator" }
    var task: JSON { j["task"] }
    var branch: String { task["branch"].string }
    var title: String { (isTask ? task["title"].nonEmpty : nil) ?? j["title"].nonEmpty ?? j["who"].nonEmpty ?? "Session" }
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
    var worked: Bool { j["worked"].bool }
    /// Done because its work ended, not just never started (server/status.js `finished`).
    var finished: Bool { j["finished"].bool }
    /// Brought back from the archive by hand: Hide Done chats and auto-archive leave it alone.
    var restored: Bool { j["restored"].bool }
    var unread: Bool { j["unread"].bool }
    var askedFor: String { j["askedFor"].string }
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
    /// Its folder in Bridge's worktrees folder, `<bridge>/worktrees/<id>` (none for Default).
    var worktrees: String { j["worktrees"].string }
    /// Default: not a repo, the root folder general sessions run in.
    var root: Bool { j["root"].bool }
    /// Its workers' outcomes go to its orchestrator (`AppModel.setRelay`).
    var relay: Bool { j["relay"].bool }
    /// With relay on, its workers' routine reports go to its orchestrator too (on unless set off).
    var reports: Bool { j["reports"].isNull || j["reports"].bool }
    /// Its own failover switch, or nil when it follows Settings › Agents (server/failover.js).
    var failover: Bool? { j["failover"].isNull ? nil : j["failover"].bool }
    /// Commands its sessions run only through `bridge lane` (server/lane.js): none until set.
    var heavy: [String] { j["heavy"].array.map(\.string) }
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
}
