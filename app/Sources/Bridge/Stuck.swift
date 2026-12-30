import SwiftUI

// MARK: - Inbox › Stuck

/// How each kind of stuck turn reads (server/stuck.js): its chip.
private struct StuckStyle {
    let label: String, icon: String

    init(_ kind: String) {
        switch kind {
        case "long": (label, icon) = ("Running long", "hourglass")
        case "hung": (label, icon) = ("No CPU", "cpu")
        default: (label, icon) = ("No output", "pause.circle.fill")
        }
    }
}

/// A turn still running that stopped moving (the server's `inbox.stuck`):
/// what it last did, then Resume (stop it and carry on in the same session,
/// with an optional note), Stop and Open session; × dismisses it (the turn
/// runs on). A hung one (its command's processes idle) has Stop command
/// first: only that command ends, and the turn carries on. One its
/// orchestrator was told of (relay on) reads With relay, as
/// a report's ask relay settles does, and is still yours to act on. Click the
/// card's top to open the chat.
struct StuckRow: View {
    @Environment(AppModel.self) var model
    let s: JSON
    @StateObject private var note = Box("")
    @StateObject private var busy = Box(false)

    var id: String { s["runId"].string }
    /// The reply that's stuck: Resume, Stop and × act on it alone, never on a turn that started since.
    var turn: String { s["turn"].string }
    var relay: Bool { s["relay"].bool }
    private var style: StuckStyle { StuckStyle(s["kind"].string) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            summary
            controls
        }
        .inboxCard()
        .disabled(busy.v)
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8.z) {
            HStack(spacing: 8.z) {
                Chip(text: style.label, icon: style.icon, tint: relay ? nil : T.yellow)
                if relay { Chip(text: "With relay", icon: "arrow.triangle.swap", tint: T.accent) }
                Text(s["title"].nonEmpty ?? id).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
                Spacer()
                Text(Fmt.ago(s["at"].double)).font(T.ui(11.5)).foregroundStyle(T.text3).help("When Bridge found it stuck")
                IconButton(icon: "xmark", help: "Dismiss: it keeps running, and isn't listed again", size: B.small) { run { await model.dismissStuck(id, turn: turn) } }
            }
            Text(s["text"].string).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                .fixedSize(horizontal: false, vertical: true)
            if relay {
                Text("Its orchestrator was told and can resume it. You can still act on it here.").font(T.ui(12.5)).foregroundStyle(T.text2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { model.open(id) }
        .help("Open the session")
    }

    var hung: Bool { s["kind"].string == "hung" }

    var controls: some View {
        HStack(spacing: 8.z) {
            LField(placeholder: "Note for the session (optional)", text: $note.v) { resume() }
            if hung {
                Button("Stop command") { run { await model.stopCommand(id, turn: turn) } }.buttonStyle(LButton(relay ? .secondary : .primary)).help("End only the command; the turn carries on")
            }
            Button("Resume") { resume() }.buttonStyle(LButton(relay || hung ? .secondary : .primary)).help("Stop this turn and carry on in the same session")
            Button("Stop") { run { await model.stop(id, turn: turn) } }.buttonStyle(LButton()).help("Stop the turn")
            Button { model.open(id) } label: { Label("Open session", systemImage: "arrow.up.right") }.buttonStyle(LButton())
        }
    }

    func resume() {
        let n = note.v.trimmingCharacters(in: .whitespacesAndNewlines)
        run { await model.resume(id, note: n, turn: turn) }
    }

    func run(_ work: @escaping () async -> Void) {
        busy.v = true
        Task { await work(); busy.v = false }
    }
}
