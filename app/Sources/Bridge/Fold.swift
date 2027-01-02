import SwiftUI

// MARK: - Tool calls, folded
//
// A run of tool calls and thoughts between the steps that stay in view folds
// into one quiet line of counts ("Ran 12 commands, read 5 files, 1 failed")
// that opens to every step. Every agent's tools reach the app under Claude
// Code's names (server/agents.js), so one table maps them onto a few kinds.
// Settings › General › Show tool calls in full (`model.toolsInFull`) draws
// every step instead. server/pages.js `rowsOf` mirrors which steps fold, so a
// page holds about as many rows as the transcript draws.

enum ToolKind: CaseIterable {
    case command, read, search, webSearch, fetch, mcp, skill, plan, other
    /// Never folded: what you may want to open or answer.
    case edit, subagent, ask

    static func of(_ name: String) -> ToolKind {
        switch name {
        case "Bash", "BashOutput", "KillShell", "KillBash", "Monitor", "await": return .command
        case "Read", "NotebookRead": return .read
        case "Grep", "Glob", "LS": return .search
        case "WebSearch": return .webSearch
        case "WebFetch": return .fetch
        case "Skill": return .skill
        case "TodoWrite", "todo_write", "update_plan": return .plan
        case "ListMcpResourcesTool", "ReadMcpResourceTool", "getMcpTools": return .mcp
        case "Edit", "MultiEdit", "Write", "NotebookEdit", "Delete": return .edit
        case "Task", "Agent", "task": return .subagent
        case "AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "askQuestion", "createPlan": return .ask
        default: return name.hasPrefix("mcp_") ? .mcp : .other
        }
    }

    /// The fold line's words for `n` of these ("ran 3 commands").
    func words(_ n: Int) -> String {
        switch self {
        case .command: return "ran \(Fmt.plural(n, "command"))"
        case .read: return "read \(Fmt.plural(n, "file"))"
        case .search: return "searched \(Self.times(n))"
        case .webSearch: return "searched the web \(Self.times(n))"
        case .fetch: return "fetched \(Fmt.plural(n, "page"))"
        case .mcp: return "made \(Fmt.plural(n, "MCP call"))"
        case .skill: return "used \(Fmt.plural(n, "skill"))"
        case .plan: return "updated the task list"
        default: return "used \(n) other tool\(n == 1 ? "" : "s")"
        }
    }

    static func times(_ n: Int) -> String { n == 1 ? "once" : n == 2 ? "twice" : "\(n) times" }
}

/// A reply's steps as the transcript draws them: a step on its own, or a run
/// of them folded into one line. Identified by its first step, which a
/// streaming reply never moves.
enum StepGroup: Identifiable, Equatable {
    case one(Int)
    case fold(Range<Int>)

    var id: Int {
        switch self {
        case .one(let i): return i
        case .fold(let r): return r.lowerBound
        }
    }

    /// Every step on its own (Show tool calls in full).
    static func each(_ steps: [JSON]) -> [StepGroup] { steps.indices.map { .one($0) } }

    static func of(_ m: JSON) -> [StepGroup] { of(m["steps"].array, tasks: m["tasks"].array, live: m["state"].string == "running") }

    /// Steps that stay in view end a run: edits, subagents, questions and
    /// plans, an ask waiting on you, a running call or thought, a failed call
    /// nothing came after before the agent's next words, the agent's words,
    /// artifacts and steers. A run folds when it draws two rows or more and
    /// holds a tool call; otherwise its steps stand as they are. Steps that
    /// draw nothing (an empty thought) count for neither.
    static func of(_ steps: [JSON], tasks: [JSON], live: Bool) -> [StepGroup] {
        enum Role { case keep, fold, skip }
        // Back to front: did another call follow this failed one before the agent spoke again?
        var movedPast = [Bool](repeating: false, count: steps.count)
        var callAfter = false
        for i in steps.indices.reversed() {
            let s = steps[i]
            switch s["kind"].string {
            case "tool":
                movedPast[i] = callAfter
                callAfter = true
            case "text" where !s["text"].string.isEmpty: callAfter = false
            default: break
            }
        }
        let held = Set(tasks.filter { $0["type"].string != "bash" || $0["status"].string == "running" }.map { $0["toolUseId"].string }.filter { !$0.isEmpty })
        func role(_ i: Int) -> (Role, tool: Bool) {
            let s = steps[i]
            switch s["kind"].string {
            case "thinking":
                if live && s["streaming"].bool { return (.keep, false) }
                return (s["text"].string.isEmpty ? .skip : .fold, false)
            case "note": return (.fold, false)
            case "text": return (s["text"].string.isEmpty ? .skip : .keep, false)
            case "steer", "artifact", "mode": return (.keep, false)
            case "tool":
                if [.edit, .subagent, .ask].contains(ToolKind.of(s["name"].string)) || s["ask"]["state"].string == "pending" || held.contains(s["id"].string) { return (.keep, true) }
                if s["ok"] == .bool(false) { return (movedPast[i] ? .fold : .keep, true) }
                if live && s["ok"].isNull && s["result"].string.isEmpty { return (.keep, true) }
                return (.fold, true)
            default: return (.skip, false)
            }
        }
        var out: [StepGroup] = []
        var start: Int?, rows = 0, tools = 0
        func close(_ end: Int) {
            guard let a = start else { return }
            if rows >= 2 && tools > 0 { out.append(.fold(a..<end)) } else { out += (a..<end).filter { role($0).0 == .fold }.map { .one($0) } }
            start = nil; rows = 0; tools = 0
        }
        for i in steps.indices {
            let (r, tool) = role(i)
            switch r {
            case .keep:
                close(i)
                out.append(.one(i))
            case .fold:
                if start == nil { start = i }
                rows += 1
                if tool { tools += 1 }
            case .skip: break
            }
        }
        close(steps.count)
        return out
    }
}

/// A reply's (or a subagent's) steps: folded, or each in full.
struct StepList: View {
    @Environment(AppModel.self) var model
    let steps: [JSON]
    var tasks: [JSON] = []
    let runId: String
    /// Its turn is still running.
    var live = false
    var full = false
    /// Only these rows (a long reply's row of the transcript, `TranscriptWindow.Row`).
    var only: Range<Int>? = nil
    /// Off inside a lazy stack, which can only guess a nested one's height;
    /// the transcript splits a long reply into rows of its own instead.
    var lazy = true

    var body: some View {
        let groups = full ? StepGroup.each(steps) : StepGroup.of(steps, tasks: tasks, live: live)
        if let r = only {
            rows(Array(groups[r.clamped(to: groups.indices)]))
        } else if lazy && groups.count > 12 {
            // A long subagent's rows are built as they scroll into view: one
            // with a couple of hundred tool calls stalled its tab every time.
            LazyVStack(alignment: .leading, spacing: 10.z) { rows(groups) }
        } else {
            rows(groups)
        }
    }

    func rows(_ groups: [StepGroup]) -> some View {
        ForEach(groups) { g in
            switch g {
            case .one(let i): StepView(step: steps[i], runId: runId, tasks: tasks, live: live, closedEdits: !full).equatable()
            case .fold(let r):
                // One view either way, so a fold you opened stays open when the tour starts; the open chat is read only while the chat tour points at a fold.
                ToolFold(steps: Array(steps[r]), runId: runId, tasks: tasks, live: live, lazy: lazy).equatable()
                    .tourAnchor(Walkthrough.shared.anchors.contains("chat.fold") ? Tour.chat("chat.fold", run: runId, model) : "")
            }
        }
    }
}

/// A run of tool calls and thoughts as one line of what they did; a click
/// opens every step under it, in order.
struct ToolFold: View, Equatable {
    let steps: [JSON]
    let runId: String
    var tasks: [JSON] = []
    var live = false
    /// Off in the transcript, as `StepList.lazy`.
    var lazy = true
    @StateObject private var open = Box(false)
    @StateObject private var hover = Box(false)

    /// Snapshot page `tools-open`: the next fold to appear opens.
    @MainActor static var snapshotOpen = false

    static func == (a: ToolFold, b: ToolFold) -> Bool { a.steps == b.steps && a.runId == b.runId && a.tasks == b.tasks && a.live == b.live && a.lazy == b.lazy }

    var body: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            line
            if open.v { list.transition(.opacity) }
        }
        .onAppear { if Self.snapshotOpen { Self.snapshotOpen = false; open.v = true } }
    }

    var line: some View {
        let (words, failed) = summary
        return Button { withAnimation(M.snappy) { open.v.toggle() } } label: {
            HStack(spacing: 6.z) {
                Image(systemName: "rectangle.stack").font(T.ui(11))
                Text(failed > 0 ? "\(words)," : words).font(T.ui(12)).lineLimit(1).truncationMode(.tail)
                if failed > 0 { Text(verbatim: "\(failed) failed").font(T.ui(12)).foregroundStyle(T.red).fixedSize() }
                Image(systemName: "chevron.right").font(T.ui(8, .bold))
                    .rotationEffect(.degrees(open.v ? 90 : 0))
            }
            .foregroundStyle(hover.v || open.v ? T.text2 : T.text3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverBox(hover)
        .help(open.v ? "Fold these steps" : "Show each step")
        .accessibilityLabel(failed > 0 ? "\(words), \(failed) failed" : words)
    }

    /// "Ran 12 commands, read 5 files", and how many calls failed.
    var summary: (String, Int) {
        var counts: [ToolKind: Int] = [:], files = Set<String>(), unnamed = 0, failed = 0
        for s in steps where s["kind"].string == "tool" {
            let kind = ToolKind.of(s["name"].string)
            if s["ok"] == .bool(false) { failed += 1 }
            if kind == .read {
                if let path = s["detail"].nonEmpty { files.insert(path) } else { unnamed += 1 }
            } else {
                counts[kind, default: 0] += 1
            }
        }
        if !files.isEmpty || unnamed > 0 { counts[.read] = files.count + unnamed }
        let words = ToolKind.allCases.compactMap { k in counts[k].map { k.words($0) } }.joined(separator: ", ")
        return (words.prefix(1).uppercased() + words.dropFirst(), failed)
    }

    var list: some View {
        Group {
            if lazy && steps.count > 12 {
                LazyVStack(alignment: .leading, spacing: 10.z) { rows }
            } else {
                VStack(alignment: .leading, spacing: 10.z) { rows }
            }
        }
        .padding(.leading, 12.z)
        .overlay(alignment: .leading) { Rectangle().fill(T.line).frame(width: 2.z) }
    }

    var rows: some View {
        ForEach(Array(steps.enumerated()), id: \.offset) { _, s in StepView(step: s, runId: runId, tasks: tasks, live: live).equatable() }
    }
}
