import AppKit
import SwiftUI

// A session's subagents and background commands (server/stream.js folds
// Claude's task_* events into each message's `tasks`): the strip over the
// composer, its list, a card in the transcript where each one started, and
// a tab per task with the subagent's own steps or the command's live output.

// MARK: - Data

struct AgentTask: Identifiable, Hashable {
    let j: JSON
    var id: String { j["id"].string }
    /// The server keeps Claude's own kind: `bash` (a background command or a
    /// Monitor), `agent` (a subagent), or another it names (a workflow).
    var isAgent: Bool { j["type"].string.contains("agent") }
    var isCommand: Bool { j["type"].string == "bash" }
    var title: String { j["description"].nonEmpty ?? (isAgent ? "Subagent" : command.isEmpty ? kindLabel : command) }
    var subagentType: String { j["subagentType"].string }
    var prompt: String { j["prompt"].string }
    var background: Bool { j["background"].bool }
    var status: String { j["status"].nonEmpty ?? "running" }
    var running: Bool { status == "running" }
    var startedAt: Double { j["startedAt"].double / 1000 }
    var endedAt: Double { j["endedAt"].double / 1000 }
    var tokens: Int { j["tokens"].int }
    var toolUses: Int { j["toolUses"].int }
    var lastTool: String { j["lastTool"].string }
    var activity: String { j["activity"].string }
    var summary: String { j["summary"].string }
    var command: String { j["command"].string }
    var steps: [JSON] { j["steps"].array }

    var kindLabel: String {
        if isCommand { return background ? "Background command" : "Command" }
        if !isAgent { return j["type"].string == "workflow" ? "Workflow" : "Background task" }
        let t = subagentType.isEmpty || subagentType == "general-purpose" ? "Subagent" : "\(subagentType) subagent"
        return background ? "\(t) · background" : t
    }

    var icon: String { isAgent ? "person.crop.rectangle.stack" : "terminal" }

    /// A background command that's done (a test run, an `until …; do sleep`
    /// poll): the strip doesn't count it and its list folds it away. Subagents
    /// and anything still running always show.
    var finishedCommand: Bool { isCommand && !running }

    func elapsed(_ now: Date = Date()) -> Double {
        guard startedAt > 0 else { return j["durationMs"].double / 1000 }
        return max(0, (endedAt > 0 ? endedAt : running ? now.timeIntervalSince1970 : startedAt + j["durationMs"].double / 1000) - startedAt)
    }

    static func clock(_ s: Double) -> String {
        let n = Int(s.rounded())
        return n < 60 ? "\(n)s" : n < 3600 ? "\(n / 60)m \(String(format: "%02d", n % 60))s" : "\(n / 3600)h \(String(format: "%02d", n / 60 % 60))m"
    }
}

enum TaskTone {
    static func color(_ status: String) -> Color {
        switch status {
        case "running": return T.yellow
        case "completed": return T.green
        case "failed": return T.red
        default: return T.orange
        }
    }

    static func label(_ status: String) -> String {
        switch status {
        case "running": return "Running"
        case "completed": return "Done"
        case "failed": return "Failed"
        case "stopped": return "Stopped"
        default: return status.capitalized
        }
    }
}

extension AppModel {
    /// Every task in the chat, oldest first.
    func agentTasks(_ runId: String) -> [AgentTask] {
        box(runId).tasks
    }

    func agentTask(_ runId: String, _ id: String) -> AgentTask? { agentTasks(runId).first { $0.id == id } }

    func openTaskTab(_ runId: String, _ taskId: String, in pane: String? = nil) {
        withAnimation(M.snappy) {
            if !(taskTabs[runId] ?? []).contains(taskId) { taskTabs[runId, default: []].append(taskId) }
            showTab("task-\(taskId)", of: runId, in: pane)
        }
    }

    func closeTaskTab(_ runId: String, _ taskId: String) {
        withAnimation(M.snappy) {
            taskTabs[runId]?.removeAll { $0 == taskId }
            vacate(runId, "task-\(taskId)")
        }
    }

    func stopAgentTask(_ runId: String, _ t: AgentTask) async {
        await act {
            try await API.post("/api/runs/\(API.q(runId))/tasks/\(API.q(t.id))/stop")
            self.say("Stopping \(t.title)")
        }
    }
}

// MARK: - Pieces

/// The task's mark: what it is, ringed in its state.
struct TaskMark: View {
    let task: AgentTask
    var size: CGFloat = 26

    var body: some View {
        let tone = TaskTone.color(task.status)
        ZStack {
            RoundedRectangle(cornerRadius: size.z * 0.28, style: .continuous).fill(tone.opacity(0.12))
            RoundedRectangle(cornerRadius: size.z * 0.28, style: .continuous).stroke(tone.opacity(0.35), lineWidth: 1)
            Image(systemName: task.icon).font(T.ui(size * 0.44, .medium)).foregroundStyle(tone)
        }
        .frame(width: size.z, height: size.z)
        .overlay(alignment: .bottomTrailing) {
            Group {
                if task.running { LiveIcon(size: size * 0.42) } else {
                    Image(systemName: task.status == "completed" ? "checkmark.circle.fill" : task.status == "failed" ? "xmark.circle.fill" : "stop.circle.fill")
                        .font(T.ui(size * 0.4, .bold)).foregroundStyle(tone)
                }
            }
            .background(Circle().fill(T.panel).padding(-1.5.z))
            .offset(x: 3.z, y: 3.z)
        }
    }
}

struct TaskStatusPill: View {
    let status: String
    var body: some View {
        let tone = TaskTone.color(status)
        HStack(spacing: 5.z) {
            if status == "running" { LiveIcon(size: 9) } else { Circle().fill(tone).frame(width: 6.z, height: 6.z) }
            Text(TaskTone.label(status)).font(T.ui(11, .medium)).foregroundStyle(tone)
        }
        .padding(.horizontal, 7.z).frame(height: 20.z)
        .background(Capsule().fill(tone.opacity(0.1)))
        .overlay(Capsule().stroke(tone.opacity(0.25), lineWidth: 1))
        .fixedSize()
    }
}

/// "4 tools · 18.4k tokens · 1m 30s", ticking while it runs.
struct TaskMetrics: View {
    let task: AgentTask
    var font: Font = T.ui(11.5)

    var body: some View {
        if task.running { TimelineView(.periodic(from: .now, by: 1)) { line($0.date) } } else { line(Date()) }
    }

    func line(_ now: Date) -> some View {
        let parts = [
            task.isAgent && task.toolUses > 0 ? (task.toolUses == 1 ? "1 tool" : "\(task.toolUses) tools") : "",
            task.tokens > 0 ? "\(Fmt.tokens(task.tokens)) tokens" : "",
            task.elapsed(now) > 0 ? AgentTask.clock(task.elapsed(now)) : "",
        ].filter { !$0.isEmpty }
        return Text(parts.joined(separator: " · ")).font(font).foregroundStyle(T.text3).monospacedDigit().lineLimit(1)
    }
}

// MARK: - Strip over the composer

/// What's running beside the chat and what Bridge watches for it (Watches.swift),
/// one click from the list. Subagents lead; a background command counts only
/// while it runs.
struct TaskStrip: View {
    @Environment(AppModel.self) var model
    let runId: String
    @StateObject private var open = Box(false)
    @StateObject private var hover = Box(false)
    @ObservedObject private var data = ComposerData.shared
    @ObservedObject private var schedules = ScheduleStore.shared

    var body: some View {
        let shown = TaskStrip.counted(model.agentTasks(runId))
        let watches = model.watches(runId)
        let lastTurn = model.runData(runId)["messages"].array.last { $0["role"].string == "assistant" }?["tasks"].array.map(AgentTask.init) ?? []
        if !watches.isEmpty || !shown.commands.isEmpty || shown.agents.contains(where: \.running) || lastTurn.contains(where: \.isAgent) {
            Button { open.v.toggle() } label: { bar(agents: shown.agents, commands: shown.commands, watches: watches) }
                .buttonStyle(Pressable())
                .hoverBox(hover)
                .help("What runs beside this chat and what Bridge watches for it")
                .popover(isPresented: $open.v, arrowEdge: .top) { TaskListPanel(runId: runId) { open.v = false }.environment(model) }
                .padding(.horizontal, 44.z)
                .frame(maxWidth: 920.z)
                .frame(maxWidth: .infinity)
                .transition(.opacity)
                .onChange(of: data.snapshotOpen) { snapshot() }
        }
    }

    /// The `tasks` and `watches` snapshot pages open a chat's list, `watches-panel` the orchestrator panel's.
    func snapshot() {
        let page = data.snapshotOpen, orch = model.isOrchestratorRun(runId)
        if (page == "tasks" || page == "watches") && !orch || page == "watches-panel" && orch { open.v = true } else if open.v && !page.isEmpty { open.v = false }
    }

    /// What the strip counts, subagents first: the running ones, else every
    /// one (newest first); then the background commands still running.
    static func counted(_ all: [AgentTask]) -> (agents: [AgentTask], commands: [AgentTask]) {
        let agents = all.filter(\.isAgent), live = agents.filter(\.running)
        return (live.isEmpty ? Array(agents.reversed()) : live, all.filter { !$0.isAgent && $0.running })
    }

    /// "2 subagents · 1 background command running", "1 subagent finished",
    /// "1 subagent finished · 1 background command running"; a running task
    /// that's neither (a workflow) is a "background task".
    static func summary(agents: [AgentTask], commands: [AgentTask]) -> String {
        func n(_ k: Int, _ what: String) -> String { k == 0 ? "" : k == 1 ? "1 \(what)" : "\(k) \(what)s" }
        let cmds = commands.filter(\.isCommand).count
        let a = n(agents.count, "subagent")
        let kinds: [String] = [n(cmds, "background command"), n(commands.count - cmds, "background task")]
        let c = kinds.filter { !$0.isEmpty }.joined(separator: " · ")
        if let first = agents.first, !first.running { return c.isEmpty ? "\(a) finished" : "\(a) finished · \(c) running" }
        return [a, c].filter { !$0.isEmpty }.joined(separator: " · ") + " running"
    }

    /// The tasks' line, then what Bridge watches: "1 subagent running · watching PR #482";
    /// watches alone lead: "Watching PR #482".
    static func summary(agents: [AgentTask], commands: [AgentTask], watches: [Watch]) -> String {
        let w = Watch.summary(watches)
        if agents.isEmpty && commands.isEmpty { return String(w.prefix(1)).uppercased() + String(w.dropFirst()) }
        let t = summary(agents: agents, commands: commands)
        return w.isEmpty ? t : "\(t) · \(w)"
    }

    func bar(agents: [AgentTask], commands: [AgentTask], watches: [Watch]) -> some View {
        let shown = agents + commands
        let live = shown.filter(\.running)
        return HStack(spacing: 10.z) {
            marks(shown, watches)
            Text(TaskStrip.summary(agents: agents, commands: commands, watches: watches)).font(T.ui(12, .medium)).foregroundStyle(live.isEmpty && watches.isEmpty ? T.text2 : T.text).lineLimit(1).layoutPriority(1)
            detail(live: live, watches: watches)
            Spacer(minLength: 8.z)
            Text(open.v ? "Hide" : "View").font(T.ui(11.5, .medium)).foregroundStyle(T.text3).fixedSize()
            Image(systemName: "chevron.up").font(T.ui(9, .bold)).foregroundStyle(T.text3)
                .rotationEffect(.degrees(open.v ? 180 : 0))
        }
        .padding(.horizontal, 12.z).frame(height: 34.z)
        .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(hover.v || open.v ? T.hover : T.raised.opacity(0.85)))
        .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(edge(live: live, watches: watches), lineWidth: 1))
        .contentShape(Rectangle())
        .animation(M.snappy, value: live.count)
    }

    /// Up to three marks: the tasks', then the watches'.
    func marks(_ shown: [AgentTask], _ watches: [Watch]) -> some View {
        HStack(spacing: -6.z) {
            ForEach(Array(shown.prefix(3))) { t in TaskMark(task: t, size: 20) }
            ForEach(Array(watches.prefix(max(0, 3 - shown.count)))) { w in WatchMark(watch: w, size: 20) }
        }
    }

    /// What the first running task is doing, else what a lone watch reads.
    @ViewBuilder func detail(live: [AgentTask], watches: [Watch]) -> some View {
        if let t = live.first {
            Text(t.activity.isEmpty ? t.title : t.activity).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail)
        } else if watches.count == 1, let w = watches.first {
            Text(w.status).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail)
        }
    }

    /// Yellow while a task runs, orange for a stuck turn or a heavy one on a busy Mac, else the plain line: a watch is quiet.
    func edge(live: [AgentTask], watches: [Watch]) -> Color {
        if !live.isEmpty { return T.yellow.opacity(0.25) }
        return watches.contains { $0.kind == .stuck || $0.kind == .load } ? T.orange.opacity(0.3) : T.line
    }
}

/// The strip's list, newest first: what's running (subagents first), what
/// Bridge watches, then the finished subagents; finished background commands
/// wait behind a link.
struct TaskListPanel: View {
    @Environment(AppModel.self) var model
    let runId: String
    let dismiss: () -> Void
    @StateObject private var showCommands = Box(false)
    @ObservedObject private var schedules = ScheduleStore.shared

    var body: some View {
        let all = Array(model.agentTasks(runId).reversed())
        let running = all.filter { $0.running && $0.isAgent } + all.filter { $0.running && !$0.isAgent }
        let folded = all.filter(\.finishedCommand)
        let done = all.filter { !$0.isCommand && !$0.running } + (showCommands.v ? folded : [])
        let watches = model.watches(runId)
        VStack(spacing: 0) {
            header(count: running.count + watches.count + done.count)
            Hairline()
            ScrollView { list(running: running, watches: watches, done: done, folded: showCommands.v ? 0 : folded.count) }
                .scrollIndicators(.never)
                .frame(maxHeight: 420.z)
        }
        .frame(width: 440.z)
        .background(T.raised)
    }

    func header(count: Int) -> some View {
        HStack(spacing: 8.z) {
            Image(systemName: "square.stack.3d.down.right").font(T.ui(12, .medium)).foregroundStyle(T.text2)
            Text("Background").font(T.ui(13, .semibold))
            Text(verbatim: "\(count)").font(T.ui(12)).foregroundStyle(T.text3).monospacedDigit()
            Spacer()
        }
        .padding(.horizontal, 14.z).frame(height: 40.z)
    }

    /// `folded`: the finished commands still behind "Show N finished commands".
    func list(running: [AgentTask], watches: [Watch], done: [AgentTask], folded: Int) -> some View {
        VStack(spacing: 1) {
            if !running.isEmpty { SectionLabel(text: "Running", count: running.count) }
            ForEach(running) { t in row(t) }
            watching(watches)
            if !done.isEmpty { SectionLabel(text: "Finished", count: done.count) }
            ForEach(done) { t in row(t) }
            if folded > 0 {
                LinkButton(folded == 1 ? "Show 1 finished command" : "Show \(folded) finished commands") { withAnimation(M.snappy) { showCommands.v = true } }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10.z).frame(height: 30.z)
            }
        }
        .padding(5.z)
    }

    /// What Bridge watches, and while this chat's turn runs, the stuck check every turn gets.
    @ViewBuilder func watching(_ watches: [Watch]) -> some View {
        if !watches.isEmpty { SectionLabel(text: "Bridge is watching", count: watches.count) }
        ForEach(watches) { w in WatchRow(watch: w, scope: runId, dismiss: dismiss) }
        if model.inTurn(runId) && !watches.contains(where: { $0.kind == .stuck && $0.runId == runId }) {
            Label("While a turn runs, Bridge flags it after 20 min without output (60 while a tool runs, 15 when the tool's processes use no CPU) or 3 hours in all.", systemImage: "eye")
                .font(T.ui(11.5)).foregroundStyle(T.text3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10.z).padding(.vertical, 8.z)
        }
    }

    func row(_ t: AgentTask) -> some View {
        TaskListRow(task: t, runId: runId) {
            dismiss()
            model.openTaskTab(runId, t.id)
        }
    }
}

struct TaskListRow: View {
    @Environment(AppModel.self) var model
    let task: AgentTask
    let runId: String
    let open: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        let t = task
        HStack(spacing: 10.z) {
            TaskMark(task: t, size: 26)
            VStack(alignment: .leading, spacing: 2.z) {
                Text(t.title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
                HStack(spacing: 4.z) {
                    Text(t.isAgent || t.command.isEmpty ? t.kindLabel : t.command).font(t.isAgent || t.command.isEmpty ? T.ui(11.5) : T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                    Text("·").foregroundStyle(T.text3)
                    TaskMetrics(task: t)
                }
            }
            Spacer(minLength: 6.z)
            if t.running && hover.v {
                Button { Task { await model.stopAgentTask(runId, t) } } label: { Image(systemName: "stop.fill").font(T.ui(9)) }
                    .buttonStyle(LButton(.danger, square: true)).help("Stop this task")
                    .transition(.opacity)
            }
            Image(systemName: "arrow.up.right").font(T.ui(10, .semibold)).foregroundStyle(hover.v ? T.text2 : T.text3)
        }
        .padding(.horizontal, 9.z).frame(height: 50.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(hover.v ? T.selected : .clear))
        .contentShape(Rectangle())
        .onTapGesture(perform: open)
        .hoverBox(hover)
    }
}

// MARK: - Card in the transcript

/// Where a subagent or background command started: what it's doing now,
/// how far it got, and the way into its own tab.
struct TaskCard: View {
    @Environment(AppModel.self) var model
    let task: AgentTask
    let runId: String
    @StateObject private var hover = Box(false)

    var body: some View {
        let t = task
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10.z) {
                TaskMark(task: t, size: 24)
                VStack(alignment: .leading, spacing: 2.z) {
                    HStack(spacing: 6.z) {
                        Text(t.kindLabel).font(T.ui(11.5, .medium)).foregroundStyle(T.text3).lineLimit(1).fixedSize()
                        TaskMetrics(task: t)
                    }
                    Text(t.title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
                }
                Spacer(minLength: 8.z)
                if t.running { TaskStatusPill(status: t.status) }
                HStack(spacing: 4.z) {
                    Text("Open").font(T.ui(11.5, .medium))
                    Image(systemName: "arrow.up.right").font(T.ui(9, .bold))
                }
                .foregroundStyle(hover.v ? T.text : T.text3)
            }
            .padding(.horizontal, 10.z).padding(.vertical, 8.z)
            detail
        }
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(hover.v ? T.hover.opacity(0.6) : T.raised.opacity(0.5)))
        .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(t.running ? T.yellow.opacity(0.22) : T.lineSoft, lineWidth: 1))
        .contentShape(Rectangle())
        .onTapGesture { model.openTaskTab(runId, t.id) }
        .hoverBox(hover)
        .help("Open in its own tab")
    }

    @ViewBuilder var detail: some View {
        let t = task
        if t.running, !(t.activity.isEmpty && t.lastTool.isEmpty) {
            Hairline()
            HStack(spacing: 6.z) {
                if !t.lastTool.isEmpty {
                    Image(systemName: ToolView.icon(t.lastTool)).font(T.ui(10)).foregroundStyle(T.text3)
                    Text(ToolView.display(t.lastTool)).font(T.ui(11.5, .medium)).foregroundStyle(T.text2)
                }
                Text(t.activity).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            .padding(.horizontal, 10.z).padding(.vertical, 6.z)
        } else if !t.running, !t.summary.isEmpty, t.isAgent {
            Hairline()
            Text(Session.plain(t.summary)).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(2)
                .padding(.horizontal, 10.z).padding(.vertical, 7.z)
        }
    }
}

// MARK: - The task's tab

struct TaskView: View {
    @Environment(AppModel.self) var model
    let runId: String
    let taskId: String

    var body: some View {
        if let t = model.agentTask(runId, taskId) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 18.z) {
                        TaskHeader(task: t, runId: runId)
                        if t.isAgent { AgentTaskBody(task: t, runId: runId) } else { CommandTaskBody(task: t, runId: runId) }
                        Color.clear.frame(height: 4.z).id("end")
                    }
                    .padding(.horizontal, 40.z).padding(.vertical, 28.z)
                    .frame(maxWidth: 920.z, alignment: .leading)
                    .frame(maxWidth: .infinity)
                }
                .scrollIndicators(.never)
                .onChange(of: t.steps.count) { if t.running { withAnimation(M.snappy) { proxy.scrollTo("end", anchor: .bottom) } } }
            }
        } else {
            EmptyState(icon: "square.stack.3d.down.right", title: "This task is gone", detail: "Its chat was cleared or compacted.")
        }
    }
}

struct TaskHeader: View {
    @Environment(AppModel.self) var model
    let task: AgentTask
    let runId: String
    @StateObject private var width = Box<CGFloat>(800)

    /// A narrow split pane: icon buttons, two stats a row.
    var compact: Bool { width.v < 520.z }

    var body: some View {
        let t = task
        VStack(alignment: .leading, spacing: 14.z) {
            HStack(alignment: .top, spacing: 14.z) {
                TaskMark(task: t, size: compact ? 32 : 40)
                VStack(alignment: .leading, spacing: 5.z) {
                    HStack(spacing: 8.z) {
                        Text(t.kindLabel).font(T.ui(12, .medium)).foregroundStyle(T.text3).lineLimit(1)
                        TaskStatusPill(status: t.status)
                    }
                    Text(t.title).font(T.ui(compact ? 15 : 18, .semibold)).foregroundStyle(T.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                }
                Spacer(minLength: 8.z)
                actions
            }
            stats
        }
        .padding(compact ? 14.z : 18.z)
        .card(radius: 12)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width.v = $0 }
    }

    @ViewBuilder var actions: some View {
        let t = task
        if t.running {
            if compact {
                IconButton(icon: "stop.fill", help: "Stop this task", tint: T.red) { Task { await model.stopAgentTask(runId, t) } }
            } else {
                Button { Task { await model.stopAgentTask(runId, t) } } label: { Label("Stop", systemImage: "stop.fill") }
                    .buttonStyle(LButton(.danger)).fixedSize()
            }
        }
    }

    @ViewBuilder var stats: some View {
        if task.running { TimelineView(.periodic(from: .now, by: 1)) { statRow($0.date) } } else { statRow(Date()) }
    }

    func statRow(_ now: Date) -> some View {
        let t = task
        return HStack(spacing: 0) {
            stat("Elapsed", t.elapsed(now) > 0 ? AgentTask.clock(t.elapsed(now)) : "–")
            if t.isAgent {
                stat("Tool calls", t.toolUses > 0 ? "\(t.toolUses)" : "–")
                stat("Tokens", t.tokens > 0 ? Fmt.tokens(t.tokens) : "–")
                stat("Last tool", t.lastTool.isEmpty ? "–" : ToolView.display(t.lastTool))
            } else {
                stat("Started", t.startedAt > 0 ? Fmt.clock(t.startedAt) : "–")
                stat("Finished", t.endedAt > 0 ? Fmt.clock(t.endedAt) : t.running ? "Still running" : "–")
            }
        }
    }

    func stat(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 3.z) {
            Text(label.uppercased()).font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text3)
            Text(value).font(T.ui(13, .medium)).foregroundStyle(T.text).monospacedDigit().lineLimit(1).minimumScaleFactor(0.85)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A subagent: what it was asked, every step it took, what it reported.
struct AgentTaskBody: View {
    @Environment(AppModel.self) var model
    let task: AgentTask
    let runId: String
    @StateObject private var promptOpen = Box(false)

    var body: some View {
        let t = task
        VStack(alignment: .leading, spacing: 18.z) {
            if !t.prompt.isEmpty { prompt }
            VStack(alignment: .leading, spacing: 10.z) {
                SectionTitle(text: "Activity", count: t.steps.count)
                if t.steps.isEmpty {
                    Text(t.running ? "Waiting for its first step…" : "It reported without using any tools.").font(T.ui(12)).foregroundStyle(T.text3)
                }
                StepList(steps: t.steps, runId: runId, live: t.running, full: model.toolsInFull)
                if t.j["stepsTruncated"].bool { Text("Later steps weren't kept").font(T.ui(11.5)).foregroundStyle(T.text3) }
                if t.running {
                    HStack(spacing: 7.z) { LiveIcon(size: 11); Text(t.activity.isEmpty ? "Working…" : t.activity).font(T.ui(12)).foregroundStyle(T.text3) }
                }
            }
            if !t.summary.isEmpty {
                VStack(alignment: .leading, spacing: 10.z) {
                    SectionTitle(text: "Result")
                    MarkdownText(text: t.summary)
                        .padding(14.z)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.green.opacity(0.06)))
                        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.green.opacity(0.22), lineWidth: 1))
                }
            }
        }
    }

    var prompt: some View {
        VStack(alignment: .leading, spacing: 8.z) {
            Button { withAnimation(M.snappy) { promptOpen.v.toggle() } } label: {
                HStack(spacing: 6.z) {
                    SectionTitle(text: "Prompt")
                    Image(systemName: "chevron.right").font(T.ui(8, .bold)).foregroundStyle(T.text3).rotationEffect(.degrees(promptOpen.v ? 90 : 0))
                    if !promptOpen.v {
                        Text(task.prompt.replacingOccurrences(of: "\n", with: " ")).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail)
                            .padding(.leading, 6.z)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if promptOpen.v {
                RichText(markdown: task.prompt, size: 12.5, color: NT.text2)
                    .padding(12.z).frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.raised.opacity(0.6)))
                    .transition(.opacity)
            }
        }
    }
}

/// A background command: the line it runs and its output, live.
struct CommandTaskBody: View {
    let task: AgentTask
    let runId: String
    @StateObject private var output = Box<JSON>(.null)
    @StateObject private var failed = Box("")
    @StateObject private var attempt = Box(0)

    var body: some View {
        let t = task
        VStack(alignment: .leading, spacing: 18.z) {
            if !t.command.isEmpty {
                VStack(alignment: .leading, spacing: 8.z) {
                    SectionTitle(text: "Command")
                    HStack(spacing: 8.z) {
                        Text("$").font(T.mono(12, .bold)).foregroundStyle(T.green)
                        Text(t.command).font(T.mono(12)).foregroundStyle(T.text).textSelection(.enabled)
                        Spacer(minLength: 6.z)
                        IconButton(icon: "doc.on.doc", help: "Copy", size: B.small) { copyToPasteboard(t.command) }
                    }
                    .padding(.horizontal, 12.z).padding(.vertical, 8.z)
                    .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.bg.opacity(0.7)))
                    .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.line, lineWidth: 1))
                }
            }
            VStack(alignment: .leading, spacing: 8.z) {
                HStack {
                    SectionTitle(text: "Output")
                    if output.v["truncated"].bool { Text("· last 256 KB").font(T.ui(11.5)).foregroundStyle(T.text3) }
                    Spacer()
                    if !output.v["text"].string.isEmpty { IconButton(icon: "doc.on.doc", help: "Copy output", size: B.small) { copyToPasteboard(output.v["text"].string) } }
                }
                if !failed.v.isEmpty && !t.running {
                    LoadError(title: "Couldn't read the output", message: failed.v) { attempt.v += 1 }
                } else {
                    OutputPane(text: TaskOutput.clean(output.v["text"].string), running: t.running, loaded: !output.v.isNull, exists: output.v["exists"].bool)
                }
            }
            if !t.summary.isEmpty && !t.running {
                Label(t.summary, systemImage: t.status == "completed" ? "checkmark.circle" : "exclamationmark.triangle")
                    .font(T.ui(12)).foregroundStyle(t.status == "completed" ? T.text2 : T.orange)
            }
        }
        .onReload { _ in attempt.v += 1 }
        .task(id: "\(t.id)|\(t.status)|\(attempt.v)") {
            // Tail while it runs; one last read once it's finished.
            repeat {
                do {
                    let o = try await API.get("/api/runs/\(API.q(runId))/tasks/\(API.q(t.id))/output")
                    if o != output.v { output.v = o }
                    failed.v = ""
                } catch {
                    failed.v = error.localizedDescription
                }
                if !t.running { break }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            } while !Task.isCancelled
        }
    }
}

enum TaskOutput {
    /// Colour codes and carriage-return redraws read as noise in a plain view.
    static func clean(_ s: String) -> String {
        let noAnsi = s.replacingOccurrences(of: "\u{1B}\\[[0-9;?]*[A-Za-z]", with: "", options: .regularExpression)
        return noAnsi.split(separator: "\n", omittingEmptySubsequences: false).map { line in line.split(separator: "\r").last.map(String.init) ?? "" }.joined(separator: "\n")
    }
}

struct OutputPane: View {
    let text: String
    let running: Bool
    let loaded: Bool
    let exists: Bool

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if text.isEmpty {
                        Text(!loaded ? "Reading…" : running ? "No output yet" : exists ? "It printed nothing" : "The output file is gone")
                            .font(T.mono(11.5)).foregroundStyle(T.text3)
                    } else {
                        RichText(plain: text, font: .monospacedSystemFont(ofSize: 11.5, weight: .regular))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if running && !text.isEmpty {
                        Rectangle().fill(T.text2).frame(width: 7.z, height: 13.z).opacity(0.7).padding(.top, 2.z)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(14.z)
            }
            .scrollIndicators(.never)
            .frame(minHeight: 160.z, maxHeight: 520.z)
            .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.codeBg))
            .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.line, lineWidth: 1))
            .onChange(of: text) { if running { proxy.scrollTo("bottom", anchor: .bottom) } }
            .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
        }
    }
}

struct SectionTitle: View {
    let text: String
    var count: Int? = nil
    var body: some View {
        HStack(spacing: 6.z) {
            Text(text.uppercased()).font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text3)
            if let count, count > 0 { Text(verbatim: "\(count)").font(T.ui(10.5)).foregroundStyle(T.text3.opacity(0.8)).monospacedDigit() }
        }
    }
}
