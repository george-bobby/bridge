import AppKit
import SwiftUI

// MARK: - Message navigation
//
// A long chat steps prompt to prompt instead of scrolling: the floating
// stepper at the transcript's top right (and ⌥↑ / ⌥↓ in the focused pane;
// ⌥⇧ for every message) scrolls the target to the top and flashes it. Each
// transcript has its own `MessageNav`, so panes navigate independently. The
// current message comes from the scroll position, so "3 / 20" follows the
// reader rather than the last click. Under it, at the bottom right, two
// buttons jump to the chat's first message and to its end.

@MainActor final class MessageNav: ObservableObject {
    /// The topmost visible message, from the scroll view.
    @Published private(set) var top: Int?
    /// The row at the top, as the scroll position has it: a long reply's
    /// later row has an id of its own (`partID`), which `top` reads as its message.
    var topRow: Int? {
        didSet { let t = topRow.map(Self.message); if top != t { top = t } }
    }
    @Published var atBottom = true
    /// The chat's first message is laid out with its top in view: nothing above.
    @Published private(set) var atTop = false
    /// Off the end: you scrolled up or jumped to a message (`following` off).
    @Published private(set) var away = false
    /// Output came in at the end while you were away; the end in view clears it.
    @Published private(set) var unread = false
    /// Tall enough for the jumps under the stepper.
    @Published private(set) var roomy = true
    /// The chat's prompts (your messages and the Slack thread's), loaded or not.
    @Published private(set) var promptRefs: [PromptRef] = []
    /// Their indices in the chat.
    private(set) var prompts: [Int] = []
    private var refByIndex: [Int: PromptRef] = [:]
    /// Messages in the whole chat.
    private(set) var count = 0
    /// The flashed message lives apart, so a flash doesn't redraw the stepper
    /// and a scroll doesn't redraw every row's highlight.
    let flash = Box<Int?>(nil)
    /// The list of every prompt, open while the stepper is hovered.
    let list = HoverIntent()
    var proxy: ScrollViewProxy?
    private var flashGen = 0
    /// The last message stepped to, until the reader scrolls by hand: a
    /// target near the end can't reach the top, so the scroll position alone
    /// would leave the stepper stuck there.
    @Published var pinned: Int?
    /// Stuck to the end: content that streams in keeps the end in view, until
    /// you scroll up by hand (or step to a message); back at the end, it sticks again.
    var following = true { didSet { if away == following { away = !following } } }
    var userScrolling = false
    /// The messages the transcript lays out (below).
    let window = TranscriptWindow()
    /// Within a screen or so of the top of what's laid out.
    private var nearTop = false
    /// The top of what's laid out is in view (`atTop` once that's the first message).
    private var topEdge = true
    /// The end of the chat as last seen by `tailChanged`.
    private var tail = Tail()

    static func isPrompt(_ m: JSON) -> Bool {
        !["assistant", "event", "relay", "harness"].contains(m["role"].string)
    }

    /// `jumpOnSend`: a message you just sent takes the chat to its end, even
    /// from further up. Otherwise you stay put, and `following` keeps the end
    /// in view only if you were already there.
    func update(_ box: RunBox, jumpOnSend: Bool) {
        let old = count
        count = box.total
        let added = box.messages.suffix(max(0, count - max(old, box.from)))
        if jumpOnSend, old > 0, added.contains(where: { $0["role"].string == "user" }) {
            pinned = nil
            following = true
            DispatchQueue.main.async { [weak self] in self?.go(nil) }
        }
        // A cleared chat: nothing stepped to survives it.
        if let t = pinned, t >= count { pinned = nil }
        if let t = top, t >= count { topRow = nil }
        syncTop()
        let refs = box.prompts
        guard refs != promptRefs else { return }
        promptRefs = refs
        prompts = refs.map(\.index)
        refByIndex = Dictionary(refs.map { ($0.index, $0) }, uniquingKeysWith: { a, _ in a })
    }

    /// Where the reader is: the topmost visible message, or the end.
    var cursor: Int { pinned ?? top ?? count - 1 }

    /// The prompt the reader is in (0-based into `prompts`).
    var current: Int? {
        if pinned == nil, atBottom, let last = prompts.indices.last { return last }
        return prompts.lastIndex { $0 <= cursor }
    }

    func targets(all: Bool) -> [Int] { all ? Array(0..<count) : prompts }

    /// Up: the start of the message the reader is in, else the one before.
    /// Down: the next one, and past the last prompt, the end of the chat.
    func target(_ delta: Int, all: Bool = false) -> Int?? {
        let t = targets(all: all)
        if delta < 0 { return t.last { $0 < cursor }.map { .some($0) } }
        if let n = t.first(where: { $0 > cursor }) { return .some(n) }
        return atBottom && pinned == nil ? nil : .some(nil)
    }

    /// To the end of the chat: the last message's bottom, then again a beat
    /// later. The lazy stack places a target by its unmeasured rows'
    /// estimated heights, which can run far past the real content; it lays
    /// out for the offset it had, so the view lands below the last row and
    /// stays blank until a hand scroll. The second pass scrolls with the
    /// rows there measured. A message, so the target is a row the stack has
    /// to measure and draw; the space under it is the transcript's bottom
    /// margin, so that's the end of the content.
    func toEnd(_ proxy: ScrollViewProxy? = nil, count n: Int? = nil) {
        let n = n ?? count
        guard let p = proxy ?? self.proxy, n > 0 else { return }
        // A long reply's last row, else the last message.
        let end = window.endID.map { Self.message($0) == n - 1 ? $0 : n - 1 } ?? n - 1
        let go = { p.scrollTo(end, anchor: .bottom) }
        go()
        // Not over a jump to a message made since.
        DispatchQueue.main.async { [weak self] in if self?.pinned == nil { go() } }
    }

    /// Rewrapped to a new width (Details, the panel, a split): every row
    /// above the end changes height, which the bottom anchor alone doesn't
    /// follow, so back to the end once the width is in, and again (a few
    /// times at most) while nothing of the chat is on screen: the rows above
    /// placed by guessed heights can leave the view past the last one.
    func resized() {
        guard following, pinned == nil, !userScrolling else { return }
        retries = 3
        settle()
    }
    func shownChanged(_ ids: [Int]) {
        shownNone = ids.isEmpty && count > 0
        if shownNone, retries > 0 { retries -= 1; settle() }
    }
    /// Unless you moved on since (a jump, a hand scroll): to the end, then
    /// again a beat later if nothing is on screen yet, which no visibility
    /// change would report when nothing was on screen before either.
    private func settle() {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.following, self.pinned == nil, !self.userScrolling else { return }
            self.toEnd()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                guard let self, self.shownNone, self.retries > 0 else { return }
                self.retries -= 1
                self.settle()
            }
        }
    }
    private var retries = 0
    private var shownNone = false

    func scrolledByHand() {
        if pinned != nil { pinned = nil }
        // Leaving the end by hand: what it showed was seen.
        if atBottom, unread { unread = false }
        if !following { window.ensureAbove() }
        widenIfReading()
    }

    func topChanged(_ near: Bool) {
        nearTop = near
        widenIfReading()
    }

    /// The top of what's laid out came into view or left it.
    func topEdgeChanged(_ edge: Bool) {
        topEdge = edge
        syncTop()
    }

    /// At the top only when what's laid out starts at the chat's first message
    /// (none yet counts: there's nothing above).
    private func syncTop() {
        let v = topEdge && (window.from ?? 0) == 0
        if atTop != v { atTop = v }
    }

    func roomChanged(_ tall: Bool) { if roomy != tall { roomy = tall } }

    /// The end of the chat changed: new output while away from it is unread.
    /// Older pages loading, a resize or a fold opening leave it as it was.
    func tailChanged(_ t: Tail) {
        if !following, t.grew(from: tail) { unread = true }
        tail = t
    }

    /// Reading up past the top of what's laid out, by hand: lay out more.
    private func widenIfReading() {
        guard nearTop, !following, userScrolling || wheeled.timeIntervalSinceNow > -0.5 else { return }
        window.older()
    }

    /// The scroll view's bottom edge moved: only a hand scroll changes whether we follow.
    func bottomChanged(_ bottom: Bool) {
        if atBottom != bottom { atBottom = bottom }
        if bottom {
            following = true
            if unread { unread = false }
        } else if userScrolling || wheeled.timeIntervalSinceNow > -0.3 { following = false }
    }

    /// A wheel or trackpad scroll toward the top, seen as the event itself:
    /// a mouse wheel has no scroll phase, so `userScrolling` never sees it.
    /// Away from the end it stops following now; at the end, once the
    /// bottom edge leaves (a chat too short to scroll never does).
    func wheeledUp() {
        wheeled = Date()
        if !atBottom { following = false }
        scrolledByHand()
    }
    private var wheeled = Date.distantPast

    func step(_ delta: Int, all: Bool = false) {
        guard proxy != nil, let t = target(delta, all: all) else { NSSound.beep(); return }
        go(t)
    }

    /// Scroll message `t` to the top and flash it (nil: the end of the chat).
    func go(_ t: Int?, flash lit: Bool = true) {
        guard let proxy else { return }
        // Not loaded yet: its page first (off the main thread), then here again.
        if let i = t, let lo = window.box?.from, i < lo {
            guard !jumping else { return }
            jumping = true
            Task { @MainActor [weak self] in
                await self?.window.load?(i)
                guard let self else { return }
                self.jumping = false
                if let lo = self.window.box?.from, i >= lo { self.go(t, flash: lit) } else { NSSound.beep() }
            }
            return
        }
        // Off the end from here, and off where the reader was: the rows laid
        // out for the jump are no new content for `toEnd` to follow, nor
        // rows above `top` for the scroll position to hold the view under.
        pinned = t
        following = t == nil
        if topRow != nil || top != nil { topRow = nil }
        // Lay out from the target on (loaded by now), or the end alone, then
        // scroll once those rows are there, unless a newer jump has pinned
        // its own target since: two must not trade the layout back and forth.
        if t.map({ window.layOut(from: $0) }) ?? window.toTail() {
            DispatchQueue.main.async { [weak self] in if self?.pinned == t { self?.go(t, flash: lit) } }
            return
        }
        guard let i = t else { return toEnd(proxy) }
        // The first row laid out, to the top: a lazy stack places any other
        // by the guessed heights of rows above it it hasn't drawn, and an
        // animated scroll draws every row on the way; a long reply measured
        // thousands of points past its guess left jumps on a neighbour or on
        // nothing. At once, then a beat later as in `toEnd`, and from then on
        // the scroll position, so reading up from it keeps your place.
        proxy.scrollTo(i, anchor: .top)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pinned == i else { return }
            proxy.scrollTo(i, anchor: .top)
            self.topRow = i
            self.syncTop()
        }
        guard lit else { return }
        flashGen += 1
        let gen = flashGen
        flash.v = i
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.3) { [weak self] in
            guard let self, self.flashGen == gen else { return }
            withAnimation(M.snappy) { self.flash.v = nil }
        }
    }

    private var jumping = false

    /// The start of prompt `i`, on one line.
    func excerpt(_ i: Int, limit: Int = 60) -> String { refByIndex[i].map { Self.excerpt($0.text, limit: limit) } ?? "" }

    static func excerpt(_ raw: String, limit: Int) -> String {
        let text = Session.plain(raw).replacingOccurrences(of: "\n", with: " ")
        return text.count > limit ? String(text.prefix(limit - 1)) + "…" : text
    }

    /// A long reply's later rows (`TranscriptWindow.rows`), apart from the
    /// messages' own ids, and the message a row belongs to.
    static func partID(_ i: Int, _ k: Int) -> Int { -(i * 1024 + k) - 1 }
    static func message(_ id: Int) -> Int { id >= 0 ? id : (-id - 1) / 1024 }

    /// The end of a chat, cheap to read on every token: how many messages,
    /// and the last one's id, steps and text so far.
    struct Tail: Equatable {
        var total = 0, id = "", steps = 0, text = 0
        /// The last message is a prompt you sent: no output of the agent's.
        var mine = false

        init() {}
        @MainActor init(_ box: RunBox) {
            total = box.total
            guard let m = box.messages.last else { return }
            let s = m["steps"].array
            id = m["id"].string
            steps = s.count
            text = m["text"].string.utf8.count + (s.last?["text"].string.utf8.count ?? 0)
            mine = m["role"].string == "user"
        }

        /// A new message, or the last one went on (a step, more text); not
        /// one taken away (a retry) or your own prompt.
        func grew(from old: Tail) -> Bool {
            guard !mine else { return false }
            if total != old.total { return total > old.total }
            return id == old.id && (steps > old.steps || text > old.text)
        }
    }
}

/// Tells the nav about wheel and trackpad scrolls up over the transcript.
struct WheelWatch: NSViewRepresentable {
    let nav: MessageNav

    func makeNSView(context: Context) -> WatchView { WatchView() }
    func updateNSView(_ v: WatchView, context: Context) { v.nav = nav }

    final class WatchView: NSView {
        weak var nav: MessageNav?
        private var monitor: Any?
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            guard window != nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] e in
                if let self, e.window === self.window, e.scrollingDeltaY > 0,
                   self.bounds.contains(self.convert(e.locationInWindow, from: nil)) {
                    MainActor.assumeIsolated { self.nav?.wheeledUp() }
                }
                return e
            }
        }
    }
}

/// The messages a transcript lays out: the end of the chat, widened toward
/// the top as you read up, or from the message a jump lands on. A lazy stack sizes
/// every row between where it is and a `scrollTo` target the first time,
/// so opening a long chat at its end laid out the whole chat (seconds, for
/// hundreds of replies with their tool steps); now it sizes only the tail.
/// Past what the chat's `RunBox` holds, it has the model load an older page
/// first. The stepper and the Prompts list still cover the whole chat.
@MainActor final class TranscriptWindow: ObservableObject {
    /// About how many rows (a message, or a step or fold of a reply's, as
    /// drawn: `rows`) the end of a chat lays out, each widening adds and a
    /// page holds.
    static let budget = 60
    /// The first message laid out (its index in the chat); nil until the
    /// chat has messages.
    private(set) var from: Int?
    /// The chat's run, as the transcript last rendered it.
    private(set) weak var box: RunBox?
    /// Loads older messages into the box: up to a message, or a page.
    var load: ((Int?) async -> Void)?
    /// Frees what was loaded above the end once the transcript is back there.
    var unload: (() -> Void)?
    private var widened = Date.distantPast
    private var loading = false
    /// Show tool calls in full, as the rows were counted.
    private var full = false

    /// The rows a message draws: itself and its steps, a fold as one unless
    /// every step shows (`full`).
    static func rows(_ m: JSON, full: Bool) -> Int { 1 + (full ? m["steps"].array.count : StepGroup.of(m).count) }

    /// Where a stretch of about `budget` rows ending before `end` starts.
    static func start(_ messages: [JSON], before end: Int, full: Bool) -> Int {
        var i = min(end, messages.count), rows = 0
        while i > 0 && rows < budget {
            i -= 1
            rows += Self.rows(messages[i], full: full)
        }
        return i
    }

    /// The first message to lay out, read as the transcript renders (not
    /// published: it only records what that render shows). The end again
    /// when what it laid out isn't loaded any more, or the rows count
    /// differently (Show tool calls in full flipped).
    func start(_ box: RunBox, full: Bool) -> Int {
        self.box = box
        if full != self.full { self.full = full; from = nil }
        if let f = from, f >= box.from, f < box.total { return f }
        let f = box.from + Self.start(box.messages, before: box.messages.count, full: full)
        from = box.total == 0 ? nil : f
        return f
    }

    /// A row of the transcript's lazy stack: a message, or `steps`, a run of
    /// a long reply's step rows (`AssistantMessage.part` each). A reply drawn
    /// as a lazy stack of its own inside one row got a height the outer stack
    /// could only guess, thousands of points off and changing with what it
    /// had drawn, so the end landed past every row: the chat sat blank until
    /// a click, after opening or a width change.
    struct Row: Identifiable, Equatable {
        let id: Int
        let message: Int
        var steps: Range<Int>? = nil
        var first = true
        var last = true
    }

    /// The row the chat ends with (`MessageNav.toEnd`).
    private(set) var endID: Int?
    private var parts: [String: (m: JSON, live: Bool, full: Bool, n: Int)] = [:]

    /// The rows from message `from` on; `live` the reply still running.
    func rows(_ box: RunBox, from: Int, full: Bool, live: String?) -> [Row] {
        let msgs = box.messages, lo = box.from
        var out: [Row] = []
        for i in from..<box.total {
            let m = msgs[i - lo]
            let n = steps(m, full: full, live: m["id"].string == live)
            guard n > AssistantMessage.part else { out.append(Row(id: i, message: i)); continue }
            let k = (n + AssistantMessage.part - 1) / AssistantMessage.part
            for j in 0..<k {
                // The last open-ended: a count read a change late never drops a step row.
                out.append(Row(id: j == 0 ? i : MessageNav.partID(i, j), message: i, steps: j * AssistantMessage.part..<(j == k - 1 ? Int.max : (j + 1) * AssistantMessage.part), first: j == 0, last: j == k - 1))
            }
        }
        endID = out.last?.id
        return out
    }

    /// How many step rows a reply draws (0 for anything else, and for a
    /// reply with earlier versions, drawn whole), read again only when the
    /// message changed: an unchanged one is the copy held, which compares at
    /// its first pointer (`AppModel.load`).
    private func steps(_ m: JSON, full: Bool, live: Bool) -> Int {
        guard m["role"].string == "assistant", m["versions"].array.isEmpty else { return 0 }
        let steps = m["steps"].array
        guard steps.count > AssistantMessage.part else { return steps.count }
        let id = m["id"].string
        if let c = parts[id], c.live == live, c.full == full, c.m == m { return c.n }
        let n = full ? steps.count : StepGroup.of(steps, tasks: m["tasks"].array, live: live).count
        parts[id] = (m, live, full, n)
        return n
    }

    /// Lay out from message `i` on (loaded already); true when that changed
    /// what's laid out.
    @discardableResult
    func layOut(from i: Int) -> Bool {
        guard let f = from, let lo = box?.from, i >= lo, i != f else { return false }
        objectWillChange.send()
        from = i
        widened = Date()
        return true
    }

    /// Another stretch above the top, at most a few times a second (the rows
    /// just added are still being placed). Laid out from what's loaded, the
    /// reader keeps their place; only a scroll that outran `ensureAbove`
    /// waits for its page.
    func older() {
        guard let f = from, let b = box, f > 0, widened.timeIntervalSinceNow < -0.3, !loading else { return }
        if f > b.from {
            layOut(from: b.from + Self.start(b.messages, before: f - b.from, full: full))
            ensureAbove()
            return
        }
        guard let load else { return }
        loading = true
        Task { @MainActor [weak self] in
            await load(nil)
            guard let self else { return }
            self.loading = false
            if let f = self.from, let b = self.box, f > b.from { self.layOut(from: b.from + Self.start(b.messages, before: f - b.from, full: self.full)) }
        }
    }

    /// While you read up: about a window's worth of loaded rows above what's
    /// laid out, the next page fetched in the background when there's less.
    func ensureAbove() {
        guard let f = from, let b = box, b.from > 0, !loading, let load else { return }
        // Counted from the top of what's laid out up, only as far as a window's worth.
        var above = 0
        for m in b.messages.prefix(max(0, f - b.from)).reversed() {
            above += Self.rows(m, full: full)
            if above >= Self.budget { return }
        }
        loading = true
        Task { @MainActor [weak self] in
            await load(nil)
            self?.loading = false
        }
    }

    /// Back to the end of the chat alone, for a jump there: rows far above
    /// would all be sized on the way. What's loaded above goes either way.
    /// True when that changed what's laid out.
    func toTail() -> Bool {
        guard let f = from, let b = box else { return false }
        let tail = b.from + Self.start(b.messages, before: b.messages.count, full: full)
        guard f != tail else { unload?(); return false }
        objectWillChange.send()
        from = tail
        unload?()
        return true
    }
}

/// Owns a transcript's nav without publishing anything itself, so the
/// transcript never re-renders on scroll; only the stepper and the
/// highlights observe the nav.
final class NavHolder: ObservableObject {
    @MainActor let nav = MessageNav()
    /// The selection's chip (Rich.swift), apart for the same reason.
    @MainActor let selection = TranscriptSelection()
    @MainActor init() {}
}

struct MessageStepper: View {
    @ObservedObject var nav: MessageNav
    /// Observed apart from the nav, so opening the list redraws only this.
    @ObservedObject var list: HoverIntent
    @StateObject private var hover = Box(false)

    var body: some View {
        if nav.prompts.count >= 2 {
            HStack(alignment: .top, spacing: 0) {
                if list.open {
                    PromptList(nav: nav)
                        .padding(.trailing, 8.z)
                        .transition(.opacity)
                }
                stepper
            }
            .onHover { list.hover($0) }
            .transition(.opacity)
        }
    }

    var stepper: some View {
        let cur = nav.current
        let prev = nav.target(-1).flatMap { $0 }
        let next = nav.target(1)
        return VStack(spacing: 0) {
            IconButton(icon: "chevron.up", help: "Previous prompt (⌥↑, ⌥⇧↑ for any message)" + (prev.map { ": " + nav.excerpt($0) } ?? ""), size: B.small) { nav.step(-1) }
                .disabled(prev == nil)
            Text(verbatim: cur.map { "\($0 + 1)" } ?? "–")
                .font(T.ui(11, .semibold)).foregroundStyle(T.text)
                .monospacedDigit()
                .padding(.top, 1)
            Text(verbatim: "\(nav.prompts.count)")
                .font(T.ui(9.5)).foregroundStyle(T.text3).monospacedDigit()
                .overlay(alignment: .top) { Rectangle().fill(T.line).frame(width: 12.z, height: 1).offset(y: -1) }
                .padding(.top, 2.z).padding(.bottom, 1)
            IconButton(icon: "chevron.down", help: next == .some(nil) ? "Jump to the latest" : "Next prompt (⌥↓, ⌥⇧↓ for any message)" + (next.flatMap { $0 }.map { ": " + nav.excerpt($0) } ?? ""), size: B.small) { nav.step(1) }
                .disabled(next == nil)
        }
        .navPill(hover, open: list.open)
    }
}

/// The first message and the end of the chat, at the transcript's bottom
/// right under the stepper, while there's somewhere to go. Away from the
/// end, a dot on the second: filled for output you haven't seen, a ring
/// while a reply runs with nothing new yet.
struct MessageJumps: View {
    @Environment(AppModel.self) var model
    @ObservedObject var nav: MessageNav
    let runId: String
    @StateObject private var hover = Box(false)

    var body: some View {
        if nav.roomy, !(nav.atTop && nav.atBottom) {
            let away = nav.away && !nav.atBottom
            let unread = away && nav.unread
            let live = away && !unread && model.inTurn(runId)
            VStack(spacing: 0) {
                IconButton(icon: "chevron.up.2", help: "Jump to the first message", size: B.small) { nav.go(0, flash: false) }
                    .disabled(nav.atTop)
                    .accessibilityLabel("Jump to the first message")
                IconButton(icon: "chevron.down.2", help: "Jump to the latest" + (unread ? ": new output below" : live ? ": a reply is running" : ""), size: B.small) { nav.go(nil) }
                    .disabled(nav.atBottom)
                    .overlay(alignment: .topTrailing) {
                        if unread || live {
                            Circle().fill(unread ? T.accent : .clear)
                                .overlay(Circle().strokeBorder(T.accent, lineWidth: 1.5))
                                .frame(width: 6.z, height: 6.z)
                                .padding(4.z)
                                .allowsHitTesting(false)
                        }
                    }
                    .accessibilityLabel("Jump to the latest")
                    .accessibilityValue(unread ? "New output" : live ? "A reply is running" : "")
            }
            .navPill(hover)
        }
    }
}

extension View {
    /// The stepper's and the jumps' look: a raised pill over the transcript,
    /// fainter until hovered.
    fileprivate func navPill(_ hover: Box<Bool>, open: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10.z, style: .continuous)
        return padding(3.z)
            .background(shape.fill(T.raised.opacity(0.92)))
            .background(.regularMaterial, in: shape)
            .overlay(shape.stroke(T.line, lineWidth: 1))
            .shadow(color: T.shade.opacity(0.35), radius: 10, y: 4)
            .opacity(hover.v || open ? 1 : 0.82)
            .hoverBox(hover)
    }
}

/// Opens a beat after the pointer arrives and closes a beat after it
/// leaves, so crossing into the list (or brushing past) doesn't flicker.
@MainActor final class HoverIntent: ObservableObject {
    @Published private(set) var open = false
    private var gen = 0
    private let delay: Double

    init(delay: Double = 0.25) { self.delay = delay }

    func show() { gen += 1; open = true }

    /// Now, and nothing pending: a click on what opened it.
    func close() {
        gen += 1
        if open { withAnimation(M.snappy) { open = false } }
    }

    func hover(_ inside: Bool) {
        gen += 1
        let g = gen
        DispatchQueue.main.asyncAfter(deadline: .now() + (inside ? delay : 0.3)) { [weak self] in
            guard let self, self.gen == g, self.open != inside else { return }
            withAnimation(M.snappy) { self.open = inside }
        }
    }
}

/// Every prompt in the chat, beside the stepper while it's hovered: click
/// one to jump there. The one you're reading is marked.
struct PromptList: View {
    @ObservedObject var nav: MessageNav

    var body: some View {
        let cur = nav.current
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Prompts").font(T.ui(11.5, .semibold)).foregroundStyle(T.text2)
                Spacer()
                Text(verbatim: "\(nav.prompts.count)").font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit()
            }
            .padding(.horizontal, 12.z).padding(.top, 10.z).padding(.bottom, 6.z)
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 1) {
                        ForEach(Array(nav.promptRefs.enumerated()), id: \.element.index) { k, p in
                            PromptRow(number: k + 1, text: MessageNav.excerpt(p.text, limit: 140), ts: p.ts, on: k == cur) { nav.go(p.index) }
                                .id(k)
                        }
                    }
                    .padding(.horizontal, 5.z).padding(.bottom, 5.z)
                }
                .scrollIndicators(.never)
                .onAppear { if let cur { proxy.scrollTo(cur, anchor: .center) } }
            }
        }
        .frame(minWidth: 160.z, maxWidth: 300.z)
        .frame(maxHeight: 380.z)
        .fixedSize(horizontal: false, vertical: true)
        .floatingPanel(radius: 12)
    }
}

struct PromptRow: View {
    let number: Int
    let text: String
    let ts: Double
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8.z) {
            Text(verbatim: "\(number)").font(T.ui(11, .semibold)).monospacedDigit()
                .foregroundStyle(on ? T.accent : T.text3).frame(width: 20.z, alignment: .trailing)
            Text(text.isEmpty ? "(attachment)" : text).font(T.ui(12.5)).foregroundStyle(on ? T.text : T.text2)
                .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            if ts > 0 { Text(Fmt.clock(ts)).font(T.ui(10.5)).foregroundStyle(T.text3).monospacedDigit() }
        }
        .padding(.horizontal, 8.z).padding(.vertical, 6.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.accentSoft : hover.v ? T.hover : .clear))
        .contentShape(Rectangle())
        .onTapGesture(perform: action)
        .hoverBox(hover)
    }
}

/// The brief highlight on a message the stepper landed on.
struct FlashMark: View {
    @ObservedObject var flash: Box<Int?>
    let index: Int

    var body: some View {
        let on = flash.v == index
        RoundedRectangle(cornerRadius: 12.z, style: .continuous)
            .fill(T.accent.opacity(on ? 0.1 : 0))
            .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(T.accent.opacity(on ? 0.45 : 0), lineWidth: 1))
            .padding(.horizontal, -14.z).padding(.vertical, -10.z)
            .allowsHitTesting(false)
    }
}
