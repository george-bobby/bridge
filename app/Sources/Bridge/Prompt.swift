import AppKit
import SwiftUI

// MARK: - Prompt editor with @ # / menus

enum TriggerKind: Equatable {
    case file, session, command
    var icon: String {
        switch self {
        case .file: return "at"
        case .session: return "number"
        case .command: return "slash.circle"
        }
    }
}

struct Trigger: Equatable {
    let kind: TriggerKind
    let query: String
    let range: NSRange
    let token: String
}

struct TriggerItem: Identifiable {
    enum Lead { case symbol(String, Color), file(String, folder: Bool), session(Session) }
    let id: String
    let lead: Lead
    let title: String
    var subtitle = ""
    var trailing = ""
    var mono = false
    let insert: String
    var session: Session? = nil
}

/// Where an editor's `@` and `/` look: a session's folder, or a project's.
enum TriggerSource: Equatable {
    case run(String)
    case project(String)
    var filesKey: String {
        switch self {
        case .run(let id): return "run:\(id)"
        case .project(let id): return "project:\(id)"
        }
    }
    var filesPath: String {
        switch self {
        case .run(let id): return "/api/runs/\(API.q(id))/files"
        case .project(let id): return "/api/files?project=\(API.q(id))"
        }
    }
}

@MainActor
final class TriggerController: ObservableObject {
    @Published var active: Trigger? = nil
    @Published var highlight = 0
    var items: [TriggerItem] = []
    var choose: (TriggerItem) -> Void = { _ in }
    var suppressed = ""
    var focused = false
    var monitor: Any? = nil
    var attach: (Attachment) -> Void = { _ in }
    var onReturn: ((SendMode) -> Void)? = nil
    /// The faded next prompt shown in the empty editor: ⇥ takes it (true), esc waves it off (false).
    var suggestion = ""
    var onSuggestion: ((Bool) -> Void)? = nil

    /// ↑ ↓ ↩ ⇥ esc while a menu is open; ⌘V attaches images and files;
    /// ↩ ⌘↩ ⌥↩ send (when the editor sends), ⇧↩ is a new line;
    /// everything else goes to the text. Only while its text view has the
    /// keys: focus can stay on the editor while a terminal, a popover's field
    /// or an alert has them, and those keep their own keys.
    func handle(_ e: NSEvent) -> NSEvent? {
        guard focused, let w = e.window, w === NSApp.mainWindow, let tv = w.firstResponder as? NSTextView, tv.isEditable else { return e }
        let mods = e.modifierFlags.intersection([.command, .option, .shift, .control])
        if mods == .command, e.charactersIgnoringModifiers == "v", let items = Attachment.fromPasteboard() {
            withAnimation(M.snappy) { items.forEach(attach) }
            return nil
        }
        if active == nil, !suggestion.isEmpty, tv.string.isEmpty, mods.isEmpty, e.keyCode == 48 || e.keyCode == 53, let onSuggestion {
            onSuggestion(e.keyCode == 48)
            return nil
        }
        if active == nil, let onReturn, e.keyCode == 36 || e.keyCode == 76, !tv.hasMarkedText() {
            switch mods {
            case []: onReturn(.steer); return nil
            case .command: onReturn(.queue); return nil
            case .option: onReturn(.interrupt); return nil
            default: return e
            }
        }
        guard active != nil, mods.isEmpty || mods == .shift else { return e }
        let n = items.count
        switch e.keyCode {
        case 125: if n > 0 { highlight = (highlight + 1) % n }; return nil
        case 126: if n > 0 { highlight = (highlight + n - 1) % n }; return nil
        case 36, 76, 48:
            guard n > 0 else { return e }
            choose(items[min(highlight, n - 1)])
            return nil
        case 53:
            suppressed = active?.token ?? ""
            withAnimation(M.snappy) { active = nil }
            return nil
        default: return e
        }
    }
}

/// The composer's text area: `@` lists the folder's files, `#` other
/// sessions, `/` (at the start) skills and commands. Arrow keys and ↩ work
/// the menu while it's open; the text view keeps focus throughout.
struct PromptEditor: View {
    @Environment(AppModel.self) var model
    @Binding var text: String
    let placeholder: String
    let source: TriggerSource
    var fontSize: CGFloat = 13.5
    var minHeight: CGFloat = 44
    var maxHeight: CGFloat = 180
    var menuAbove = true
    var exclude = ""
    var focused: FocusState<Bool>.Binding
    /// Set where ↩ sends (a chat's composer); unset, ↩ is a new line.
    var onReturn: ((SendMode) -> Void)? = nil
    /// A suggested next prompt, shown faded in place of the placeholder while the editor is empty (Suggest.swift).
    var suggestion = ""
    var onSuggestion: ((Bool) -> Void)? = nil
    let attach: (Attachment) -> Void
    @StateObject private var ctl = TriggerController()
    @ObservedObject private var data = ComposerData.shared
    /// The text's laid-out height (see `sizer`).
    @StateObject private var measured = Box(CGFloat(0))

    var body: some View {
        let items = ctl.active.map(items(for:)) ?? []
        let _ = bind(items)
        VStack(alignment: .leading, spacing: 0) {
            ZStack(alignment: .topLeading) {
                if text.isEmpty { hint }
                TextEditor(text: native)
                    .font(T.ui(fontSize))
                    .scrollContentBackground(.hidden)
                    .scrollIndicators(.never)
                    .focused(focused)
                    .frame(height: min(maxHeight.z, max(minHeight.z, measured.v)))
                    .background(alignment: .topLeading) { sizer }
            }
            .overlay(alignment: .topLeading) {
                if menuAbove, let t = ctl.active {
                    menu(t, items)
                        .transition(.opacity)
                        .frame(height: 0, alignment: .bottom)
                        .offset(x: -6.z, y: -16.z)
                }
            }
            if !menuAbove, let t = ctl.active {
                menu(t, items).padding(.top, 8.z).transition(.opacity)
            }
        }
        .animation(M.snappy, value: ctl.active?.kind)
        .onChange(of: text) { detect() }
        .onChange(of: focused.wrappedValue) { ctl.focused = focused.wrappedValue; if !focused.wrappedValue { ctl.active = nil } }
        .onAppear {
            ctl.focused = focused.wrappedValue
            guard ctl.monitor == nil else { return }
            let controller = ctl
            // `controller?.handle(e) ?? e` would hand back the very key handle() swallowed.
            controller.monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak controller] e in
                guard let controller else { return e }
                return controller.handle(e)
            }
        }
        .onDisappear { if let m = ctl.monitor { NSEvent.removeMonitor(m); ctl.monitor = nil } }
    }

    /// The placeholder, or the suggestion in its place with the key that takes it.
    @ViewBuilder var hint: some View {
        if suggestion.isEmpty {
            Text(placeholder).font(T.ui(fontSize)).foregroundStyle(T.text3).lineLimit(2).padding(.horizontal, 5.z).padding(.top, 1)
                .allowsHitTesting(false)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 6.z) {
                Text(suggestion).font(T.ui(fontSize)).foregroundStyle(T.text3).lineLimit(3)
                KeyCap(key: "Tab").fixedSize()
            }
            .padding(.horizontal, 5.z).padding(.top, 1)
            .allowsHitTesting(false)
            .help("Tab takes the suggestion, esc or typing waves it off")
        }
    }

    /// The text view hands back an NSString-backed string, which SwiftUI
    /// compares character by character on every key: a big paste stalled
    /// typing. A native copy compares as fast as memory.
    var native: Binding<String> {
        Binding(get: { text }, set: { var s = $0; s.makeContiguousUTF8(); text = s })
    }

    /// The editor's height: the text laid out at the same width, then clamped.
    /// The NSTextView's own size only ever grew, so deleting text left a gap.
    /// Its first 4,000 characters are enough (more always fill `maxHeight`):
    /// laying out a whole big paste on every key stalled typing.
    var sizer: some View {
        let head = String(text.prefix(4000))
        return Text(head.isEmpty || head.hasSuffix("\n") ? head + " " : head)
            .font(T.ui(fontSize))
            .padding(.horizontal, 5.z)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .fixedSize(horizontal: false, vertical: true)
            .hidden()
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured.v = $0 }
    }

    func bind(_ items: [TriggerItem]) {
        ctl.items = items
        ctl.choose = { item in choose(item) }
        ctl.attach = attach
        ctl.onReturn = onReturn
        ctl.suggestion = suggestion
        ctl.onSuggestion = onSuggestion
        // Only when it is out of range: a @Published set always redraws, so
        // resetting 0 to 0 with no menu open re-ran this body in a loop.
        if ctl.highlight > 0, ctl.highlight >= items.count { DispatchQueue.main.async { ctl.highlight = 0 } }
    }

    func menu(_ t: Trigger, _ items: [TriggerItem]) -> some View {
        TriggerMenu(trigger: t, items: items, highlight: ctl.highlight,
                    loading: t.kind == .file && data.loadingFiles.contains(source.filesKey),
                    error: t.kind == .file ? data.fileErrors[source.filesKey] ?? "" : "",
                    root: data.files[source.filesKey]?.root ?? "",
                    pick: { choose($0) }, hover: { ctl.highlight = $0 })
    }

    // MARK: detection

    var textView: NSTextView? {
        guard let tv = NSApp.keyWindow?.firstResponder as? NSTextView, tv.string == text else { return nil }
        return tv
    }

    func detect() {
        let ns = text as NSString
        var cursor = ns.length
        if let tv = textView { cursor = min(tv.selectedRange().location, ns.length) }
        let prefix = ns.substring(to: cursor) as NSString
        let ws = prefix.rangeOfCharacter(from: .whitespacesAndNewlines, options: .backwards)
        let start = ws.location == NSNotFound ? 0 : ws.location + 1
        let token = prefix.substring(from: start)
        var kind: TriggerKind? = nil
        if token.hasPrefix("@") { kind = .file }
        else if token.hasPrefix("#") && !token.hasPrefix("##") { kind = .session }
        else if token.hasPrefix("/") && start == 0 { kind = .command }
        guard let kind, token != ctl.suppressed else {
            if ctl.active != nil { withAnimation(M.snappy) { ctl.active = nil } }
            if !token.hasPrefix("@") && !token.hasPrefix("#") && !token.hasPrefix("/") { ctl.suppressed = "" }
            return
        }
        let t = Trigger(kind: kind, query: String(token.dropFirst()), range: NSRange(location: start, length: cursor - start), token: token)
        if ctl.active?.kind != t.kind || ctl.active?.query != t.query { ctl.highlight = 0 }
        if ctl.active == nil { withAnimation(M.snappy) { ctl.active = t } } else { ctl.active = t }
        if kind == .file { Task { await data.loadFiles(source.filesKey, path: source.filesPath) } }
        if kind == .command, case .project(let p) = source { Task { await data.loadCommands(project: p) } }
    }

    func choose(_ item: TriggerItem) {
        guard let t = ctl.active else { return }
        insert(item.insert, over: t.range)
        ctl.suppressed = ""
        withAnimation(M.snappy) { ctl.active = nil }
        if let s = item.session {
            Task {
                guard let r = try? await API.get("/api/runs/\(API.q(s.id))/reference") else { return model.say("Couldn't read that session", bad: true) }
                attach(Attachment(id: "session-\(s.id)", kind: .session, name: s.title, path: r["path"].string))
            }
        }
    }

    func insert(_ s: String, over range: NSRange) {
        if let tv = textView, NSMaxRange(range) <= (tv.string as NSString).length {
            tv.insertText(s, replacementRange: range)
        } else if NSMaxRange(range) <= (text as NSString).length {
            text = (text as NSString).replacingCharacters(in: range, with: s)
        }
    }

    // MARK: items

    func items(for t: Trigger) -> [TriggerItem] {
        switch t.kind {
        case .file: return fileItems(t.query)
        case .session: return sessionItems(t.query)
        case .command: return commandItems(t.query)
        }
    }

    func fileItems(_ q: String) -> [TriggerItem] {
        guard let idx = data.files[source.filesKey] else { return [] }
        let qb = Array(q.lowercased().utf8)
        var scored: [(ComposerData.FileIndex.Entry, Int)] = []
        if qb.isEmpty {
            scored = idx.entries.filter { !$0.path.dropLast($0.dir ? 1 : 0).contains("/") }.map { ($0, $0.dir ? 1 : 0) }
        } else {
            for e in idx.entries {
                guard var s = Fuzzy.score(qb, e.bytes) else { continue }
                if let b = Fuzzy.score(qb, e.base) { s += 40 + b }
                if e.dir { s -= 5 }
                scored.append((e, s))
            }
        }
        scored.sort { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0.path.count < $1.0.path.count }
        return scored.prefix(60).map { e, _ in
            let p = e.dir ? String(e.path.dropLast()) : e.path
            let base = URL(fileURLWithPath: p).lastPathComponent
            let dir = (p as NSString).deletingLastPathComponent
            return TriggerItem(id: e.path, lead: .file(p, folder: e.dir), title: base + (e.dir ? "/" : ""), subtitle: dir.isEmpty ? "" : dir, insert: "@\(e.path) ")
        }
    }

    func sessionItems(_ q: String) -> [TriggerItem] {
        let pool = model.sessions.filter { $0.id != exclude }
        let ranked: [Session]
        if q.isEmpty {
            ranked = pool.sorted { $0.updatedAt > $1.updatedAt }
        } else {
            ranked = pool.compactMap { s -> (Session, Int)? in
                let a = Fuzzy.score(q, s.title).map { $0 + 30 }
                let b = Fuzzy.score(q, s.issueKey)
                let c = s.text.lowercased().contains(q.lowercased()) ? 5 : nil
                let best = [a, b, c].compactMap { $0 }.max()
                return best.map { (s, $0) }
            }
            .sorted { $0.1 > $1.1 }.map(\.0)
        }
        return ranked.prefix(30).map { s in
            let key = s.issueKey
            let tag = key.isEmpty ? String(s.title.lowercased().replacingOccurrences(of: #"[^a-z0-9]+"#, with: "-", options: .regularExpression).trimmingCharacters(in: CharacterSet(charactersIn: "-")).prefix(32)) : key
            let agent = s.isOrchestrator ? model.defaultAgent(project: s.project, orchestrator: true) : AgentKind.of(s.j["agent"].nonEmpty ?? model.defaultAgent(project: s.project).rawValue)
            let bits = [key, s.isOrchestrator ? "Orchestrator" : s.status.label, model.project(s.project)?.name ?? "", Fmt.ago(s.updatedAt)].filter { !$0.isEmpty }
            return TriggerItem(id: s.id, lead: .session(s), title: s.title, subtitle: bits.joined(separator: " · "), trailing: agent.rawValue, insert: "#\(tag.isEmpty ? s.id : tag) ", session: s)
        }
    }

    func commandItems(_ q: String) -> [TriggerItem] {
        let all: [JSON]
        if case .project(let p) = source { all = data.commands[p] ?? [] } else { all = model.commands }
        let rank: (JSON) -> Int = { c in
            switch c["source"].string {
            case "skill": return c["scope"].string == "project" ? 0 : 1
            case "command": return 1
            case "built-in": return 2
            default: return 3
            }
        }
        let hits: [JSON]
        if q.isEmpty {
            hits = all.sorted { rank($0) != rank($1) ? rank($0) < rank($1) : $0["name"].string < $1["name"].string }
        } else {
            hits = all.compactMap { c -> (JSON, Int)? in
                let n = Fuzzy.score(q, c["name"].string).map { $0 + 50 }
                let d = c["description"].string.lowercased().contains(q.lowercased()) ? 1 : nil
                return (n ?? d).map { (c, $0) }
            }
            .sorted { $0.1 > $1.1 }.map(\.0)
        }
        return hits.prefix(60).map { c in
            let src = c["source"].string
            let icon = src == "built-in" ? "command" : src == "plugin" ? "puzzlepiece.extension" : src == "command" ? "terminal" : "graduationcap"
            let tint = src == "built-in" ? T.text2 : src == "plugin" ? T.purple : T.yellow
            let scope = c["scope"].string
            return TriggerItem(id: c["name"].string, lead: .symbol(icon, tint), title: "/" + c["name"].string, subtitle: c["description"].string,
                               trailing: [c["hint"].string.count < 28 ? c["hint"].string : "", scope == "built-in" ? "" : scope].filter { !$0.isEmpty }.joined(separator: "  "),
                               mono: true, insert: "/\(c["name"].string) ")
        }
    }
}

struct TriggerMenu: View {
    let trigger: Trigger
    let items: [TriggerItem]
    let highlight: Int
    let loading: Bool
    var error = ""
    let root: String
    let pick: (TriggerItem) -> Void
    let hover: (Int) -> Void

    var title: String {
        switch trigger.kind {
        case .file: return root.isEmpty ? "Files" : "Files in \(URL(fileURLWithPath: root).lastPathComponent)"
        case .session: return "Reference a session"
        case .command: return "Skills & commands"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6.z) {
                Image(systemName: trigger.kind.icon).font(T.ui(11, .semibold)).foregroundStyle(T.accent)
                Text(title).font(T.ui(11.5, .semibold)).foregroundStyle(T.text2)
                if !trigger.query.isEmpty { Text(trigger.query).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1) }
                Spacer()
                if loading { ProgressView().controlSize(.mini.z) }
                Text(verbatim: "\(items.count)\(items.count >= 60 ? "+" : "")").font(T.ui(10.5)).foregroundStyle(T.text3).monospacedDigit()
            }
            .padding(.horizontal, 12.z).frame(height: 32.z)
            Hairline()
            if items.isEmpty {
                Text(loading ? "Indexing files…" : !error.isEmpty ? "Can't list this folder: \(error)" : trigger.kind == .session ? "No other sessions match" : "No matches").font(T.ui(12)).foregroundStyle(T.text3)
                    .frame(maxWidth: .infinity).padding(.vertical, 18.z)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { i, it in
                                Button { pick(it) } label: { row(it, on: i == highlight) }
                                    .buttonStyle(.plain)
                                    .onHover { if $0 { hover(i) } }
                            }
                        }
                        .padding(4.z)
                    }
                    .scrollIndicators(.never)
                    .frame(height: min(CGFloat(items.count) * 39 + 8, 290).z)
                    .onChange(of: highlight) { if items.indices.contains(highlight) { proxy.scrollTo(items[highlight].id) } }
                }
            }
            Hairline()
            KeyHints(hints: [("↑↓", "navigate"), ("↩", trigger.kind == .session ? "reference" : "insert"), ("esc", "dismiss")])
                .padding(.horizontal, 12.z).frame(height: 28.z)
        }
        // Never wider than the composer it opens from (a narrow pane, a zoomed page).
        .frame(maxWidth: 500.z)
        .background(T.raised, in: RoundedRectangle(cornerRadius: 11.z, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 11.z, style: .continuous).stroke(T.rim, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 11.z, style: .continuous))
        .shadow(color: T.shade.opacity(0.45), radius: 22, y: 8)
    }

    func row(_ it: TriggerItem, on: Bool) -> some View {
        PickRow(title: it.title, subtitle: it.subtitle, mono: it.mono, highlighted: on, height: 38) {
            switch it.lead {
            case .symbol(let s, let c): Image(systemName: s).font(T.ui(12, .medium)).foregroundStyle(c)
            case .file(let path, let folder): FileGlyph(name: path, folder: folder, size: 16)
            case .session(let s): SessionIcon(session: s, size: 13)
            }
        } trail: {
            if it.session != nil {
                AgentMark(agent: AgentKind.of(it.trailing), size: 15)
            } else if !it.trailing.isEmpty {
                Text(it.trailing).font(T.ui(10.5)).foregroundStyle(T.text3).lineLimit(1)
            }
        }
    }
}
