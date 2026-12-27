import AppKit
import SwiftUI

// Schedules (server/schedules.js): a prompt at a set time or on a repeat, as
// a chat's follow-up or a new task in a project, on that chat's or task's
// agent. The Schedules page lists them all; `ScheduleSheet` makes and edits
// one, over the window (`ScheduleSheetHost`); a chat's menu has Schedule….

/// One schedule as the server keeps it. Times on the wire are milliseconds.
struct Schedule: Identifiable, Hashable {
    let j: JSON
    var id: String { j["id"].string }
    var name: String { j["name"].string }
    var prompt: String { j["prompt"].string }
    var target: JSON { j["target"] }
    var isChat: Bool { target["kind"].string == "chat" }
    /// The chat it follows up.
    var chat: String { target["runId"].string }
    /// The chat or task its last run went to.
    var lastRun: String { j["runId"].string }
    var when: JSON { j["when"] }
    var paused: Bool { j["paused"].bool }
    var nextAt: Double { j["nextAt"].double / 1000 }
    var last: JSON { j["last"] }
    var history: [JSON] { j["history"].array }
    /// A one-off that has run.
    var done: Bool { !paused && j["nextAt"].isNull }
}

/// The schedules, from the server's `schedules` event (sent on connect too), and the sheet's draft.
@MainActor
final class ScheduleStore: ObservableObject {
    static let shared = ScheduleStore()
    @Published var list: [Schedule] = []
    @Published var loaded = false
    @Published var draft: ScheduleDraft? = nil

    func changed(_ d: JSON) {
        let next = d["schedules"].array.map(Schedule.init)
        if next != list { withAnimation(M.snappy) { list = next } }
        loaded = true
    }

    func load() async {
        if let out = try? await API.get("/api/schedules") { changed(out) }
    }

    func forChat(_ id: String) -> [Schedule] { list.filter { $0.isChat && $0.chat == id } }

    func new(chat: String) { draft = ScheduleDraft(chat: chat) }
    func new(project: String) { draft = ScheduleDraft(project: project) }
    func edit(_ s: Schedule) { draft = ScheduleDraft(s) }

    /// Creates or saves the draft; says when it runs next.
    func save(_ d: ScheduleDraft, model: AppModel) async -> Bool {
        var body: [String: Any] = ["name": d.name, "prompt": d.prompt, "when": d.whenBody]
        if !d.chat.isEmpty, d.isNew { body["target"] = ["kind": "chat", "runId": d.chat] }
        if d.chat.isEmpty { body["target"] = ["kind": "task", "project": d.project, "agent": d.agent, "model": d.model, "workspace": d.workspace] }
        do {
            let out = try await API.post(d.isNew ? "/api/schedules" : "/api/schedules/\(d.id)", body)
            let s = Schedule(j: out["schedule"])
            upsert(s)
            model.say(s.paused ? "Saved \u{201C}\(s.name)\u{201D} (paused)" : "\(d.isNew ? "Scheduled" : "Saved") \u{201C}\(s.name)\u{201D}: it runs \(When.stamp(s.nextAt, inline: true))")
            return true
        } catch {
            model.say(error.localizedDescription, bad: true)
            return false
        }
    }

    func setPaused(_ s: Schedule, _ on: Bool, model: AppModel) async {
        await model.act { self.upsert(Schedule(j: try await API.post("/api/schedules/\(s.id)", ["paused": on])["schedule"])) }
    }

    func runNow(_ s: Schedule, model: AppModel) async {
        await model.act {
            let out = try await API.post("/api/schedules/\(s.id)/run")
            self.upsert(Schedule(j: out["schedule"]))
            let r = out["run"]
            if r["result"].string == "failed" { model.say(r["note"].nonEmpty ?? "It didn't run", bad: true) }
            else { model.say("\u{201C}\(s.name)\u{201D} \(r["result"].string == "queued" ? "is queued behind the chat's turn" : "is running")") }
        }
    }

    /// Asks first; there's no undo.
    func delete(_ s: Schedule, model: AppModel) async -> Bool {
        let a = NSAlert()
        a.messageText = "Delete \u{201C}\(s.name)\u{201D}?"
        a.informativeText = "It stops running. Chats and tasks it started stay."
        a.addButton(withTitle: "Delete")
        a.addButton(withTitle: "Cancel")
        a.buttons.first?.hasDestructiveAction = true
        guard a.runModal() == .alertFirstButtonReturn else { return false }
        var ok = false
        await model.act {
            try await API.delete("/api/schedules/\(s.id)")
            withAnimation(M.snappy) { self.list.removeAll { $0.id == s.id } }
            ok = true
        }
        return ok
    }

    private func upsert(_ s: Schedule) {
        guard !s.id.isEmpty else { return }
        withAnimation(M.snappy) {
            if let i = list.firstIndex(where: { $0.id == s.id }) { list[i] = s } else { list.append(s) }
        }
    }
}

// MARK: - Words

enum When {
    static let kinds: [(id: String, label: String)] = [("once", "Once"), ("daily", "Every day"), ("weekdays", "Every weekday"), ("weekly", "Every week"), ("hours", "Every few hours"), ("cron", "Cron line")]
    static let hourSteps = [1, 2, 3, 4, 6, 8, 12]

    /// The week's days in the user's order, as cron numbers (0 is Sunday).
    static var week: [Int] { (0..<7).map { ($0 + Calendar.current.firstWeekday - 1) % 7 } }
    static func dayName(_ d: Int, short: Bool = true) -> String {
        (short ? Calendar.current.shortWeekdaySymbols : Calendar.current.weekdaySymbols)[d]
    }

    /// "09:00" in the user's clock style.
    static func clock(_ hhmm: String) -> String {
        let p = hhmm.split(separator: ":").compactMap { Int($0) }
        guard p.count == 2, let d = Calendar.current.date(bySettingHour: p[0], minute: p[1], second: 0, of: Date()) else { return hhmm }
        return Fmt.time(d.timeIntervalSince1970)
    }

    /// "Weekdays at 9:00", "Mondays and Thursdays at 10:30", "Every 4 hours from 8:00", a cron line in words when it can be, else as it is.
    static func text(_ w: JSON) -> String {
        let at = clock(w["time"].string)
        switch w["kind"].string {
        case "once": return "Once, \(stamp(w["at"].double / 1000))"
        case "daily": return "Every day at \(at)"
        case "weekdays": return "Weekdays at \(at)"
        case "weekly": return "\(days(w["days"].array.map(\.int))) at \(at)"
        case "hours": return w["every"].int == 1 ? "Every hour from \(at)" : "Every \(w["every"].int) hours from \(at)"
        default: return cronText(w["cron"].string) ?? w["cron"].string
        }
    }

    /// A plain cron line in words: a minute, hours as numbers (or every hour),
    /// any day of the month and month, days of the week as numbers or ranges;
    /// nil for anything else (steps, names, a day of the month), which reads as code.
    static func cronText(_ line: String) -> String? {
        let named = ["@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0"]
        let f = (named[line] ?? line).split(separator: " ").map(String.init)
        guard f.count == 5, f[2] == "*", f[3] == "*", let m = Int(f[0]), (0..<60).contains(m), let ds = cronDays(f[4]) else { return nil }
        let day = ds.count == 7 ? "Every day" : days(ds)
        if f[1] == "*" { return ds.count == 7 ? "Every hour at :\(String(format: "%02d", m))" : "\(day), every hour at :\(String(format: "%02d", m))" }
        let hs = f[1].split(separator: ",").compactMap { Int($0) }
        guard !hs.isEmpty, hs.count == f[1].split(separator: ",").count, hs.allSatisfy({ (0..<24).contains($0) }) else { return nil }
        let times = hs.sorted().map { clock(String(format: "%02d:%02d", $0, m)) }
        return "\(day) at \(times.count > 1 ? times.dropLast().joined(separator: ", ") + " and " + times.last! : times[0])"
    }

    /// Cron's day-of-week field as days (0 is Sunday, 7 too); nil for names or steps.
    static func cronDays(_ field: String) -> [Int]? {
        if field == "*" { return Array(0..<7) }
        var out = Set<Int>()
        for part in field.split(separator: ",") {
            let ends = part.split(separator: "-").map(String.init)
            let r = ends.compactMap { Int($0) }
            guard r.count == ends.count, r.allSatisfy({ (0...7).contains($0) }) else { return nil }
            if r.count == 1 { out.insert(r[0] % 7) } else if r.count == 2, r[0] <= r[1] { for d in r[0]...r[1] { out.insert(d % 7) } } else { return nil }
        }
        return out.sorted()
    }

    static func days(_ ds: [Int]) -> String {
        let set = Set(ds)
        if set.count == 7 { return "Every day" }
        if set == [1, 2, 3, 4, 5] { return "Weekdays" }
        let names = week.filter(set.contains).map { set.count == 1 ? dayName($0, short: false) + "s" : dayName($0) }
        return names.joined(separator: ", ")
    }

    /// "Today 09:00", "Tomorrow 09:00", "Yesterday 09:00", "Mon 09:00" within a week, else "Dec 31, 09:00";
    /// `inline` lowercases the relative days, for after a verb ("Runs tomorrow 09:00").
    static func stamp(_ s: Double, inline: Bool = false) -> String {
        guard s > 0 else { return "" }
        let cal = Calendar.current, d = Date(timeIntervalSince1970: s), t = Fmt.time(s)
        let word = { (w: String) in "\(inline ? w.lowercased() : w) \(t)" }
        if cal.isDateInToday(d) { return word("Today") }
        if cal.isDateInTomorrow(d) { return word("Tomorrow") }
        if cal.isDateInYesterday(d) { return word("Yesterday") }
        let days = cal.dateComponents([.day], from: cal.startOfDay(for: Date()), to: cal.startOfDay(for: d)).day ?? 99
        return abs(days) < 7 ? "\(weekday.string(from: d)) \(t)" : "\(monthDay.string(from: d)), \(t)"
    }

    /// What a run did, in a few words.
    static func result(_ e: JSON) -> String {
        switch e["result"].string {
        case "started": return e["manual"].bool ? "Ran (Run now)" : "Ran"
        case "queued": return "Queued behind a turn"
        case "held": return "Held for a restart"
        case "skipped": return "Skipped: its last run was still going"
        case "missed": return "Missed: \(e["note"].string.replacingOccurrences(of: "missed while", with: "while"))"
        default: return "Failed: \(e["note"].string)"
        }
    }

    private static let weekday: DateFormatter = { let f = DateFormatter(); f.setLocalizedDateFormatFromTemplate("EEE"); return f }()
    private static let monthDay: DateFormatter = { let f = DateFormatter(); f.setLocalizedDateFormatFromTemplate("MMM d"); return f }()
}

// MARK: - Page

/// Every schedule, soonest first, the paused and finished ones after.
struct SchedulesView: View {
    @Environment(AppModel.self) var model
    @ObservedObject private var store = ScheduleStore.shared

    var sorted: [Schedule] {
        store.list.sorted { a, b in
            let ra = a.paused || a.done ? 1 : 0, rb = b.paused || b.done ? 1 : 0
            return ra != rb ? ra < rb : ra == 0 ? a.nextAt < b.nextAt : a.name.localizedCompare(b.name) == .orderedAscending
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Schedules", subtitle: store.list.isEmpty ? "" : "\(store.list.count)", icon: "clock") {
                IconButton(icon: "plus", help: "New schedule: a task that starts on its own") { store.new(project: model.contextProject ?? AppModel.rootId) }
                    .tourAnchor("schedules.new")
            }
            if store.list.isEmpty { empty } else { rows }
        }
        .task { if !store.loaded { await store.load() } }
    }

    var empty: some View {
        EmptyState(icon: "clock", title: "No schedules", detail: "Start a task at a set time or on a repeat, or right-click a chat › Schedule… to follow it up.") {
            Button { store.new(project: model.contextProject ?? AppModel.rootId) } label: { Label("New schedule", systemImage: "plus") }
                .buttonStyle(LButton())
        }
    }

    var rows: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(sorted) { ScheduleRow(s: $0).transition(.opacity).tourAnchor("schedules.row") }
            }
            .padding(.bottom, 14.z)
        }
    }
}

struct ScheduleRow: View {
    @Environment(AppModel.self) var model
    let s: Schedule

    var body: some View {
        HoverRow(height: 56) {
            HStack(spacing: 12.z) {
                AgentMark(agent: model.scheduleAgent(s), size: 18).opacity(s.paused || s.done ? 0.5 : 1)
                VStack(alignment: .leading, spacing: 3.z) {
                    Text(s.name).font(T.ui(13, .medium)).foregroundStyle(s.paused || s.done ? T.text2 : T.text).lineLimit(1).help(s.prompt)
                    targetLine
                }
                Spacer(minLength: 16.z)
                VStack(alignment: .trailing, spacing: 3.z) {
                    repeatLine
                    status
                }
                MoreMenu(help: "More", size: B.small) { ScheduleItems(s: s) }
                    .tourAnchor("schedules.more")
            }
        }
        .onTapGesture { ScheduleStore.shared.edit(s) }
        .contextMenu { ScheduleItems(s: s) }
    }

    /// The repeat in words; a one-off's time is the status under it, a cron line words can't say reads as code.
    @ViewBuilder var repeatLine: some View {
        switch s.when["kind"].string {
        case "once": Text("Once").font(T.ui(12.5)).foregroundStyle(T.text2)
        case "cron" where When.cronText(s.when["cron"].string) == nil: Text(verbatim: s.when["cron"].string).font(T.mono(12)).foregroundStyle(T.text2).lineLimit(1)
        default: Text(When.text(s.when)).font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(1)
        }
    }

    var targetLine: some View {
        HStack(spacing: 5.z) {
            Image(systemName: s.isChat ? "bubble.left" : "square.and.pencil").font(T.ui(10, .medium))
            Text(model.scheduleTarget(s)).lineLimit(1)
        }
        .font(T.ui(12)).foregroundStyle(T.text3)
    }

    @ViewBuilder var status: some View {
        let failed = s.last["result"].string == "failed"
        if s.paused {
            Text(failed ? s.last["note"].string.capitalizedFirst : "Paused").foregroundStyle(failed ? T.orange : T.text3)
                .font(T.ui(12)).lineLimit(1)
        } else if s.done {
            Text(verbatim: "Ran \(When.stamp(s.last["ranAt"].double / 1000, inline: true))").font(T.ui(12)).foregroundStyle(T.text3)
        } else {
            Text(verbatim: "Runs \(When.stamp(s.nextAt, inline: true))").font(T.ui(12)).foregroundStyle(T.text3)
        }
    }
}

/// A schedule's menu: the row's ⋯ and right-click.
struct ScheduleItems: View {
    @Environment(AppModel.self) var model
    let s: Schedule

    var body: some View {
        let store = ScheduleStore.shared
        Button { store.edit(s) } label: { Label("Edit…", systemImage: "pencil") }
        Button { Task { await store.runNow(s, model: model) } } label: { Label("Run Now", systemImage: "play") }
        if !s.done {
            Button { Task { await store.setPaused(s, !s.paused, model: model) } } label: { Label(s.paused ? "Resume" : "Pause", systemImage: s.paused ? "play.circle" : "pause.circle") }
        }
        if s.isChat {
            Button { model.open(s.chat) } label: { Label("Open Chat", systemImage: "bubble.left") }
        } else if !s.lastRun.isEmpty {
            Button { model.open(s.lastRun) } label: { Label("Open Last Run", systemImage: "arrow.up.forward.app") }
        }
        Divider()
        Button(role: .destructive) { Task { _ = await store.delete(s, model: model) } } label: { Label("Delete…", systemImage: "trash") }
    }
}

/// A chat's menu: Schedule…, or its schedules and New Schedule….
struct ScheduleMenuItems: View {
    let session: Session
    @ObservedObject private var store = ScheduleStore.shared

    var body: some View {
        let mine = store.forChat(session.id)
        if mine.isEmpty {
            Button { store.new(chat: session.id) } label: { Label("Schedule…", systemImage: "clock") }
        } else {
            Menu {
                ForEach(mine) { s in
                    Button { store.edit(s) } label: { Text(verbatim: "\(s.name) · \(s.paused ? "Paused" : When.text(s.when))") }
                }
                Divider()
                Button { store.new(chat: session.id) } label: { Label("New Schedule…", systemImage: "plus") }
            } label: { Label("Schedules", systemImage: "clock") }
        }
    }
}

extension AppModel {
    /// The agent a schedule runs on: its chat's, or the task's pick, else the project's.
    func scheduleAgent(_ s: Schedule) -> AgentKind {
        if !s.isChat { return s.target["agent"].nonEmpty.map(AgentKind.of) ?? defaultAgent(project: s.target["project"].string) }
        let chat = sessions.first { $0.id == s.chat }
        if let own = chat?.j["agent"].nonEmpty, chat?.isOrchestrator == false { return AgentKind.of(own) }
        let orchestrator = isOrchestratorRun(s.chat)
        return defaultAgent(project: orchestrator ? project(ofOrchestrator: s.chat) : chat?.project, orchestrator: orchestrator)
    }

    /// "WEB-131 Rate-limit the search API", or "New task in storefront".
    func scheduleTarget(_ s: Schedule) -> String {
        guard s.isChat else { return "New task in \(project(s.target["project"].string)?.name ?? "a removed project")" }
        return sessions.contains { $0.id == s.chat } ? sessionTitle(s.chat) : "A chat that's gone"
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

// MARK: - Sheet

/// The sheet's fields: a schedule being made (`id` empty) or edited.
struct ScheduleDraft: Equatable {
    /// This opening of the sheet: a new draft starts a new sheet.
    let key = UUID()
    var id = ""
    var name = ""
    var prompt = ""
    /// The chat it follows up; empty for a new task each run.
    var chat = ""
    /// A new task's project: Default's id (`AppModel.rootId`, which is main-actor bound) until picked.
    var project = "default"
    var agent = ""
    var model = ""
    var workspace = "worktree"
    var kind = "weekdays"
    var time = ScheduleDraft.at(9, 0)
    var at = ScheduleDraft.nextHour()
    var days: Set<Int> = [1]
    var every = 2
    var cron = "0 9 * * 1-5"
    var history: [JSON] = []
    var paused = false

    var isNew: Bool { id.isEmpty }

    init(chat: String) { self.chat = chat }
    init(project: String) { self.project = project }
    init(_ s: Schedule) {
        id = s.id
        name = s.name
        prompt = s.prompt
        chat = s.isChat ? s.chat : ""
        project = s.target["project"].nonEmpty ?? "default"
        agent = s.target["agent"].string
        model = s.target["model"].string
        workspace = s.target["workspace"].nonEmpty ?? "worktree"
        history = s.history
        paused = s.paused
        let w = s.when
        kind = w["kind"].string
        if let t = w["time"].nonEmpty { time = ScheduleDraft.parse(t) }
        if kind == "once" { at = Date(timeIntervalSince1970: w["at"].double / 1000) }
        if kind == "weekly" { days = Set(w["days"].array.map(\.int)) }
        if kind == "hours" { every = w["every"].int }
        if kind == "cron" { cron = w["cron"].string }
    }

    static func at(_ h: Int, _ m: Int) -> Date { Calendar.current.date(bySettingHour: h, minute: m, second: 0, of: Date()) ?? Date() }
    static func nextHour() -> Date {
        let c = Calendar.current
        return c.nextDate(after: Date(), matching: DateComponents(minute: 0), matchingPolicy: .nextTime) ?? Date()
    }
    static func parse(_ hhmm: String) -> Date {
        let p = hhmm.split(separator: ":").compactMap { Int($0) }
        return p.count == 2 ? at(p[0], p[1]) : at(9, 0)
    }

    var hhmm: String {
        let c = Calendar.current.dateComponents([.hour, .minute], from: time)
        return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }

    /// The repeat as the server takes it.
    var whenBody: [String: Any] {
        switch kind {
        case "once": return ["kind": "once", "at": Int((at.timeIntervalSince1970 / 60).rounded(.down)) * 60_000]
        case "weekly": return ["kind": "weekly", "days": days.sorted(), "time": hhmm]
        case "hours": return ["kind": "hours", "every": every, "time": hhmm]
        case "cron": return ["kind": "cron", "cron": cron]
        default: return ["kind": kind, "time": hhmm]
        }
    }

    /// What the next-runs preview depends on.
    var whenKey: String { "\(kind)|\(hhmm)|\(Int(at.timeIntervalSince1970 / 60))|\(days.sorted())|\(every)|\(cron)" }
}

/// The sheet over the window, with its scrim; nothing at all without a draft.
struct ScheduleSheetHost: View {
    @ObservedObject private var store = ScheduleStore.shared

    var body: some View {
        ZStack(alignment: .top) {
            if let d = store.draft {
                T.shade.opacity(0.32).ignoresSafeArea().onTapGesture { store.draft = nil }.transition(.opacity)
                ScheduleSheet(start: d).id(d.key).padding(.top, 96.z).transition(.opacity)
            }
        }
        .allowsHitTesting(store.draft != nil)
        .animation(M.snappy, value: store.draft == nil)
    }
}

struct ScheduleSheet: View {
    @Environment(AppModel.self) var model
    @StateObject private var d: Box<ScheduleDraft>
    @StateObject private var next = Box<[Double]>([])
    @StateObject private var problem = Box("")
    @StateObject private var busy = Box(false)
    @StateObject private var projectOpen = Box(false)
    @FocusState private var promptFocused: Bool

    init(start: ScheduleDraft) { _d = StateObject(wrappedValue: Box(start)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Hairline()
            VStack(alignment: .leading, spacing: 12.z) {
                nameRow
                promptRow
                if d.v.chat.isEmpty { taskRows }
                repeatRow
                whenDetail
                nextRow
                if !d.v.history.isEmpty { historyRow }
            }
            .padding(18.z)
            Hairline()
            buttons
        }
        .frame(width: 520.z)
        .floatingPanel()
        .onKeyPress(.escape) { ScheduleStore.shared.draft = nil; return .handled }
        .task(id: d.v.whenKey) { await preview() }
    }

    var header: some View {
        VStack(alignment: .leading, spacing: 4.z) {
            HStack(spacing: 8.z) {
                Image(systemName: "clock").font(T.ui(13, .medium)).foregroundStyle(T.text2)
                Text(d.v.isNew ? "New schedule" : "Edit schedule").font(T.ui(14, .semibold)).foregroundStyle(T.text)
            }
            Text(verbatim: d.v.chat.isEmpty ? "Starts a new task each time it runs" : "Follows up \u{201C}\(model.sessionTitle(d.v.chat))\u{201D}")
                .font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(1)
        }
        .padding(.horizontal, 18.z).padding(.top, 16.z).padding(.bottom, 14.z)
    }

    func row<C: View>(_ label: String, top: Bool = false, @ViewBuilder _ content: () -> C) -> some View {
        HStack(alignment: top ? .top : .center, spacing: 12.z) {
            Text(label).font(T.ui(12.5)).foregroundStyle(T.text2)
                .frame(width: 76.z, alignment: .leading).padding(.top, top ? 8.z : 0)
            content().frame(maxWidth: .infinity, minHeight: 28.z, alignment: top ? .topLeading : .leading)
        }
    }

    var nameRow: some View {
        row("Name") { LField(placeholder: "Named after the prompt", text: $d.v.name) }
    }

    var promptRow: some View {
        row("Prompt", top: true) {
            TextEditor(text: $d.v.prompt)
                .font(T.ui(13)).scrollContentBackground(.hidden).scrollIndicators(.never)
                .focused($promptFocused)
                .padding(.horizontal, 5.z).padding(.vertical, 7.z)
                .frame(height: 104.z)
                .overlay(alignment: .topLeading) { promptHint }
                .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.raised))
                .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(promptFocused ? T.focus : T.line, lineWidth: 1))
        }
    }

    @ViewBuilder var promptHint: some View {
        if d.v.prompt.isEmpty {
            Text(model.isOrchestratorRun(d.v.chat) ? "What to ask, or /brief 24h for a Summary" : d.v.chat.isEmpty ? "The task's brief" : "What to send the chat")
                .font(T.ui(13)).foregroundStyle(T.text3).padding(.horizontal, 10.z).padding(.vertical, 7.z).allowsHitTesting(false)
        }
    }

    // MARK: task

    var taskRows: some View {
        VStack(alignment: .leading, spacing: 12.z) {
            row("Project") { HStack(spacing: 4.z) { projectPicker; workspacePicker } }
            row("Agent") { HStack(spacing: 4.z) { agentPicker; if !d.v.agent.isEmpty { modelPicker } } }
        }
    }

    var projectPicker: some View {
        Button { projectOpen.v.toggle() } label: {
            PickerChip(text: model.project(d.v.project)?.name ?? "Project", open: projectOpen.v) {
                if let p = model.project(d.v.project) { ProjectBadge(project: p, size: 14) }
            }
        }
        .buttonStyle(Pressable())
        .popover(isPresented: $projectOpen.v, arrowEdge: .bottom) {
            ProjectPanel(current: d.v.project) { id in projectOpen.v = false; d.v.project = id } add: { projectOpen.v = false; model.addProject() }
                .environment(model)
        }
    }

    var agentPicker: some View {
        let own = d.v.agent.isEmpty ? model.defaultAgent(project: d.v.project) : AgentKind.of(d.v.agent)
        let choices = [Choice(id: "", title: "Project's agent", detail: model.defaultAgent(project: d.v.project).label, agent: model.defaultAgent(project: d.v.project))]
            + AgentKind.allCases.map { Choice(id: $0.rawValue, title: $0.label, agent: $0) }
        return ChoicePicker(text: d.v.agent.isEmpty ? "Project's agent" : own.label, choices: choices, current: d.v.agent) { id in
            if id != d.v.agent { d.v.agent = id; d.v.model = "" }
        } lead: { AgentMark(agent: own, size: 14) }
    }

    var modelPicker: some View {
        let models = model.models(for: AgentKind.of(d.v.agent))
        let label = models.first { $0["id"].string == d.v.model }?["label"].nonEmpty ?? (d.v.model.isEmpty ? "Default model" : d.v.model)
        let choices = [Choice(id: "", title: "Default model")] + models.map { Choice(id: $0["id"].string, title: $0["label"].nonEmpty ?? $0["id"].string) }
        return ChoicePicker(text: label, choices: choices, current: d.v.model) { d.v.model = $0 } lead: { EmptyView() }
    }

    var workspacePicker: some View {
        let choices = [Choice(id: "worktree", title: "New worktree", detail: "A fresh branch in its own folder, each run", icon: "arrow.triangle.branch"), Choice(id: "local", title: "Local checkout", detail: "Every run edits the project's own checkout", icon: "laptopcomputer")]
        return ChoicePicker(text: d.v.workspace == "local" ? "Local checkout" : "New worktree", choices: choices, current: d.v.workspace) { d.v.workspace = $0 } lead: {
            Image(systemName: d.v.workspace == "local" ? "laptopcomputer" : "arrow.triangle.branch").font(T.ui(11)).foregroundStyle(d.v.workspace == "local" ? T.orange : T.text2)
        }
    }

    // MARK: when

    var repeatRow: some View {
        row("Repeat") {
            ChoicePicker(text: When.kinds.first { $0.id == d.v.kind }?.label ?? "Repeat", choices: When.kinds.map { Choice(id: $0.id, title: $0.label) }, current: d.v.kind) { d.v.kind = $0 } lead: {
                Image(systemName: d.v.kind == "once" ? "calendar" : "repeat").font(T.ui(11)).foregroundStyle(T.text2)
            }
        }
    }

    @ViewBuilder var whenDetail: some View {
        switch d.v.kind {
        case "once": row("On") { HStack(spacing: 8.z) { ClockField(date: $d.v.at, day: true); ClockField(date: $d.v.at) } }
        case "weekly": weekly
        case "hours": hours
        case "cron": cron
        default: row("At") { ClockField(date: $d.v.time) }
        }
    }

    var weekly: some View {
        VStack(alignment: .leading, spacing: 12.z) {
            row("On") {
                HStack(spacing: 4.z) {
                    ForEach(When.week, id: \.self) { day in
                        DayToggle(label: When.dayName(day), on: d.v.days.contains(day)) {
                            if d.v.days.contains(day) { if d.v.days.count > 1 { d.v.days.remove(day) } } else { d.v.days.insert(day) }
                        }
                    }
                }
            }
            row("At") { ClockField(date: $d.v.time) }
        }
    }

    var hours: some View {
        row("Every") {
            HStack(spacing: 8.z) {
                ChoicePicker(text: d.v.every == 1 ? "1 hour" : "\(d.v.every) hours", choices: When.hourSteps.map { Choice(id: "\($0)", title: $0 == 1 ? "1 hour" : "\($0) hours") }, current: "\(d.v.every)") { d.v.every = Int($0) ?? 2 } lead: { EmptyView() }
                Text("from").font(T.ui(12.5)).foregroundStyle(T.text2)
                ClockField(date: $d.v.time)
            }
        }
    }

    var cron: some View {
        row("Line", top: true) {
            VStack(alignment: .leading, spacing: 5.z) {
                TextField("", text: $d.v.cron)
                    .textFieldStyle(.plain).font(T.mono(13))
                    .padding(.horizontal, 10.z).frame(height: 32.z)
                    .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.raised))
                    .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
                Text("Minute, hour, day of the month, month, day of the week").font(T.ui(11.5)).foregroundStyle(T.text3).padding(.leading, 10.z)
            }
        }
    }

    var nextRow: some View {
        row("Next") {
            if !problem.v.isEmpty {
                Text(problem.v.capitalizedFirst).font(T.ui(12.5)).foregroundStyle(T.red).lineLimit(2)
            } else {
                Text(verbatim: nextText).font(T.ui(12.5)).foregroundStyle(d.v.paused ? T.text3 : T.text).lineLimit(1)
            }
        }
    }

    /// The next three runs; a paused schedule's, were it resumed now.
    var nextText: String {
        guard !next.v.isEmpty else { return " " }
        return ((d.v.paused ? ["Paused"] : []) + next.v.map { When.stamp($0) }).joined(separator: "  ·  ")
    }

    var historyRow: some View {
        row("Last runs", top: true) {
            VStack(alignment: .leading, spacing: 4.z) {
                ForEach(Array(d.v.history.prefix(4).enumerated()), id: \.offset) { _, e in
                    HStack(spacing: 10.z) {
                        Text(verbatim: When.stamp(e["at"].double / 1000)).foregroundStyle(T.text2).frame(width: 120.z, alignment: .leading)
                        Text(When.result(e)).foregroundStyle(e["result"].string == "failed" ? T.orange : T.text3).lineLimit(1)
                    }
                    .font(T.ui(12))
                }
            }
            .padding(.top, 8.z)
        }
    }

    var buttons: some View {
        HStack(spacing: 8.z) {
            if !d.v.isNew {
                Button("Delete…") {
                    guard let s = ScheduleStore.shared.list.first(where: { $0.id == d.v.id }) else { return }
                    Task { if await ScheduleStore.shared.delete(s, model: model) { ScheduleStore.shared.draft = nil } }
                }
                .buttonStyle(LButton(.danger))
            }
            Spacer()
            Button("Cancel") { ScheduleStore.shared.draft = nil }.buttonStyle(LButton())
            Button(d.v.isNew ? "Schedule" : "Save") { save() }
                .buttonStyle(LButton(.primary))
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(busy.v || d.v.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !problem.v.isEmpty)
                .help("⌘↩")
        }
        .padding(.horizontal, 14.z).padding(.vertical, 12.z)
    }

    func save() {
        busy.v = true
        Task {
            if await ScheduleStore.shared.save(d.v, model: model) { ScheduleStore.shared.draft = nil }
            busy.v = false
        }
    }

    /// The next three runs as the server works them out, or why it can't.
    func preview() async {
        try? await Task.sleep(nanoseconds: 250_000_000)
        guard !Task.isCancelled else { return }
        do {
            let out = try await API.post("/api/schedules/preview", ["when": d.v.whenBody])
            next.v = out["next"].array.map { $0.double / 1000 }
            problem.v = ""
        } catch {
            problem.v = error.localizedDescription
            next.v = []
        }
    }
}

/// One of a `ChoicePicker`'s choices.
struct Choice: Identifiable {
    let id: String
    let title: String
    var detail = ""
    var icon: String? = nil
    var agent: AgentKind? = nil
}

/// A value picker the way the composer's are: a PickerChip that opens its choices in a popover.
struct ChoicePicker<Lead: View>: View {
    let text: String
    let choices: [Choice]
    let current: String
    let pick: (String) -> Void
    @ViewBuilder var lead: () -> Lead
    @StateObject private var open = Box(false)

    var body: some View {
        Button { open.v.toggle() } label: { PickerChip(text: text, open: open.v, lead: lead) }
            .buttonStyle(Pressable())
            .popover(isPresented: $open.v, arrowEdge: .bottom) { list }
    }

    var list: some View {
        ScrollView {
            VStack(spacing: 1) {
                ForEach(choices) { c in
                    Button { open.v = false; pick(c.id) } label: {
                        PickRow(title: c.title, subtitle: c.detail, checked: c.id == current, height: c.detail.isEmpty ? 32 : 42) { mark(c) } trail: { EmptyView() }
                    }
                    .buttonStyle(HoverPick())
                }
            }
            .padding(5.z)
        }
        .scrollIndicators(.never)
        .frame(width: 280.z, height: min(CGFloat(choices.reduce(0) { $0 + ($1.detail.isEmpty ? 33 : 43) }) + 10, 320).z)
        .background(T.raised)
    }

    @ViewBuilder func mark(_ c: Choice) -> some View {
        if let a = c.agent { AgentMark(agent: a, size: 16) }
        else if let i = c.icon { Image(systemName: i).font(T.ui(12)).foregroundStyle(T.text2) }
    }
}

/// A day of the week in the weekly picker: on or off.
struct DayToggle: View {
    let label: String
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: action) {
            Text(label).font(T.ui(12, .medium))
                .foregroundStyle(on ? T.text : T.text3)
                .frame(width: 40.z, height: B.small.z)
                .background(RoundedRectangle(cornerRadius: B.radius(B.small).z, style: .continuous).fill(on ? T.selected : hover.v ? T.hover : .clear))
                .overlay(RoundedRectangle(cornerRadius: B.radius(B.small).z, style: .continuous).stroke(on ? T.line : T.lineSoft, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
    }
}

/// A time (or a day) typed in place, in the app's field style: an unbezeled
/// NSDatePicker. Times read 24-hour like every time in the app (`Fmt.time`);
/// a day follows the user's locale.
struct ClockField: View {
    @Binding var date: Date
    var day = false

    var body: some View {
        DateText(date: $date, day: day)
            .fixedSize()
            .padding(.horizontal, 6.z).frame(height: 28.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.raised))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
    }
}

private struct DateText: NSViewRepresentable {
    @Binding var date: Date
    let day: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSDatePicker {
        let p = NSDatePicker()
        p.datePickerStyle = .textField
        p.isBezeled = false
        p.isBordered = false
        p.drawsBackground = false
        p.datePickerElements = day ? [.yearMonthDay] : [.hourMinute]
        if !day { p.locale = Locale(identifier: "en_GB") }
        p.font = .systemFont(ofSize: 13.z)
        p.textColor = NT.text
        p.target = context.coordinator
        p.action = #selector(Coordinator.changed(_:))
        return p
    }

    func updateNSView(_ p: NSDatePicker, context: Context) {
        context.coordinator.set = { date = $0 }
        if p.dateValue != date { p.dateValue = date }
    }

    final class Coordinator: NSObject {
        var set: (Date) -> Void = { _ in }
        @objc func changed(_ sender: NSDatePicker) { set(sender.dateValue) }
    }
}
