import SwiftUI

// What Bridge watches for a chat in the background: its PRs (a worker it
// wakes when checks finish or a review lands) and a failed turn waiting for
// its agent to answer again (both harness.watching, `model.watchFeed`), a
// turn Bridge found stuck (the Inbox's), a chat among the heaviest on an
// overloaded Mac (the feed's `load`), its heavy commands in the lane (the
// feed's `lane`, server/lane.js), and schedules aimed at it. The
// background strip over the composer (Tasks.swift) lists them beside the
// subagents and background commands; an orchestrator's covers its scope.
// A watch is quiet status: a still mark, live only while a PR's checks run.

struct Watch: Identifiable, Hashable {
    enum Kind: String { case pr, retry, stuck, load, lane, schedule }
    /// A PR's head commit CI, as the last look found it.
    enum Checks { case none, running, passed, failed }
    let kind: Kind
    let runId: String
    let key: String
    var id: String { "\(kind.rawValue)|\(runId)|\(key)" }
    /// "feat(checkout): …" (a PR's title, its number apart), "Retrying once Codex answers".
    let title: String
    /// What it reads now: "7 checks passed · waiting for a review" (where one is required).
    let status: String
    /// What Bridge does about it, in a sentence: the row's tooltip (a PR's is the section's).
    var does = ""
    var number = 0
    var draft = false
    var checks = Checks.none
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
    /// A heavy command waiting for a lane slot, not running yet.
    var waiting = false

    var icon: String {
        switch kind {
        case .pr: return "arrow.triangle.pull"
        case .retry: return "arrow.clockwise"
        case .stuck: return hung ? "cpu" : "pause.circle"
        case .load: return "gauge.with.dots.needle.67percent"
        case .lane: return waiting ? "hourglass" : "square.stack.3d.up"
        case .schedule: return "clock"
        }
    }

    /// A PR's is GitHub's open (green) or draft (grey); its checks ride on the mark.
    var tone: Color {
        switch kind {
        case .pr: return draft ? T.text3 : T.green
        case .stuck, .load: return T.orange
        case .retry, .lane, .schedule: return T.accent
        }
    }

    /// Stuck turns and heavy sessions read in orange.
    var alarm: Bool { kind == .stuck || kind == .load }

    /// The strip's words for it alone: "watching PR #482".
    var phrase: String {
        switch kind {
        case .pr: return "watching PR #\(number)"
        case .retry: return String(title.prefix(1)).lowercased() + String(title.dropFirst())
        case .stuck: return hung ? "command looks hung" : "turn looks stuck"
        case .load: return "heavy on a busy Mac"
        case .lane: return waiting ? "waiting for a lane slot" : "running in the lane"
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
        let names: [(Kind, String, String)] = [(.stuck, "stuck turn", "stuck turns"), (.load, "heavy session", "heavy sessions"), (.pr, "PR", "PRs"), (.lane, "heavy command", "heavy commands"), (.retry, "retry", "retries"), (.schedule, "schedule", "schedules")]
        guard let (k, one, many) = names.first(where: { k, _, _ in all.contains { $0.kind == k } }) else { return "" }
        let n = all.filter { $0.kind == k }.count, rest = all.count - n
        return "watching \(n == 1 ? "1 \(one)" : "\(n) \(many)")" + (rest > 0 ? " and \(rest) more" : "")
    }

    /// The watched PRs' checks in a few words, beside the strip's line: "2 failing · 1 running".
    static func tally(_ all: [Watch]) -> String {
        let prs = all.filter { $0.kind == .pr }
        let failed = prs.filter { $0.checks == .failed }.count, running = prs.filter { $0.checks == .running }.count
        return [failed > 0 ? "\(failed) failing" : "", running > 0 ? "\(running) running" : ""].filter { !$0.isEmpty }.joined(separator: " · ")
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
            title: j["title"].nonEmpty ?? "Pull request",
            status: error.isEmpty ? prStatus(j) : error,
            number: n,
            draft: j["draft"].bool,
            checks: checkState(j),
            next: lookedAt > 0 && every > 0 ? (lookedAt + every) / 1000 : 0,
            nextLabel: "Next look",
            url: j["url"].string,
            help: auto.isEmpty ? "Open in GitHub" : "Open in GitHub. Watched because this project's automation has \(auto.joined(separator: ", ")) on"
        )
    }

    static func checkState(_ j: JSON) -> Checks {
        switch j["checks"].string {
        case "PENDING", "EXPECTED": return .running
        case "SUCCESS": return .passed
        case "FAILURE", "ERROR": return .failed
        default: return .none
        }
    }

    /// What matters first: "1 of 92 checks failed · cursor reviewed it", "Draft · 5 of 8 checks running".
    static func prStatus(_ j: JSON) -> String {
        let c = j["counts"]
        let total = c["pass"].int + c["fail"].int + c["pending"].int + c["skipped"].int
        func of(_ n: Int, _ what: String) -> String { n > 0 ? "\(n) of \(total) \(total == 1 ? "check" : "checks") \(what)" : "Checks \(what)" }
        let ci: String
        switch checkState(j) {
        case .running: ci = of(c["pending"].int, "running")
        case .passed: ci = c["pass"].int > 0 ? "\(c["pass"].int) \(c["pass"].int == 1 ? "check" : "checks") passed" : "Checks passed"
        case .failed: ci = of(c["fail"].int, "failed")
        case .none: ci = "No checks yet"
        }
        let lead = j["draft"].bool ? "Draft · \(ci)" : ci
        let r = j["review"], by = r["by"].string
        // No review yet: waiting for one only where GitHub requires it.
        if by.isEmpty { return j["decision"].string == "REVIEW_REQUIRED" ? "\(lead) · waiting for a review" : lead }
        let review = r["state"].string == "CHANGES_REQUESTED" ? "\(by) asked for changes"
            : r["state"].string == "APPROVED" ? "approved by \(by)"
            : "\(by) reviewed it"
        return "\(lead) · \(review)"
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

    /// A heavy command in the lane (`v`: the feed's `lane`), running or waiting
    /// for a slot; `ahead`, how many wait before it (nil while it runs).
    static func lane(_ e: JSON, _ v: JSON, ahead: Int?) -> Watch {
        let slots = v["slots"].int
        return Watch(
            kind: .lane, runId: e["task"].string, key: "lane|\(e["at"].double)|\(e["label"].string)",
            title: e["label"].nonEmpty ?? "Heavy command",
            status: ahead.map { $0 == 0 ? "Next for a slot" : "Waiting for a slot · \($0) ahead" } ?? "Running since \(Fmt.clock(e["at"].double / 1000))",
            does: "Heavy commands from every session take turns in \(slots) \(slots == 1 ? "slot" : "slots") (Settings › General), one at a time while the Mac is strained",
            extra: "\(v["run"].array.count) of \(slots) running · \(v["wait"].array.count) waiting",
            waiting: ahead != nil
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
    /// turns first, then heavy sessions, retries, PRs, heavy commands and schedules.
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
        let lane = f["lane"]
        out += lane["run"].array.filter { covers($0["task"].string) }.map { Watch.lane($0, lane, ahead: nil) }
        out += lane["wait"].array.enumerated().filter { covers($0.element["task"].string) }.map { Watch.lane($0.element, lane, ahead: $0.offset) }
        out += ScheduleStore.shared.list.filter { $0.isChat && !$0.paused && $0.nextAt > 0 && covers($0.chat) }.map(Watch.schedule)
        return out
    }
}

// MARK: - Pieces

/// A watch's mark: what it watches, in a tile of its state; a PR's checks
/// in its corner, as TaskMark rings a task's (live while they run).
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
        .overlay(alignment: .bottomTrailing) { badge }
    }

    @ViewBuilder var badge: some View {
        if watch.kind == .pr && watch.checks != .none {
            Group {
                switch watch.checks {
                case .running: LiveIcon(size: size * 0.42)
                case .failed: Image(systemName: "xmark.circle.fill").font(T.ui(size * 0.4, .bold)).foregroundStyle(T.red)
                default: Image(systemName: "checkmark.circle.fill").font(T.ui(size * 0.4, .bold)).foregroundStyle(T.green)
                }
            }
            .background(Circle().fill(T.panel).padding(-1.5.z))
            .offset(x: 3.z, y: 3.z)
        }
    }
}

/// "Next look in 18s", ticking while it's on screen (only in the open list).
struct WatchNext: View {
    let watch: Watch
    var font = T.ui(11.5)
    var color = T.text2

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text(verbatim: "\(watch.nextLabel) \(Watch.countdown(watch.next, now: ctx.date))")
                .font(font).foregroundStyle(color).monospacedDigit().lineLimit(1)
        }
    }
}

/// One watch in the strip's list, two lines. In an orchestrator's list it
/// leads with its chat and opens it (a PR's title moves to the tooltip: it
/// mostly repeats the chat's); in a chat's a PR opens in GitHub and a
/// schedule in its editor; a stuck turn has Resume and Dismiss. A PR's
/// next look is the section's, not the row's: one look reads them all.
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

    var isPR: Bool { watch.kind == .pr }
    var menu: Bool { isPR && !watch.url.isEmpty }

    var body: some View {
        HStack(alignment: .top, spacing: 10.z) {
            WatchMark(watch: watch, size: 26)
            words
            Spacer(minLength: 6.z)
            trailing
        }
        .padding(.horizontal, 9.z).padding(.vertical, 8.z)
        .frame(minHeight: 50.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(hover.v && clickable ? T.selected : .clear))
        .contentShape(Rectangle())
        .onTapGesture { act() }
        .hoverBox(hover)
        .help(tooltip)
        .contextMenu { if menu { menuItems } }
        .disabled(busy.v)
    }

    /// What it does, then what a click does; in an orchestrator's list a PR's title leads.
    var tooltip: String {
        [rollup && isPR ? "PR #\(watch.number): \(watch.title)" : "", watch.does, rollup ? "Open the session" : watch.help]
            .filter { !$0.isEmpty }.joined(separator: "\n")
    }

    var words: some View {
        VStack(alignment: .leading, spacing: 2.z) {
            if rollup {
                Text(model.sessions.first { $0.id == watch.runId }?.title ?? "Session").font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            } else {
                title
            }
            HStack(alignment: .firstTextBaseline, spacing: 5.z) {
                if rollup && isPR { number }
                Text(rollup && !isPR ? "\(watch.title) · \(watch.status)" : watch.status)
                    .font(T.ui(11.5)).foregroundStyle(watch.alarm ? T.orange : T.text2)
                    .lineLimit(isPR || watch.kind == .schedule ? 1 : 2).truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if watch.kind == .stuck && !rollup { stuckActions.padding(.top, 4.z) }
        }
    }

    /// "#482 feat(checkout): …" for a PR, its number as the sidebar's badges show it.
    var title: some View {
        HStack(alignment: .firstTextBaseline, spacing: 5.z) {
            if isPR { number }
            Text(watch.title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1).truncationMode(.tail)
        }
    }

    var number: some View {
        Text(verbatim: "#\(watch.number)").font(T.ui(11.5, .medium)).foregroundStyle(T.text3).monospacedDigit().fixedSize()
    }

    @ViewBuilder var trailing: some View {
        let next = watch.next > 0 && !isPR
        if next || !watch.extra.isEmpty {
            VStack(alignment: .trailing, spacing: 3.z) {
                if next { WatchNext(watch: watch) }
                if !watch.extra.isEmpty { Text(watch.extra).font(T.ui(11)).foregroundStyle(T.text3).lineLimit(1) }
            }
            .fixedSize()
        }
        if menu {
            // Centred on the title's line, as the arrow alone is.
            HStack(spacing: 4.z) {
                MoreMenu(help: "More", size: B.small) { menuItems }
                    .opacity(hover.v ? 1 : 0).allowsHitTesting(hover.v)
                arrow
            }
            .padding(.top, -3.z)
        } else if clickable {
            arrow.padding(.top, 2.z)
        }
    }

    var arrow: some View {
        Image(systemName: "arrow.up.right").font(T.ui(10, .semibold)).foregroundStyle(hover.v ? T.text2 : T.text3)
    }

    @ViewBuilder var menuItems: some View {
        Button { openURL(watch.url) } label: { Label("Open in GitHub", systemImage: "safari") }
        if rollup { Button { dismiss(); model.open(watch.runId) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") } }
        Divider()
        Button { copyToPasteboard(watch.url) } label: { Label("Copy Link", systemImage: "link") }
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
