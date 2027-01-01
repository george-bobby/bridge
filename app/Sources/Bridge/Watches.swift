import SwiftUI

// What Bridge watches for a chat in the background: its PRs (a worker it
// wakes when checks finish or a review lands) and a failed turn waiting for
// its agent to answer again (both harness.watching, `model.watchFeed`), a
// turn Bridge found stuck (the Inbox's), a chat among the heaviest on an
// overloaded Mac (the feed's `load`), and schedules aimed at it. The
// background strip over the composer (Tasks.swift) lists them beside the
// subagents and background commands; an orchestrator's covers its scope.
// A watch is quiet status: a still mark, never a live one.

struct Watch: Identifiable, Hashable {
    enum Kind: String { case pr, retry, stuck, load, schedule }
    let kind: Kind
    let runId: String
    let key: String
    var id: String { "\(kind.rawValue)|\(runId)|\(key)" }
    /// "PR #482: feat(checkout): …", "Retrying once Codex answers".
    let title: String
    /// What it reads now: "Checks passed · waiting for a review" (where one is required).
    let status: String
    /// What Bridge does about it, in a sentence.
    let does: String
    /// When it looks next (seconds since 1970; 0 for no set time) and what that look is.
    var next: Double = 0
    var nextLabel = ""
    /// "Check 3 of 30".
    var extra = ""
    var url = ""
    var turn = ""
    var schedule: Schedule? = nil
    var help = ""
    /// A stuck turn whose command's processes are idle: Stop command ends just that.
    var hung = false

    var icon: String {
        switch kind {
        case .pr: return "arrow.triangle.pull"
        case .retry: return "arrow.clockwise"
        case .stuck: return hung ? "cpu" : "pause.circle"
        case .load: return "gauge.with.dots.needle.67percent"
        case .schedule: return "clock"
        }
    }

    var tone: Color { kind == .stuck || kind == .load ? T.orange : T.accent }

    /// The strip's words for it alone: "watching PR #482".
    var phrase: String {
        switch kind {
        case .pr: return "watching " + (title.split(separator: ":").first.map(String.init) ?? title)
        case .retry: return String(title.prefix(1)).lowercased() + String(title.dropFirst())
        case .stuck: return hung ? "command looks hung" : "turn looks stuck"
        case .load: return "heavy on a busy Mac"
        case .schedule: return "scheduled: \(title)"
        }
    }

    /// "in 1m 40s", "at 09:00", "in a moment".
    static func countdown(_ next: Double, now: Date) -> String {
        let s = next - now.timeIntervalSince1970
        if s <= 1 { return "in a moment" }
        return s < 3600 ? "in \(AgentTask.clock(s))" : "at \(Fmt.clock(next))"
    }

    /// The strip's words for several, short enough for the orchestrator panel:
    /// "watching PR #482", "watching 2 PRs", "watching 2 PRs and 3 more".
    static func summary(_ all: [Watch]) -> String {
        if all.count == 1, let w = all.first { return w.phrase }
        let names: [(Kind, String, String)] = [(.stuck, "stuck turn", "stuck turns"), (.load, "heavy session", "heavy sessions"), (.pr, "PR", "PRs"), (.retry, "retry", "retries"), (.schedule, "schedule", "schedules")]
        guard let (k, one, many) = names.first(where: { k, _, _ in all.contains { $0.kind == k } }) else { return "" }
        let n = all.filter { $0.kind == k }.count, rest = all.count - n
        return "watching \(n == 1 ? "1 \(one)" : "\(n) \(many)")" + (rest > 0 ? " and \(rest) more" : "")
    }
}

// MARK: - From what the server sends

extension Watch {
    /// A watched open PR, as the last look found it.
    static func pr(_ j: JSON, lookedAt: Double, every: Double, error: String) -> Watch {
        let n = j["number"].int
        let auto = j["auto"].array.map(\.string)
        return Watch(
            kind: .pr, runId: j["runId"].string, key: j["url"].string.isEmpty ? "\(n)" : j["url"].string,
            title: "PR #\(n)" + (j["title"].string.isEmpty ? "" : ": \(j["title"].string)"),
            status: error.isEmpty ? prStatus(j) : error,
            does: "Wakes this chat when its checks finish or someone else reviews it",
            next: lookedAt > 0 && every > 0 ? (lookedAt + every) / 1000 : 0,
            nextLabel: "Next look",
            url: j["url"].string,
            help: auto.isEmpty ? "Open in GitHub" : "Open in GitHub. Watched because this project's automation has \(auto.joined(separator: ", ")) on"
        )
    }

    static func prStatus(_ j: JSON) -> String {
        let c = j["counts"]
        let total = c["pass"].int + c["fail"].int + c["pending"].int + c["skipped"].int
        let checks: String
        switch j["checks"].string {
        case "PENDING", "EXPECTED": checks = c["pending"].int > 0 ? "Checks running (\(c["pending"].int) pending)" : "Checks running"
        case "SUCCESS": checks = "Checks passed"
        case "FAILURE", "ERROR": checks = total > 0 ? "Checks failed (\(c["fail"].int) of \(total))" : "Checks failed"
        default: checks = "No checks yet"
        }
        let r = j["review"], by = r["by"].string
        // No review yet: waiting for one only where GitHub requires it.
        if by.isEmpty { return j["decision"].string == "REVIEW_REQUIRED" ? "\(checks) · waiting for a review" : checks }
        let review = r["state"].string == "CHANGES_REQUESTED" ? "\(by) asked for changes"
            : r["state"].string == "APPROVED" ? "approved by \(by)"
            : "\(by) reviewed it"
        return "\(checks) · \(review)"
    }

    /// A failed turn Bridge runs again once its agent answers.
    static func retry(_ j: JSON) -> Watch {
        let agent = j["agent"].nonEmpty ?? "The agent"
        let why = j["why"].string
        return Watch(
            kind: .retry, runId: j["runId"].string, key: "retry",
            title: "Retrying once \(agent) answers",
            status: why.isEmpty ? "\(agent) failed the last turn" : "\(agent) failed: \(why)",
            does: "Bridge checks whether \(agent) answers again, then runs the failed turn",
            next: j["next"].double / 1000,
            nextLabel: "Next check",
            extra: j["max"].int > 0 ? "Check \(j["checks"].int) of \(j["max"].int)" : ""
        )
    }

    /// A turn the stuck watch flagged (the Inbox's `stuck`).
    static func stuck(_ j: JSON) -> Watch {
        let hung = j["kind"].string == "hung"
        return Watch(
            kind: .stuck, runId: j["runId"].string, key: j["turn"].string,
            title: hung ? "Command looks hung" : "Turn looks stuck",
            status: j["text"].string,
            does: hung ? "Stop command ends just the command; the turn carries on" : "It still runs. Resume stops it and carries on in the same session",
            turn: j["turn"].string,
            hung: hung
        )
    }

    /// A chat among the heaviest while the Mac is overloaded (`v`: the feed's `load`).
    static func load(_ s: JSON, _ v: JSON) -> Watch {
        let top = s["top"].string
        let zombies = s["zombies"].int
        return Watch(
            kind: .load, runId: s["runId"].string, key: "load",
            title: "Heavy on a busy Mac",
            status: "\(Fmt.cores(s["cores"].double)), \(Fmt.gb(s["memory"].double))" + (top.isEmpty ? "" : ": \(top)"),
            does: "Bridge told it to ease off, and its orchestrator to hold off heavy work",
            extra: "Load \(v["load"].int) on \(v["cores"].int) cores" + (zombies > 0 ? " · \(zombies) unreaped" : "")
        )
    }

    /// A schedule that sends its prompt to the chat.
    static func schedule(_ s: Schedule) -> Watch {
        Watch(
            kind: .schedule, runId: s.chat, key: s.id,
            title: s.name,
            status: When.text(s.when),
            does: "Sends its prompt to this chat",
            next: s.nextAt,
            nextLabel: "Next run",
            schedule: s,
            help: "Edit the schedule"
        )
    }
}

extension AppModel {
    /// What Bridge watches for a chat, or for an orchestrator's scope (its
    /// project's chats, every project's for Default's, and its own): stuck
    /// turns first, then heavy sessions, retries, PRs and schedules.
    func watches(_ runId: String) -> [Watch] {
        let orch = isOrchestratorRun(runId)
        let pid = orch ? projectOf(orchestrator: runId) : ""
        func covers(_ id: String) -> Bool {
            if id == runId { return true }
            guard orch, !isOrchestratorRun(id) else { return false }
            return pid == AppModel.rootId || projectOf(id) == pid
        }
        let f = watchFeed
        let every = f["every"].double, looked = f["lookedAt"].double, error = f["error"].string
        var out = stuck.filter { covers($0["runId"].string) }.map(Watch.stuck)
        out += f["load"]["sessions"].array.filter { $0["heavy"].bool && covers($0["runId"].string) }.map { Watch.load($0, f["load"]) }
        out += f["retry"].array.filter { covers($0["runId"].string) }.map(Watch.retry)
        out += f["pr"].array.filter { covers($0["runId"].string) }.map { Watch.pr($0, lookedAt: looked, every: every, error: error) }
        out += ScheduleStore.shared.list.filter { $0.isChat && !$0.paused && $0.nextAt > 0 && covers($0.chat) }.map(Watch.schedule)
        return out
    }
}

// MARK: - Pieces

/// A watch's mark: what it watches, in a still tile.
struct WatchMark: View {
    let watch: Watch
    var size: CGFloat = 26

    var body: some View {
        let tone = watch.tone
        ZStack {
            RoundedRectangle(cornerRadius: size.z * 0.28, style: .continuous).fill(tone.opacity(0.1))
            RoundedRectangle(cornerRadius: size.z * 0.28, style: .continuous).stroke(tone.opacity(0.3), lineWidth: 1)
            Image(systemName: watch.icon).font(T.ui(size * 0.44, .medium)).foregroundStyle(tone)
        }
        .frame(width: size.z, height: size.z)
    }
}

/// "Next look in 18s", ticking while it's on screen (only in the open list).
struct WatchNext: View {
    let watch: Watch

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text(verbatim: "\(watch.nextLabel) \(Watch.countdown(watch.next, now: ctx.date))")
                .font(T.ui(11.5)).foregroundStyle(T.text2).monospacedDigit().lineLimit(1)
        }
    }
}

/// One watch in the strip's list. In an orchestrator's list it names its
/// chat and opens it; in a chat's a PR opens in GitHub and a schedule in its
/// editor; a stuck turn has Resume and Dismiss.
struct WatchRow: View {
    @Environment(AppModel.self) var model
    let watch: Watch
    /// The chat whose strip this is.
    let scope: String
    let dismiss: () -> Void
    @StateObject private var hover = Box(false)
    @StateObject private var busy = Box(false)

    var rollup: Bool { watch.runId != scope }
    var clickable: Bool { rollup || !watch.url.isEmpty || watch.schedule != nil }

    var body: some View {
        HStack(alignment: .top, spacing: 10.z) {
            WatchMark(watch: watch, size: 26)
            words
            Spacer(minLength: 6.z)
            trailing
        }
        .padding(.horizontal, 9.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(hover.v && clickable ? T.selected : .clear))
        .contentShape(Rectangle())
        .onTapGesture { act() }
        .hoverBox(hover)
        .help(rollup ? "Open the session" : watch.help)
        .disabled(busy.v)
    }

    var words: some View {
        VStack(alignment: .leading, spacing: 2.z) {
            if rollup {
                Text(model.sessions.first { $0.id == watch.runId }?.title ?? "Session").font(T.ui(11, .medium)).foregroundStyle(T.text3).lineLimit(1)
            }
            Text(watch.title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1).truncationMode(.tail)
            Text(watch.status).font(T.ui(11.5)).foregroundStyle(watch.kind == .stuck || watch.kind == .load ? T.orange : T.text2).lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            Text(watch.does).font(T.ui(11)).foregroundStyle(T.text3).lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            if watch.kind == .stuck && !rollup { stuckActions.padding(.top, 4.z) }
        }
    }

    @ViewBuilder var trailing: some View {
        VStack(alignment: .trailing, spacing: 3.z) {
            if watch.next > 0 { WatchNext(watch: watch) }
            if !watch.extra.isEmpty { Text(watch.extra).font(T.ui(11)).foregroundStyle(T.text3).lineLimit(1) }
        }
        .fixedSize()
        if clickable {
            Image(systemName: "arrow.up.right").font(T.ui(10, .semibold)).foregroundStyle(hover.v ? T.text2 : T.text3).padding(.top, 2.z)
        }
    }

    var stuckActions: some View {
        HStack(spacing: 6.z) {
            if watch.hung {
                Button("Stop command") { run { await model.stopCommand(watch.runId, turn: watch.turn) } }
                    .buttonStyle(LButton(small: true)).help("End only the command; the turn carries on")
            }
            Button("Resume") { run { await model.resume(watch.runId, turn: watch.turn) } }
                .buttonStyle(LButton(small: true)).help("Stop this turn and carry on in the same session")
            Button("Dismiss") { run { await model.dismissStuck(watch.runId, turn: watch.turn) } }
                .buttonStyle(LButton(.ghost, small: true)).help("Leave it running; it isn't flagged again this turn")
        }
    }

    func act() {
        if rollup { dismiss(); return model.open(watch.runId) }
        if let s = watch.schedule { dismiss(); return ScheduleStore.shared.edit(s) }
        if !watch.url.isEmpty { openURL(watch.url) }
    }

    func run(_ work: @escaping () async -> Void) {
        busy.v = true
        Task { await work(); busy.v = false }
    }
}
