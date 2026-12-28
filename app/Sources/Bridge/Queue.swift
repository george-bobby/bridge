import SwiftUI

/// How a message goes out while a turn runs (server jobs.steer / queue / interrupt):
/// ↩ steers it into the running turn, ⌘↩ queues it for after, ⌥↩ stops the
/// turn and sends it now. With nothing running, all three just send.
enum SendMode: String {
    case steer, queue, interrupt
}

extension AppModel {
    /// Claude reads a message mid-turn, Codex through turn/steer, Devin through a
    /// further prompt; Cursor's turn is one closed-off process, so a steer to it waits in the queue.
    func canSteer(_ runId: String) -> Bool {
        let agent = turns[runId]?["agent"].nonEmpty ?? agentFor(runId).rawValue
        return agent != "cursor"
    }

    func editQueued(_ runId: String, _ id: String, text: String) async {
        await act { try await API.post("/api/runs/\(API.q(runId))/queue/\(API.q(id))", ["text": text]) }
    }

    func removeQueued(_ runId: String, _ id: String) async {
        await act { try await API.delete("/api/runs/\(API.q(runId))/queue/\(API.q(id))") }
    }

    /// Steer it into the running turn now: read at its next step, nothing stopped.
    /// Names the turn on screen, so one that has ended since doesn't take it.
    func steerQueued(_ runId: String, _ id: String) async {
        guard let turn = turns[runId]?["id"].nonEmpty else { return }
        await act { try await API.post("/api/runs/\(API.q(runId))/queue/\(API.q(id))/steer", ["turn": turn]) }
    }

    /// Cursor's "send now": stop the running turn and send this one next.
    func sendQueuedNow(_ runId: String, _ id: String) async {
        await act { try await API.post("/api/runs/\(API.q(runId))/queue/\(API.q(id))/send") }
    }
}

/// What the send button's tooltip says: the keys, for this chat as it is now.
enum SendKeys {
    static func help(live: Bool, steers: Bool) -> String {
        guard live else { return "↩ Send · ⇧↩ New line · ⌘↩ Queue" }
        return [steers ? "↩ Steer" : "↩ Queue (this agent can't steer)", "⇧↩ New line", "⌘↩ Queue for after this turn", "⌥↩ Interrupt and send"].joined(separator: " · ")
    }

    /// The send button's menu: the ways to send with their keys (the editor's
    /// onReturn). Idle, only Send works; the rest show dimmed under it.
    static func choices(live: Bool, steers: Bool) -> [SendChoice] {
        var during: [SendChoice] = []
        if steers { during.append(SendChoice(title: "Steer", mode: .steer, keys: ["↩"], icon: "arrow.turn.down.right", tint: T.accent, detail: "The agent reads it mid-turn, at its next step")) }
        during.append(SendChoice(title: "Queue", mode: .queue, keys: steers ? ["⌘↩"] : ["↩", "⌘↩"], icon: "clock", tint: T.yellow, detail: "Goes after this one, with anything else queued"))
        during.append(SendChoice(title: "Interrupt and Send", mode: .interrupt, keys: ["⌥↩"], icon: "bolt.fill", tint: T.orange, detail: "Stops this turn and sends it now"))
        guard !live else { return during }
        return [SendChoice(title: "Send", mode: .steer, keys: ["↩"], icon: "arrow.up", tint: T.accent, detail: "Starts a turn with this message")] + during.map { $0.dimmed() }
    }
}

struct SendChoice: Identifiable {
    let title: String
    let mode: SendMode
    let keys: [String]
    let icon: String
    let tint: Color
    let detail: String
    var enabled = true
    var id: String { title }
    func dimmed() -> SendChoice { var c = self; c.enabled = false; return c }
}

/// The composer's send button: a rounded square that sends as ↩ does, and a
/// chevron beside it opening the ways to send (`SendPanel`).
struct SendButton: View {
    @Environment(AppModel.self) var model
    let runId: String
    let live: Bool
    let empty: Bool
    let busy: Bool
    let send: (SendMode) -> Void
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    static var size: CGFloat { B.regular.z }
    static var shape: RoundedRectangle { RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous) }

    var body: some View {
        let steers = model.canSteer(runId)
        HStack(spacing: 0) {
            main(steers)
            Rectangle().fill(.white.opacity(0.3)).frame(width: 1, height: 14.z)
            chevron
        }
        .background(Self.shape.fill(empty ? T.text3.opacity(0.6) : T.accent))
        .clipShape(Self.shape)
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen == "send" { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }

    func main(_ steers: Bool) -> some View {
        Button {
            // ⌘↩ with the editor unfocused lands here: it queues, a click steers.
            send(NSApp.currentEvent?.type == .keyDown ? .queue : .steer)
        } label: {
            SendSegment(width: Self.size) { Image(systemName: "arrow.up").font(T.ui(12, .bold)) }
        }
        .buttonStyle(Pressable())
        // ⌘↩ with no editor focused: the focused pane's composer's (side by
        // side and beside the panel); the New task page and ⌘K keep theirs.
        .keyboardShortcut(runId == model.composerTarget ? KeyboardShortcut(.return, modifiers: .command) : nil)
        .disabled(busy || model.composeOpen || model.importOpen || model.paletteOpen)
        .tooltip(SendKeys.help(live: live, steers: steers))
    }

    var chevron: some View {
        Button { open.v.toggle() } label: {
            SendSegment(width: 18) {
                Image(systemName: "chevron.down").font(T.ui(8.5, .bold)).rotationEffect(.degrees(open.v ? 180 : 0))
            }
        }
        .buttonStyle(Pressable())
        .disabled(busy)
        .tooltip(live ? "Steer, queue, or interrupt and send" : "Ways to send")
        .popover(isPresented: $open.v, arrowEdge: .top) {
            SendPanel(runId: runId, canSend: !empty,
                      pick: { m in open.v = false; send(m) }, close: { open.v = false })
        }
        .animation(M.snappy, value: open.v)
    }
}

/// One side of the send button: its glyph on the accent, lighter on hover.
private struct SendSegment<Glyph: View>: View {
    let width: CGFloat
    @ViewBuilder let glyph: () -> Glyph
    @StateObject private var hover = Box(false)

    var body: some View {
        glyph()
            .foregroundStyle(.white)
            .frame(width: width, height: SendButton.size)
            .background(Color.white.opacity(hover.v ? 0.12 : 0))
            .contentShape(Rectangle())
            .hoverBox(hover)
    }
}

/// What the send button's chevron opens: each way to send, what it does and
/// its key. ↩ here picks the highlighted one (the composer's ↩ at first), ⌘↩
/// and ⌥↩ queue and interrupt, as they do in the composer.
struct SendPanel: View {
    @Environment(AppModel.self) var model
    let runId: String
    // The popover can outlive the turn that opened it. Observe this chat here.
    var choices: [SendChoice] { SendKeys.choices(live: model.inTurn(runId), steers: model.canSteer(runId)) }
    let canSend: Bool
    let pick: (SendMode) -> Void
    let close: () -> Void
    @StateObject private var hi = Box("")
    @FocusState private var focused: Bool

    var pickable: [SendChoice] { canSend ? choices.filter(\.enabled) : [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 2.z) {
            ForEach(Array(choices.enumerated()), id: \.element.id) { i, c in
                if i > 0 && !c.enabled && choices[i - 1].enabled { SectionLabel(text: "While a turn runs") }
                if canSend && c.enabled {
                    Button { pick(c.mode) } label: { SendRow(choice: c, dim: false, highlighted: hi.v == c.id) }
                        .buttonStyle(.plain)
                        .onHover { if $0 { hi.v = c.id } }
                } else {
                    SendRow(choice: c, dim: true, highlighted: false)
                }
            }
        }
        .padding(6.z)
        .frame(width: 350.z)
        .background(T.raised)
        .focusable()
        .focusEffectDisabled()
        .focused($focused)
        .onKeyPress(.upArrow) { step(-1); return .handled }
        .onKeyPress(.downArrow) { step(1); return .handled }
        .onKeyPress(.return, phases: .down) { press in
            guard let c = pickable.first(where: { $0.id == hi.v }) else { return .handled }
            pick(press.modifiers.contains(.command) ? .queue : press.modifiers.contains(.option) ? .interrupt : c.mode)
            return .handled
        }
        .onKeyPress(.escape) { close(); return .handled }
        .onChange(of: pickable.map(\.id), initial: true) { hi.v = pickable.first?.id ?? "" }
        .onAppear { DispatchQueue.main.async { focused = true } }
    }

    func step(_ by: Int) {
        guard !pickable.isEmpty else { return }
        let i = pickable.firstIndex { $0.id == hi.v } ?? 0
        hi.v = pickable[(i + by + pickable.count) % pickable.count].id
    }
}

struct SendRow: View {
    let choice: SendChoice
    let dim: Bool
    let highlighted: Bool

    var body: some View {
        let c = choice
        // The icon centered on the two lines; the keys on the title's baseline.
        HStack(spacing: 10.z) {
            Image(systemName: c.icon).font(T.ui(11.5, .semibold)).foregroundStyle(dim ? T.text3 : c.tint)
                .frame(width: 26.z, height: 26.z)
                .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill((dim ? T.text3 : c.tint).opacity(0.12)))
            HStack(alignment: .firstTextBaseline, spacing: 10.z) {
                VStack(alignment: .leading, spacing: 2.z) {
                    Text(c.title).font(T.ui(13, .medium)).foregroundStyle(dim ? T.text3 : T.text)
                    Text(c.detail).font(T.ui(11.5)).foregroundStyle(dim ? T.text3 : T.text2).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                HStack(spacing: 4.z) { ForEach(c.keys, id: \.self) { KeyCap(key: $0) } }.opacity(dim ? 0.6 : 1)
            }
        }
        // 10pt in, so the icons line up with the "While a turn runs" label.
        .padding(.horizontal, 10.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
    }
}

/// Messages queued behind the running turn, over the composer: they go
/// together as one turn once this one ends, never steered in by themselves.
/// Edit in place, remove, steer one into the turn, or interrupt and send.
struct QueueStrip: View {
    @Environment(AppModel.self) var model
    let runId: String

    var body: some View {
        let items = model.queues[runId] ?? []
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6.z) {
                    Image(systemName: "clock").font(T.ui(10.5, .medium))
                    Text(verbatim: items.count == 1 ? "1 queued" : "\(items.count) queued").font(T.ui(11.5, .medium))
                    Text(verbatim: items.count == 1 ? "· goes after the current turn" : "· go together after the current turn").font(T.ui(11.5))
                    Spacer(minLength: 0)
                }
                .foregroundStyle(T.text3)
                .padding(.horizontal, 12.z).padding(.top, 8.z).padding(.bottom, 4.z)
                ForEach(Array(items.enumerated()), id: \.element["id"].string) { i, q in
                    if i > 0 { Rectangle().fill(T.line).frame(height: 1).padding(.leading, 12.z) }
                    QueueRow(runId: runId, item: q)
                }
            }
            .padding(.bottom, 4.z)
            .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(T.raised.opacity(0.85)))
            .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(T.line, lineWidth: 1))
            .padding(.horizontal, 44.z)
            .frame(maxWidth: 920.z)
            .frame(maxWidth: .infinity)
            .transition(.opacity)
        }
    }
}

struct QueueRow: View {
    @Environment(AppModel.self) var model
    let runId: String
    let item: JSON
    @StateObject private var hover = Box(false)
    @StateObject private var editing = Box<String?>(nil)
    @FocusState private var focused: Bool

    var id: String { item["id"].string }

    var body: some View {
        HStack(alignment: .top, spacing: 8.z) {
            Image(systemName: "arrow.turn.down.right").font(T.ui(10.5)).foregroundStyle(T.text3).padding(.top, 3.z)
            if let draft = editing.v {
                TextField("", text: Binding(get: { draft }, set: { editing.v = $0 }), axis: .vertical)
                    .textFieldStyle(.plain).font(T.ui(12.5)).lineLimit(1...6)
                    .focused($focused)
                    .onSubmit(save)
                    .onExitCommand { editing.v = nil }
                    .onAppear { focused = true }
                Button("Save", action: save).buttonStyle(LButton(.primary, small: true))
                IconButton(icon: "xmark", help: "Cancel (Esc)", size: B.small) { editing.v = nil }
            } else {
                (item["from"].string == "orchestrator" ? Text("Orchestrator: ").foregroundStyle(T.text3) + Text(item["text"].string) : Text(item["text"].string))
                    .font(T.ui(12.5)).foregroundStyle(T.text).lineLimit(2).truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) { editing.v = item["text"].string }
                HStack(spacing: 2.z) {
                    IconButton(icon: "pencil", help: "Edit", size: B.small) { editing.v = item["text"].string }
                    IconButton(icon: "trash", help: "Remove from the queue", size: B.small) { Task { await model.removeQueued(runId, id) } }
                    if model.inTurn(runId) && model.canSteer(runId) {
                        IconButton(icon: "arrow.turn.down.left", help: "Steer into this turn", size: B.small) { Task { await model.steerQueued(runId, id) } }
                    }
                    IconButton(icon: "arrow.up", help: "Interrupt and send (⌥↩)", size: B.small) { Task { await model.sendQueuedNow(runId, id) } }
                }
                .opacity(hover.v ? 1 : 0.55)
            }
        }
        .padding(.horizontal, 12.z).padding(.vertical, 5.z)
        .hoverBox(hover)
    }

    func save() {
        guard let t = editing.v?.trimmingCharacters(in: .whitespacesAndNewlines) else { return }
        editing.v = nil
        Task { if t.isEmpty { await model.removeQueued(runId, id) } else { await model.editQueued(runId, id, text: t) } }
    }
}

/// A message steered into a running turn, where it was sent: waiting for the
/// session's next step, read, or never read because the turn ended first.
struct SteerStep: View {
    let step: JSON

    var body: some View {
        let state = step["state"].string
        HStack(alignment: .top, spacing: 8.z) {
            Image(systemName: "arrow.turn.down.right").font(T.ui(11, .medium)).foregroundStyle(T.accent).padding(.top, 2.z)
            VStack(alignment: .leading, spacing: 4.z) {
                HStack(spacing: 6.z) {
                    Text("You, mid-turn").font(T.ui(11.5, .medium)).foregroundStyle(T.text2)
                    switch state {
                    case "sent": Text("waiting for its next step").font(T.ui(11.5)).foregroundStyle(T.text3)
                    case "unread": Text("not read: the turn ended first").font(T.ui(11.5)).foregroundStyle(T.orange)
                    default: EmptyView()
                    }
                }
                MarkdownText(text: step["text"].string, size: 12.5)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.raised.opacity(0.6)))
        .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.line, lineWidth: 1))
    }
}
