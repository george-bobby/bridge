import AppKit
import SwiftUI

// MARK: - Decisions

/// What a chat waits on you to decide, as the panel over its composer shows
/// it (`DecisionPanel`): an agent's questions or plan, asked live in its turn
/// or (Cursor's, which can't wait mid-turn) left for after it (server/asks.js
/// `later`), or a question or action request from its report (the Inbox's).
struct Decision: Identifiable, Equatable {
    enum Kind: Equatable { case questions, plan, action }
    enum Source: Equatable { case live, later, report }

    /// The tools whose asks are questions or plans, not allow/deny prompts.
    static let tools: Set<String> = ["AskUserQuestion", "askQuestion", "ExitPlanMode", "createPlan"]
    static let planTools: Set<String> = ["ExitPlanMode", "createPlan"]

    /// The ask's id (`/api/runs/:id/answer`) or the Inbox decision's (`/api/decisions/:id`).
    let id: String
    let run: String
    let kind: Kind
    let source: Source
    let title: String
    let questions: [AskQuestion]
    /// The plan to approve, or an action request's text.
    let plan: String
    let clipped: Bool
    /// A later group's draft plan beside its questions: context, not for approval.
    let draft: String
    /// A report decision's sender: "" its report, `orchestrator` (`bridge ask`), `chat` (a chat without a report ended asking).
    var origin = ""

    var key: String { "\(run)|\(id)" }

    static func live(_ a: JSON, run: String) -> Decision {
        let plan = planTools.contains(a["tool"].string)
        return Decision(id: a["id"].string, run: run, kind: plan ? .plan : .questions, source: .live, title: a["title"].string,
                        questions: a["questions"].array.enumerated().map { AskQuestion.of($1, at: $0) },
                        plan: a["plan"].string, clipped: a["clipped"].bool, draft: "")
    }

    /// Cursor's group: every question it skipped, and the plan it drafted.
    static func later(_ asks: [JSON], id: String, run: String) -> Decision {
        let qs = asks.filter { !planTools.contains($0["tool"].string) }.flatMap(\.["questions"].array)
        let plan = asks.last { planTools.contains($0["tool"].string) }
        let text = plan?["plan"].string ?? ""
        return Decision(id: id, run: run, kind: qs.isEmpty ? .plan : .questions, source: .later, title: asks.first?["title"].string ?? "",
                        questions: qs.enumerated().map { AskQuestion.of($1, at: $0) },
                        plan: qs.isEmpty ? text : "", clipped: plan?["clipped"].bool ?? false, draft: qs.isEmpty ? "" : text)
    }

    /// A report's question or action request, as the Inbox has it (`shownAsk`).
    static func report(_ d: JSON, run: String) -> Decision {
        let action = d["kind"].string == "action"
        return Decision(id: d["id"].string, run: run, kind: action ? .action : .questions, source: .report, title: "",
                        questions: action ? [] : [AskQuestion.report(d)], plan: action ? (d["question"].nonEmpty ?? d["text"].string) : "",
                        clipped: false, draft: "", origin: d["from"].string)
    }
}

struct AskQuestion: Equatable {
    let id: String
    let text: String
    let header: String
    /// A report question's context, under its text.
    let detail: String
    let multi: Bool
    let options: [AskOption]

    /// The option the agent recommended, when it marked exactly one.
    var recommended: AskOption? {
        let r = options.filter(\.recommended)
        return r.count == 1 ? r[0] : nil
    }

    static func of(_ q: JSON, at n: Int) -> AskQuestion {
        let options = q["options"].array.enumerated().map { k, o in
            AskOption(id: o["id"].nonEmpty ?? "\(k + 1)", label: o["label"].string, shown: o["plain"].nonEmpty ?? o["label"].string, detail: o["description"].string, recommended: o["recommended"].bool)
        }
        return AskQuestion(id: q["id"].nonEmpty ?? "\(n + 1)", text: q["question"].string, header: q["header"].string, detail: "", multi: q["multiSelect"].bool, options: options)
    }

    /// A report's question: its options keyed A), B)… as the worker wrote them.
    static func report(_ d: JSON) -> AskQuestion {
        let options = d["options"].array.map { o in
            AskOption(id: o["key"].string, label: "\(o["key"].string)) \(o["label"].string)", shown: o["label"].string, detail: "", recommended: o["recommended"].bool)
        }
        return AskQuestion(id: d["id"].string, text: d["question"].nonEmpty ?? d["text"].string, header: "", detail: d["detail"].string, multi: false, options: options)
    }
}

struct AskOption: Equatable, Identifiable {
    let id: String
    /// As the agent wrote it, mark and all: what a live answer sends back.
    let label: String
    /// Without its "(Recommended)" mark.
    let shown: String
    let detail: String
    let recommended: Bool
}

/// What you've picked or written for one decision so far, kept in the model
/// (`askDrafts`, by `Decision.key`) so a chat switch or a split keeps it.
struct AskDraft: Equatable {
    /// The question on screen; past the last, the answers' review.
    var step = 0
    /// Option ids by question id, in the order picked.
    var picks: [String: [String]] = [:]
    /// Your own words by question id.
    var words: [String: String] = [:]
    var planOpen = false
    var draftOpen = false
    var changing = false
    /// What to change about a plan, or what to add to an action's approval.
    var note = ""

    func said(_ q: AskQuestion) -> String { (words[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    func answered(_ q: AskQuestion) -> Bool { !(picks[q.id] ?? []).isEmpty || !said(q).isEmpty }

    /// The answer to `q`: its picks (as written, or without the mark) and your words.
    func answer(_ q: AskQuestion, written: Bool) -> String {
        let chosen = (picks[q.id] ?? []).compactMap { id in q.options.first { $0.id == id } }.map { written ? $0.label : $0.shown }
        return (chosen + (said(q).isEmpty ? [] : [said(q)])).joined(separator: q.multi ? "; " : "\n")
    }
}

/// A decision to bring into view, and when it was asked for (a second click on the same one counts again).
struct AskFocus: Equatable {
    let run: String
    let id: String
    let at = Date()
}

extension AppModel {
    /// What a chat waits on you to decide, live asks first (its session is
    /// blocked on them), then what its last turn left, then its report's.
    func decisions(_ run: String) -> [Decision] {
        let r = runData(run)
        let msgs = r["messages"].array
        var out: [Decision] = []
        if let m = msgs.last(where: { $0["role"].string == "assistant" }), m["state"].string == "running" {
            for s in m["steps"].array {
                let a = s["ask"]
                if a["state"].string == "pending", !a["later"].bool, Decision.tools.contains(a["tool"].string) { out.append(.live(a, run: run)) }
            }
        }
        let p = r["pendingAsk"]
        if p["later"].bool, let m = msgs.last(where: { $0["id"].string == p["msgId"].string }) {
            let group = m["steps"].array.map(\.["ask"]).filter { $0["id"].string == p["id"].string && $0["state"].string == "pending" }
            if !group.isEmpty { out.append(.later(group, id: p["id"].string, run: run)) }
        }
        for d in asks where d["taskId"].string == run && ["question", "action"].contains(d["kind"].string) {
            out.append(.report(d, run: run))
        }
        return out
    }

    /// Open the chat a decision is in and bring the decision into view in its
    /// composer: another project, a pane, a folded panel or another tab of it.
    func openAsk(_ run: String, _ id: String = "") {
        if isOrchestratorRun(run) { panelCollapsed = false }
        open(run)
        if !isOrchestratorRun(run) { showTab("chat", of: run) }
        askFolded.remove(run)
        askFocus = AskFocus(run: run, id: id)
    }

    /// Send what you decided. True once it went; a decision already settled
    /// elsewhere says so and the chat is read again, so the stale one goes.
    func submit(_ d: Decision, _ body: [String: Any]) async -> Bool {
        do {
            if d.source == .report {
                try await API.post("/api/decisions/\(API.q(d.id))", body)
            } else {
                var b = body
                b["askId"] = d.id
                try await API.post("/api/runs/\(API.q(d.run))/answer", b)
            }
            askDrafts[d.key] = nil
            await fetchRun(d.run)
            return true
        } catch {
            say(error.localizedDescription, bad: true)
            await fetchRun(d.run)
            return false
        }
    }
}

// MARK: - The panel

/// Over a chat's composer, the decision it waits on you for: one question at
/// a time with Back and Next, the answers reviewed before Send; a plan to read
/// in full, send back with what to change, or approve and build; a report's
/// question or action request. Nothing is picked for you: Use recommended
/// fills what the agent recommended, and you still send it. Folds to its
/// head; with more than one waiting, the head steps through them.
struct DecisionPanel: View {
    @Environment(AppModel.self) var model
    @Environment(\.paneNarrow) var narrow
    let runId: String

    var body: some View {
        let all = model.decisions(runId)
        if !all.isEmpty {
            let i = all.firstIndex { $0.id == model.askShown[runId] } ?? 0
            DecisionCard(d: all[i], index: i, count: all.count, all: all)
                .id(all[i].key)
                .padding(.horizontal, narrow ? 12.z : 32.z).padding(.top, 6.z)
                .frame(maxWidth: 920.z)
                .frame(maxWidth: .infinity)
                .transition(.opacity)
        }
    }
}

struct DecisionCard: View {
    @Environment(AppModel.self) var model
    @Environment(\.paneNarrow) var narrow
    let d: Decision
    let index: Int
    let count: Int
    let all: [Decision]
    @StateObject private var busy = Box(false)
    @StateObject private var flash = Box(false)
    @StateObject private var cursor = Box(0)
    @FocusState private var focus: Field?

    enum Field: Hashable { case options, words, note }

    var draft: AskDraft { model.askDrafts[d.key] ?? AskDraft() }
    func edit(_ change: (inout AskDraft) -> Void) {
        var x = draft
        change(&x)
        model.askDrafts[d.key] = x
    }
    var folded: Bool { model.askFolded.contains(d.run) }
    /// The panel's keys (⇧⌘↩) belong to the chat whose composer has them.
    var keys: Bool { model.composerTarget == d.run }
    var agent: String { model.agentFor(d.run).label }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            head
            if !folded {
                Rectangle().fill(T.lineSoft).frame(height: 1)
                content.padding(12.z)
            }
        }
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.raised))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(flash.v ? T.focus : T.line, lineWidth: 1))
        .disabled(busy.v)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(headline)
        .onAppear { if let f = model.askFocus { take(f) } }
        .onChange(of: model.askFocus) { if let f = model.askFocus { take(f) } }
    }

    /// An Inbox row or notification asked for this chat's decision: open it, and put the keys on it.
    func take(_ f: AskFocus) {
        guard f.run == d.run else { return }
        model.askFocus = nil
        if !f.id.isEmpty, f.id != d.id, all.contains(where: { $0.id == f.id }) {
            model.askShown[d.run] = f.id
            model.askFocus = f
            return
        }
        model.askFolded.remove(d.run)
        flash.v = true
        Task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            focus = d.kind == .questions ? .options : nil
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            flash.v = false
        }
    }

    // MARK: head

    var icon: String {
        switch d.kind {
        case .questions: return "questionmark.bubble"
        case .plan: return "list.bullet.clipboard"
        case .action: return "hand.raised"
        }
    }

    var headline: String {
        let n = d.questions.count
        let from = d.origin == "orchestrator" ? "the orchestrator" : d.origin == "chat" ? "its last reply" : "its report"
        if narrow { return d.kind == .plan ? "Plan to review" : d.kind == .action ? "Approval" : n == 1 ? "Question" : "\(n) questions" }
        switch (d.kind, d.source) {
        case (.questions, .report): return "Question from \(from)"
        case (.questions, _): return n == 1 ? "\(agent) asks a question" : "\(agent) asks \(n) questions"
        case (.plan, _): return "Plan to review"
        case (.action, _): return "Action request from \(from)"
        }
    }

    /// Where it came from, in a few words: a later group says why it waits.
    var context: String {
        switch d.source {
        case .later: return "Skipped in its turn: your answer starts its next one"
        case .live: return "Its turn waits for you"
        case .report: return ""
        }
    }

    var head: some View {
        HStack(spacing: 8.z) {
            Image(systemName: icon).font(T.ui(12, .medium)).foregroundStyle(T.orange)
            Text(headline).font(T.ui(12.5, .semibold)).foregroundStyle(T.text).lineLimit(1).layoutPriority(1)
            if !narrow, let t = (d.title.isEmpty ? nil : d.title) ?? (context.isEmpty ? nil : context) {
                Text(t).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail)
            }
            Spacer(minLength: 4.z)
            if count > 1 { stepper }
            if d.source != .live { more }
            IconButton(icon: folded ? "chevron.up" : "chevron.down", help: folded ? "Show" : "Fold", size: B.small) {
                withAnimation(M.snappy) { if folded { model.askFolded.remove(d.run) } else { model.askFolded.insert(d.run) } }
            }
            .accessibilityLabel(folded ? "Show the decision" : "Fold the decision")
        }
        .padding(.leading, 12.z).padding(.trailing, 6.z)
        .frame(height: 36.z)
        .contentShape(Rectangle())
        .onTapGesture { if folded { withAnimation(M.snappy) { _ = model.askFolded.remove(d.run) } } }
    }

    /// One of several waiting: which, and the way to the others.
    var stepper: some View {
        HStack(spacing: 2.z) {
            IconButton(icon: "chevron.left", help: "The one before", size: B.mini) { show(index - 1) }.disabled(index == 0)
            Text(verbatim: "\(index + 1) of \(count)").font(T.ui(11.5, .medium)).foregroundStyle(T.text2).monospacedDigit().fixedSize()
            IconButton(icon: "chevron.right", help: "The next one", size: B.mini) { show(index + 1) }.disabled(index == count - 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(index + 1) of \(count) waiting")
    }

    func show(_ i: Int) { if all.indices.contains(i) { model.askShown[d.run] = all[i].id } }

    /// Settle it without sending: a report's ask dismissed, a later group put away.
    var more: some View {
        MoreMenu(help: "More", size: B.small) {
            if d.source == .report {
                Button("Remind Me Tomorrow") { Task { await settle(["action": "defer", "answer": Self.tomorrow()]) } }
                Button("Move to To-dos") { Task { await settle(["action": "todo"]) } }
                Divider()
                Button("Dismiss") { Task { await settle(["action": "dismiss"]) } }
            } else {
                Button("Dismiss Without Answering") { Task { await settle(["behavior": "dismiss"]) } }
            }
        }
    }

    static func tomorrow() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date().addingTimeInterval(86400))
    }

    // MARK: content

    @ViewBuilder var content: some View {
        switch d.kind {
        case .questions:
            if draft.step >= d.questions.count && d.questions.count > 1 { review } else { question }
        case .plan: plan
        case .action: action
        }
    }

    var step: Int { min(draft.step, max(d.questions.count - 1, 0)) }
    var q: AskQuestion? { d.questions.indices.contains(step) ? d.questions[step] : nil }
    var last: Bool { step >= d.questions.count - 1 }

    @ViewBuilder var question: some View {
        if let q {
            VStack(alignment: .leading, spacing: 10.z) {
                questionHead(q)
                options(q)
                words(q)
                if !d.draft.isEmpty { draftPlan }
                questionFooter(q)
            }
        }
    }

    func questionHead(_ q: AskQuestion) -> some View {
        VStack(alignment: .leading, spacing: 6.z) {
            HStack(spacing: 6.z) {
                if d.questions.count > 1 {
                    Text(verbatim: "Question \(step + 1) of \(d.questions.count)").font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
                }
                if !q.header.isEmpty { Chip(text: q.header, tint: T.accent) }
                if q.multi { Text("Pick any").font(T.ui(11.5)).foregroundStyle(T.text3) }
            }
            ScrollView { MarkdownText(text: q.text, size: 13).frame(maxWidth: .infinity, alignment: .leading) }
                .frame(maxHeight: 160.z)
                .fixedSize(horizontal: false, vertical: true)
            if !q.detail.isEmpty { Text(inline(q.detail)).font(T.ui(12)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true) }
        }
    }

    /// The options, each a row to click; with the keys on them, ↑ ↓ move, Space picks and ↩ goes on.
    func options(_ q: AskQuestion) -> some View {
        VStack(alignment: .leading, spacing: 4.z) {
            ForEach(Array(q.options.enumerated()), id: \.element.id) { k, o in
                OptionRow(option: o, multi: q.multi, on: (draft.picks[q.id] ?? []).contains(o.id), cursor: focus == .options && cursor.v == k) { pick(q, o) }
            }
        }
        .padding(2.z)
        .focusable()
        .focusEffectDisabled()
        .focused($focus, equals: .options)
        .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(focus == .options ? T.focus : .clear, lineWidth: 1))
        .onKeyPress(.upArrow) { cursor.v = max(0, cursor.v - 1); return .handled }
        .onKeyPress(.downArrow) { cursor.v = min(q.options.count - 1, cursor.v + 1); return .handled }
        .onKeyPress(.space) {
            if q.options.indices.contains(cursor.v) { pick(q, q.options[cursor.v]) }
            return .handled
        }
        .onKeyPress(.return) {
            if draft.answered(q) { forward() }
            return .handled
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(q.multi ? "Options, pick any" : "Options, pick one")
    }

    func pick(_ q: AskQuestion, _ o: AskOption) {
        edit { x in
            var set = x.picks[q.id] ?? []
            if q.multi {
                if let k = set.firstIndex(of: o.id) { set.remove(at: k) } else { set.append(o.id) }
            } else {
                set = set == [o.id] ? [] : [o.id]
                // One answer to a one-answer question: a pick or your own words.
                if !set.isEmpty { x.words[q.id] = nil }
            }
            x.picks[q.id] = set
        }
        if let k = q.options.firstIndex(of: o) { cursor.v = k }
    }

    func words(_ q: AskQuestion) -> some View {
        let text = Binding(get: { draft.words[q.id] ?? "" }, set: { v in
            edit { x in
                x.words[q.id] = v
                if !q.multi && !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { x.picks[q.id] = [] }
            }
        })
        return TextField(q.options.isEmpty ? "Your answer" : q.multi ? "Anything to add, in your own words" : "Or answer in your own words", text: text, axis: .vertical)
            .textFieldStyle(.plain).font(T.ui(12.5)).lineLimit(1...6)
            .focused($focus, equals: .words)
            .padding(.horizontal, 10.z).padding(.vertical, 7.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(focus == .words ? T.focus : T.line, lineWidth: 1))
            .accessibilityLabel("Your own answer")
    }

    /// A later group's draft plan, to read while answering: the agent plans again with your answers.
    var draftPlan: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            Button { withAnimation(M.snappy) { edit { $0.draftOpen.toggle() } } } label: {
                HStack(spacing: 6.z) {
                    Image(systemName: "chevron.right").font(T.ui(8, .bold)).rotationEffect(.degrees(draft.draftOpen ? 90 : 0))
                    Text("Its draft plan").font(T.ui(12, .medium))
                    if !narrow { Text("· it plans again with your answers; nothing is approved").font(T.ui(12)).lineLimit(1) }
                }
                .foregroundStyle(T.text3).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Its draft plan: it plans again with your answers, and nothing is approved until you approve the plan it brings back")
            if draft.draftOpen { PlanText(text: d.draft, clipped: d.clipped, height: 240) }
        }
    }

    var recommendable: [AskQuestion] { d.questions.filter { $0.recommended != nil && !draft.answered($0) } }

    func questionFooter(_ q: AskQuestion) -> some View {
        HStack(spacing: 6.z) {
            if !recommendable.isEmpty {
                Button { useRecommended() } label: { label("Use recommended", "checkmark.seal") }
                    .buttonStyle(LButton(.ghost, small: true, square: narrow))
                    .help("Pick each recommended option you haven't answered, then review before anything is sent")
                    .accessibilityLabel("Use recommended")
            }
            Spacer(minLength: 4.z)
            if d.questions.count > 1 {
                Button { edit { $0.step = max(0, step - 1) } } label: { label("Back", "chevron.left") }
                    .buttonStyle(LButton(small: true, square: narrow))
                    .disabled(step == 0)
                    .accessibilityLabel("Back")
            }
            primary(last ? (d.questions.count > 1 ? "Review answers" : "Send answer") : "Next", enabled: draft.answered(q)) { forward() }
        }
    }

    /// A narrow pane shows the icon alone; the tooltip and accessibility label say the rest.
    @ViewBuilder func label(_ title: String, _ icon: String) -> some View {
        if narrow { Image(systemName: icon) } else { Label(title, systemImage: icon) }
    }

    /// Next, or past the last question the review; one question sends from here.
    func forward() {
        guard let q, draft.answered(q) else { return }
        if d.questions.count == 1 { return sendAnswers() }
        edit { $0.step = step + 1 }
        focus = last ? nil : .options
        cursor.v = 0
    }

    func useRecommended() {
        edit { x in
            for q in d.questions where !x.answered(q) {
                if let r = q.recommended { x.picks[q.id] = [r.id] }
            }
            x.step = d.questions.count > 1 ? d.questions.count : 0
        }
    }

    /// Every answer before it goes: Back changes one, Send sends them all.
    var review: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            Text("Your answers").font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
            ForEach(Array(d.questions.enumerated()), id: \.offset) { n, q in
                Button { edit { $0.step = n } } label: {
                    VStack(alignment: .leading, spacing: 3.z) {
                        Text(inline(q.text)).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(2)
                        Text(draft.answered(q) ? inline(draft.answer(q, written: false)) : AttributedString("Not answered"))
                            .font(T.ui(12.5)).foregroundStyle(draft.answered(q) ? T.text2 : T.red).lineLimit(4)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Change this answer")
            }
            if !d.draft.isEmpty { draftPlan }
            HStack(spacing: 6.z) {
                Spacer(minLength: 4.z)
                Button { edit { $0.step = d.questions.count - 1 } } label: { label("Back", "chevron.left") }
                    .buttonStyle(LButton(small: true, square: narrow))
                    .accessibilityLabel("Back")
                primary(d.questions.count == 1 ? "Send answer" : "Send answers", enabled: d.questions.allSatisfy(draft.answered)) { sendAnswers() }
            }
        }
    }

    // MARK: plan

    var plan: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            if draft.planOpen {
                PlanText(text: d.plan, clipped: d.clipped, height: 360)
            } else {
                Text(inline(Self.preview(d.plan))).font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if draft.changing { changes }
            planFooter
        }
    }

    /// A plan's first lines without their Markdown, for the closed card.
    static func preview(_ plan: String) -> String {
        plan.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty && !$0.hasPrefix("```") }
            .prefix(4).map { $0.replacingOccurrences(of: #"^[#>*\-\d.)\s]+"#, with: "", options: .regularExpression) }.joined(separator: " · ")
    }

    var changes: some View {
        TextField("What should change before you approve it?", text: Binding(get: { draft.note }, set: { v in edit { $0.note = v } }), axis: .vertical)
            .textFieldStyle(.plain).font(T.ui(12.5)).lineLimit(2...8)
            .focused($focus, equals: .note)
            .padding(.horizontal, 10.z).padding(.vertical, 7.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(focus == .note ? T.focus : T.line, lineWidth: 1))
            .accessibilityLabel("What should change")
    }

    var planFooter: some View {
        HStack(spacing: 6.z) {
            Button { withAnimation(M.snappy) { edit { $0.planOpen.toggle() } } } label: {
                Label(draft.planOpen ? "Hide plan" : "Review plan", systemImage: draft.planOpen ? "chevron.up" : "doc.text.magnifyingglass")
            }
            .buttonStyle(LButton(small: true))
            Spacer(minLength: 4.z)
            if draft.changing {
                Button("Cancel") { edit { $0.changing = false } }.buttonStyle(LButton(.ghost, small: true))
                primary("Send back", enabled: !draft.note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    Task { await go(["behavior": "deny", "message": draft.note]) }
                }
            } else {
                Button("Request changes") { edit { $0.changing = true }; focus = .note }
                    .buttonStyle(LButton(small: true))
                primary("Approve and build", enabled: true) { Task { await go(["behavior": "allow"]) } }
                    .help(model.access(model.agentFor(d.run), model.runOpt(d.run, "permissionMode").string).rung == "plan" ? "Approve this plan: the chat leaves plan mode and builds it" : "Approve this plan: the chat builds it in the mode it's in")
            }
        }
    }

    // MARK: action

    var action: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            Text(inline(d.plan)).font(T.ui(13)).foregroundStyle(T.text).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6.z) {
                LField(placeholder: "Anything to add (optional)", text: Binding(get: { draft.note }, set: { v in edit { $0.note = v } }))
                Button("Decline") { Task { await settle(["action": "dismiss"]) } }.buttonStyle(LButton(small: true))
                primary("Approve", enabled: true) { Task { await go(["action": "answer", "answer": draft.note]) } }
                    .help("The session makes this write; outside Bypass you see its exact payload once more first")
            }
        }
    }

    // MARK: sending

    /// The one primary button: ⇧⌘↩ when this chat's composer has the keys.
    @ViewBuilder func primary(_ title: String, enabled: Bool, _ act: @escaping () -> Void) -> some View {
        let b = Button(title, action: act).buttonStyle(LButton(.primary, small: true)).disabled(!enabled)
        if keys { b.keyboardShortcut(.return, modifiers: [.command, .shift]) } else { b }
    }

    func sendAnswers() {
        guard d.questions.allSatisfy(draft.answered) else { return }
        if d.source == .report, let q = d.questions.first {
            let words = draft.said(q), chosen = (draft.picks[q.id] ?? []).compactMap { id in q.options.first { $0.id == id }?.label }
            let answer = (chosen + (words.isEmpty ? [] : [words])).joined(separator: "\n")
            Task { await go(["action": "answer", "answer": answer]) }
            return
        }
        // Live: keyed by the question as the agent wrote it (Claude's own answer
        // format); later: by id, Cursor's options without their mark.
        let live = d.source == .live
        var answers: [String: String] = [:]
        for q in d.questions { answers[live ? q.text : q.id] = draft.answer(q, written: live) }
        Task { await go(["behavior": "allow", "answers": answers]) }
    }

    func go(_ body: [String: Any]) async {
        busy.v = true
        _ = await model.submit(d, body)
        busy.v = false
    }

    func settle(_ body: [String: Any]) async { await go(body) }
}

/// One option: its mark, its label, Recommended when the agent said so, and
/// its description. The whole row picks it.
struct OptionRow: View {
    let option: AskOption
    let multi: Bool
    let on: Bool
    /// The keys' cursor is on it.
    let cursor: Bool
    let act: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: act) {
            HStack(alignment: .top, spacing: 9.z) {
                Image(systemName: multi ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                    .font(T.ui(12.5)).foregroundStyle(on ? T.accent : T.text3).padding(.top, 1.z)
                VStack(alignment: .leading, spacing: 2.z) {
                    // The mark runs on after the label, so a narrow pane wraps it with the words.
                    (Text(inline(option.shown)).font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                        + Text(option.recommended ? "   Recommended" : "").font(T.ui(11, .semibold)).foregroundStyle(T.accent))
                        .fixedSize(horizontal: false, vertical: true)
                    if !option.detail.isEmpty { Text(inline(option.detail)).font(T.ui(12)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10.z).padding(.vertical, 7.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.accentSoft : hover.v ? T.hover : T.panel))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(on ? T.accent.opacity(0.5) : cursor ? T.focus : T.line, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverBox(hover)
        .accessibilityLabel(Session.plain(option.shown) + (option.recommended ? ", recommended" : ""))
        .accessibilityHint(Session.plain(option.detail))
        .accessibilityAddTraits(on ? [.isSelected] : [])
    }
}

/// A plan, read-only, in a scroll of its own.
struct PlanText: View {
    let text: String
    var clipped = false
    var height: CGFloat = 360

    var body: some View {
        VStack(alignment: .leading, spacing: 4.z) {
            ScrollView { MarkdownText(text: text, size: 12.5).padding(12.z).frame(maxWidth: .infinity, alignment: .leading) }
                .frame(maxHeight: height.z)
                .fixedSize(horizontal: false, vertical: true)
                .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
                .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
            if clipped { Text("The plan runs on past what Bridge keeps; the agent has all of it.").font(T.ui(11.5)).foregroundStyle(T.text3) }
        }
    }
}

// MARK: - In the transcript

/// A question or plan where the agent asked it: what it asked, and what
/// became of it. While it waits, the panel over the composer has the
/// controls; this only says so, with a link to them.
struct AskRecord: View {
    @Environment(AppModel.self) var model
    @Environment(\.paneNarrow) var narrow
    let ask: JSON
    let runId: String
    @StateObject private var open = Box(false)

    var tool: String { ask["tool"].string }
    var isPlan: Bool { Decision.planTools.contains(tool) }
    var state: String { ask["state"].string }
    var waiting: Bool { state == "pending" && model.decisions(runId).contains { $0.id == ask["id"].string } }

    var kind: String {
        let n = ask["questions"].array.count
        return isPlan ? "Plan" : n == 1 ? "Question" : "\(n) questions"
    }

    /// What became of it, in words.
    var outcome: (String, Color) {
        let answer = ask["answer"].string
        // Relay settled it for you (server: a plan a turn ended on, a live question or plan).
        let relay = ask["by"].string == "relay"
        switch state {
        case "pending": return waiting ? (isPlan ? "Waiting for your review" : "Waiting for your answer", T.orange) : ("Not answered", T.text3)
        case "allowed" where relay: return (isPlan ? "Approved by relay" : "Answered by relay: \(answer)", T.green)
        case "allowed": return isPlan ? (answer.isEmpty ? "Approved" : "Approved: \(answer)", T.green) : ("Answered: \(answer)", T.green)
        case "denied" where relay: return ("Left to the agent by relay", T.text3)
        case "denied": return (isPlan ? "Sent back: \(answer)" : "Declined\(answer.isEmpty ? "" : ": \(answer)")", T.red)
        case "asked": return isPlan ? ("Proposed", T.text3) : ("Skipped: it carried on without an answer", T.text3)
        // Settled without an answer: why, as the server says it (moved on, set aside, dismissed, the session ended).
        default: return (answer.isEmpty ? "Not answered" : answer.prefix(1).uppercased() + String(answer.dropFirst()), T.text3)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            line
            if open.v {
                Hairline()
                detail.padding(10.z).transition(.opacity)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 7.z))
        .background(RoundedRectangle(cornerRadius: 7.z).fill(T.raised.opacity(0.45)))
        .overlay(RoundedRectangle(cornerRadius: 7.z).stroke(waiting ? T.orange.opacity(0.4) : T.lineSoft, lineWidth: 1))
    }

    var line: some View {
        HStack(spacing: 8.z) {
            Button { withAnimation(M.snappy) { open.v.toggle() } } label: {
                HStack(spacing: 8.z) {
                    Image(systemName: isPlan ? "list.bullet.clipboard" : "questionmark.bubble").font(T.ui(11)).foregroundStyle(T.text3).frame(width: 14.z)
                    Text(kind).font(T.ui(12, .medium)).foregroundStyle(T.text2).lineLimit(1).fixedSize()
                    Text(outcome.0).font(T.ui(12)).foregroundStyle(outcome.1).lineLimit(1).truncationMode(.tail).layoutPriority(1)
                    if let t = ask["title"].nonEmpty { Text(t).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail) }
                    Spacer(minLength: 6.z)
                    Image(systemName: "chevron.right").font(T.ui(8, .bold)).foregroundStyle(T.text3).rotationEffect(.degrees(open.v ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(open.v ? "Collapse" : "Show what it asked")
            // Narrow, the panel right under it is the way in.
            if waiting && !narrow {
                LinkButton(isPlan ? "Review below" : "Answer below") { model.openAsk(runId, ask["id"].string) }
                    .fixedSize()
            }
        }
        .padding(.horizontal, 10.z).frame(minHeight: 28.z)
    }

    @ViewBuilder var detail: some View {
        if isPlan {
            PlanText(text: ask["plan"].string, clipped: ask["clipped"].bool, height: 320)
        } else {
            VStack(alignment: .leading, spacing: 10.z) {
                ForEach(Array(ask["questions"].array.enumerated()), id: \.offset) { n, raw in
                    let q = AskQuestion.of(raw, at: n)
                    VStack(alignment: .leading, spacing: 4.z) {
                        MarkdownText(text: q.text, size: 12.5)
                        ForEach(q.options) { o in
                            HStack(spacing: 6.z) {
                                Image(systemName: q.multi ? "square" : "circle").font(T.ui(10)).foregroundStyle(T.text3)
                                Text(inline(o.shown)).font(T.ui(12)).foregroundStyle(T.text2)
                                if o.recommended { Text("Recommended").font(T.ui(11, .medium)).foregroundStyle(T.accent) }
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - A message to send

/// Slack's mrkdwn as the Markdown `MarkdownText` renders: `*bold*`, `_italic_`,
/// `~strike~`, `<url|label>` links, `<@U1>` and `<#C1|name>` mentions, • bullets.
/// Markdown the agent wrote (`**bold**`, `[label](url)`) is left as it is.
enum Mrkdwn {
    static let rules: [(String, String)] = [
        (#"<(https?://[^|>]+)\|([^>]+)>"#, "[$2]($1)"),
        (#"<(https?://[^>]+)>"#, "$1"),
        (#"<#[A-Z0-9]+\|([^>]+)>"#, "#$1"),
        (#"<@[A-Z0-9]+\|([^>]+)>"#, "@$1"),
        (#"<@([A-Z0-9]+)>"#, "@$1"),
        (#"<!(here|channel|everyone)[^>]*>"#, "@$1"),
        (#"(?<![*\w])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?![*\w])"#, "**$1**"),
        (#"(?<![_\w])_(?!\s)([^_\n]+?)(?<!\s)_(?![_\w])"#, "*$1*"),
        (#"(?<![~\w])~(?![\s~])([^~\n]+?)(?<!\s)~(?![~\w])"#, "~~$1~~"),
        (#"(?m)^(\s*)•\s+"#, "$1- "),
    ]

    /// Code spans and fenced blocks, shown as written.
    static let code = try! NSRegularExpression(pattern: "```[\\s\\S]*?```|`[^`\\n]+`")

    static func markdown(_ s: String) -> String {
        let ns = s as NSString
        var out = "", at = 0
        for m in code.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            out += prose(ns.substring(with: NSRange(location: at, length: m.range.location - at))) + ns.substring(with: m.range)
            at = m.range.location + m.range.length
        }
        out += prose(ns.substring(from: at))
        return out.replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(of: "&gt;", with: ">").replacingOccurrences(of: "&amp;", with: "&")
    }

    static func prose(_ s: String) -> String {
        var t = s
        for (p, r) in rules { t = t.replacingOccurrences(of: p, with: r, options: .regularExpression) }
        return t
    }
}

/// ⌘↩ while `on`, ahead of the window's own ⌘↩ (a chat composer's send).
final class CommandReturn: ObservableObject {
    var on = false
    var act: () -> Void = {}
    private var monitor: Any?

    func start() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            guard let self, self.on, e.keyCode == 36 || e.keyCode == 76, e.modifierFlags.intersection([.command, .option, .shift, .control]) == .command else { return e }
            self.act()
            return nil
        }
    }

    func stop() {
        if let m = monitor { NSEvent.removeMonitor(m) }
        monitor = nil
    }
}

/// A message a session would send (server/asks.js `message`): whom it goes
/// to and its text as Slack shows it. Edit turns the text into a field
/// prefilled with it; Send sends what the card holds (⌘↩ in the field), and
/// Deny sends nothing, with `note` as why when the card has one.
struct MessageApproval: View {
    let message: JSON
    /// ⇧⌘↩ sends too: the chat's own card.
    var keys = false
    var note: Binding<String>? = nil
    let reply: (_ behavior: String, _ text: String?) -> Void
    @StateObject private var editing = Box(false)
    @StateObject private var draft = Box("")
    @StateObject private var commandReturn = CommandReturn()
    @FocusState private var focused: Bool

    var empty: Bool { editing.v && draft.v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            MessageTo(message: message)
            if editing.v { field } else { MessageText(text: message["text"].string) }
            buttons
        }
        .onAppear {
            commandReturn.act = { [editing, draft, reply] in
                guard editing.v, !draft.v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                reply("allow", draft.v)
            }
            commandReturn.start()
            // `BRIDGE_SNAPSHOT_MESSAGE=<text>`: every message card opens in Edit with that text, for snapshots.
            if let t = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_MESSAGE"] {
                draft.v = t.replacingOccurrences(of: "\\n", with: "\n")
                editing.v = true
            }
        }
        .onDisappear { commandReturn.stop() }
        .onChange(of: focused) { commandReturn.on = focused }
    }

    var field: some View {
        TextEditor(text: $draft.v)
            .font(T.ui(13)).scrollContentBackground(.hidden).scrollIndicators(.never)
            .focused($focused)
            .padding(.horizontal, 5.z).padding(.vertical, 7.z)
            .frame(height: 140.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(focused ? T.focus : T.line, lineWidth: 1))
            .accessibilityLabel("The message")
    }

    var buttons: some View {
        HStack(spacing: 8.z) {
            if let note { LField(placeholder: "Why not (optional, with Deny)", text: note) } else { Spacer(minLength: 0) }
            if editing.v {
                Button("Cancel") { editing.v = false }.buttonStyle(LButton(.ghost)).help("Back to the message as the session wrote it")
            } else {
                Button("Edit") { edit() }.buttonStyle(LButton()).help("Change the message before it goes")
            }
            Button("Deny") { reply("deny", nil) }.buttonStyle(LButton(.danger)).help("Don't send it")
            send
        }
    }

    @ViewBuilder var send: some View {
        let b = Button("Send") { reply("allow", editing.v ? draft.v : nil) }
            .buttonStyle(LButton(.primary)).disabled(empty)
            .help(editing.v ? "Send it as you edited it (⌘↩)" : "Send it as it is")
        if keys { b.keyboardShortcut(.return, modifiers: [.command, .shift]) } else { b }
    }

    func edit() {
        draft.v = message["text"].string
        editing.v = true
        DispatchQueue.main.async { focused = true }
    }
}

/// Whom a message goes to: the name Slack gave (the id until then, and in its tooltip), and whether it's a thread reply.
struct MessageTo: View {
    let message: JSON
    var body: some View {
        HStack(spacing: 6.z) {
            Text("To").font(T.ui(12)).foregroundStyle(T.text3)
            Text(message["name"].nonEmpty ?? message["to"].string).font(T.ui(12.5, .semibold)).foregroundStyle(T.text)
                .lineLimit(1).truncationMode(.middle)
            if message["thread"].nonEmpty != nil { Text("in a thread").font(T.ui(12)).foregroundStyle(T.text3) }
            Spacer(minLength: 0)
        }
        .help(message["to"].string)
    }
}

/// A message's text as Slack shows it, in a scroll of its own past a screenful.
struct MessageText: View {
    let text: String
    var body: some View {
        ScrollView { MarkdownText(text: Mrkdwn.markdown(text), size: 13).padding(10.z).frame(maxWidth: .infinity, alignment: .leading) }
            .frame(maxHeight: 280.z)
            .fixedSize(horizontal: false, vertical: true)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
    }
}
