import SwiftUI
import UniformTypeIdentifiers

/// How a message goes out while a turn runs (server jobs.steer / queue / interrupt):
/// steered into the running turn, queued for after it, or stopping the turn
/// and sent now. With nothing running, all three just send.
enum SendMode: String, CaseIterable {
    case steer, queue, interrupt
}

/// The key a message goes out with; SendKeys says which mode each sends.
enum SendKey: CaseIterable {
    case plain, command, option
    var label: String {
        switch self {
        case .plain: "↩"
        case .command: "⌘↩"
        case .option: "⌥↩"
        }
    }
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

    /// Put the queue in this order (ids, first goes first): on screen at once, then the server's.
    func reorderQueued(_ runId: String, _ order: [String]) async {
        let items = queues[runId] ?? []
        guard items.map({ $0["id"].string }) != order else { return }
        queues[runId] = order.compactMap { id in items.first { $0["id"].string == id } }
        await act { try await API.post("/api/runs/\(API.q(runId))/queue", ["order": order]) }
    }

    /// Cursor's "send now": stop the running turn and send this one next.
    func sendQueuedNow(_ runId: String, _ id: String) async {
        await act { try await API.post("/api/runs/\(API.q(runId))/queue/\(API.q(id))/send") }
    }
}

/// Which key sends how, and what the composer says about it. ↩ sends the way
/// you last sent mid-turn (`AppModel.sendMode`); ⌘↩ queues and ⌥↩ interrupts,
/// and the one ↩ already does gives its key to steer, so every mode keeps a key.
enum SendKeys {
    static func mode(_ key: SendKey, last: SendMode) -> SendMode {
        switch key {
        case .plain: last
        case .command: last == .queue ? .steer : .queue
        case .option: last == .interrupt ? .steer : .interrupt
        }
    }

    /// Where the agent can't take a steer (Cursor), a steer waits in the queue.
    static func effective(_ m: SendMode, steers: Bool) -> SendMode { steers || m != .steer ? m : .queue }

    /// The ways this chat sends mid-turn, ↩'s first.
    static func order(steers: Bool, last: SendMode) -> [SendMode] {
        let first = effective(last, steers: steers)
        return [first] + SendMode.allCases.filter { $0 != first && (steers || $0 != .steer) }
    }

    static func keys(_ m: SendMode, steers: Bool, last: SendMode) -> [String] {
        SendKey.allCases.filter { effective(mode($0, last: last), steers: steers) == m }.map(\.label)
    }

    static func key(_ m: SendMode, steers: Bool, last: SendMode) -> String { keys(m, steers: steers, last: last).first ?? "" }

    /// A send mid-turn becomes ↩'s; a steer that only queues (Cursor) leaves a remembered steer be.
    @MainActor static func remember(_ m: SendMode, steers: Bool, in model: AppModel) {
        let e = effective(m, steers: steers)
        guard steers || e == .interrupt || model.sendMode != .steer else { return }
        model.sendMode = e
    }

    static func help(live: Bool, steers: Bool, last: SendMode) -> String {
        guard live else { return "↩ Send · ⇧↩ New line" }
        let ways = order(steers: steers, last: last).map { m in
            let what = switch m {
            case .steer: "Steer"
            case .queue: steers ? "Queue for after this turn" : "Queue (this agent can't steer)"
            case .interrupt: "Interrupt and send"
            }
            return "\(keys(m, steers: steers, last: last).joined(separator: " ")) \(what)"
        }
        return ([ways[0], "⇧↩ New line"] + ways.dropFirst()).joined(separator: " · ")
    }

    /// The toolbar's hint: ↩'s way and the next.
    static func hint(steers: Bool, last: SendMode) -> String {
        order(steers: steers, last: last).prefix(2).map { "\(key($0, steers: steers, last: last)) \($0.rawValue)" }.joined(separator: " · ")
    }

    /// The editor's placeholder mid-turn: ↩'s way first, each with its key.
    static func placeholder(short: Bool, steers: Bool, last: SendMode) -> String {
        let ways = order(steers: steers, last: last)
        guard !short else { return phrase(ways[0], lead: true) + "…" }
        let said = ways.enumerated().map { i, m in "\(phrase(m, lead: i == 0)) (\(key(m, steers: steers, last: last)))" }
        return said.dropLast().joined(separator: ", ") + ", or " + said.last! + "…"
    }

    static func phrase(_ m: SendMode, lead: Bool) -> String {
        switch m {
        case .steer: return lead ? "Steer this turn" : "steer it"
        case .queue: return lead ? "Queue for after this turn" : "queue for after it"
        case .interrupt: return lead ? "Interrupt and send" : "interrupt and send"
        }
    }

    /// The send button's menu: the ways to send with their keys (the editor's
    /// onReturn). Idle, only Send works; the rest show dimmed under it.
    static func choices(live: Bool, steers: Bool, last: SendMode) -> [SendChoice] {
        let k = { (m: SendMode) in keys(m, steers: steers, last: last) }
        var during: [SendChoice] = []
        if steers { during.append(SendChoice(title: "Steer", mode: .steer, keys: k(.steer), icon: "arrow.turn.down.right", tint: T.accent, detail: "The agent reads it mid-turn, at its next step")) }
        during.append(SendChoice(title: "Queue", mode: .queue, keys: k(.queue), icon: "clock", tint: T.yellow, detail: "Goes after this one, with anything else queued"))
        during.append(SendChoice(title: "Interrupt and Send", mode: .interrupt, keys: k(.interrupt), icon: "bolt.fill", tint: T.orange, detail: "Stops this turn and sends it now"))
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
            // ⌘↩ with the editor unfocused lands here; a click sends as ↩ does.
            send(SendKeys.mode(NSApp.currentEvent?.type == .keyDown ? .command : .plain, last: model.sendMode))
        } label: {
            SendSegment(width: Self.size) { Image(systemName: "arrow.up").font(T.ui(12, .bold)) }
        }
        .buttonStyle(Pressable())
        // ⌘↩ with no editor focused: the focused pane's composer's (side by
        // side and beside the panel); the New task page and ⌘K keep theirs.
        .keyboardShortcut(runId == model.composerTarget ? KeyboardShortcut(.return, modifiers: .command) : nil)
        .disabled(busy || model.composeOpen || model.importOpen || model.paletteOpen)
        .tooltip(SendKeys.help(live: live, steers: steers, last: model.sendMode))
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
    var choices: [SendChoice] { SendKeys.choices(live: model.inTurn(runId), steers: model.canSteer(runId), last: model.sendMode) }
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
            let key: SendKey? = press.modifiers.contains(.command) ? .command : press.modifiers.contains(.option) ? .option : nil
            pick(key.map { SendKeys.mode($0, last: model.sendMode) } ?? c.mode)
            return .handled
        }
        .onKeyPress(.escape) { close(); return .handled }
        // ↩'s way highlighted first: Send when idle, the remembered mode mid-turn.
        .onChange(of: pickable.map(\.id), initial: true) {
            let first = SendKeys.effective(model.sendMode, steers: model.canSteer(runId))
            hi.v = (pickable.first { $0.keys.contains("↩") && $0.mode == first } ?? pickable.first)?.id ?? ""
        }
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
/// With several, drag a row's handle to reorder; click, ⌘-click and ⇧-click
/// select rows, and a drag moves the selection as a block.
struct QueueStrip: View {
    @Environment(AppModel.self) var model
    let runId: String
    @StateObject private var pick = QueuePick()

    var body: some View {
        let items = model.queues[runId] ?? []
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6.z) {
                    Image(systemName: "clock").font(T.ui(10.5, .medium))
                    Text(verbatim: items.count == 1 ? "1 queued" : "\(items.count) queued").font(T.ui(11.5, .medium))
                    Text(verbatim: items.count == 1 ? "· goes after the current turn" : "· go together after the current turn, in this order").font(T.ui(11.5))
                    Spacer(minLength: 0)
                }
                .foregroundStyle(T.text3)
                .padding(.horizontal, 12.z).padding(.top, 8.z).padding(.bottom, 4.z)
                ForEach(Array(items.enumerated()), id: \.element["id"].string) { i, q in
                    if i > 0 { Rectangle().fill(T.line).frame(height: 1).padding(.leading, 12.z) }
                    QueueRow(runId: runId, item: q, order: items.map { $0["id"].string }, pick: pick)
                }
            }
            .padding(.bottom, 4.z)
            .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(T.raised.opacity(0.85)))
            .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(T.line, lineWidth: 1))
            .padding(.horizontal, 44.z)
            .frame(maxWidth: 920.z)
            .frame(maxWidth: .infinity)
            .transition(.opacity)
            .onExitCommand(perform: pick.selected.isEmpty ? nil : { pick.selected = [] })
        }
    }
}

/// The queue strip's selection and the drag under way: the rows it moves and the row it's over.
final class QueuePick: ObservableObject {
    @Published var selected: Set<String> = []
    @Published var anchor = ""
    @Published var dragging: [String] = []
    @Published var over = ""

    /// A drag's rows, as `queueRows` and only to this process: only the strip takes it, never the composer or a pane.
    static func provider(_ ids: [String]) -> NSItemProvider {
        let p = NSItemProvider()
        p.registerDataRepresentation(forTypeIdentifier: UTType.queueRows.identifier, visibility: .ownProcess) { done in
            done(Data(ids.joined(separator: ",").utf8), nil)
            return nil
        }
        return p
    }

    /// A click on a row: alone it selects just that row (or clears it), ⌘ adds
    /// or removes it, ⇧ selects the range from the last one clicked.
    func click(_ id: String, in order: [String]) {
        let mods = NSEvent.modifierFlags
        if mods.contains(.shift), let a = order.firstIndex(of: anchor), let b = order.firstIndex(of: id) {
            selected = Set(order[min(a, b)...max(a, b)])
            return
        }
        if mods.contains(.command) { if selected.remove(id) == nil { selected.insert(id) } }
        else { selected = selected == [id] ? [] : [id] }
        anchor = id
    }

    /// What a drag or a menu item on this row moves: the selection it's in, else the row alone.
    func moving(_ id: String, in order: [String]) -> [String] {
        selected.contains(id) ? order.filter(selected.contains) : [id]
    }

    /// `order` with `moved` taken out and put back together before what was at `at` (0...count).
    static func move(_ order: [String], _ moved: [String], to at: Int) -> [String] {
        let set = Set(moved)
        let rest = order.filter { !set.contains($0) }
        let slot = order.prefix(at).filter { !set.contains($0) }.count
        return Array(rest.prefix(slot)) + order.filter(set.contains) + rest.dropFirst(slot)
    }
}

extension UTType {
    /// A declared type no other drop target in Bridge takes (the composer reads text, files and URLs, a pane a string):
    /// one of the app's own, undeclared in Launch Services, never reaches the drag pasteboard.
    static let queueRows = UTType.propertyList
}

/// A drop on a queue row: the rows being dragged (`QueuePick.dragging`, this
/// process's own drag) take this row's place, landing after it when they come from above.
struct QueueDrop: DropDelegate {
    let id: String
    let order: [String]
    let pick: QueuePick
    let reorder: ([String]) -> Void

    func validateDrop(info: DropInfo) -> Bool { info.hasItemsConforming(to: [.queueRows]) && !pick.dragging.isEmpty }
    func dropEntered(info: DropInfo) { pick.over = id }
    func dropExited(info: DropInfo) { if pick.over == id { pick.over = "" } }
    func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: .move) }

    func performDrop(info: DropInfo) -> Bool {
        let moved = pick.dragging.filter(order.contains)
        defer { pick.dragging = []; pick.over = "" }
        guard let at = order.firstIndex(of: id), let from = moved.first.flatMap(order.firstIndex), !moved.contains(id) else { return false }
        reorder(QueuePick.move(order, moved, to: from < at ? at + 1 : at))
        return true
    }
}

struct QueueRow: View {
    @Environment(AppModel.self) var model
    let runId: String
    let item: JSON
    let order: [String]
    @ObservedObject var pick: QueuePick
    @StateObject private var hover = Box(false)
    @StateObject private var editing = Box<String?>(nil)
    @FocusState private var focused: Bool

    var id: String { item["id"].string }
    var many: Bool { order.count > 1 }
    var selected: Bool { many && pick.selected.contains(id) }

    var body: some View {
        HStack(alignment: .top, spacing: 8.z) {
            lead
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
                    .simultaneousGesture(TapGesture().onEnded { if many { pick.click(id, in: order) } })
                actions.opacity(hover.v ? 1 : 0.55)
            }
        }
        .padding(.horizontal, 12.z).padding(.vertical, 5.z)
        .background(selected ? T.accentSoft : .clear)
        .overlay(alignment: drop.map { $0 ? .bottom : .top } ?? .top) {
            if drop != nil { Rectangle().fill(T.accent).frame(height: 2).padding(.leading, 12.z) }
        }
        .hoverBox(hover)
        .onDrop(of: [.queueRows], delegate: QueueDrop(id: id, order: order, pick: pick) { reorder($0) })
    }

    /// The drag handle with several queued (the selection moves with it), else the queue's arrow.
    @ViewBuilder var lead: some View {
        if many {
            Image(systemName: "line.3.horizontal").font(T.ui(10.5, .medium)).foregroundStyle(hover.v || selected ? T.text2 : T.text3)
                .frame(width: 14.z, height: 18.z)
                .contentShape(Rectangle())
                .help("Drag to reorder")
                .onDrag {
                    pick.dragging = pick.moving(id, in: order)
                    return QueuePick.provider(pick.dragging)
                }
        } else {
            Image(systemName: "arrow.turn.down.right").font(T.ui(10.5)).foregroundStyle(T.text3).padding(.top, 3.z)
        }
    }

    var actions: some View {
        HStack(spacing: 2.z) {
            IconButton(icon: "pencil", help: "Edit", size: B.small) { editing.v = item["text"].string }
            IconButton(icon: "trash", help: "Remove from the queue", size: B.small) { Task { await model.removeQueued(runId, id) } }
            if model.inTurn(runId) && model.canSteer(runId) {
                IconButton(icon: "arrow.turn.down.left", help: "Steer into this turn", size: B.small) { Task { await model.steerQueued(runId, id) } }
            }
            IconButton(icon: "arrow.up", help: "Interrupt and send (⌥↩)", size: B.small) { Task { await model.sendQueuedNow(runId, id) } }
            if many { MoreMenu(help: "Move", size: B.small) { moveItems } }
        }
    }

    /// Move Up, Move Down and Move to Top: the selection this row is in, else the row.
    @ViewBuilder var moveItems: some View {
        let moved = pick.moving(id, in: order)
        let first = order.firstIndex(of: moved[0]) ?? 0
        let last = order.lastIndex { moved.contains($0) } ?? 0
        let up = QueuePick.move(order, moved, to: max(first - 1, 0))
        let down = QueuePick.move(order, moved, to: min(last + 2, order.count))
        let top = QueuePick.move(order, moved, to: 0)
        Button { reorder(up) } label: { Label("Move Up", systemImage: "arrow.up") }.disabled(up == order)
        Button { reorder(down) } label: { Label("Move Down", systemImage: "arrow.down") }.disabled(down == order)
        Button { reorder(top) } label: { Label("Move to Top", systemImage: "arrow.up.to.line") }.disabled(top == order)
    }

    /// Where the rows being dragged would land: below this row (true) when they come from above it, else above it.
    var drop: Bool? {
        guard pick.over == id, !pick.dragging.isEmpty, !pick.dragging.contains(id), let at = order.firstIndex(of: id),
              let from = order.firstIndex(of: pick.dragging[0]) else { return nil }
        return from < at
    }

    func reorder(_ next: [String]) { Task { await model.reorderQueued(runId, next) } }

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
        // The orchestrator's (bin/bridge followup): server stream.js marks the step `by`.
        let orchestrator = step["by"].nonEmpty != nil
        HStack(alignment: .top, spacing: 8.z) {
            Image(systemName: orchestrator ? "point.3.connected.trianglepath.dotted" : "arrow.turn.down.right").font(T.ui(11, .medium)).foregroundStyle(orchestrator ? T.purple : T.accent).padding(.top, 2.z)
            VStack(alignment: .leading, spacing: 4.z) {
                HStack(spacing: 6.z) {
                    Text(orchestrator ? "Orchestrator, mid-turn" : "You, mid-turn").font(T.ui(11.5, .medium)).foregroundStyle(T.text2)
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
