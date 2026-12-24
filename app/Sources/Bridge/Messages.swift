import AppKit
import SwiftUI

// MARK: - Message navigation
//
// A long chat steps prompt to prompt instead of scrolling: the floating
// stepper at the transcript's top right (and ⌥↑ / ⌥↓ in the focused pane;
// ⌥⇧ for every message) scrolls the target to the top and flashes it. Each
// transcript has its own `MessageNav`, so panes navigate independently. The
// current message comes from the scroll position, so "3 / 20" follows the
// reader rather than the last click.

@MainActor final class MessageNav: ObservableObject {
    /// The topmost visible message, from the scroll view.
    @Published var top: Int?
    @Published var atBottom = true
    /// Indices of the prompts (your messages and the Slack thread's).
    @Published private(set) var prompts: [Int] = []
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
    var following = true
    var userScrolling = false

    static func isPrompt(_ m: JSON) -> Bool {
        !["assistant", "event", "relay", "harness"].contains(m["role"].string)
    }

    /// `jumpOnSend`: a message you just sent takes the chat to its end, even
    /// from further up. Otherwise you stay put, and `following` keeps the end
    /// in view only if you were already there.
    func update(_ messages: [JSON], jumpOnSend: Bool) {
        let old = count
        count = messages.count
        if jumpOnSend, old > 0, messages.count > old, messages[old...].contains(where: { $0["role"].string == "user" }) {
            pinned = nil
            following = true
            DispatchQueue.main.async { [weak self] in self?.toEnd(animation: M.page) }
        }
        // A cleared chat: nothing stepped to survives it.
        if let t = pinned, t >= count { pinned = nil }
        if let t = top, t >= count { top = nil }
        let p = messages.indices.filter { Self.isPrompt(messages[$0]) }
        if p != prompts { prompts = p }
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
    /// rows there measured. A message rather than the empty `end` spacer, so
    /// the target is a row the stack has to measure and draw.
    func toEnd(_ proxy: ScrollViewProxy? = nil, count n: Int? = nil, animation: Animation? = nil) {
        guard let p = proxy ?? self.proxy else { return }
        let n = n ?? count
        let go = { withAnimation(animation) { if n > 0 { p.scrollTo(n - 1, anchor: .bottom) } else { p.scrollTo("end", anchor: .bottom) } } }
        go()
        DispatchQueue.main.async { go() }
    }

    func scrolledByHand() { if pinned != nil { pinned = nil } }

    /// The scroll view's bottom edge moved: only a hand scroll changes whether we follow.
    func bottomChanged(_ bottom: Bool) {
        if atBottom != bottom { atBottom = bottom }
        if bottom { following = true } else if userScrolling || wheeled.timeIntervalSinceNow > -0.3 { following = false }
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
    func go(_ t: Int?) {
        guard let proxy else { return }
        // A little air above the target, so its highlight isn't clipped.
        if let i = t { withAnimation(M.page) { proxy.scrollTo(i, anchor: UnitPoint(x: 0.5, y: 0.035)) } } else { toEnd(proxy, animation: M.page) }
        pinned = t
        following = t == nil
        guard let i = t else { return }
        flashGen += 1
        let gen = flashGen
        withAnimation(M.hover) { flash.v = i }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.3) { [weak self] in
            guard let self, self.flashGen == gen else { return }
            withAnimation(.easeOut(duration: 0.6)) { self.flash.v = nil }
        }
    }

    func excerpt(_ messages: [JSON], _ i: Int, limit: Int = 60) -> String {
        guard messages.indices.contains(i) else { return "" }
        let text = Session.plain(messages[i]["text"].string).replacingOccurrences(of: "\n", with: " ")
        return text.count > limit ? String(text.prefix(limit - 1)) + "…" : text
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
    let messages: [JSON]
    @StateObject private var hover = Box(false)

    var body: some View {
        if nav.prompts.count >= 2 {
            HStack(alignment: .top, spacing: 0) {
                if list.open {
                    PromptList(nav: nav, messages: messages)
                        .padding(.trailing, 8.z)
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .topTrailing)))
                }
                stepper
            }
            .onHover { list.hover($0) }
            .transition(.opacity.combined(with: .scale(scale: 0.9, anchor: .topTrailing)))
        }
    }

    var stepper: some View {
        let cur = nav.current
        let prev = nav.target(-1).flatMap { $0 }
        let next = nav.target(1)
        return VStack(spacing: 0) {
            IconButton(icon: "chevron.up", help: "Previous prompt (⌥↑, ⌥⇧↑ for any message)" + (prev.map { ": " + nav.excerpt(messages, $0) } ?? ""), size: B.small) { nav.step(-1) }
                .disabled(prev == nil)
            Text(verbatim: cur.map { "\($0 + 1)" } ?? "–")
                .font(T.ui(11, .semibold)).foregroundStyle(T.text)
                .monospacedDigit().contentTransition(.numericText())
                .padding(.top, 1)
            Text(verbatim: "\(nav.prompts.count)")
                .font(T.ui(9.5)).foregroundStyle(T.text3).monospacedDigit()
                .overlay(alignment: .top) { Rectangle().fill(T.line).frame(width: 12.z, height: 1).offset(y: -1) }
                .padding(.top, 2.z).padding(.bottom, 1)
            IconButton(icon: "chevron.down", help: next == .some(nil) ? "Jump to the latest" : "Next prompt (⌥↓, ⌥⇧↓ for any message)" + (next.flatMap { $0 }.map { ": " + nav.excerpt(messages, $0) } ?? ""), size: B.small) { nav.step(1) }
                .disabled(next == nil)
        }
        .padding(3.z)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.raised.opacity(0.92)))
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10.z, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .shadow(color: T.shade.opacity(0.35), radius: 10, y: 4)
        .opacity(hover.v || list.open ? 1 : 0.82)
        .hoverBox(hover)
        .animation(M.snappy, value: cur)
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
        if open { withAnimation(M.exit) { open = false } }
    }

    func hover(_ inside: Bool) {
        gen += 1
        let g = gen
        DispatchQueue.main.asyncAfter(deadline: .now() + (inside ? delay : 0.3)) { [weak self] in
            guard let self, self.gen == g, self.open != inside else { return }
            withAnimation(inside ? M.pop : M.exit) { self.open = inside }
        }
    }
}

/// Every prompt in the chat, beside the stepper while it's hovered: click
/// one to jump there. The one you're reading is marked.
struct PromptList: View {
    @ObservedObject var nav: MessageNav
    let messages: [JSON]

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
                        ForEach(Array(nav.prompts.enumerated()), id: \.element) { k, i in
                            PromptRow(number: k + 1, text: nav.excerpt(messages, i, limit: 140), ts: messages.indices.contains(i) ? messages[i]["ts"].double : 0, on: k == cur) { nav.go(i) }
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
