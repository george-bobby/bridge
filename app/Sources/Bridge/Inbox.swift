import AppKit
import SwiftUI

// MARK: - Inbox

/// What waits on you, in four tabs in the header: Asks (questions and
/// approvals your sessions wait on), Decisions (asks you dismissed, to tick
/// off later), Activity, and Memory (proposals agents filed, to approve).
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
        .onAppear(perform: load)
        .onChange(of: model.inboxTab) { if model.inboxTab == "activity" { load() } }
    }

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
                .init(id: "memory", label: "Memory", count: model.memoryProposals.count),
            ], selection: $m.inboxTab)
        }
        .animation(M.snappy, value: model.inboxTab)
    }

    /// What the open tab is for, in one line.
    var hint: String {
        switch model.inboxTab {
        case "asks": return "Questions and approvals your sessions are waiting on. Answer here, or click a card to open its chat."
        case "decisions": return "Asks you dismissed, to come back to. Tick one off once it's decided; click it to open its chat."
        case "memory": return "Memories agents proposed. Every agent reads one once you approve it; edit it first on the Memory page."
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
        case "memory":
            if model.memoryProposals.isEmpty { EmptyState(icon: "book.closed", title: "No memories to review", detail: "When an agent proposes something to remember, it lands here.") }
            ForEach(model.memoryProposals, id: \.self) { MemoryProposalRow(p: $0).transition(.opacity.combined(with: .move(edge: .trailing))) }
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
        case "digest":
            (label, icon, tint, verb) = ("Handled for you", "checklist", T.green, "Got it")
            hint = "What the orchestrator decided on its own while relay was on. Open the session for more."
            placeholder = ""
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
            if kind != "digest" { LField(placeholder: style.placeholder, text: $answer.v) { send() } } else { Spacer() }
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

/// A memory an agent proposed: what it says, its project, and anything that
/// makes it not worth approving as is. Approve keeps it as written; Edit opens
/// it on the Memory page.
struct MemoryProposalRow: View {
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
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(T.line, lineWidth: 1))
        .padding(.horizontal, 20).padding(.top, 14)
        .disabled(busy.v)
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8) {
            chips
            Text(inline(p["desc"].nonEmpty ?? p["title"].string)).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                .fixedSize(horizontal: false, vertical: true)
            if let body = p["body"].nonEmpty {
                Text(body).font(T.mono(11.5)).foregroundStyle(T.text2).lineLimit(6)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 6).fill(T.panel))
            }
            if let issue = p["problem"].nonEmpty { Label(issue, systemImage: "exclamationmark.triangle.fill").font(T.ui(12)).foregroundStyle(T.orange) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { edit() }
        .help("Open it on the Memory page")
    }

    var chips: some View {
        HStack(spacing: 8) {
            Chip(text: p["updates"].bool ? "Update" : "New memory", icon: "book.closed.fill", tint: T.accent)
            if let type = p["type"].nonEmpty { Chip(text: type) }
            Text(verbatim: "\(p["projectName"].nonEmpty ?? p["project"].string) · \(p["name"].string)").font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
            Spacer()
            Text(Fmt.ago(p["mtime"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
        }
    }

    var controls: some View {
        HStack(spacing: 8) {
            Button("Discard") { decide(false) }.buttonStyle(LButton(.danger))
            Button("Approve") { decide(true) }.buttonStyle(LButton(p["problem"].nonEmpty == nil ? .primary : .secondary))
            Spacer()
            Button { edit() } label: { Label("Edit", systemImage: "pencil") }.buttonStyle(LButton()).help("Edit it on the Memory page, then approve")
        }
    }

    func edit() { model.openMemory(p["project"].string, proposal: p["name"].string) }

    func decide(_ approve: Bool) {
        busy.v = true
        Task { await model.decideMemory(p, approve: approve); busy.v = false }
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
                if let u = t["url"].nonEmpty { IconButton(icon: "arrow.up.right.square", help: u, size: B.small) { openURL(u) } }
            }
            .padding(.vertical, 8)
        }
        .onTapGesture { if let id = t["taskId"].nonEmpty { model.open(id) } }
        .help(t["taskId"].nonEmpty == nil ? "" : "Open the session")
        .contextMenu {
            if let id = t["taskId"].nonEmpty { Button { model.open(id) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") } }
            if let u = t["url"].nonEmpty { Button { openURL(u) } label: { Label("Open Link", systemImage: "arrow.up.right.square") } }
            Divider()
            Button { Task { await model.tickOff(t["key"].string) } } label: { Label("Mark Decided", systemImage: "checkmark.circle") }
        }
    }
}

struct ActivityRow: View {
    @Environment(AppModel.self) var model
    let e: JSON
    var body: some View {
        HoverRow(height: 34) {
            HStack(spacing: 10) {
                Text(Fmt.clock(e["at"].double)).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 90, alignment: .leading)
                Chip(text: e["name"].string)
                Text(e["text"].string).font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(1)
                Spacer()
            }
        }
        .onTapGesture { if let id = e["taskId"].nonEmpty { model.open(id) } }
        .help(e["taskId"].nonEmpty == nil ? "" : "Open the session")
    }
}
