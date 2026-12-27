import AppKit
import SwiftUI

// MARK: - Walkthroughs
//
// The first time a page opens, a short tour points at its parts one step at a
// time, then leaves you where you can try it (a prompt in the box, never sent).
// Every page's steps are in `Tour.all`; a view marks what a step points at
// with `.tourAnchor(id)`. Finishing or skipping one saves it as seen
// (UserDefaults `walkthroughs.seen`) until Settings › General › Restart
// walkthroughs; leaving its page mid-way only closes it.

struct TourStep {
    /// The `.tourAnchor` id it points at; nil is a card in the window's middle.
    var anchor: String?
    let title: String
    let text: String
}

struct Tour {
    let id: String
    let steps: [TourStep]
    /// The last step's Try it: fills a prompt in for you to send yourself.
    var tryIt: (@MainActor (AppModel) -> Void)? = nil

    /// The tour a page shows; the board and the list share one, every chat another.
    static func id(for route: Route) -> String? {
        switch route {
        case .home: return "home"
        case .board, .sessions: return "sessions"
        case .schedules: return "schedules"
        case .inbox: return "inbox"
        case .memory: return "memory"
        case .compose: return "compose"
        case .session: return "chat"
        default: return nil
        }
    }

    @MainActor static func named(_ id: String) -> Tour? { all.first { $0.id == id } }

    /// A chat anchor only on the open chat (the focused pane's, the one Try it
    /// fills), never another pane's or the orchestrator panel's.
    @MainActor static func chat(_ id: String, run: String, _ model: AppModel) -> String { run == model.openId ? id : "" }

    /// " (⌘K)" for a hotkey, as you've bound it; nothing when it has no keys.
    @MainActor static func keys(_ id: String) -> String {
        let k = KeyMap.shared.label(id)
        return k.isEmpty ? "" : " (\(k))"
    }

    static let chatPrompt = "Sum up where this stands in three lines: what's done, what's left, and what you need from me."
    static let composePrompt = "Read this project's README and suggest three small improvements to it. Don't change any files."
    static let schedulePrompt = "List what merged in this project since yesterday and anything that failed, in five lines or fewer."

    /// Built on each start, so a key you rebound reads right.
    @MainActor static var all: [Tour] { [home, sessions, schedules, inbox, memory, compose, chat] }

    @MainActor static var home: Tour {
        Tour(id: "home", steps: [
            TourStep(anchor: nil, title: "Welcome to Bridge", text: "Bridge runs Claude Code, Codex, Cursor and Devin on your tasks, each in its own git worktree. Here's where things are."),
            TourStep(anchor: "side.new", title: "New task", text: "Describe the work, or paste a Slack or Linear link. The orchestrator plans it, or a session starts on it right away\(keys("new-task"))."),
            TourStep(anchor: "side.search", title: "Search", text: "Find any chat, pull request, issue, setting or command\(keys("palette"))."),
            TourStep(anchor: "side.inbox", title: "Inbox", text: "What needs you before a chat can go on, and the to-dos only you can do. Answer one and its session carries on."),
            TourStep(anchor: "side.sessions", title: "Sessions", text: "Every chat on a board or in a list, sorted by what needs you."),
            TourStep(anchor: "side.artifacts", title: "Artifacts", text: "The charts, diagrams and write-ups workers show you, by the chat that made them."),
            TourStep(anchor: "side.schedules", title: "Schedules", text: "Tasks that start on their own, once or on a repeat."),
            TourStep(anchor: "side.memory", title: "Memory", text: "What agents learn about each project. None of it is used until you approve it."),
            TourStep(anchor: "side.projects", title: "Projects", text: "Your repositories and their chats. Click one to open it beside its orchestrator, the chat that plans its work and starts workers."),
            TourStep(anchor: "home.stats", title: "Home", text: "What's running, what needs you, your pull requests and issues. Click a number to open its page."),
            TourStep(anchor: "side.settings", title: "Settings", text: "Agents, rules, sources and keys. General › Help › Restart walkthroughs brings these tours back."),
        ])
    }

    @MainActor static var sessions: Tour {
        Tour(id: "sessions", steps: [
            TourStep(anchor: "sessions.lanes", title: "Sessions", text: "Each chat sits where its work stands: Needs you, In Progress, In Review or Done, with Pinned first. Bridge moves them as the work moves."),
            TourStep(anchor: "sessions.card", title: "A session", text: "Its latest message, pull request and checks. Click to open it; right-click to rename, pin, set its status, schedule or archive it."),
            TourStep(anchor: "sessions.board", title: "Place a card", text: "Drag a card to another column to set its status yourself. The lock on it lets it follow its work again."),
            TourStep(anchor: "sessions.layout", title: "Board or list", text: "Switch how the page shows them. Bridge keeps your pick."),
            TourStep(anchor: "sessions.search", title: "Filter", text: "Type to filter by title, issue or branch (⌘F)."),
            TourStep(anchor: "sessions.archived", title: "Archived", text: "The chats you archived. Open one to read it or bring it back."),
            TourStep(anchor: "sessions.new", title: "New task", text: "Start a task in the project you're looking at\(keys("new-task"))."),
        ])
    }

    @MainActor static var schedules: Tour {
        Tour(id: "schedules", steps: [
            TourStep(anchor: "schedules.new", title: "Schedules", text: "A schedule starts a task on its own, once or on a repeat, with the project and agent you pick."),
            TourStep(anchor: "schedules.row", title: "A schedule", text: "The agent it runs on, where it runs, how often, and when it runs next. Click it to edit."),
            TourStep(anchor: "schedules.more", title: "Run now or pause", text: "Run it now, pause or resume it, open its last run, or delete it."),
            TourStep(anchor: nil, title: "Follow up a chat", text: "To check back on a chat later, right-click it and pick Schedule… in its menu. Its prompt then goes to that same chat."),
            TourStep(anchor: nil, title: "Try one", text: "Try it opens a new schedule with a weekday catch-up filled in. Nothing runs until you save it."),
        ]) { model in
            var d = ScheduleDraft(project: model.contextProject ?? AppModel.rootId)
            d.name = "Weekday catch-up"
            d.prompt = schedulePrompt
            ScheduleStore.shared.draft = d
        }
    }

    @MainActor static var inbox: Tour {
        Tour(id: "inbox", steps: [
            TourStep(anchor: "inbox.tabs", title: "Inbox", text: "Needs you is what a chat waits on and relay can't take: questions, approvals, permissions. To-dos are what only you can do and the asks you set aside. Stuck lists sessions whose turn stopped moving; Activity shows what happened without you."),
            TourStep(anchor: "inbox.ask", title: "An ask", text: "Answer it here and the session carries on: pick an option, write your own, or approve or decline. × dismisses it; its ⋯ reminds you tomorrow or moves it to To-dos."),
            TourStep(anchor: "inbox.more", title: "All at once", text: "Mark everything read, approve or deny every approval, or answer each question with its recommended option. Each one asks first."),
            TourStep(anchor: "side.inbox", title: "The badge", text: "Counts what came into Needs you since you looked. Settings › General sets which notifications Bridge sends."),
        ])
    }

    @MainActor static var memory: Tour {
        Tour(id: "memory", steps: [
            TourStep(anchor: "memory.tabs", title: "Memory", text: "Agents propose facts worth keeping about a project. Requests wait for you; Memories shows what each project already knows."),
            TourStep(anchor: "memory.request", title: "A request", text: "Check its description and type, then Approve or Discard. Edit opens it in its project to change it first."),
            TourStep(anchor: "memory.bulk", title: "Every request", text: "Approve all, or Discard all beside it, settles every request at once. Bridge counts them and asks first."),
            TourStep(anchor: "memory.rules", title: "Rules", text: "The instructions every agent follows in every project, in Settings › Rules."),
        ])
    }

    @MainActor static var compose: Tour {
        Tour(id: "compose", steps: [
            TourStep(anchor: "compose.editor", title: "New task", text: "Say what you want done, or paste a Slack or Linear link. @ adds a file, # a session, / a skill."),
            TourStep(anchor: "compose.project", title: "Project", text: "The repository the work happens in."),
            TourStep(anchor: "compose.modes", title: "Plan or start", text: "Plan with the orchestrator: it writes the brief and picks the agent. Start it now: a session starts on your text as it is."),
            TourStep(anchor: "compose.import", title: "Import a chat", text: "Carry on a chat you began in Claude Code, Codex, Cursor or Devin."),
            TourStep(anchor: "compose.send", title: "Send", text: "⌘↩ sends it: to the orchestrator to plan, or straight to a new session."),
            TourStep(anchor: nil, title: "Try one", text: "Try it puts a starter task in the box. Read it, change it if you like, then send it yourself."),
        ]) { _ in Walkthrough.shared.fill = composePrompt }
    }

    @MainActor static var chat: Tour {
        Tour(id: "chat", steps: [
            TourStep(anchor: "chat.details", title: "A chat", text: "One session's conversation. This button opens its details: status, links, pull request activity and its report\(keys("details")). Double-click the title to rename it."),
            TourStep(anchor: "chat.fold", title: "Tool calls", text: "A run of commands, reads and searches folds into one line that counts them. Click it to see each step; Settings › General › Show tool calls in full shows them all."),
            TourStep(anchor: "chat.tabs", title: "Tabs", text: "Changes shows what the session changed in its worktree. + opens a terminal or a browser beside the chat."),
            TourStep(anchor: "chat.composer", title: "Reply", text: "Write to the session here. Paste or drop images and files; @ adds a file, # a session, / a skill."),
            TourStep(anchor: "chat.model", title: "Agent and model", text: "Who answers next, and how hard it thinks. Switching agents mid-chat hands the work over with a briefing."),
            TourStep(anchor: "chat.access", title: "Access", text: "What the session may do without asking: plan only, ask first, accept edits, or bypass permissions."),
            TourStep(anchor: "chat.send", title: "Send", text: "↩ sends. While a turn runs, ⌘↩ queues a message for after it and ⌥↩ interrupts it. The arrow beside it lists every way to send."),
            TourStep(anchor: "chat.panel", title: "The orchestrator", text: "Each project's planner sits on the right. Ask it to start workers, check on them or sum things up\(keys("panel").isEmpty ? "" : "; \(KeyMap.shared.label("panel")) folds it")."),
            TourStep(anchor: "chat.relay", title: "Relay", text: "On, the orchestrator handles its workers' routine approvals and logs each one in Inbox › Activity. Slack posts still wait for you."),
            TourStep(anchor: "chat.asks", title: "Explain and Summary", text: "Explain tells you what this chat is about in plain words\(keys("explain")). Summary catches you up on what moved\(keys("brief"))."),
            TourStep(anchor: nil, title: "Try a prompt", text: "Try it puts a question in the reply box. Send it yourself when you're ready."),
        ]) { model in
            guard case .session(let id) = model.route else { return }
            if (model.drafts[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { model.drafts[id] = chatPrompt }
            model.showTab("chat", of: id)
            model.focusComposer += 1
        }
    }
}

// MARK: - State

@MainActor @Observable final class Walkthrough {
    static let shared = Walkthrough()
    static let key = "walkthroughs.seen"
    /// Seen ones passed at launch (`-walkthroughs.seen '(…)'`, the demo's
    /// command): that run keeps what it sees and restarts in memory only.
    static let passed = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)[key] != nil
    /// Snapshot runs start one only when a snapshot page asks, and never save what was seen.
    static let auto = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_DIR"] == nil && ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_COMPOSER"] == nil

    private(set) var tour: Tour?
    /// The step asked for, an index into `tour.steps`; `at` is the one shown.
    private(set) var index = 0
    /// The ids the running tour points at: only these publish their bounds.
    private(set) var anchors: Set<String> = []
    /// Its anchors laid out in the window (the overlay's): a step whose control isn't there is skipped.
    var present: Set<String> = []
    /// False for the beat the page takes to lay its anchors out.
    private(set) var ready = false
    /// A prompt for the New task page to take (its Try it).
    var fill: String? = nil
    @ObservationIgnored private var seen = Set(UserDefaults.standard.stringArray(forKey: key) ?? [])
    /// The offer waiting for the page to lay out, and the beat before a started tour's card shows.
    @ObservationIgnored private var offering: Task<Void, Never>?
    @ObservationIgnored private var showing: Task<Void, Never>?

    /// The steps that can show: no anchor, or one on screen.
    var shown: [Int] {
        guard let t = tour else { return [] }
        return t.steps.indices.filter { t.steps[$0].anchor.map(present.contains) ?? true }
    }
    var at: Int? { let s = shown; return s.first { $0 >= index } ?? s.last }
    var step: TourStep? { at.flatMap { tour?.steps[$0] } }
    var isLast: Bool { at.map { i in !shown.contains { $0 > i } } ?? true }

    /// The route's tour, once, after the page has laid out; leaving a tour's page closes it unseen.
    func offer(_ model: AppModel) {
        offering?.cancel()
        if let t = tour, t.id != Tour.id(for: model.route) { close() }
        guard Self.auto, tour == nil, let id = Tour.id(for: model.route), !seen.contains(id) else { return }
        offering = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 600_000_000)
            guard let self, !Task.isCancelled, self.tour == nil, Tour.id(for: model.route) == id, model.connected, !Self.covered(model), ScheduleStore.shared.draft == nil else { return }
            self.start(id)
        }
    }

    /// Something over the window (⌘K, a sheet, a dialog): no tour under it.
    static func covered(_ model: AppModel) -> Bool {
        model.paletteOpen || model.importOpen || model.mcpSheet != nil || model.archiveAsk != nil || model.pairAsk != nil
    }

    func start(_ id: String) {
        guard let t = Tour.named(id) else { return }
        // The keys are the tour's now: typing must not land in a field under the scrim.
        NSApp.keyWindow?.makeFirstResponder(nil)
        tour = t
        index = 0
        present = []
        ready = false
        anchors = Set(t.steps.compactMap(\.anchor))
        showing?.cancel()
        showing = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard let self, !Task.isCancelled, self.tour?.id == id else { return }
            // Nothing it points at is on screen (and no step needs nothing): no card to show.
            if self.shown.isEmpty { return self.close() }
            self.ready = true
            self.announce()
        }
    }

    func next(_ model: AppModel) {
        guard ready, let i = at else { return }
        if let n = shown.first(where: { $0 > i }) { index = n; announce() } else { finish(model) }
    }

    func back() {
        guard ready, let i = at, let p = shown.last(where: { $0 < i }) else { return }
        index = p
        announce()
    }

    /// Skip or Esc: ends it for good.
    func skip() { end(seen: true) }

    /// Done or Try it: seen, then its Try it.
    func finish(_ model: AppModel) {
        let t = tour
        end(seen: true)
        t?.tryIt?(model)
    }

    /// Off its page or under something else: gone, and it shows again next visit.
    func close() { end(seen: false) }

    /// Settings › General: every page shows its tour again the next time it opens.
    func restart() {
        seen = []
        if !Self.passed { UserDefaults.standard.removeObject(forKey: Self.key) }
    }

    private func end(seen mark: Bool) {
        if mark, let t = tour, Self.auto {
            seen.insert(t.id)
            if !Self.passed { UserDefaults.standard.set(seen.sorted(), forKey: Self.key) }
        }
        offering?.cancel()
        showing?.cancel()
        tour = nil
        anchors = []
        present = []
        ready = false
    }

    /// Esc skips, ← goes back, → and ↩ go on; a shortcut (⌘, ⌃ or ⌥) closes
    /// it unseen and goes on to do its job, so nothing can focus a field under
    /// the scrim; every other key goes where it would.
    func key(_ e: NSEvent, _ model: AppModel) -> Bool {
        guard tour != nil, NSApp.modalWindow == nil else { return false }
        if !e.modifierFlags.isDisjoint(with: [.command, .control, .option]) { close(); return false }
        switch e.keyCode {
        case 53: skip()
        case 123: back()
        case 124, 36, 76: next(model)
        default: return false
        }
        return true
    }

    /// VoiceOver reads each step as it shows.
    func announce() {
        guard let s = step, let i = at, let n = shown.firstIndex(of: i) else { return }
        NSAccessibility.post(element: NSApp.mainWindow ?? NSApp as Any, notification: .announcementRequested, userInfo: [
            .announcement: "Step \(n + 1) of \(shown.count). \(s.title). \(s.text)",
            .priority: NSAccessibilityPriorityLevel.high.rawValue,
        ])
    }
}

// MARK: - Anchors

/// Where each anchor of the running tour sits. The first in view order wins,
/// so an anchor on every card points at the top-left one.
struct TourAnchors: PreferenceKey {
    static let defaultValue: [String: Anchor<CGRect>] = [:]
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { first, _ in first }
    }
}

private struct TourAnchor: ViewModifier {
    let id: String
    /// Scrolled out of its scroll view (a sidebar row under the Settings row): not there to point at.
    @StateObject private var hidden = Box(false)

    func body(content: Content) -> some View {
        let on = Walkthrough.shared.anchors.contains(id) && !hidden.v
        // A transform, not a set: an anchor must not hide the ones inside it (the composer's chips).
        content.transformAnchorPreference(key: TourAnchors.self, value: .bounds) { all, a in if on { all[id] = a } }
            .onScrollVisibilityChange(threshold: 0.6) { seen in if hidden.v == seen { hidden.v = !seen } }
    }
}

extension View {
    /// What a walkthrough step points at: its bounds go out only while a running tour uses `id`.
    func tourAnchor(_ id: String) -> some View { modifier(TourAnchor(id: id)) }
}

/// The New task page's side of its Try it: the starter task, into an empty box.
struct TourFill: ViewModifier {
    @Binding var text: String
    var focused: FocusState<Bool>.Binding

    func body(content: Content) -> some View {
        content.onChange(of: Walkthrough.shared.fill) { _, t in
            guard let t else { return }
            Walkthrough.shared.fill = nil
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { text = t }
            focused.wrappedValue = true
        }
    }
}

// MARK: - Overlay

/// RootView's: the layer over everything, offering the route's tour and
/// closing one when something opens over the window.
struct WalkthroughHost: ViewModifier {
    @Environment(AppModel.self) var model

    func body(content: Content) -> some View {
        content
            .overlayPreferenceValue(TourAnchors.self) { a in
                if Walkthrough.shared.tour != nil { WalkthroughLayer(anchors: a) }
            }
            .onChange(of: model.route, initial: true) { Walkthrough.shared.offer(model) }
            .onChange(of: model.connected) { Walkthrough.shared.offer(model) }
            .onChange(of: Walkthrough.covered(model)) { _, on in if on { Walkthrough.shared.close() } }
    }
}

/// The window dimmed but for the step's control, and the step's card beside it.
private struct WalkthroughLayer: View {
    let anchors: [String: Anchor<CGRect>]

    var body: some View {
        GeometryReader { g in
            let bounds = CGRect(origin: .zero, size: g.size)
            let rects = anchors.mapValues { g[$0] }.filter { let r = bounds.intersection($0.value); return r.width >= 8 && r.height >= 8 }
            WalkthroughScrim(rects: rects, size: g.size)
        }
        .ignoresSafeArea()
    }
}

private struct WalkthroughScrim: View {
    @Environment(AppModel.self) var model
    let rects: [String: CGRect]
    let size: CGSize
    @StateObject private var cardHeight = Box<CGFloat>(150)

    var hole: CGRect? {
        guard let id = Walkthrough.shared.step?.anchor, let r = rects[id] else { return nil }
        return r.insetBy(dx: -4.z, dy: -4.z).intersection(CGRect(origin: .zero, size: size))
    }

    var body: some View {
        let w = Walkthrough.shared
        let h = hole
        ZStack(alignment: .topLeading) {
            Path { p in
                p.addRect(CGRect(origin: .zero, size: size))
                if let h { p.addRoundedRect(in: h, cornerSize: CGSize(width: 8.z, height: 8.z), style: .continuous) }
            }
            .fill(T.shade.opacity(0.5), style: FillStyle(eoFill: true))
            // The page under it ignores clicks: Esc and Skip end a tour, never a stray click.
            .contentShape(Rectangle())
            .onTapGesture {}
            .accessibilityHidden(true)
            if let h {
                RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.accent, lineWidth: 1)
                    .frame(width: h.width, height: h.height)
                    .offset(x: h.minX, y: h.minY)
                    .allowsHitTesting(false)
            }
            if w.ready, let s = w.step, let i = w.at, let n = w.shown.firstIndex(of: i) {
                TourCard(step: s, n: n + 1, count: w.shown.count, last: w.isLast, tryIt: w.tour?.tryIt != nil)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { cardHeight.v = $0 }
                    .offset(place(h, height: cardHeight.v))
                    .transition(.opacity)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .animation(M.snappy, value: w.ready)
        .onChange(of: Set(rects.keys), initial: true) { _, keys in
            guard w.present != keys else { return }
            let before = w.at
            w.present = keys
            // A control leaving the window (the sidebar hidden) moves the card to another step: say so.
            if w.ready, w.at != before { w.announce() }
        }
    }

    /// Under the control, else over it, else beside it, else inside it (the
    /// whole board, say); a sidebar row's to its right, so the rows under it
    /// stay readable; centred when the step points at nothing.
    func place(_ target: CGRect?, height: CGFloat) -> CGSize {
        let width = TourCard.width.z, gap = 12.z, margin = 16.z
        func clampX(_ x: CGFloat) -> CGFloat { min(max(x, margin), max(margin, size.width - width - margin)) }
        func clampY(_ y: CGFloat) -> CGFloat { min(max(y, margin), max(margin, size.height - height - margin)) }
        guard let t = target else { return CGSize(width: (size.width - width) / 2, height: (size.height - height) / 2) }
        let right = t.maxX + gap + width <= size.width - margin ? CGSize(width: t.maxX + gap, height: clampY(t.midY - height / 2)) : nil
        if t.maxX < size.width / 3, let right { return right }
        if t.maxY + gap + height <= size.height - margin { return CGSize(width: clampX(t.midX - width / 2), height: t.maxY + gap) }
        if t.minY - gap - height >= margin { return CGSize(width: clampX(t.midX - width / 2), height: t.minY - gap - height) }
        if let right { return right }
        if t.minX - gap - width >= margin { return CGSize(width: t.minX - gap - width, height: clampY(t.midY - height / 2)) }
        return CGSize(width: clampX(t.midX - width / 2), height: clampY(t.maxY - height - 24.z))
    }
}

private struct TourCard: View {
    @Environment(AppModel.self) var model
    static let width: CGFloat = 320
    let step: TourStep
    let n: Int
    let count: Int
    let last: Bool
    let tryIt: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            Text(verbatim: "\(n) of \(count)").font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
            Text(step.title).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                .accessibilityAddTraits(.isHeader)
            Text(step.text).font(T.ui(12.5)).foregroundStyle(T.text2)
                .fixedSize(horizontal: false, vertical: true)
            buttons.padding(.top, 8.z)
        }
        .padding(16.z)
        .frame(width: Self.width.z, alignment: .leading)
        .floatingPanel()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Walkthrough, step \(n) of \(count)")
        .accessibilityAddTraits(.isModal)
    }

    var buttons: some View {
        let w = Walkthrough.shared
        return HStack(spacing: 6.z) {
            LinkButton("Skip") { w.skip() }
                .help("End the walkthrough (Esc)")
            Spacer(minLength: 0)
            if n > 1 {
                Button("Back") { w.back() }.buttonStyle(LButton(small: true)).help("Back (←)")
            }
            Button(last ? (tryIt ? "Try it" : "Done") : "Next") { w.next(model) }
                .buttonStyle(LButton(.primary, small: true))
                .help(last ? (tryIt ? "Fill it in for you to send" : "End the walkthrough") : "Next (→)")
        }
    }
}
