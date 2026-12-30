import AppKit
import SwiftUI

// MARK: - Context + compact

extension AppModel {
    func compact(_ runId: String, instructions: String = "") async {
        await act {
            let out = try await API.post("/api/runs/\(API.q(runId))/compact", ["instructions": instructions])
            self.say(out["native"].bool ? "Compacting the conversation…" : "Compacted: the next turn starts fresh from a summary")
        }
        await refreshOpen()
    }
}

/// What the context meter reads (docs/dev/adapters.md › Context per agent):
/// the prompt a reply's last model call sent (`usage.context`) against the
/// window it ran in (`contextWindow`). The latest reply's own when it said
/// (`measured`); else the last reading of the same agent, model, window and
/// session, labeled as such (`last`); else none, with why. Nothing carries
/// across a switch, a new session (a compaction, a handoff, a retry or fork)
/// or a compaction that didn't say what's left. 0 is unknown, never a guess.
struct ContextFill {
    enum State { case measured, last, none }
    /// The reply the reading is from; with none, the latest reply.
    var turn: JSON = .null
    var used = 0.0
    var window = 0.0
    var state = State.none
    /// Replies since the reading, for `last`.
    var ago = 0
    /// Why the latest reply has no reading of its own.
    var why = ""
    /// None because of a compaction.
    var compacted = false

    /// Events after which the next turn runs in another session.
    static let newSession: Set<String> = ["compact", "handoff", "agent", "retry", "fork"]

    /// `sameModel(a, b, agent)`: two of an agent's model ids are one model (`AppModel.sameModel`).
    init(_ msgs: [JSON], sameModel: (String, String, AgentKind) -> Bool = { a, b, _ in a == b }) {
        guard let latest = msgs.last(where: { $0["role"].string == "assistant" }) else { return }
        turn = latest
        let agent = latest["agent"].string, session = latest["session"].string
        var reading: JSON?
        var known = 0.0
        var event = ""
        var first = true
        for m in msgs.reversed() {
            if m["role"].string == "event" {
                // One after the latest reply ("-" before it): the next turn runs in a new session.
                if Self.newSession.contains(m["phase"].string) { event = first ? m["phase"].string : "-"; break }
                continue
            }
            guard m["role"].string == "assistant" else { continue }
            if !first {
                let (s, w) = (m["session"].string, m["contextWindow"].double)
                let other = m["agent"].string != agent || !sameModel(latest["model"].string, m["model"].string, AgentKind.of(agent))
                let moved = (!session.isEmpty && !s.isEmpty && s != session) || (known > 0 && w > 0 && w != known)
                if other || moved { break }
                ago += 1
            }
            first = false
            if known == 0 { known = m["contextWindow"].double }
            if m["usage"]["context"].double > 0 { reading = m; break }
            // A compaction that didn't say what's left ends the readings before it.
            if !m["compact"].isNull { compacted = ago == 0; break }
        }
        if let reading {
            turn = reading
            used = reading["usage"]["context"].double
            window = reading["contextWindow"].double > 0 ? reading["contextWindow"].double : known
            state = ago == 0 ? .measured : .last
            if state == .measured { return }
        } else {
            ago = 0
        }
        let who = AgentKind.of(agent).label
        let pre = latest["compact"]["pre"].int
        if event == "compact" {
            compacted = true
            why = "Compacted: the next turn starts a new session from a summary, and says how full it is"
        } else if !event.isEmpty && event != "-" {
            why = "The next turn starts a new session, and says how full its window is"
        } else if latest["state"].string == "running" {
            why = "This turn says how full the window is when its first model call ends"
        } else if compacted && !latest["compact"].isNull {
            why = "Compacted\(pre > 0 ? " from \(Fmt.tokens(pre))" : ""): \(who) says how full its window is after its next turn"
        } else if agent == "cursor" && latest["steps"].array.contains(where: { $0["kind"].string == "tool" }) {
            why = "This Cursor turn reported only its total, which spans several calls"
        } else {
            why = "\(who) didn't say how full its window was on the last turn"
        }
    }

    /// Nothing to show: what the composer runs next isn't what was measured.
    mutating func drop(_ reason: String) {
        (state, used, window, ago, why, compacted) = (.none, 0, 0, 0, reason, false)
    }

    var fraction: Double { window > 0 && used > 0 ? min(1, used / window) : 0 }
    var tone: Color { fraction > 0.85 ? T.red : fraction > 0.65 ? T.orange : T.text2 }
    var percent: String { "\(Int(fraction * 100))%" }
    /// "90k of 200k", or "90k" in a window nobody named.
    var tokens: String { Fmt.tokens(Int(used)) + (window > 0 ? " of \(Fmt.tokens(Int(window)))" : "") }
    var agoText: String { ago == 1 ? "a turn ago" : "\(ago) turns ago" }
    var label: String {
        switch state {
        case .measured: return window > 0 ? percent : Fmt.tokens(Int(used))
        case .last: return "Last \(window > 0 ? percent : Fmt.tokens(Int(used)))"
        case .none: return compacted ? "Compacted" : "No reading"
        }
    }
    var summary: String {
        switch state {
        case .measured: return "\(tokens) tokens\(window > 0 ? " (\(percent))" : "")"
        case .last: return "last measured \(agoText), \(tokens) tokens\(window > 0 ? " (\(percent))" : "")"
        case .none: return "no reading. \(why)"
        }
    }
    var help: String { "Context: \(summary). Click to compact." }

    /// The line under the bar, in the words of the agent that ran the turn.
    var detail: String {
        let who = AgentKind.of(turn["agent"].string).label
        switch state {
        case .measured:
            let pre = turn["compact"]["pre"].int
            let when = turn["state"].string == "running" ? "so far this turn" : "on the last turn"
            return "\(tokens) tokens \(when)" + (window > 0 ? "" : ". \(who) didn't say its window, so no percentage") + (pre > 0 ? " · compacted from \(Fmt.tokens(pre))" : "")
        case .last: return "Last measured \(agoText): \(tokens) tokens. \(why)"
        case .none: return why
        }
    }
}

extension AppModel {
    /// The meter's reading for a chat, given what its composer runs next: a
    /// reading of another agent, model or window than that one is no reading.
    func contextFill(_ runId: String) -> ContextFill {
        var c = ContextFill(runData(runId)["messages"].array) { a, b, kind in self.sameModel(kind, a, b) }
        guard !c.turn.isNull else { return c }
        let agent = agentFor(runId)
        let id = runOpt(runId, agent == .claude ? "model" : "agentModel").string
        let next = "it says how full its window is after its next turn"
        if AgentKind.of(c.turn["agent"].string) != agent { c.drop("Switched to \(agent.label): \(next)") }
        else if !sameModel(agent, id, c.turn["model"].string) { c.drop("Switched to \(modelLabel(agent, id)): \(next)") }
        else if c.window > 0, let item = modelItem(agent, modelRow(agent, id)), item.windows.count > 1 {
            let choice = runOpt(runId, "window").string
            let chosen = id == item.modelId || item.variants.contains(where: { $0.id == id }) ? id : item.modelId
            let tuned = item.tuned(runOpt(runId, "effort").string, runOpt(runId, "fast").bool, window: choice, chosen: chosen)
            let want = item.window(item.runsIn(choice, chosen: chosen, ran: tuned))
            let ran = item.windows.min { abs($0 - c.window) < abs($1 - c.window) } ?? want
            if want > 0 && ran != want { c.drop("Switched to the \(Fmt.tokens(Int(want))) window: \(next)") }
        }
        return c
    }

    /// The row an agent's model id is (its effort and speed variants are one
    /// model); a chat's "" is Claude's opus and the others' own default.
    func modelRow(_ agent: AgentKind, _ id: String) -> String {
        let bare = id.replacingOccurrences(of: #"\[[^\]]*\]$"#, with: "", options: .regularExpression)
        if bare.isEmpty || bare == "default" { return agent == .claude ? "opus" : "" }
        return modelItem(agent, bare)?.modelId ?? bare
    }

    func sameModel(_ agent: AgentKind, _ a: String, _ b: String) -> Bool { a == b || modelRow(agent, a) == modelRow(agent, b) }
}

/// The meter's ring: filled to the reading, muted for a last measured one,
/// dotted and empty when there's no percentage to show.
struct ContextRing: View {
    let c: ContextFill

    var body: some View {
        ZStack {
            if c.fraction > 0 {
                Circle().stroke(T.line, lineWidth: 2)
                Circle().trim(from: 0, to: c.fraction).stroke(c.state == .last ? T.text3 : c.tone, style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
            } else {
                Circle().stroke(T.text3, style: StrokeStyle(lineWidth: 1.5, dash: [1.5, 2.5]))
            }
        }
    }
}

/// How full the context window is; click to compact it.
struct ContextButton: View {
    @Environment(AppModel.self) var model
    let runId: String
    let run: JSON
    let agent: AgentKind
    let live: Bool
    /// The ring alone, in a narrow composer.
    var compact = false
    @StateObject private var open = Box(false)
    @StateObject private var focus = Box("")
    @StateObject private var hover = Box(false)
    @ObservedObject private var data = ComposerData.shared

    var body: some View {
        let c = model.contextFill(runId)
        if c.state != .none || run["messages"].array.contains(where: { $0["role"].string == "assistant" && ["done", "stopped"].contains($0["state"].string) }) {
            button(c)
        }
    }

    func button(_ c: ContextFill) -> some View {
        Button { open.v.toggle() } label: {
            HStack(spacing: 5.z) {
                ContextRing(c: c).frame(width: 13.z, height: 13.z)
                if !compact { Text(verbatim: c.label).font(T.ui(11, .medium)).foregroundStyle(c.state == .measured && c.fraction > 0.65 ? c.tone : T.text3).monospacedDigit().fixedSize() }
            }
            .padding(.horizontal, 8.z).frame(height: B.regular.z)
            .background(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).fill(open.v ? T.selected : hover.v ? T.hover : .clear))
            .contentShape(Rectangle())
            .animation(M.snappy, value: c.fraction)
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
        .help(c.help)
        .accessibilityLabel("Context: \(c.summary)")
        .accessibilityHint("Shows how full the context window is, and compacts it")
        .popover(isPresented: $open.v, arrowEdge: .top) { panel(c) }
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen == "context" { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }

    func panel(_ c: ContextFill) -> some View {
        VStack(alignment: .leading, spacing: 12.z) {
            gauge(c)
            Hairline()
            compactSection
            HStack {
                if live { Text("Waits for the running turn to finish").font(T.ui(11)).foregroundStyle(T.text3) }
                Spacer()
                Button { go() } label: { Label("Compact now", systemImage: "arrow.down.right.and.arrow.up.left").font(T.ui(12.5, .medium)) }
                    .buttonStyle(LButton(.primary))
                    .disabled(live)
            }
        }
        .padding(16.z)
        .frame(width: 340.z)
        .background(T.raised)
    }

    func gauge(_ c: ContextFill) -> some View {
        VStack(alignment: .leading, spacing: 12.z) {
            HStack {
                Text("Context window").font(T.ui(13, .semibold))
                Spacer()
                if c.fraction > 0 { Text(verbatim: c.state == .last ? "Last \(c.percent)" : c.percent).font(T.ui(13, .semibold)).foregroundStyle(c.state == .last ? T.text3 : c.tone).monospacedDigit() }
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(T.line)
                    if c.fraction > 0 { Capsule().fill(c.state == .last ? T.text3 : c.tone).frame(width: max(6.z, g.size.width * c.fraction)) }
                }
            }
            .frame(height: 6.z)
            Text(verbatim: c.detail).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
    }

    var compactSection: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            Text("Compact the conversation").font(T.ui(12.5, .medium))
            Text(compactNote).font(T.ui(11.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            LField(placeholder: "Focus the summary on… (optional)", text: $focus.v) { go() }
        }
    }

    /// What Compact now does in this chat, decided as jobs.compact decides:
    /// Claude, Codex and Devin compact their own session (the last two take
    /// no focus); Cursor can't headless, so Bridge starts its next turn from
    /// its summary of the chat, as it does for any agent without a session here.
    var compactNote: String {
        let last = run["messages"].array.last { $0["role"].string == "assistant" && $0["kind"].string != "compact" && ["done", "stopped"].contains($0["state"].string) }
        let session = agent == .claude ? run["sessionId"].string : run["agentSessions"][agent.rawValue].string
        let bridge = "Bridge writes a summary of this chat, and \(agent.label)'s next turn starts a new session from it."
        if agent == .cursor { return "Cursor can't compact a session it runs headless. \(bridge)" }
        guard last?["agent"].string == agent.rawValue && !session.isEmpty else { return bridge }
        if agent == .claude { return "Claude replaces the conversation with its own summary (/compact) and keeps the session." }
        return "\(agent.label) replaces the conversation with its own summary and keeps the session. With a focus, Bridge writes the summary instead, and the next turn starts a new session from it."
    }

    func go() {
        open.v = false
        let i = focus.v
        focus.v = ""
        Task { await model.compact(runId, instructions: i) }
    }
}

/// Chats whose large-context hint was closed, for this app run, and the size
/// it was at when closed: it stays hidden until the size crosses the next
/// 100k above that, not merely for being closed once.
final class ContextHints: ObservableObject {
    static let shared = ContextHints()
    @Published var closed: [String: Double] = [:]
}

/// Beside Explain and Summary over the composer of an idle chat whose last turn
/// re-read a large context: every call of a follow-up pays for all of it, so
/// offer a compact or a new task. Styled as the same chip as Explain and Summary
/// (height, font, radius, hover), with its own close button. In a tight row it
/// gives way in steps (the text, then the links, then all of it) so Explain and
/// Summary keep their room.
struct ContextHint: View {
    @Environment(AppModel.self) var model
    let runId: String
    @ObservedObject private var hints = ContextHints.shared

    static let threshold = 100_000.0

    var body: some View {
        let used = size
        if used >= Self.threshold && !live && !dismissed {
            let tokens = Fmt.tokens(Int(used))
            ViewThatFits(in: .horizontal) {
                chip("Re-reads \(tokens) tokens per call", links: true)
                chip("\(tokens) tokens", links: true)
                chip(nil, links: true)
                chip(nil, links: false)
                Color.clear.frame(width: 0, height: 0)
            }
        }
    }

    func chip(_ text: String?, links: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: B.radius(B.small).z, style: .continuous)
        let showNewTask = links && !model.isOrchestratorRun(runId)
        return HStack(spacing: 0) {
            HStack(spacing: 6.z) {
                Image(systemName: "gauge.with.dots.needle.67percent").font(T.ui(11, .medium)).foregroundStyle(T.orange)
                if let text { Text(verbatim: text).font(T.ui(11.5, .medium)).foregroundStyle(T.text2).lineLimit(1) }
            }
            .padding(.horizontal, 9.z)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Each call in this chat re-reads \(Fmt.tokens(Int(size))) tokens")
            .tooltip("Each call in this chat re-reads \(Fmt.tokens(Int(size))) tokens. Compact it, or start a new task for unrelated work.")
            if links {
                divider
                Button("Compact") { Task { await model.compact(runId) } }.buttonStyle(LButton(.ghost, small: true))
                if showNewTask {
                    divider
                    Button("New task") { model.compose(in: model.contextProject) }.buttonStyle(LButton(.ghost, small: true))
                }
            }
            divider
            IconButton(icon: "xmark", help: "Hide for this chat", size: B.small) { hints.closed[runId] = size }
        }
        .frame(height: B.small.z)
        .background(shape.fill(T.raised))
        .clipShape(shape)
        .overlay(shape.stroke(T.line, lineWidth: 1))
        .fixedSize()
    }

    var divider: some View { Rectangle().fill(T.line).frame(width: 1, height: 14.z) }

    var live: Bool { model.inTurn(runId) }

    /// The prompt size the context meter reads: the last turn's, or the last measured one.
    var size: Double { model.contextFill(runId).used }

    /// Closed, and the size hasn't yet crossed the next 100k above where it was.
    var dismissed: Bool {
        guard let at = hints.closed[runId] else { return false }
        return size < (at / Self.threshold).rounded(.down) * Self.threshold + Self.threshold
    }
}
