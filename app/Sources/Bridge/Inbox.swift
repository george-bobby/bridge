import AppKit
import SwiftUI
import UserNotifications

// MARK: - Inbox

/// What waits on you, in three tabs in the header: Asks (questions and
/// approvals your sessions wait on), Decisions (asks you dismissed, to tick
/// off later) and Activity.
struct InboxView: View {
    @Environment(AppModel.self) var model
    @StateObject private var activity = Box(JSON.null)
    @StateObject private var since = Box("24h")

    var body: some View {
        VStack(spacing: 0) {
            header
            Text(hint).font(T.ui(12)).foregroundStyle(T.text3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20).padding(.vertical, 12)
            Hairline()
            ScrollView {
                LazyVStack(spacing: 0) { content }.padding(.bottom, 14)
            }
        }
        .onAppear { load(); read() }
        .onChange(of: model.inboxTab) { if model.inboxTab == "activity" { load() }; read() }
        .onChange(of: model.inbox) { read() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in read() }
    }

    /// Asks on screen are read: the sidebar's badge goes quiet.
    func read() { if model.inboxTab == "asks" && NSApp.isActive { model.markInboxRead() } }

    var header: some View {
        @Bindable var m = model
        return PageHeader(title: "Inbox", icon: "tray") {
            if model.inboxTab == "activity" {
                SlidingTabs(tabs: ["3h", "8h", "24h", "3d"].map { .init(id: $0, label: $0) }, selection: $since.v)
                    .onChange(of: since.v) { load() }
                    .transition(.opacity.combined(with: .move(edge: .trailing)))
            }
            SlidingTabs(tabs: [
                .init(id: "asks", label: "Asks", count: model.asks.count + model.permissions.count, hot: true),
                .init(id: "decisions", label: "Decisions", count: model.decisions.count),
                .init(id: "activity", label: "Activity"),
            ], selection: $m.inboxTab)
            MoreMenu(help: "Mark all as read, or act on every ask at once") { InboxMenu() }
        }
        .animation(M.snappy, value: model.inboxTab)
    }

    /// What the open tab is for, in one line.
    var hint: String {
        switch model.inboxTab {
        case "asks": return "Questions and approvals your sessions are waiting on. Answer here, or click a card to open its chat."
        case "decisions": return "Asks you dismissed, to come back to. Tick one off once it's decided; click it to open its chat."
        default: return "What happened across your sessions, newest first. Click a row to open its chat."
        }
    }

    @ViewBuilder var content: some View {
        switch model.inboxTab {
        case "asks":
            if model.asks.isEmpty && model.permissions.isEmpty { EmptyState(icon: "checkmark.circle", title: "You're all caught up", detail: "When a session needs an answer or your OK, it lands here.") }
            ForEach(model.permissions, id: \.self) { PermissionRow(p: $0).transition(.opacity.combined(with: .move(edge: .trailing))) }
            ForEach(model.asks, id: \.self) { InboxAskRow(d: $0).transition(.opacity.combined(with: .move(edge: .trailing))) }
        case "decisions":
            if model.decisions.isEmpty { EmptyState(icon: "checklist", title: "No decisions left", detail: "Dismiss an ask to decide it later: it waits here until you tick it off.") }
            ForEach(model.decisions, id: \.self) { DecisionRow(t: $0).transition(.opacity.combined(with: .move(edge: .trailing))) }
        default:
            let ev = Array(activity.v["events"].array.reversed())
            if ev.isEmpty { EmptyState(icon: "clock", title: "Quiet", detail: "Nothing happened in the last \(since.v).") }
            ForEach(Array(ev.enumerated()), id: \.offset) { _, e in ActivityRow(e: e) }
        }
    }

    func load() {
        Task {
            if let a = try? await API.get("/api/catchup?since=\(since.v)") { activity.v = a }
        }
    }
}

/// How each kind of ask reads: its name, what acting on it does, its button.
private struct AskStyle {
    let label: String, icon: String, tint: Color, hint: String, verb: String, placeholder: String

    init(_ kind: String, options: Bool) {
        switch kind {
        case "action":
            (label, icon, tint, verb) = ("Approval", "hand.raised.fill", T.orange, "Approve")
            hint = "Approve sends the session to make this write; you see the exact payload once more before it goes out."
            placeholder = "Anything to add (optional)"
        case "resume":
            (label, icon, tint, verb) = ("Stopped", "arrow.clockwise.circle.fill", T.yellow, "Resume")
            hint = "The session stopped before it finished. Resume picks it up where it left off."
            placeholder = "Note for the session (optional)"
        default:
            (label, icon, tint, verb) = ("Question", "questionmark.circle.fill", T.accent, options ? "Send" : "Answer")
            hint = options ? "Pick an option, or write your own. It goes back to the session as its next message." : "Your answer goes back to the session as its next message."
            placeholder = options ? "Or write your own answer" : "Your answer"
        }
    }
}

/// One ask: the question, why it matters, its options as buttons. Click the
/// top of the card to open the chat it came from.
struct InboxAskRow: View {
    @Environment(AppModel.self) var model
    let d: JSON
    @StateObject private var answer = Box("")

    var kind: String { d["kind"].string }
    var options: [JSON] { kind == "question" ? d["options"].array : [] }
    private var style: AskStyle { AskStyle(kind, options: !options.isEmpty) }
    var typed: String { answer.v.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            summary
            if !options.isEmpty { choices }
            controls
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(T.raised.opacity(0.45)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(T.line, lineWidth: 1))
        .padding(.horizontal, 20).padding(.top, 14)
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Chip(text: style.label, icon: style.icon, tint: style.tint)
                Text(d["title"].nonEmpty ?? d["taskId"].string).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
                Spacer()
                Text(Fmt.ago(d["createdAt"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
            }
            Text(inline(d["question"].nonEmpty ?? d["text"].string)).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = d["detail"].nonEmpty {
                Text(inline(detail)).font(T.ui(12.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            }
            Text(style.hint).font(T.ui(11.5)).foregroundStyle(T.text3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { model.open(d["taskId"].string) }
        .help("Open the session")
    }

    var choices: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(options, id: \.self) { o in
                Button { pick(o) } label: {
                    HStack(spacing: 8) {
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
        HStack(spacing: 8) {
            LField(placeholder: style.placeholder, text: $answer.v) { send() }
            if kind == "question" {
                Button(style.verb) { send() }.buttonStyle(LButton(options.isEmpty ? .primary : .secondary)).disabled(typed.isEmpty)
            } else {
                if kind == "action" { Button("Decline") { submit("dismiss") }.buttonStyle(LButton()).help("Don't make this write") }
                Button(style.verb) { submit("answer", typed) }.buttonStyle(LButton(.primary))
            }
            Button { model.open(d["taskId"].string) } label: { Label("Open session", systemImage: "arrow.up.right") }.buttonStyle(LButton())
            MoreMenu(help: "Later, or dismiss it to Decisions") {
                Button("Remind Me Tomorrow") { submit("defer", tomorrow()) }
                Button("Dismiss to Decisions") { submit("dismiss") }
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

/// A live allow/deny prompt a session is blocked on. Allow runs the call
/// once; Always allow (offered when the agent proposed its own rules) also
/// trusts them for calls like it. Click the card's top to open the chat.
struct PermissionRow: View {
    @Environment(AppModel.self) var model
    let p: JSON
    @StateObject private var busy = Box(false)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            summary
            controls
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(T.raised.opacity(0.45)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(T.orange.opacity(0.4), lineWidth: 1))
        .padding(.horizontal, 20).padding(.top, 14)
        .disabled(busy.v)
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Chip(text: "Permission", icon: "lock.open.fill", tint: T.orange)
                Text(p["title"].nonEmpty ?? p["runId"].string).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
                Spacer()
                Text(Fmt.ago(p["askedAt"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
            }
            Text("Allow \(p["display"].nonEmpty ?? p["tool"].string)?").font(T.ui(14, .semibold)).foregroundStyle(T.text)
            RichText(plain: p["command"].nonEmpty ?? p["summary"].string, font: .monospacedSystemFont(ofSize: 11.5, weight: .regular), color: NT.text)
                .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 6).fill(T.panel))
            if let d = p["description"].nonEmpty { Text(inline(d)).font(T.ui(12.5)).foregroundStyle(T.text2) }
            if let r = p["reason"].nonEmpty { Text(inline(r)).font(T.ui(12)).foregroundStyle(T.orange) }
            Text(p["always"].bool ? "Allow runs it once; Always allow also trusts the rules the agent proposed for calls like it." : "This call is gated by the harness policy; Allow runs it once.")
                .font(T.ui(11.5)).foregroundStyle(T.text3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { model.open(p["runId"].string) }
        .help("Open the session")
    }

    var controls: some View {
        HStack(spacing: 8) {
            Button("Deny") { reply("deny") }.buttonStyle(LButton(.danger))
            Button("Allow") { reply("allow") }.buttonStyle(LButton(.primary))
            if p["always"].bool { Button("Always allow") { reply("allow", always: true) }.buttonStyle(LButton()).help("Trust the rules the agent proposed for calls like this one") }
            Spacer()
            Button { model.open(p["runId"].string) } label: { Label("Open session", systemImage: "arrow.up.right") }.buttonStyle(LButton())
        }
    }

    func reply(_ behavior: String, always: Bool = false) {
        busy.v = true
        Task { await model.answer(run: p["runId"].string, askId: p["askId"].string, behavior: behavior, always: always); busy.v = false }
    }
}

/// An ask you dismissed, to decide later. The circle ticks it off once it's
/// decided; the row opens its chat.
struct DecisionRow: View {
    @Environment(AppModel.self) var model
    let t: JSON
    var body: some View {
        HoverRow(height: 50) {
            HStack(spacing: 12) {
                Button { Task { await model.tickOff(t["key"].string) } } label: {
                    Image(systemName: "circle").font(.system(size: 14)).foregroundStyle(T.text3)
                }
                .buttonStyle(.plain).help("Tick it off: it's decided")
                VStack(alignment: .leading, spacing: 2) {
                    Text(inline(t["text"].string)).font(T.ui(13)).foregroundStyle(T.text).lineLimit(2)
                    if let title = t["title"].nonEmpty { Text("From \(title)").font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1) }
                }
                Spacer()
            }
            .padding(.vertical, 8)
        }
        .onTapGesture { if let id = t["taskId"].nonEmpty { model.open(id) } }
        .help(t["taskId"].nonEmpty == nil ? "" : "Open the session")
        .contextMenu {
            if let id = t["taskId"].nonEmpty { Button { model.open(id) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") } }
            Divider()
            Button { Task { await model.tickOff(t["key"].string) } } label: { Label("Mark Decided", systemImage: "checkmark.circle") }
        }
    }
}

struct ActivityRow: View {
    @Environment(AppModel.self) var model
    let e: JSON

    var line: AttributedString {
        let text = e["text"].string
        guard let id = e["taskId"].nonEmpty, model.sessions.contains(where: { $0.id == id }) else { return run(text, T.text2) }
        let name = model.sessionTitle(id)
        let rest = text.hasPrefix("\(name) · ") ? String(text.dropFirst(name.count + 3)) : text
        return run(name, T.text, .medium) + run(" · ", T.text3) + run(rest, T.text2)
    }

    func run(_ s: String, _ color: Color, _ weight: Font.Weight = .regular) -> AttributedString {
        var a = AttributedString(s)
        a.font = T.ui(12.5, weight)
        a.foregroundColor = color
        return a
    }

    var body: some View {
        HoverRow(height: 34) {
            HStack(spacing: 10) {
                Text(Fmt.clock(e["at"].double)).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 90, alignment: .leading)
                Chip(text: e["name"].string).frame(minWidth: 96, alignment: .leading)
                Text(line).lineLimit(1).help(e["text"].string)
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

    /// Asks and prompts that came in since you last looked at Asks or marked them read: the sidebar's badge.
    var inboxUnread: [JSON] { (permissions + asks).filter { arrived($0) > inboxSeen } }
    /// What Approve All allows: Claude Code's own prompts, for calls the guard lets through (the server's `routine`).
    var routinePrompts: [JSON] { permissions.filter { $0["routine"].bool } }
    /// What Approve All leaves for you, one by one: the guard's exact-payload prompts, deletions, every action request.
    var heldApprovals: [JSON] { permissions.filter { !$0["routine"].bool } + asks.filter { $0["kind"].string == "action" } }
    /// What Deny All declines: every prompt and action request.
    var deniable: [JSON] { permissions + asks.filter { $0["kind"].string == "action" } }
    /// What Answer All with Recommended answers: questions with one recommended option (the server's `pick`).
    var recommendable: [JSON] { asks.filter { $0["pick"].nonEmpty != nil } }

    /// Moves the read line past every ask in the Inbox and takes back their
    /// delivered notifications. Nothing is answered: they stay in Asks.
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
        let a = NSAlert()
        a.messageText = bulkTitle(action, items)
        a.informativeText = bulkDetail(action, items)
        a.addButton(withTitle: action == .approve ? "Approve all" : action == .deny ? "Deny all" : "Answer all")
        a.addButton(withTitle: "Cancel")
        a.buttons.first?.hasDestructiveAction = action == .deny
        guard a.runModal() == .alertFirstButtonReturn else { return }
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
            return "\(n == 1 ? "Its session hears no and carries on without it." : "Their sessions hear no and carry on without them.")\(declines ? " A declined action request moves to Decisions." : "")\n\n\(list)"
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
