import AppKit
import SwiftUI
import UserNotifications

// MARK: - Inbox

/// The Inbox's tabs, in order: the header's tabs, their ⌥⌘1… keys, the Go
/// menu's Inbox Tabs and snapshot pages `inbox`, `inbox-<tab>` all come from
/// this list. A new tab is a case here and its rows in `InboxView.content`.
enum InboxTab: String, CaseIterable {
    /// What a chat can't go on without and relay can't take: questions,
    /// approvals, stopped workers, permission prompts.
    case asks
    /// What only you can do, and asks you moved there, to tick off later.
    case todos
    /// Turns still running that stopped moving (Stuck.swift); relay's count for no one.
    case stuck
    /// What happened without you: relay's decisions, reports, resumes. Never counts.
    case activity

    var title: String { [.asks: "Needs you", .todos: "To-dos", .stuck: "Stuck", .activity: "Activity"][self]! }
    /// The Go menu's Title Case.
    var menuTitle: String { self == .asks ? "Needs You" : title }
    var icon: String { [.asks: "questionmark.bubble", .todos: "checklist", .stuck: "pause.circle", .activity: "clock"][self]! }
    var hotkey: String { "inbox-\(rawValue)" }

    /// Its header tab: the count it shows, hot when what it counts needs you.
    @MainActor func tab(_ model: AppModel) -> SlidingTabs.Tab {
        switch self {
        case .asks: return .init(id: rawValue, label: title, count: model.asks.count + model.permissions.count + model.chatAsks.count, hot: true)
        case .todos: return .init(id: rawValue, label: title, count: model.todos.count)
        case .stuck: return .init(id: rawValue, label: title, count: model.stuckForYou.count, hot: true)
        case .activity: return .init(id: rawValue, label: title)
        }
    }
}

/// What waits on you, in the header's tabs (`InboxTab`).
struct InboxView: View {
    @Environment(AppModel.self) var model
    @StateObject private var activity = Box(JSON.null)
    @StateObject private var since = Box("24h")

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                LazyVStack(spacing: 0) { content }.padding(.bottom, 14.z)
            }
        }
        .onAppear { load(); read() }
        .onChange(of: model.inboxTab) { if model.inboxTab == "activity" { load() }; read() }
        .onChange(of: model.inbox) { read() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in read() }
        .onReload { _ in if model.inboxTab == "activity" { load() } }
    }

    /// Needs you on screen is read: the sidebar's badge goes quiet.
    func read() { if model.inboxTab == "asks" && NSApp.isActive { model.markInboxRead() } }

    var header: some View {
        @Bindable var m = model
        return PageHeader(title: "Inbox", icon: "tray") {
            if model.inboxTab == "activity" {
                SlidingTabs(tabs: ["3h", "8h", "24h", "3d"].map { .init(id: $0, label: $0) }, selection: $since.v)
                    .onChange(of: since.v) { load() }
            }
            SlidingTabs(tabs: InboxTab.allCases.map { $0.tab(model) }, selection: $m.inboxTab)
            .tourAnchor("inbox.tabs")
            MoreMenu(help: "Mark all as read, or act on every ask at once") { InboxMenu() }
                .tourAnchor("inbox.more")
        }
    }

    @ViewBuilder var content: some View {
        switch model.inboxTab {
        case "asks":
            if model.asks.isEmpty && model.permissions.isEmpty && model.chatAsks.isEmpty { EmptyState(icon: "checkmark.circle", title: "Nothing needs you") }
            // By ask, not by value: a recipient's name arriving mustn't drop a draft being edited.
            ForEach(model.permissions, id: \.askKey) { PermissionRow(p: $0).transition(.opacity) }
            ForEach(model.chatAsks) { ChatAskRow(s: $0).transition(.opacity) }
            ForEach(model.asks, id: \.self) { InboxAskRow(d: $0).transition(.opacity).tourAnchor("inbox.ask") }
        case "todos":
            if model.todos.isEmpty { EmptyState(icon: "checklist", title: "Nothing to do") }
            ForEach(model.todos, id: \.self) { TodoRow(t: $0).transition(.opacity) }
        case "stuck":
            if model.stuck.isEmpty { EmptyState(icon: "play.circle", title: "Nothing stuck") }
            // By chat: its words change every minute, and a note being typed stays.
            ForEach(model.stuck, id: \.["runId"].string) { StuckRow(s: $0).transition(.opacity) }
        default:
            let ev = Array(activity.v["events"].array.reversed())
            if ev.isEmpty { EmptyState(icon: "clock", title: "Nothing in the last \(since.v)") }
            ForEach(Array(ev.enumerated()), id: \.offset) { _, e in ActivityRow(e: e) }
        }
    }

    func load() {
        Task {
            if let a = try? await API.get("/api/catchup?since=\(since.v)") { activity.v = a }
        }
    }
}

extension View {
    /// An Inbox card: an ask, a chat's decision, a memory request or a stuck turn.
    func inboxCard() -> some View {
        let shape = RoundedRectangle(cornerRadius: 12.z, style: .continuous)
        return padding(18.z)
            .background(shape.fill(T.raised.opacity(0.45)))
            .overlay(shape.stroke(T.line, lineWidth: 1))
            .padding(.horizontal, 20.z).padding(.top, 14.z)
    }
}

/// How each kind of ask reads: its name, its button and what that does.
private struct AskStyle {
    let label: String, icon: String, tint: Color, verb: String, help: String, placeholder: String

    init(_ kind: String, options: Bool) {
        switch kind {
        case "action":
            (label, icon, tint, verb) = ("Approval", "hand.raised.fill", T.orange, "Approve")
            help = "The session makes this write; outside Bypass you see its exact payload once more first"
            placeholder = "Anything to add (optional)"
        case "resume":
            (label, icon, tint, verb) = ("Stopped", "arrow.clockwise.circle.fill", T.yellow, "Resume")
            help = "Carry on where it stopped"
            placeholder = "Note for the session (optional)"
        default:
            (label, icon, tint, verb) = ("Question", "questionmark.circle.fill", T.accent, "Answer")
            help = ""
            placeholder = options ? "Or write your own answer" : "Your answer"
        }
    }
}

/// One ask: the question, why it matters, its options as buttons. Click the
/// top of the card to open the chat it came from; × dismisses it (an
/// approval's Decline does).
struct InboxAskRow: View {
    @Environment(AppModel.self) var model
    let d: JSON
    @StateObject private var answer = Box("")

    var kind: String { d["kind"].string }
    var options: [JSON] { kind == "question" ? d["options"].array : [] }
    private var style: AskStyle { AskStyle(kind, options: !options.isEmpty) }
    var typed: String { answer.v.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            summary
            if !options.isEmpty { choices }
            controls
        }
        .inboxCard()
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8.z) {
            HStack(spacing: 8.z) {
                Chip(text: style.label, icon: style.icon, tint: style.tint)
                Text(d["title"].nonEmpty ?? d["taskId"].string).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
                Spacer()
                Text(Fmt.ago(model.arrived(d))).font(T.ui(11.5)).foregroundStyle(T.text3)
                if kind != "action" { IconButton(icon: "xmark", help: "Dismiss", size: B.small) { submit("dismiss") } }
            }
            Text(inline(d["question"].nonEmpty ?? d["text"].string)).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = d["detail"].nonEmpty {
                Text(inline(detail)).font(T.ui(12.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { model.openAsk(d["taskId"].string, d["id"].string) }
        .help("Open the session")
    }

    var choices: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            ForEach(options, id: \.self) { o in
                Button { pick(o) } label: {
                    HStack(spacing: 8.z) {
                        Text(o["key"].string).font(T.mono(11.5, .semibold))
                        Text(inline(o["label"].string)).lineLimit(1)
                        if o["recommended"].bool { Text("Recommended").font(T.ui(11, .medium)).opacity(0.75) }
                    }
                }
                .buttonStyle(LButton(o["recommended"].bool ? .primary : .secondary))
                .help(o["label"].string)
            }
        }
    }

    var controls: some View {
        HStack(spacing: 8.z) {
            LField(placeholder: style.placeholder, text: $answer.v) { send() }
            if kind == "question" {
                Button(style.verb) { send() }.buttonStyle(LButton(options.isEmpty ? .primary : .secondary)).disabled(typed.isEmpty)
            } else {
                if kind == "action" { Button("Decline") { submit("dismiss") }.buttonStyle(LButton()).help("Don't make this write") }
                Button(style.verb) { submit("answer", typed) }.buttonStyle(LButton(.primary)).help(style.help)
            }
            Button { model.openAsk(d["taskId"].string, d["id"].string) } label: { Label("Open session", systemImage: "arrow.up.right") }.buttonStyle(LButton())
            MoreMenu(help: kind == "resume" ? "Later" : "Later, or move it to To-dos") {
                Button("Remind Me Tomorrow") { submit("defer", tomorrow()) }
                if kind != "resume" { Button("Move to To-dos") { submit("todo") } }
            }
        }
    }

    /// An option goes back as written ("B) Per IP"), with anything typed below it.
    func pick(_ o: JSON) {
        let choice = "\(o["key"].string)) \(o["label"].string)"
        submit("answer", typed.isEmpty ? choice : "\(choice)\n\(typed)")
    }

    func send() {
        if kind == "question" && typed.isEmpty { return }
        submit("answer", typed)
    }

    func tomorrow() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date().addingTimeInterval(86400))
    }

    func submit(_ action: String, _ value: String = "") {
        Task { await model.decide(d["id"].string, action: action, answer: value) }
    }
}

/// A chat waiting on your answer to its questions or your review of its plan,
/// asked live in its turn or (Cursor's, which can't wait mid-turn) left for
/// after it: where it is, what it asks and how much. Answer opens the chat
/// with the decision over its composer (`openAsk`); nothing is answered here.
struct ChatAskRow: View {
    @Environment(AppModel.self) var model
    let s: Session

    var ask: JSON { s.j["ask"] }
    var questions: Int { ask["questions"].int }
    var plan: Bool { Decision.planTools.contains(ask["tool"].string) }
    var where_: String {
        let p = model.projects.count > 1 ? model.project(s.project)?.name : nil
        return [p, s.title].compactMap { $0 }.joined(separator: " › ")
    }
    /// How much waits, and whether its turn does.
    var what: String {
        var parts: [String] = []
        if questions > 0 || !plan { parts.append(questions > 1 ? "\(questions) questions" : "a question") }
        if ask["plan"].bool || plan { parts.append(questions > 0 ? "a draft plan" : "a plan to review") }
        parts.append(ask["later"].bool ? "left after its turn: your answer starts its next one" : "its turn waits for you")
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12.z) {
            VStack(alignment: .leading, spacing: 8.z) {
                HStack(spacing: 8.z) {
                    Chip(text: plan ? "Plan" : "Question", icon: plan ? "list.bullet.clipboard" : "questionmark.bubble", tint: T.accent)
                    AgentMark(agent: AgentKind.of(s.j["agent"].string), size: 13)
                    Text(where_).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
                    Spacer()
                    Text(Fmt.ago(ask["askedAt"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
                }
                Text(inline(s.askedFor.isEmpty ? (plan ? "Review the plan" : "A question for you") : s.askedFor.prefix(1).uppercased() + String(s.askedFor.dropFirst())))
                    .font(T.ui(14, .semibold)).foregroundStyle(T.text).lineLimit(3)
                Text(what).font(T.ui(12.5)).foregroundStyle(T.text2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { model.openAsk(s.id, ask["id"].string) }
            .help("Open the chat")
            HStack(spacing: 8.z) {
                Button(plan ? "Review in chat" : "Answer in chat") { model.openAsk(s.id, ask["id"].string) }
                    .buttonStyle(LButton(.primary))
                Spacer()
            }
        }
        .inboxCard()
    }
}

/// A live allow/deny prompt a session is blocked on. Allow runs the call
/// once; Always allow (offered when the agent proposed its own rules) also
/// trusts them for calls like it. Click the card's top to open the chat.
extension JSON {
    /// A live permission's identity (`jobs.liveAsks`), whatever else about it changes.
    var askKey: String { self["runId"].string + "/" + self["askId"].string }
}

struct PermissionRow: View {
    @Environment(AppModel.self) var model
    let p: JSON
    @StateObject private var busy = Box(false)

    /// A message it would send (server/asks.js `message`): read, edited and sent from the card.
    var sends: Bool { !p["message"].isNull }

    var body: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            if sends { message } else { summary; controls }
        }
        .padding(18.z)
        .background(RoundedRectangle(cornerRadius: 12.z, style: .continuous).fill(T.raised.opacity(0.45)))
        .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(T.orange.opacity(0.4), lineWidth: 1))
        .padding(.horizontal, 20.z).padding(.top, 14.z)
        .disabled(busy.v)
    }

    var head: some View {
        HStack(spacing: 8.z) {
            Chip(text: sends ? "Message" : "Permission", icon: sends ? "paperplane.fill" : "lock.open.fill", tint: T.orange)
            Text(p["title"].nonEmpty ?? p["runId"].string).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
            Spacer()
            Text(Fmt.ago(p["askedAt"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
        }
        .contentShape(Rectangle())
        .onTapGesture { model.open(p["runId"].string) }
        .help("Open the session")
    }

    var message: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            head
            Text("Send this message?").font(T.ui(14, .semibold)).foregroundStyle(T.text)
            MessageApproval(message: p["message"]) { behavior, text in reply(behavior, text: text) }
        }
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8.z) {
            head
            Text("Allow \(p["display"].nonEmpty ?? p["tool"].string)?").font(T.ui(14, .semibold)).foregroundStyle(T.text)
            RichText(plain: p["command"].nonEmpty ?? p["summary"].string, font: .monospacedSystemFont(ofSize: 11.5, weight: .regular), color: NT.text)
                .padding(10.z).frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 6.z).fill(T.panel))
            if let d = p["description"].nonEmpty { Text(inline(d)).font(T.ui(12.5)).foregroundStyle(T.text2) }
            if let r = p["reason"].nonEmpty { Text(inline(r)).font(T.ui(12)).foregroundStyle(T.orange) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { model.open(p["runId"].string) }
        .help("Open the session")
    }

    var controls: some View {
        HStack(spacing: 8.z) {
            Button("Deny") { reply("deny") }.buttonStyle(LButton(.danger))
            Button("Allow") { reply("allow") }.buttonStyle(LButton(.primary)).help("Run it once")
            if p["always"].bool { Button("Always allow") { reply("allow", always: true) }.buttonStyle(LButton()).help("Trust the rules the agent proposed for calls like this one") }
            Spacer()
            Button { model.open(p["runId"].string) } label: { Label("Open session", systemImage: "arrow.up.right") }.buttonStyle(LButton())
        }
    }

    func reply(_ behavior: String, always: Bool = false, text: String? = nil) {
        busy.v = true
        Task { await model.answer(run: p["runId"].string, askId: p["askId"].string, behavior: behavior, always: always, text: text); busy.v = false }
    }
}

/// A to-do: something only you can do (a report's For you, the orchestrator's
/// `bridge todo`), or an ask you moved here to decide later. The circle ticks
/// it off once it's done; the row opens its chat.
struct TodoRow: View {
    @Environment(AppModel.self) var model
    let t: JSON
    var body: some View {
        HoverRow(height: 50) {
            HStack(spacing: 12.z) {
                Button { Task { await model.tickOff(t) } } label: {
                    Image(systemName: "circle").font(T.ui(14)).foregroundStyle(T.text3)
                }
                .buttonStyle(.plain).help("Tick it off: it's done").accessibilityLabel("Mark done")
                VStack(alignment: .leading, spacing: 2.z) {
                    Text(inline(t["question"].nonEmpty ?? t["text"].string)).font(T.ui(13)).foregroundStyle(T.text).lineLimit(2)
                    if let title = t["title"].nonEmpty { Text("From \(title)").font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1) }
                }
                Spacer()
            }
            .padding(.vertical, 8.z)
        }
        .onTapGesture { if let id = t["taskId"].nonEmpty { model.open(id) } }
        .help(t["taskId"].nonEmpty == nil ? "" : "Open the session")
        .contextMenu {
            if let id = t["taskId"].nonEmpty { Button { model.open(id) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") } }
            Divider()
            Button { Task { await model.tickOff(t) } } label: { Label("Mark Done", systemImage: "checkmark.circle") }
        }
    }
}

struct ActivityRow: View {
    @Environment(AppModel.self) var model
    let e: JSON

    /// Who settled it, tagged when it happened (server/harness.js `handled`, `tickOff`): you, Bridge (the orchestrator) or Relay.
    var tag: (String, String, Color)? {
        switch e["handled"].string {
        case "you": return ("Handled by you", "person.fill", T.accent)
        case "bridge": return ("Handled by Bridge", "arrow.triangle.turn.up.right.diamond", T.purple)
        case "relay": return ("Auto-handled by Relay", "arrow.triangle.swap", T.green)
        default: return nil
        }
    }

    /// The event's text in words: a report's status as its label, code as code; a handled one's summary, and the browser it came from.
    var text: String {
        if tag != nil, let s = e["summary"].nonEmpty { return e["via"].nonEmpty.map { "\(s) · from \($0)" } ?? s }
        let t = e["text"].string
        guard let colon = t.range(of: ": "), let label = statusLabels[String(t[..<colon.lowerBound])] else { return t }
        return label + t[colon.lowerBound...]
    }

    var line: AttributedString {
        guard let id = e["taskId"].nonEmpty, model.sessions.contains(where: { $0.id == id }) else { return run(text, T.text2) }
        let name = model.sessionTitle(id)
        let rest = text.hasPrefix("\(name) · ") ? String(text.dropFirst(name.count + 3)) : text
        var lead = AttributedString(name)
        lead.font = T.ui(12.5, .medium)
        lead.foregroundColor = T.text
        return lead + run(" · ", T.text3) + run(rest, T.text2)
    }

    func run(_ s: String, _ color: Color) -> AttributedString {
        var a = inline(s)
        a.foregroundColor = color
        return a
    }

    /// "auto-answer-failed" as "Auto answer failed".
    var kind: String {
        let w = e["name"].string.replacingOccurrences(of: "-", with: " ")
        return w.prefix(1).uppercased() + w.dropFirst()
    }

    var body: some View {
        HoverRow(height: 34) {
            HStack(spacing: 10.z) {
                Text(Fmt.clock(e["at"].double)).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 90.z, alignment: .leading)
                // One column wide enough for the longest tag, so the chats line up under each other.
                Group { if let tag { Chip(text: tag.0, icon: tag.1, tint: tag.2) } else { Chip(text: kind) } }
                    .frame(minWidth: 150.z, alignment: .leading)
                Text(line).font(T.ui(12.5)).lineLimit(1).help(e["text"].string)
                Spacer()
            }
        }
        .onTapGesture { if let id = e["taskId"].nonEmpty { model.open(id) } }
        .help(e["taskId"].nonEmpty == nil ? "" : "Open the session")
    }
}

// MARK: - Bulk actions

enum InboxAction: String { case approve, deny, recommended }

/// The Inbox's bulk actions, on the sidebar row's right-click and the page's
/// ⋯: each with what it would act on as its badge, or disabled with why.
struct InboxMenu: View {
    @Environment(AppModel.self) var model

    var body: some View {
        Section {
            item("Mark All as Read", "envelope.open", model.inboxUnread.count, off: "Nothing new since you last looked") { model.markInboxRead(say: true) }
        }
        Section {
            let held = model.heldApprovals.count
            item("Approve All…", "checkmark.circle", model.routinePrompts.count, off: held == 0 ? "Nothing waits on your OK" : "\(held) \(held == 1 ? "needs" : "need") your OK one by one") { model.bulk(.approve) }
            item("Deny All…", "xmark.circle", model.deniable.count, off: "Nothing waits on your OK") { model.bulk(.deny) }
        }
        Section {
            item("Answer All with Recommended…", "checkmark.bubble", model.recommendable.count, off: "No question has a recommended option") { model.bulk(.recommended) }
        }
    }

    func item(_ title: String, _ icon: String, _ count: Int, off reason: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
            if count == 0 { Text(reason) }
        }
        .badge(count)
        .disabled(count == 0)
    }
}

extension AppModel {
    private static let day: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    /// When an ask reached the Inbox: a deferred one again on the day it's due.
    func arrived(_ j: JSON) -> Double {
        let at = j["askedAt"].double > 0 ? j["askedAt"].double : j["createdAt"].double
        guard j["state"].string == "deferred", let due = AppModel.day.date(from: j["deferUntil"].string) else { return at }
        return max(at, due.timeIntervalSince1970)
    }

    /// Asks and prompts that came in since you last looked at Needs you or marked them read: the sidebar's badge.
    var inboxUnread: [JSON] { (permissions + asks + chatAsks.map { s in JSON.obj(s.j["ask"].object.merging(["runId": .str(s.id)]) { a, _ in a }) }).filter { arrived($0) > inboxSeen } }
    /// What Approve All allows: routine prompts, no outward or destructive write (the server's `routine`).
    var routinePrompts: [JSON] { permissions.filter { $0["routine"].bool } }
    /// What Approve All leaves for you, one by one: outward and destructive writes, deletions, every action request.
    var heldApprovals: [JSON] { permissions.filter { !$0["routine"].bool } + asks.filter { $0["kind"].string == "action" } }
    /// What Deny All declines: every prompt and action request.
    var deniable: [JSON] { permissions + asks.filter { $0["kind"].string == "action" } }
    /// What Answer All with Recommended answers: questions with one recommended option (the server's `pick`).
    var recommendable: [JSON] { asks.filter { $0["pick"].nonEmpty != nil } }

    /// Moves the read line past every ask in the Inbox and takes back their
    /// delivered notifications. Nothing is answered: they stay in Needs you.
    func markInboxRead(say: Bool = false) {
        let new = inboxUnread
        guard let last = new.map(arrived).max() else { return }
        inboxSeen = last
        if canNotify {
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: Array(Set(new.map { "ask-\($0["runId"].nonEmpty ?? $0["taskId"].string)" })))
        }
        if say { self.say("Marked \(Fmt.plural(new.count, "ask")) as read") }
    }

    /// One bulk action, on exactly what its confirmation counted: the server
    /// acts on those ids only, and judges each again.
    func bulk(_ action: InboxAction) {
        let items = action == .approve ? routinePrompts : action == .deny ? deniable : recommendable
        guard !items.isEmpty else { return }
        guard confirm(bulkTitle(action, items), bulkDetail(action, items), button: action == .approve ? "Approve all" : action == .deny ? "Deny all" : "Answer all", destructive: action == .deny) else { return }
        let held = heldApprovals.count
        Task {
            await act {
                let out = try await API.post("/api/inbox/bulk", ["action": action.rawValue, "ids": items.map { $0["askId"].nonEmpty ?? $0["id"].string }])
                self.say(self.bulkDone(action, out, held: held))
            }
        }
    }

    private func bulkTitle(_ action: InboxAction, _ items: [JSON]) -> String {
        let prompts = items.filter { !$0["askId"].string.isEmpty }.count, requests = items.count - prompts
        switch action {
        case .approve: return "Approve \(Fmt.plural(prompts, "permission prompt"))?"
        case .recommended: return "Answer \(Fmt.plural(items.count, "question")) with the recommended option?"
        case .deny: return "\(AppModel.denied(prompts, requests, deny: "Deny", decline: "decline", Decline: "Decline"))?"
        }
    }

    /// "Deny 2 permission prompts and decline 1 action request", either half alone.
    private static func denied(_ prompts: Int, _ requests: Int, deny: String, decline: String, Decline: String) -> String {
        let a = "\(deny) \(Fmt.plural(prompts, "permission prompt"))", b = Fmt.plural(requests, "action request")
        return requests == 0 ? a : prompts == 0 ? "\(Decline) \(b)" : "\(a) and \(decline) \(b)"
    }

    /// What the alert lists, four at most: each ask and, under it, its pick or
    /// its chat. Then what the action leaves.
    private func bulkDetail(_ action: InboxAction, _ items: [JSON]) -> String {
        func one(_ s: String) -> String {
            let line = s.replacingOccurrences(of: "\n", with: " ")
            return line.count > 120 ? "\(line.prefix(119))…" : line
        }
        let entries = items.prefix(4).map { j in
            action == .recommended
                ? "\(one(j["question"].nonEmpty ?? j["text"].string))\n\(j["pick"].string)"
                : "\(one(j["summary"].nonEmpty ?? j["question"].nonEmpty ?? j["text"].string))\n\(j["title"].string)"
        }
        let list = (entries + (items.count > 4 ? ["and \(items.count - 4) more"] : [])).joined(separator: "\n\n")
        let n = items.count
        switch action {
        case .approve:
            let held = heldApprovals.count
            return "\(n == 1 ? "It runs" : "Each runs") once, as Allow does.\n\n\(list)" + (held == 0 ? "" : "\n\n\(held == 1 ? "1 approval stays" : "\(held) approvals stay") for you to review one by one: Slack, Linear and doc writes, merges and deletions.")
        case .deny:
            let declines = items.contains { $0["askId"].string.isEmpty }
            return "\(n == 1 ? "Its session hears no and carries on without it." : "Their sessions hear no and carry on without them.")\(declines ? " A declined action request is gone: the write isn't made." : "")\n\n\(list)"
        case .recommended:
            let open = asks.filter { $0["kind"].string == "question" }.count - n
            return "\(n == 1 ? "It goes" : "Each goes") back as if you picked it.\n\n\(list)" + (open == 0 ? "" : "\n\n\(open == 1 ? "1 question has" : "\(open) questions have") no recommended option and stays.")
        }
    }

    /// The result, in one line.
    private func bulkDone(_ action: InboxAction, _ out: JSON, held: Int) -> String {
        let prompts = out["prompts"].int, asks = out["asks"].int, gone = out["gone"].int
        guard prompts + asks > 0 else { return "Nothing left to act on: \(gone == 1 ? "it was" : "they were") already answered" }
        let did: String
        switch action {
        case .approve: did = "Approved \(Fmt.plural(prompts, "permission prompt"))\(held == 0 ? "" : "; \(held) left for you")"
        case .recommended: did = "Answered \(Fmt.plural(asks, "question"))"
        case .deny: did = AppModel.denied(prompts, asks, deny: "Denied", decline: "declined", Decline: "Declined")
        }
        return gone == 0 ? did : "\(did); \(gone) already answered"
    }
}
