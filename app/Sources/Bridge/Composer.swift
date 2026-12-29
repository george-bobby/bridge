import AppKit
import SwiftUI

// The composer's pieces, shared by the chat composer and the New task page:
// the agent + model picker, the access-mode picker, the context meter with
// its compact action, and the prompt editor whose `@` / `#` / `/` menus list
// files, sessions and skills.

// MARK: - Data

/// Files and commands the composers look up, kept across composers so a
/// second `@` in the same folder is instant.
@MainActor
final class ComposerData: ObservableObject {
    static let shared = ComposerData()

    struct FileIndex {
        let root: String
        let entries: [Entry]
        let at: Date
        struct Entry {
            let path: String
            let dir: Bool
            let bytes: [UInt8]
            let base: [UInt8]
        }
    }

    @Published var files: [String: FileIndex] = [:]
    @Published var loadingFiles: Set<String> = []
    @Published var fileErrors: [String: String] = [:]
    @Published var commands: [String: [JSON]] = [:]
    /// Snapshot hook: which picker to open ("model", "access", "context").
    @Published var snapshotOpen = ""

    func loadFiles(_ key: String, path: String) async {
        if let f = files[key], Date().timeIntervalSince(f.at) < 30 { return }
        guard !loadingFiles.contains(key) else { return }
        loadingFiles.insert(key)
        defer { loadingFiles.remove(key) }
        let j: JSON
        do { j = try await API.get(path) } catch {
            fileErrors[key] = error.localizedDescription
            return
        }
        fileErrors[key] = nil
        let dirs = j["dirs"].array.map { FileIndex.Entry(path: $0.string + "/", dir: true, bytes: Array($0.string.lowercased().utf8), base: Array(URL(fileURLWithPath: $0.string).lastPathComponent.lowercased().utf8)) }
        let fs = j["files"].array.map { f -> FileIndex.Entry in
            let s = f.string
            return FileIndex.Entry(path: s, dir: false, bytes: Array(s.lowercased().utf8), base: Array((s.split(separator: "/").last.map(String.init) ?? s).lowercased().utf8))
        }
        if files[key] == nil, files.count >= 8, let oldest = files.min(by: { $0.value.at < $1.value.at })?.key { files[oldest] = nil }
        files[key] = FileIndex(root: j["root"].string, entries: fs + dirs, at: Date())
    }

    /// Like the file index: read again once it's 30 seconds old, so a skill
    /// added or removed meanwhile shows on the next `/`.
    func loadCommands(project: String) async {
        if let at = commandsAt[project], Date().timeIntervalSince(at) < 30 { return }
        commandsAt[project] = Date()
        commands[project] = (try? await API.get("/api/commands?project=\(API.q(project))"))?["commands"].array ?? []
    }
    private var commandsAt: [String: Date] = [:]

    /// ⇧⌘R: the next `@` or `/` reads its folder's files and commands again.
    func forget() {
        files = [:]
        commands = [:]
        commandsAt = [:]
    }
}

/// Subsequence matching with bonuses for runs and word starts, the way
/// editors' quick-open ranks: `expjs` finds `src/api/export.js`.
enum Fuzzy {
    static func score(_ q: [UInt8], _ s: [UInt8]) -> Int? {
        if q.isEmpty { return 0 }
        var qi = 0, score = 0, last = -2, first = -1
        var i = 0
        while i < s.count && qi < q.count {
            if s[i] == q[qi] {
                if first < 0 { first = i }
                var b = 1
                if i == last + 1 { b += 6 }
                if i == 0 || [47, 95, 45, 46, 32].contains(s[i - 1]) { b += 5 }
                score += b
                last = i
                qi += 1
            }
            i += 1
        }
        guard qi == q.count else { return nil }
        return score * 8 - s.count / 4 - first
    }

    static func score(_ q: String, _ s: String) -> Int? { score(Array(q.lowercased().utf8), Array(s.lowercased().utf8)) }
}

// MARK: - Search field with list keys

/// A borderless text field that hands ↑ ↓ ↩ ⇥ and esc to its list, and
/// ← → (`onSide`) once the caret can't move further that way.
struct PickerField: NSViewRepresentable {
    var placeholder: String
    @Binding var text: String
    var onMove: (Int) -> Void = { _ in }
    var onSubmit: () -> Void = {}
    var onCancel: () -> Void = {}
    var onTab: (Bool) -> Void = { _ in }
    var onSide: ((Bool) -> Void)? = nil

    func makeNSView(context: Context) -> NSTextField {
        let f = NSTextField()
        f.isBordered = false
        f.drawsBackground = false
        f.focusRingType = .none
        f.font = .systemFont(ofSize: 13.z)
        f.placeholderString = placeholder
        f.usesSingleLineMode = true
        f.cell?.lineBreakMode = .byTruncatingTail
        f.delegate = context.coordinator
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { f.window?.makeFirstResponder(f) }
        return f
    }

    func updateNSView(_ f: NSTextField, context: Context) {
        context.coordinator.parent = self
        if f.stringValue != text { f.stringValue = text }
        if f.font?.pointSize != 13.z { f.font = .systemFont(ofSize: 13.z) }
        f.placeholderString = placeholder
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: PickerField
        init(_ p: PickerField) { parent = p }
        func controlTextDidChange(_ n: Notification) {
            if let f = n.object as? NSTextField { parent.text = f.stringValue }
        }
        func control(_ control: NSControl, textView: NSTextView, doCommandBy sel: Selector) -> Bool {
            let caret = textView.selectedRange()
            switch sel {
            case #selector(NSResponder.moveLeft(_:)) where parent.onSide != nil && caret == NSRange(location: 0, length: 0): parent.onSide?(false)
            case #selector(NSResponder.moveRight(_:)) where parent.onSide != nil && caret == NSRange(location: (textView.string as NSString).length, length: 0): parent.onSide?(true)
            case #selector(NSResponder.moveUp(_:)): parent.onMove(-1)
            case #selector(NSResponder.moveDown(_:)): parent.onMove(1)
            case #selector(NSResponder.insertNewline(_:)): parent.onSubmit()
            case #selector(NSResponder.cancelOperation(_:)): parent.onCancel()
            case #selector(NSResponder.insertTab(_:)): parent.onTab(true)
            case #selector(NSResponder.insertBacktab(_:)): parent.onTab(false)
            default: return false
            }
            return true
        }
    }
}

// MARK: - Shared rows

/// One row of a picker: leading mark, title over a hint, trailing detail,
/// a checkmark on the current choice, and a highlight that follows keys and hover.
struct PickRow<Lead: View, Trail: View>: View {
    let title: String
    var subtitle = ""
    var mono = false
    var checked = false
    var highlighted = false
    var dim = false
    var height: CGFloat = 40
    @ViewBuilder var lead: () -> Lead
    @ViewBuilder var trail: () -> Trail

    var body: some View {
        HStack(spacing: 10.z) {
            lead().frame(width: 20.z)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(mono ? T.mono(12.5, .medium) : T.ui(13, .medium)).foregroundStyle(dim ? T.text3 : T.text).lineLimit(1)
                if !subtitle.isEmpty { Text(subtitle).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail) }
            }
            Spacer(minLength: 8.z)
            trail()
            Image(systemName: "checkmark").font(T.ui(11, .bold)).foregroundStyle(T.accent)
                .opacity(checked ? 1 : 0).frame(width: 14.z)
        }
        .padding(.horizontal, 10.z)
        .frame(height: height.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
    }
}

struct SectionLabel: View {
    let text: String
    var agent: AgentKind? = nil
    var count: Int? = nil
    var body: some View {
        HStack(spacing: 6.z) {
            if let agent { AgentMark(agent: agent, size: 12) }
            Text(text.uppercased()).font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text3)
            if let count { Text(verbatim: "\(count)").font(T.ui(10.5)).foregroundStyle(T.text3.opacity(0.8)).monospacedDigit() }
            Spacer()
        }
        .padding(.horizontal, 10.z).padding(.top, 10.z).padding(.bottom, 4.z)
    }
}

/// A key as a keycap: the pickers' hints, the send modes' keys.
struct KeyCap: View {
    let key: String
    var body: some View {
        Text(key).font(T.ui(10.5, .semibold)).foregroundStyle(T.text2)
            .padding(.horizontal, 4.z).frame(minWidth: 16.z, minHeight: 16.z)
            .background(RoundedRectangle(cornerRadius: 4.z).fill(T.hover))
    }
}

struct KeyHints: View {
    let hints: [(String, String)]
    var body: some View {
        HStack(spacing: 12.z) {
            ForEach(hints, id: \.0) { k, v in
                HStack(spacing: 4.z) {
                    KeyCap(key: k)
                    Text(v).font(T.ui(11)).foregroundStyle(T.text3)
                }
            }
            Spacer()
        }
    }
}

/// The trigger chip the pickers open from.
struct PickerChip<Lead: View>: View {
    let text: String
    var detail = ""
    var warn = false
    var open = false
    @ViewBuilder var lead: () -> Lead
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(spacing: 6.z) {
            lead()
            if !text.isEmpty { Text(text).font(T.ui(12, .medium)).lineLimit(1) }
            if !detail.isEmpty { Text(detail).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1) }
            Image(systemName: "chevron.down").font(T.ui(8, .bold)).foregroundStyle(T.text3)
                .rotationEffect(.degrees(open ? 180 : 0))
        }
        .foregroundStyle(warn ? T.orange : T.text2)
        .padding(.horizontal, 8.z).frame(height: B.regular.z)
        .background(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).fill(open ? T.selected : hover.v ? T.hover : .clear))
        .overlay(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).stroke(warn ? T.orange.opacity(0.35) : .clear, lineWidth: 1))
        .contentShape(Rectangle())
        .hoverBox(hover)
        .animation(M.snappy, value: open)
    }
}

// MARK: - Agent + model picker

struct ModelItem: Identifiable, Hashable {
    /// How Cursor or Devin runs one effort, speed and window of a model: an id of its own.
    struct Variant: Hashable {
        let id: String
        let effort: String
        let fast: Bool
        var window = 0.0
    }
    let agent: AgentKind
    let modelId: String
    let label: String
    let hint: String
    /// The thinking levels it offers; nil when the catalog doesn't say.
    let efforts: [String]?
    /// The level it runs at by default, when known.
    var effort = ""
    var fast = false
    var variants: [Variant] = []
    var group = ""
    /// Its context windows, standard then largest, when it runs in more than one.
    var windows: [Double] = []
    var id: String { agent.rawValue + "/" + modelId }

    init(agent: AgentKind, modelId: String, label: String, hint: String, efforts: [String]?, fast: Bool = false) {
        self.agent = agent
        self.modelId = modelId
        self.label = label
        self.hint = hint
        self.efforts = efforts
        self.fast = fast
    }

    init(agent: AgentKind, json m: JSON) {
        self.init(agent: agent, modelId: m["id"].string, label: m["label"].nonEmpty ?? m["id"].string, hint: m["hint"].nonEmpty ?? m["id"].string,
                  efforts: m["efforts"].isNull ? nil : m["efforts"].array.map(\.string), fast: m["fast"].bool)
        effort = m["effort"].string
        variants = m["variants"].array.map { Variant(id: $0["id"].string, effort: $0["effort"].string, fast: $0["fast"].bool, window: $0["window"].double) }
        group = m["group"].string
        windows = m["windows"].array.map(\.double)
    }

    /// The window a chat's choice comes to: its largest unless "standard", 0 when it has one.
    func window(_ choice: String) -> Double { windows.count > 1 ? (choice == "standard" ? windows[0] : windows[windows.count - 1]) : 0 }
    /// The window a chat runs in on this model: on one of its variants by that
    /// variant's own id (`chosen`), the variant's, whatever the chat's choice says.
    func runsIn(_ choice: String, chosen: String, ran: Variant) -> String {
        guard chosen != modelId else { return choice }
        return windows.count > 1 && ran.window > 0 && ran.window == windows[0] ? "standard" : ""
    }

    /// What a chat's effort, fast mode and window come to on this model, as the
    /// server runs them (agents.js `tune`): the nearest level it offers, fast
    /// only where it has it, on Cursor and Devin the variant that runs them. A
    /// chat on one of its variants by that variant's own id (`chosen`) runs it as it is.
    func tuned(_ effort: String, _ fast: Bool, window choice: String = "", chosen: String) -> Variant {
        guard !variants.isEmpty else {
            // A Claude alias listed without levels: what `--effort` takes.
            guard let offered = efforts ?? (agent == .claude ? Effort.levels : nil) else { return Variant(id: modelId, effort: effort, fast: fast && self.fast) }
            return Variant(id: modelId, effort: Effort.clamp(effort, offered), fast: fast && self.fast)
        }
        if chosen != modelId, let own = variants.first(where: { $0.id == chosen }) { return own }
        let e = Effort.clamp(effort, efforts ?? [])
        let want = e.isEmpty ? self.effort : e
        let size = window(choice)
        func at(_ f: Bool) -> Variant? {
            variants.first { $0.fast == f && $0.effort == want && (size == 0 || $0.window == size) } ?? (e.isEmpty ? variants.first { $0.fast == f && $0.effort.isEmpty && (size == 0 || $0.window == size) } : nil)
        }
        if fast && self.fast, let v = at(true) { return v }
        return (e.isEmpty && size == 0 ? nil : at(false)) ?? Variant(id: modelId, effort: self.effort, fast: false)
    }

    /// What its row's tooltip says it offers.
    var offers: String {
        let levels = efforts.map { $0.isEmpty ? "No thinking levels" : "Thinking: " + $0.map(Effort.label).joined(separator: ", ") } ?? "Thinking levels unknown"
        return fast ? "\(levels) · Fast mode" : levels
    }
}

extension AppModel {
    func modelItems(_ agent: AgentKind) -> [ModelItem] {
        let rows = models(for: agent).map { ModelItem(agent: agent, json: $0) }
        return agent == .claude ? rows : [defaultModel(agent, rows)] + rows
    }

    /// Whatever the CLI is set to, which could be any of its models: only what
    /// they all offer. Cursor and Devin run those as model ids, so it has none.
    func defaultModel(_ agent: AgentKind, _ rows: [ModelItem]) -> ModelItem {
        let codex = agent == .codex
        let common = codex ? Effort.order.filter { e in rows.allSatisfy { $0.efforts?.contains(e) ?? false } } : []
        return ModelItem(agent: agent, modelId: "", label: "Default", hint: "Whatever \(agent.label) is set to", efforts: common, fast: codex && !rows.isEmpty && rows.allSatisfy(\.fast))
    }

    /// The row a chat's model is: by its own id, or one of its variants'. Read
    /// on every composer render, so it builds only that row.
    func modelItem(_ agent: AgentKind, _ id: String) -> ModelItem? {
        if id.isEmpty && agent != .claude { return defaultModel(agent, agent == .codex ? models(for: agent).map { ModelItem(agent: agent, json: $0) } : []) }
        let rows = models(for: agent)
        let row = rows.first { $0["id"].string == id } ?? rows.first { $0["variants"].array.contains { $0["id"].string == id } }
        return row.map { ModelItem(agent: agent, json: $0) }
    }

    func modelLabel(_ agent: AgentKind, _ id: String) -> String {
        if id.isEmpty { return agent == .claude ? "Default" : agent.label }
        return modelItem(agent, id)?.label ?? id
    }
}

enum Effort {
    /// Every level, lightest first (server/agents.js EFFORTS).
    static let order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
    /// What Settings offers as the default: `claude --effort`'s levels.
    static let levels = ["low", "medium", "high", "xhigh", "max"]
    static func label(_ e: String) -> String {
        switch e {
        case "": return "Auto"
        case "none": return "Off"
        case "xhigh": return "X-High"
        default: return e.prefix(1).uppercased() + e.dropFirst()
        }
    }

    /// The level in `offered` nearest to `e`: itself, else the closest lighter one, else the lightest.
    static func clamp(_ e: String, _ offered: [String]) -> String {
        guard !e.isEmpty, !offered.isEmpty else { return "" }
        if offered.contains(e) { return e }
        let rank = { (x: String) in order.firstIndex(of: x) ?? -1 }
        let sorted = offered.sorted { rank($0) < rank($1) }
        return sorted.last { rank($0) < rank(e) } ?? sorted[0]
    }

    /// A search word that names a level ("max", "x-high", "off").
    static func named(_ w: String) -> String? {
        switch w {
        case "off", "none": return "none"
        case "med": return "medium"
        case "x-high", "xhigh", "extra-high": return "xhigh"
        default: return order.contains(w) ? w : nil
        }
    }

    /// The chip's detail: "Max · Fast".
    static func detail(_ e: String, _ fast: Bool) -> String {
        [e.isEmpty ? nil : label(e), fast ? "Fast" : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Agent and model in one chip, picked together from one panel: provider
/// tabs, search across every model each CLI lists, the thinking level and fast mode.
struct AgentModelPicker: View {
    @Environment(AppModel.self) var model
    let agent: AgentKind
    let modelId: String
    let effort: String
    let fast: Bool
    /// "" its largest context window, "standard" its standard one.
    let window: String
    /// An agent and model, with the opts a search named along with it ("opus max fast").
    let pick: (AgentKind, String, [String: Any]) -> Void
    /// Effort or fast mode changed: the opts to set.
    let tune: ([String: Any]) -> Void
    /// A narrow composer: the model without its effort.
    var compact = false
    /// The narrowest: the agent's mark alone, the model in the tooltip.
    var bare = false
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    /// The chip's model name and its detail: effort, fast mode, a standard window.
    static func labels(_ model: AppModel, _ agent: AgentKind, _ modelId: String, effort: String, fast: Bool, window: String) -> (label: String, detail: String) {
        let item = model.modelItem(agent, modelId)
        let ran = item?.tuned(effort, fast, window: window, chosen: modelId) ?? .init(id: modelId, effort: effort, fast: fast)
        // Auto shows nothing, even where the model's default level is known; a
        // window shows only when it's the standard one of a model with a larger.
        let size = item.map { $0.runsIn(window, chosen: modelId, ran: ran) == "standard" ? $0.window("standard") : 0 } ?? 0
        let detail = [Effort.detail(effort.isEmpty && item?.modelId == modelId ? "" : ran.effort, ran.fast), size > 0 ? Fmt.tokens(Int(size)) : ""].filter { !$0.isEmpty }.joined(separator: " · ")
        return (model.modelLabel(agent, modelId), detail)
    }

    static func chip(_ agent: AgentKind, label: String, detail: String, open: Bool = false) -> some View {
        PickerChip(text: label, detail: detail, open: open) {
            HStack(spacing: 4.z) {
                AgentMark(agent: agent, size: 15)
                if agent != .claude { Image(systemName: "shield.slash").font(T.ui(9.5)).foregroundStyle(T.orange) }
            }
        }
    }

    var body: some View {
        let (label, detail) = Self.labels(model, agent, modelId, effort: effort, fast: fast, window: window)
        Button { open.v.toggle() } label: {
            Self.chip(agent, label: bare ? "" : label, detail: compact ? "" : detail, open: open.v)
        }
        .buttonStyle(Pressable())
        .accessibilityLabel("\(agent.label) · \(label)\(detail.isEmpty ? "" : " · \(detail)")")
        .help("\(agent.label) · \(label)\(detail.isEmpty ? "" : " · \(detail)"). \(agent.hint)")
        .popover(isPresented: $open.v, arrowEdge: .top) {
            ModelPanel(agent: agent, modelId: modelId, effort: effort, fast: fast, window: window, pick: { a, m, o in open.v = false; pick(a, m, o) }, tune: tune, close: { open.v = false })
                .environment(model)
        }
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen.hasPrefix("model") { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }
}

struct ModelPanel: View {
    @Environment(AppModel.self) var model
    let agent: AgentKind
    let modelId: String
    let effort: String
    let fast: Bool
    let window: String
    let pick: (AgentKind, String, [String: Any]) -> Void
    let tune: ([String: Any]) -> Void
    let close: () -> Void
    /// Off in Settings › Projects: the agent and model alone (thinking, fast mode
    /// and the window are each chat's), no row checked while it follows Settings.
    var tuning = true
    var checks = true
    @StateObject private var query = Box("")
    @StateObject private var tab = Box("")
    @StateObject private var hi = Box(0)
    @ObservedObject private var data = ComposerData.shared

    enum Entry: Identifiable {
        case header(String, AgentKind?, Int?)
        case item(Int, ModelItem)
        case empty(AgentKind)
        var id: String {
            switch self {
            case .header(let t, let a, _): return "h-\(a?.rawValue ?? "")-\(t)"
            case .item(_, let m): return m.id
            case .empty(let a): return "e-\(a.rawValue)"
            }
        }
    }

    static let tabOrder = ["all"] + AgentKind.allCases.map(\.rawValue)
    var providers: [AgentKind] { tab.v == "all" ? AgentKind.allCases : [AgentKind.of(tab.v)] }

    /// The search, less the words that name a level or fast mode ("opus max
    /// fast"): those are set along with the model picked.
    var intent: (query: String, opts: [String: Any]) {
        var rest: [String] = []
        var opts: [String: Any] = [:]
        let words = query.v.lowercased().replacingOccurrences(of: "extra high", with: "xhigh").split(separator: " ").map(String.init)
        for w in words {
            if w == "fast" { opts["fast"] = true } else if let e = Effort.named(w) { opts["effort"] = e } else { rest.append(w) }
        }
        return (rest.joined(separator: " "), opts)
    }

    /// Rows to show and the selectable items among them, in order.
    func build() -> ([Entry], [ModelItem]) {
        let q = Array(intent.query.utf8)
        var entries: [Entry] = []
        var items: [ModelItem] = []
        for a in providers {
            guard model.installed(a) else {
                if tab.v != "all" { entries.append(.empty(a)) }
                continue
            }
            var hits = model.modelItems(a)
            if !q.isEmpty {
                hits = hits.compactMap { m -> (ModelItem, Int)? in
                    let s = max(Fuzzy.score(q, Array(m.label.lowercased().utf8)).map { $0 + 20 } ?? Int.min, Fuzzy.score(q, Array(m.modelId.lowercased().utf8)) ?? Int.min)
                    return s == Int.min ? nil : (m, s)
                }
                .sorted { $0.1 > $1.1 }.map(\.0)
            }
            if hits.isEmpty { continue }
            if tab.v == "all" {
                entries.append(.header(a.label, a, hits.count))
                for m in hits.prefix(q.isEmpty ? 8 : 40) { entries.append(.item(items.count, m)); items.append(m) }
            } else {
                // Each group once, in the order its first model comes: a list
                // that interleaved them headed a group twice, two rows with one id.
                let groups = hits.reduce(into: [String]()) { if !$0.contains($1.group) { $0.append($1.group) } }
                if q.isEmpty { hits = groups.flatMap { g in hits.filter { $0.group == g } } }
                var group = "\u{0}"
                for m in hits {
                    if q.isEmpty && m.group != group && !m.group.isEmpty { entries.append(.header(m.group, nil, nil)) }
                    group = m.group
                    entries.append(.item(items.count, m))
                    items.append(m)
                }
            }
        }
        return (entries, items)
    }

    var body: some View {
        let (entries, items) = build()
        VStack(spacing: 0) {
            HStack(spacing: 8.z) {
                Image(systemName: "magnifyingglass").font(T.ui(12, .medium)).foregroundStyle(T.text3)
                PickerField(placeholder: tab.v == "all" ? "Search every agent's models…" : "Search \(AgentKind.of(tab.v).label) models…", text: $query.v,
                            onMove: { d in move(d, items.count) },
                            onSubmit: { if items.indices.contains(hi.v) { choose(items[hi.v]) } },
                            onCancel: close,
                            onTab: { fwd in cycle(fwd) },
                            onSide: { fwd in cycle(fwd) })
                    .frame(height: 20.z)
            }
            .padding(.horizontal, 12.z).frame(height: 44.z)
            tabs.padding(.horizontal, 10.z).padding(.bottom, 8.z)
            Hairline()
            list(entries, items)
            Hairline()
            if tuning {
                ModelTuning(item: model.modelItem(agent, modelId), agent: agent, modelId: modelId, effort: effort, fast: fast, window: window, tune: tune)
                Hairline()
            }
            KeyHints(hints: [("↑↓", "model"), ("←→", "agent"), ("↩", "select"), ("esc", "close")])
                .padding(.horizontal, 12.z).frame(height: 32.z)
        }
        .frame(width: 460.z)
        .background(T.raised)
        .onAppear {
            let shot = data.snapshotOpen.split(separator: "-").dropFirst().first.map(String.init)
            tab.v = shot.flatMap { Self.tabOrder.contains($0) ? $0 : nil } ?? agent.rawValue
            hi.v = current
        }
        .onChange(of: query.v) { hi.v = 0 }
        .onChange(of: tab.v) { hi.v = current }
    }

    /// Where the chat's model is in the list, so ↑ ↓ start from it; else the top.
    var current: Int {
        let id = model.modelItem(agent, modelId)?.id
        return build().1.firstIndex { $0.id == id } ?? 0
    }

    var tabs: some View {
        HStack(spacing: 2.z) {
            tabButton("all", label: "All", mark: nil)
            ForEach(AgentKind.allCases) { a in tabButton(a.rawValue, label: a.label, mark: a) }
            Spacer()
        }
    }

    func tabButton(_ id: String, label: String, mark: AgentKind?) -> some View {
        let on = tab.v == id
        let installed = mark.map { model.installed($0) } ?? true
        return Button { withAnimation(M.snappy) { tab.v = id } } label: {
            HStack(spacing: 5.z) {
                if let mark { AgentMark(agent: mark, size: 13).saturation(installed ? 1 : 0).opacity(installed ? 1 : 0.5) }
                Text(label).font(T.ui(12, .medium))
                if let mark, mark == agent { Circle().fill(T.accent).frame(width: 4.z, height: 4.z) }
            }
            .foregroundStyle(on ? T.text : T.text2)
            .padding(.horizontal, 9.z).frame(height: 26.z)
            .background(RoundedRectangle(cornerRadius: 6.z, style: .continuous).fill(on ? T.selected : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(mark.map { installed ? "\($0.label): \(model.models(for: $0).count) models" : "\($0.label) isn't installed" } ?? "Every agent")
    }

    func list(_ entries: [Entry], _ items: [ModelItem]) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    if items.isEmpty && !entries.contains(where: { if case .empty = $0 { return true }; return false }) { noRows }
                    ForEach(entries) { e in entryView(e).id(e.id) }
                }
                .padding(6.z)
            }
            .scrollIndicators(.never)
            .frame(height: min(340, max(120, entries.reduce(CGFloat(12)) { h, e in
                if case .item = e { return h + 41 }
                if case .empty = e { return h + 170 }
                return h + 30
            })))
            .onChange(of: hi.v) { if items.indices.contains(hi.v) { proxy.scrollTo(items[hi.v].id) } }
        }
    }

    /// No rows: the catalog is on its way, failed, or nothing matches.
    @ViewBuilder var noRows: some View {
        if model.agentCatalog.isNull && !model.agentCatalogError.isEmpty {
            LoadError(title: "Couldn't load the models", message: model.agentCatalogError, compact: true) { Task { await model.loadAgents() } }
                .padding(6.z)
        } else {
            Text(model.agentCatalog.isNull ? "Loading models…" : "No models match \"\(intent.query)\"").font(T.ui(12.5)).foregroundStyle(T.text3)
                .frame(maxWidth: .infinity).padding(.vertical, 30.z)
        }
    }

    @ViewBuilder func entryView(_ e: Entry) -> some View {
        switch e {
        case .header(let t, let a, let n):
            SectionLabel(text: t, agent: a, count: n)
        case .empty(let a):
            VStack(spacing: 8.z) {
                AgentMark(agent: a, size: 28).saturation(0).opacity(0.6)
                Text("\(a.label) isn't installed").font(T.ui(13, .medium)).foregroundStyle(T.text2)
                Text(a.hint).font(T.ui(11.5)).foregroundStyle(T.text3).multilineTextAlignment(.center).frame(maxWidth: 300.z)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 40.z)
        case .item(let i, let m):
            Button { choose(m) } label: {
                PickRow(title: m.label, subtitle: m.hint, checked: checks && m.agent == agent && (m.modelId == modelId || m.variants.contains { $0.id == modelId }), highlighted: hi.v == i) {
                    AgentMark(agent: m.agent, size: 18)
                } trail: {
                    if m.fast { Image(systemName: "bolt").font(T.ui(10, .medium)).foregroundStyle(T.text3) }
                }
            }
            .buttonStyle(.plain)
            .help(m.offers)
            .onHover { if $0 { hi.v = i } }
        }
    }

    func move(_ d: Int, _ n: Int) {
        guard n > 0 else { return }
        hi.v = (hi.v + d + n) % n
    }

    func cycle(_ fwd: Bool) {
        let order = Self.tabOrder
        let i = order.firstIndex(of: tab.v) ?? 0
        withAnimation(M.snappy) { tab.v = order[(i + (fwd ? 1 : order.count - 1)) % order.count] }
    }

    func choose(_ m: ModelItem) { pick(m.agent, m.modelId, intent.opts) }
}

/// The panel's foot: how hard the model in use thinks, whether it runs in
/// fast mode and in which context window, offering only what that model has.
struct ModelTuning: View {
    let item: ModelItem?
    let agent: AgentKind
    let modelId: String
    let effort: String
    let fast: Bool
    let window: String
    let tune: ([String: Any]) -> Void

    /// On one of its variants by that variant's own id: a change moves the chat to the model's row.
    var pinned: Bool { item.map { $0.modelId != modelId } ?? false }
    var ran: ModelItem.Variant { item?.tuned(effort, fast, window: window, chosen: modelId) ?? .init(id: modelId, effort: effort, fast: fast) }
    var name: String { item?.label ?? modelId }
    var runsIn: String { item?.runsIn(window, chosen: modelId, ran: ran) ?? window }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Which model these are for: the tab you browse may be another agent's.
            HStack(spacing: 8.z) {
                AgentMark(agent: agent, size: 12).frame(width: 14.z)
                Text((item?.modelId.isEmpty ?? false ? "\(agent.label) default" : name).uppercased())
                    .font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text3).lineLimit(1)
            }
            .padding(.horizontal, 12.z).padding(.top, 10.z).padding(.bottom, 2.z)
            effortRow
            fastRow
            windowRow
        }
        .padding(.bottom, 4.z)
    }

    /// Its context windows, largest first (the default): only where it has more than one.
    var windowRow: some View {
        let sizes = item?.windows ?? []
        let has = sizes.count > 1
        let labels = has ? ["": Fmt.tokens(Int(sizes[sizes.count - 1])), "standard": Fmt.tokens(Int(sizes[0]))] : [:]
        return TuningRow(icon: "text.alignleft", title: "Context", tip: has ? windowTip : noWindow, enabled: has) {
            WindowSegments(labels: labels, selected: has && runsIn == "standard" ? "standard" : "") { set(["window": $0]) }
        }
    }

    var effortRow: some View {
        let levels = item?.efforts ?? Effort.levels
        let shown = pinned || !effort.isEmpty ? ran.effort : ""
        return TuningRow(icon: "brain", title: "Thinking", tip: levels.isEmpty ? noEffort : effortTip, enabled: !levels.isEmpty) {
            EffortSegments(levels: [""] + levels, selected: levels.isEmpty ? "" : shown, auto: autoTip) { set(["effort": $0]) }
        }
    }

    var fastRow: some View {
        let has = item?.fast ?? false
        return TuningRow(icon: "bolt", title: "Fast mode", tip: has ? fastTip : noFast, enabled: has) {
            Toggle(isOn: Binding(get: { ran.fast }, set: { set(["fast": $0]) })) { EmptyView() }
                .toggleStyle(LSwitch())
        }
    }

    /// A change, with the rest of what the chat runs at when it leaves a variant's own id.
    func set(_ patch: [String: Any]) {
        guard pinned, let item else { return tune(patch) }
        tune(["effort": ran.effort, "fast": ran.fast, "window": runsIn, agent == .claude ? "model" : "agentModel": item.modelId].merging(patch) { $1 })
    }

    var autoTip: String {
        guard let item, !item.effort.isEmpty else { return "The model's own default" }
        return "\(name)'s default, \(Effort.label(item.effort))"
    }
    var effortTip: String {
        switch agent {
        case .claude: return "How hard \(name) thinks: --effort"
        case .codex: return "How hard \(name) thinks: model_reasoning_effort"
        case .cursor, .devin: return "How hard \(name) thinks: \(agent.label) runs \(ran.id.isEmpty ? name : ran.id)"
        }
    }
    var fastTip: String {
        switch agent {
        case .claude: return "Claude Code's fast mode (fastMode in --settings): quicker output, billed higher"
        case .codex: return "Codex's fast service tier: quicker output, more usage"
        case .cursor, .devin: return "\(agent.label) runs the fast variant, \(item?.tuned(effort, true, chosen: modelId).id ?? name)"
        }
    }
    var noEffort: String { item?.modelId.isEmpty ?? false ? "Pick a model to set how hard it thinks" : "\(name) has no thinking levels" }
    var windowTip: String {
        switch agent {
        case .claude: return "The largest is Claude Code's 1M window (the model id's [1m]); the standard one compacts the session before 200k"
        case .codex: return "Codex's long context (model_context_window) or its standard window"
        case .cursor, .devin: return "\(agent.label) runs \(ran.id.isEmpty ? name : ran.id)"
        }
    }
    var noWindow: String {
        if item == nil { return "Loading models…" }
        if item?.modelId.isEmpty ?? false { return "Pick a model to choose its context window" }
        return "\(name) runs in one context window"
    }
    var noFast: String {
        if item == nil { return "Loading models…" }
        if item?.modelId.isEmpty ?? false { return "Pick a model to use fast mode" }
        return agent == .codex ? "Codex lists no fast tier for \(name) on this account" : "\(name) has no fast mode"
    }
}

/// One line of the tuning foot: icon, title, its control on the right.
struct TuningRow<Control: View>: View {
    let icon: String
    let title: String
    let tip: String
    let enabled: Bool
    @ViewBuilder var control: () -> Control

    var body: some View {
        HStack(spacing: 8.z) {
            Image(systemName: icon).font(T.ui(11, .medium)).foregroundStyle(T.text3).frame(width: 14.z)
            Text(title).font(T.ui(12, .medium)).foregroundStyle(T.text2)
            Spacer(minLength: 12.z)
            control().disabled(!enabled)
        }
        .opacity(enabled ? 1 : 0.45)
        .padding(.horizontal, 12.z).frame(height: 34.z)
        .contentShape(Rectangle())
        .tooltip(tip)
    }
}

/// A model's two context windows as one segmented control, largest ("") first.
struct WindowSegments: View {
    let labels: [String: String]
    let selected: String
    let pick: (String) -> Void

    var body: some View {
        HStack(spacing: 2.z) {
            ForEach(["", "standard"], id: \.self) { w in
                let on = selected == w
                Button { pick(w) } label: {
                    Text(labels[w] ?? (w.isEmpty ? "Largest" : "Standard")).font(T.ui(11.5, .medium))
                        .foregroundStyle(on ? T.text : T.text3)
                        .padding(.horizontal, 8.z).frame(height: 22.z)
                        .background(RoundedRectangle(cornerRadius: 5.z, style: .continuous).fill(on ? T.selected : .clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
    }
}

/// The thinking levels as one segmented control.
struct EffortSegments: View {
    let levels: [String]
    let selected: String
    let auto: String
    let pick: (String) -> Void

    var body: some View {
        HStack(spacing: 2.z) {
            ForEach(levels, id: \.self) { e in
                let on = selected == e
                Button { pick(e) } label: {
                    Text(Effort.label(e)).font(T.ui(11.5, .medium))
                        .foregroundStyle(on ? T.text : T.text3)
                        .padding(.horizontal, 8.z).frame(height: 22.z)
                        .background(RoundedRectangle(cornerRadius: 5.z, style: .continuous).fill(on ? T.selected : .clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(e.isEmpty ? auto : "")
            }
        }
        .padding(2.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
        .animation(M.snappy, value: selected)
    }
}

// MARK: - Access mode

/// The four permission modes, and what each means for the agent at hand:
/// each runs as the agent's own mode (server/agents.js `command`), and what
/// the agent asks comes to you as its card; Bridge adds no asks of its own.
enum AccessMode: String, CaseIterable, Identifiable {
    case plan, manual, acceptEdits, bypassPermissions
    var id: String { rawValue }
    static func of(_ s: String) -> AccessMode { AccessMode(rawValue: s) ?? .bypassPermissions }

    var label: String {
        switch self {
        case .plan: return "Plan mode"
        case .manual: return "Ask before acting"
        case .acceptEdits: return "Accept edits"
        case .bypassPermissions: return "Bypass permissions"
        }
    }
    var short: String {
        switch self {
        case .plan: return "Plan"
        case .manual: return "Ask first"
        case .acceptEdits: return "Accept edits"
        case .bypassPermissions: return "Bypass permissions"
        }
    }
    var icon: String {
        switch self {
        case .plan: return "map"
        case .manual: return "hand.raised"
        case .acceptEdits: return "pencil.and.outline"
        case .bypassPermissions: return "bolt.shield"
        }
    }
    var tint: Color {
        switch self {
        case .plan: return T.purple
        case .manual: return T.text2
        case .acceptEdits: return T.green
        case .bypassPermissions: return T.orange
        }
    }

    func detail(_ a: AgentKind) -> String {
        switch (a, self) {
        case (.claude, .plan): return "Reads and plans, changes nothing. Ends by asking you to approve its plan, then builds it."
        case (.claude, .manual): return "Asks you before every tool call it isn't already allowed to make."
        case (.claude, .acceptEdits): return "Edits files freely. Other tool calls it isn't already allowed to make come to you as Allow / Deny cards."
        case (.claude, .bypassPermissions): return "Runs everything without asking, outward writes too (Slack, PRs, Linear): the agent's own judgment decides."
        case (.codex, .plan): return "Codex's plan mode, read-only: asks what it needs, then asks you to approve its plan and builds it."
        case (.codex, .manual): return "Read-only sandbox: asks you before it edits a file or runs anything that needs more."
        case (.codex, .acceptEdits): return "Workspace-write sandbox: edits and runs commands in the folder, asks you before the network or anything outside it."
        case (.codex, .bypassPermissions): return "No sandbox and no approvals. Bridge's guard doesn't apply to Codex."
        case (.cursor, .plan): return "Cursor's plan mode: analyses and proposes, no edits."
        case (.cursor, .manual): return "Without --force: Cursor refuses commands it isn't allowed to run."
        case (.cursor, .acceptEdits): return "--force: edits and runs commands (Cursor has no edits-only mode)."
        case (.cursor, .bypassPermissions): return "--force: everything runs unless explicitly denied."
        case (.devin, .plan): return "Devin's plan mode: reads and plans, then asks you to approve its plan and builds it."
        case (.devin, .manual): return "Ask mode: reads and answers; it has no tools that change anything."
        case (.devin, .acceptEdits): return "Code mode: edits in the folder run; commands and the rest come to you as Allow / Deny cards."
        case (.devin, .bypassPermissions): return "Bypass mode: every tool runs without asking. Bridge's guard doesn't apply to Devin."
        }
    }

    func flag(_ a: AgentKind) -> String {
        switch (a, self) {
        case (.claude, .bypassPermissions): return "--dangerously-skip-permissions"
        case (.claude, _): return "--permission-mode \(rawValue)"
        case (.codex, .plan): return "plan mode, read-only, approvals on-request"
        case (.codex, .manual): return "sandbox read-only, approvals on-request"
        case (.codex, .acceptEdits): return "sandbox workspace-write, approvals on-request"
        case (.codex, .bypassPermissions): return "sandbox danger-full-access"
        case (.cursor, .plan): return "--mode plan"
        case (.cursor, .manual): return "no --force"
        case (.cursor, _): return "--force"
        case (.devin, .plan): return "session mode plan"
        case (.devin, .manual): return "session mode ask"
        case (.devin, .acceptEdits): return "session mode accept-edits"
        case (.devin, .bypassPermissions): return "session mode bypass"
        }
    }
}

struct AccessPicker: View {
    let agent: AgentKind
    let mode: String
    /// A narrow composer: the mode's icon alone.
    var compact = false
    let pick: (String) -> Void
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    static func chip(_ m: AccessMode, compact: Bool, open: Bool = false) -> some View {
        PickerChip(text: compact ? "" : m.short, warn: m == .bypassPermissions, open: open) {
            Image(systemName: m.icon).font(T.ui(11, .medium)).foregroundStyle(m == .bypassPermissions ? T.orange : m.tint)
        }
    }

    var body: some View {
        let m = AccessMode.of(mode)
        Button { open.v.toggle() } label: { Self.chip(m, compact: compact, open: open.v) }
        .buttonStyle(Pressable())
        .help("\(m.label): \(m.detail(agent))")
        .popover(isPresented: $open.v, arrowEdge: .top) {
            AccessPanel(agent: agent, mode: m, pick: { open.v = false; pick($0.rawValue) }, close: { open.v = false })
        }
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen == "access" { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }
}

struct AccessPanel: View {
    let agent: AgentKind
    let mode: AccessMode
    let pick: (AccessMode) -> Void
    let close: () -> Void
    @StateObject private var hi = Box(0)
    @FocusState private var focused: Bool

    var body: some View {
        let all = AccessMode.allCases
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6.z) {
                AgentMark(agent: agent, size: 14)
                Text("Access for \(agent.label)").font(T.ui(12, .semibold)).foregroundStyle(T.text2)
                Spacer()
                if agent != .claude { Chip(text: "own sandbox", icon: "shield.slash", tint: T.orange) }
            }
            .padding(.horizontal, 14.z).frame(height: 38.z)
            Hairline()
            VStack(spacing: 2.z) {
                ForEach(Array(all.enumerated()), id: \.offset) { i, m in
                    Button { pick(m) } label: { row(m, highlighted: hi.v == i) }
                        .buttonStyle(.plain)
                        .onHover { if $0 { hi.v = i } }
                }
            }
            .padding(6.z)
            Hairline()
            KeyHints(hints: [("↑↓", "navigate"), ("↩", "select"), ("esc", "close")]).padding(.horizontal, 14.z).frame(height: 32.z)
        }
        .frame(width: 400.z)
        .background(T.raised)
        .focusable()
        .focusEffectDisabled()
        .focused($focused)
        .onKeyPress(.upArrow) { hi.v = (hi.v + all.count - 1) % all.count; return .handled }
        .onKeyPress(.downArrow) { hi.v = (hi.v + 1) % all.count; return .handled }
        .onKeyPress(.return) { pick(all[hi.v]); return .handled }
        .onKeyPress(.escape) { close(); return .handled }
        .onAppear { hi.v = all.firstIndex(of: mode) ?? 0; DispatchQueue.main.async { focused = true } }
    }

    func row(_ m: AccessMode, highlighted: Bool) -> some View {
        HStack(alignment: .top, spacing: 11.z) {
            Image(systemName: m.icon).font(T.ui(13, .medium)).foregroundStyle(m.tint)
                .frame(width: 28.z, height: 28.z)
                .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(m.tint.opacity(0.12)))
            VStack(alignment: .leading, spacing: 3.z) {
                Text(m.label).font(T.ui(13, .medium)).foregroundStyle(m == .bypassPermissions ? T.orange : T.text)
                Text(m.detail(agent)).font(T.ui(11.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
                Text(m.flag(agent)).font(T.mono(10)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer(minLength: 4.z)
            Image(systemName: "checkmark").font(T.ui(11, .bold)).foregroundStyle(T.accent).opacity(m == mode ? 1 : 0).padding(.top, 7.z)
        }
        .padding(.horizontal, 8.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
    }
}

// MARK: - Context + compact

extension AppModel {
    func compact(_ runId: String, instructions: String = "") async {
        await act {
            let out = try await API.post("/api/runs/\(API.q(runId))/compact", ["instructions": instructions])
            self.say(out["native"].bool ? "Compacting the conversation…" : "Compacted: the next turn starts fresh from a summary")
        }
        await refreshOpen()
    }
}

/// What the context meter reads (docs/dev/adapters.md › Context per agent):
/// the prompt a reply's last model call sent (`usage.context`) against the
/// window it ran in (`contextWindow`). The latest reply's own when it said
/// (`measured`); else the last reading of the same agent, model, window and
/// session, labeled as such (`last`); else none, with why. Nothing carries
/// across a switch, a new session (a compaction, a handoff, a retry or fork)
/// or a compaction that didn't say what's left. 0 is unknown, never a guess.
struct ContextFill {
    enum State { case measured, last, none }
    /// The reply the reading is from; with none, the latest reply.
    var turn: JSON = .null
    var used = 0.0
    var window = 0.0
    var state = State.none
    /// Replies since the reading, for `last`.
    var ago = 0
    /// Why the latest reply has no reading of its own.
    var why = ""
    /// None because of a compaction.
    var compacted = false

    /// Events after which the next turn runs in another session.
    static let newSession: Set<String> = ["compact", "handoff", "agent", "retry", "fork"]

    /// `sameModel(a, b, agent)`: two of an agent's model ids are one model (`AppModel.sameModel`).
    init(_ msgs: [JSON], sameModel: (String, String, AgentKind) -> Bool = { a, b, _ in a == b }) {
        guard let latest = msgs.last(where: { $0["role"].string == "assistant" }) else { return }
        turn = latest
        let agent = latest["agent"].string, session = latest["session"].string
        var reading: JSON?
        var known = 0.0
        var event = ""
        var first = true
        for m in msgs.reversed() {
            if m["role"].string == "event" {
                // One after the latest reply ("-" before it): the next turn runs in a new session.
                if Self.newSession.contains(m["phase"].string) { event = first ? m["phase"].string : "-"; break }
                continue
            }
            guard m["role"].string == "assistant" else { continue }
            if !first {
                let (s, w) = (m["session"].string, m["contextWindow"].double)
                let other = m["agent"].string != agent || !sameModel(latest["model"].string, m["model"].string, AgentKind.of(agent))
                let moved = (!session.isEmpty && !s.isEmpty && s != session) || (known > 0 && w > 0 && w != known)
                if other || moved { break }
                ago += 1
            }
            first = false
            if known == 0 { known = m["contextWindow"].double }
            if m["usage"]["context"].double > 0 { reading = m; break }
            // A compaction that didn't say what's left ends the readings before it.
            if !m["compact"].isNull { compacted = ago == 0; break }
        }
        if let reading {
            turn = reading
            used = reading["usage"]["context"].double
            window = reading["contextWindow"].double > 0 ? reading["contextWindow"].double : known
            state = ago == 0 ? .measured : .last
            if state == .measured { return }
        } else {
            ago = 0
        }
        let who = AgentKind.of(agent).label
        let pre = latest["compact"]["pre"].int
        if event == "compact" {
            compacted = true
            why = "Compacted: the next turn starts a new session from a summary, and says how full it is"
        } else if !event.isEmpty && event != "-" {
            why = "The next turn starts a new session, and says how full its window is"
        } else if latest["state"].string == "running" {
            why = "This turn says how full the window is when its first model call ends"
        } else if compacted && !latest["compact"].isNull {
            why = "Compacted\(pre > 0 ? " from \(Fmt.tokens(pre))" : ""): \(who) says how full its window is after its next turn"
        } else if agent == "cursor" && latest["steps"].array.contains(where: { $0["kind"].string == "tool" }) {
            why = "This Cursor turn reported only its total, which spans several calls"
        } else {
            why = "\(who) didn't say how full its window was on the last turn"
        }
    }

    /// Nothing to show: what the composer runs next isn't what was measured.
    mutating func drop(_ reason: String) {
        (state, used, window, ago, why, compacted) = (.none, 0, 0, 0, reason, false)
    }

    var fraction: Double { window > 0 && used > 0 ? min(1, used / window) : 0 }
    var tone: Color { fraction > 0.85 ? T.red : fraction > 0.65 ? T.orange : T.text2 }
    var percent: String { "\(Int(fraction * 100))%" }
    /// "90k of 200k", or "90k" in a window nobody named.
    var tokens: String { Fmt.tokens(Int(used)) + (window > 0 ? " of \(Fmt.tokens(Int(window)))" : "") }
    var agoText: String { ago == 1 ? "a turn ago" : "\(ago) turns ago" }
    var label: String {
        switch state {
        case .measured: return window > 0 ? percent : Fmt.tokens(Int(used))
        case .last: return "Last \(window > 0 ? percent : Fmt.tokens(Int(used)))"
        case .none: return compacted ? "Compacted" : "No reading"
        }
    }
    var summary: String {
        switch state {
        case .measured: return "\(tokens) tokens\(window > 0 ? " (\(percent))" : "")"
        case .last: return "last measured \(agoText), \(tokens) tokens\(window > 0 ? " (\(percent))" : "")"
        case .none: return "no reading. \(why)"
        }
    }
    var help: String { "Context: \(summary). Click to compact." }

    /// The line under the bar, in the words of the agent that ran the turn.
    var detail: String {
        let who = AgentKind.of(turn["agent"].string).label
        switch state {
        case .measured:
            let pre = turn["compact"]["pre"].int
            let when = turn["state"].string == "running" ? "so far this turn" : "on the last turn"
            return "\(tokens) tokens \(when)" + (window > 0 ? "" : ". \(who) didn't say its window, so no percentage") + (pre > 0 ? " · compacted from \(Fmt.tokens(pre))" : "")
        case .last: return "Last measured \(agoText): \(tokens) tokens. \(why)"
        case .none: return why
        }
    }
}

extension AppModel {
    /// The meter's reading for a chat, given what its composer runs next: a
    /// reading of another agent, model or window than that one is no reading.
    func contextFill(_ runId: String) -> ContextFill {
        var c = ContextFill(runData(runId)["messages"].array) { a, b, kind in self.sameModel(kind, a, b) }
        guard !c.turn.isNull else { return c }
        let agent = agentFor(runId)
        let id = runOpt(runId, agent == .claude ? "model" : "agentModel").string
        let next = "it says how full its window is after its next turn"
        if AgentKind.of(c.turn["agent"].string) != agent { c.drop("Switched to \(agent.label): \(next)") }
        else if !sameModel(agent, id, c.turn["model"].string) { c.drop("Switched to \(modelLabel(agent, id)): \(next)") }
        else if c.window > 0, let item = modelItem(agent, modelRow(agent, id)), item.windows.count > 1 {
            let choice = runOpt(runId, "window").string
            let chosen = id == item.modelId || item.variants.contains(where: { $0.id == id }) ? id : item.modelId
            let tuned = item.tuned(runOpt(runId, "effort").string, runOpt(runId, "fast").bool, window: choice, chosen: chosen)
            let want = item.window(item.runsIn(choice, chosen: chosen, ran: tuned))
            let ran = item.windows.min { abs($0 - c.window) < abs($1 - c.window) } ?? want
            if want > 0 && ran != want { c.drop("Switched to the \(Fmt.tokens(Int(want))) window: \(next)") }
        }
        return c
    }

    /// The row an agent's model id is (its effort and speed variants are one
    /// model); a chat's "" is Claude's opus and the others' own default.
    func modelRow(_ agent: AgentKind, _ id: String) -> String {
        let bare = id.replacingOccurrences(of: #"\[[^\]]*\]$"#, with: "", options: .regularExpression)
        if bare.isEmpty || bare == "default" { return agent == .claude ? "opus" : "" }
        return modelItem(agent, bare)?.modelId ?? bare
    }

    func sameModel(_ agent: AgentKind, _ a: String, _ b: String) -> Bool { a == b || modelRow(agent, a) == modelRow(agent, b) }
}

/// The meter's ring: filled to the reading, muted for a last measured one,
/// dotted and empty when there's no percentage to show.
struct ContextRing: View {
    let c: ContextFill

    var body: some View {
        ZStack {
            if c.fraction > 0 {
                Circle().stroke(T.line, lineWidth: 2)
                Circle().trim(from: 0, to: c.fraction).stroke(c.state == .last ? T.text3 : c.tone, style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
            } else {
                Circle().stroke(T.text3, style: StrokeStyle(lineWidth: 1.5, dash: [1.5, 2.5]))
            }
        }
    }
}

/// How full the context window is; click to compact it.
struct ContextButton: View {
    @Environment(AppModel.self) var model
    let runId: String
    let run: JSON
    let agent: AgentKind
    let live: Bool
    /// The ring alone, in a narrow composer.
    var compact = false
    @StateObject private var open = Box(false)
    @StateObject private var focus = Box("")
    @StateObject private var hover = Box(false)
    @ObservedObject private var data = ComposerData.shared

    var body: some View {
        let c = model.contextFill(runId)
        if c.state != .none || run["messages"].array.contains(where: { $0["role"].string == "assistant" && ["done", "stopped"].contains($0["state"].string) }) {
            button(c)
        }
    }

    func button(_ c: ContextFill) -> some View {
        Button { open.v.toggle() } label: {
            HStack(spacing: 5.z) {
                ContextRing(c: c).frame(width: 13.z, height: 13.z)
                if !compact { Text(verbatim: c.label).font(T.ui(11, .medium)).foregroundStyle(c.state == .measured && c.fraction > 0.65 ? c.tone : T.text3).monospacedDigit().fixedSize() }
            }
            .padding(.horizontal, 8.z).frame(height: B.regular.z)
            .background(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).fill(open.v ? T.selected : hover.v ? T.hover : .clear))
            .contentShape(Rectangle())
            .animation(M.snappy, value: c.fraction)
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
        .help(c.help)
        .accessibilityLabel("Context: \(c.summary)")
        .accessibilityHint("Shows how full the context window is, and compacts it")
        .popover(isPresented: $open.v, arrowEdge: .top) { panel(c) }
        .onChange(of: data.snapshotOpen) { if data.snapshotOpen == "context" { open.v = true } else if open.v && !data.snapshotOpen.isEmpty { open.v = false } }
    }

    func panel(_ c: ContextFill) -> some View {
        VStack(alignment: .leading, spacing: 12.z) {
            gauge(c)
            Hairline()
            compactSection
            HStack {
                if live { Text("Waits for the running turn to finish").font(T.ui(11)).foregroundStyle(T.text3) }
                Spacer()
                Button { go() } label: { Label("Compact now", systemImage: "arrow.down.right.and.arrow.up.left").font(T.ui(12.5, .medium)) }
                    .buttonStyle(LButton(.primary))
                    .disabled(live)
            }
        }
        .padding(16.z)
        .frame(width: 340.z)
        .background(T.raised)
    }

    func gauge(_ c: ContextFill) -> some View {
        VStack(alignment: .leading, spacing: 12.z) {
            HStack {
                Text("Context window").font(T.ui(13, .semibold))
                Spacer()
                if c.fraction > 0 { Text(verbatim: c.state == .last ? "Last \(c.percent)" : c.percent).font(T.ui(13, .semibold)).foregroundStyle(c.state == .last ? T.text3 : c.tone).monospacedDigit() }
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(T.line)
                    if c.fraction > 0 { Capsule().fill(c.state == .last ? T.text3 : c.tone).frame(width: max(6.z, g.size.width * c.fraction)) }
                }
            }
            .frame(height: 6.z)
            Text(verbatim: c.detail).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
    }

    var compactSection: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            Text("Compact the conversation").font(T.ui(12.5, .medium))
            Text(compactNote).font(T.ui(11.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            LField(placeholder: "Focus the summary on… (optional)", text: $focus.v) { go() }
        }
    }

    /// What Compact now does in this chat, decided as jobs.compact decides:
    /// Claude, Codex and Devin compact their own session (the last two take
    /// no focus); Cursor can't headless, so Bridge starts its next turn from
    /// its summary of the chat, as it does for any agent without a session here.
    var compactNote: String {
        let last = run["messages"].array.last { $0["role"].string == "assistant" && $0["kind"].string != "compact" && ["done", "stopped"].contains($0["state"].string) }
        let session = agent == .claude ? run["sessionId"].string : run["agentSessions"][agent.rawValue].string
        let bridge = "Bridge writes a summary of this chat, and \(agent.label)'s next turn starts a new session from it."
        if agent == .cursor { return "Cursor can't compact a session it runs headless. \(bridge)" }
        guard last?["agent"].string == agent.rawValue && !session.isEmpty else { return bridge }
        if agent == .claude { return "Claude replaces the conversation with its own summary (/compact) and keeps the session." }
        return "\(agent.label) replaces the conversation with its own summary and keeps the session. With a focus, Bridge writes the summary instead, and the next turn starts a new session from it."
    }

    func go() {
        open.v = false
        let i = focus.v
        focus.v = ""
        Task { await model.compact(runId, instructions: i) }
    }
}

/// Chats whose large-context hint was closed, for this app run.
final class ContextHints: ObservableObject {
    static let shared = ContextHints()
    @Published var closed: Set<String> = []
}

/// Beside Explain and Summary over the composer of an idle chat whose last turn
/// re-read a large context: every call of a follow-up pays for all of it, so
/// offer a compact or a new task. In a tight row it gives way in steps (the
/// text, then the links, then all of it) so Explain and Summary keep their room.
struct ContextHint: View {
    @Environment(AppModel.self) var model
    let runId: String
    @ObservedObject private var hints = ContextHints.shared

    static let threshold = 100_000.0

    var body: some View {
        let used = size
        if used >= Self.threshold && !live && !hints.closed.contains(runId) {
            let tokens = Fmt.tokens(Int(used))
            ViewThatFits(in: .horizontal) {
                row("Re-reads \(tokens) tokens per call", links: true)
                row("\(tokens) tokens", links: true)
                row(nil, links: true)
                row(nil, links: false)
                Color.clear.frame(width: 0, height: 0)
            }
        }
    }

    func row(_ text: String?, links: Bool) -> some View {
        HStack(spacing: 8.z) {
            HStack(spacing: 6.z) {
                Image(systemName: "gauge.with.dots.needle.67percent").font(T.ui(11, .medium)).foregroundStyle(T.orange)
                if let text { Text(verbatim: text).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(1) }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Each call in this chat re-reads \(Fmt.tokens(Int(size))) tokens")
            .tooltip("Each call in this chat re-reads \(Fmt.tokens(Int(size))) tokens. Compact it, or start a new task for unrelated work.")
            if links {
                LinkButton("Compact") { Task { await model.compact(runId) } }
                if !model.isOrchestratorRun(runId) { LinkButton("New task") { model.compose(in: model.contextProject) } }
            }
            IconButton(icon: "xmark", help: "Hide for this chat", size: B.small) { hints.closed.insert(runId) }
        }
        .fixedSize()
    }

    var live: Bool { model.inTurn(runId) }

    /// The prompt size the context meter reads: the last turn's, or the last measured one.
    var size: Double { model.contextFill(runId).used }
}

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

// MARK: - New task page

extension AppModel {
    /// The New task page's create: a Slack thread or Linear issue link (with
    /// whatever you wrote beside it) starts a worker on it; anything else is
    /// written up by the orchestrator or handed straight to a worker with its
    /// job options and workspace.
    func createTask(_ text: String, direct: Bool, project: String?, opts: [String: Any], workspace: [String: Any] = [:]) async -> Bool {
        let repo = project.flatMap { self.project($0)?.path } ?? ""
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        if TaskLink.find(in: t) != nil { return await startLink(t, project: project, opts: opts) }
        var ok = false
        await act {
            if direct {
                // Answered before its new worktree is made: the chat says when it's ready.
                var body: [String: Any] = ["brief": t, "opts": opts, "wait": false]
                if !repo.isEmpty { body["repo"] = repo }
                body.merge(workspace) { $1 }
                let out = try await API.post("/api/tasks", body)
                if !out["branch"].string.isEmpty { self.say("Worker started on \(out["branch"].string)") }
                self.open(out["taskId"].string)
            } else {
                var orch = self.orchestratorId(project)
                if !self.sessions.contains(where: { $0.id == orch }), let pid = project {
                    orch = try await API.post("/api/projects/\(API.q(pid))/orchestrator")["runId"].string
                }
                try await API.post("/api/runs/\(API.q(orch))/followup", ["text": t, "mode": "queue"])
                self.open(orch)
            }
            ok = true
        }
        return ok
    }
}

/// ⌘N: the New task page, opened like a fresh chat. Project in the header, the brief in
/// a roomy editor with `@` `#` `/`, who writes the brief as two cards, and
/// the worker's agent, model and access in the footer.
struct ComposePage: View {
    @Environment(AppModel.self) var model
    @StateObject private var text = Box("")
    @StateObject private var direct = Box(false)
    @StateObject private var project = Box("")
    @StateObject private var busy = Box(false)
    @StateObject private var items = Box<[Attachment]>([])
    @StateObject private var agent = Box("claude")
    /// You picked the agent yourself: a project change no longer resets it.
    @StateObject private var agentPicked = Box(false)
    @StateObject private var modelId = Box("")
    @StateObject private var effort = Box("")
    @StateObject private var fast = Box(false)
    @StateObject private var window = Box("")
    @StateObject private var mode = Box("bypassPermissions")
    @StateObject private var projectOpen = Box(false)
    @StateObject private var git = Box<JSON>(.null)
    @StateObject private var workspace = Box("worktree")
    @StateObject private var base = Box("")
    @StateObject private var branchName = Box("")
    @ObservedObject private var data = ComposerData.shared
    @FocusState private var focused: Bool

    var popoverShown: Bool { NSApp.windows.contains { $0.isVisible && String(describing: type(of: $0)).contains("Popover") } }
    var gitQuery: String { project.v.isEmpty ? "" : "?project=\(API.q(project.v))" }

    /// A Slack thread or Linear issue link in the text: one card starts a worker on it.
    var link: TaskLink? { TaskLink.find(in: text.v) }
    /// The page starts a worker now (a link, or Start it now) rather than asking the orchestrator.
    var starts: Bool { direct.v || link != nil }

    /// The project's workers' agent and model (`AppModel.projectPick`).
    func projectAgent() {
        let p = model.projectPick(project.v)
        agent.v = p.agent.rawValue
        modelId.v = p.model
    }
    var empty: Bool { text.v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && items.v.isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "New task", icon: "square.and.pencil") {
                IconButton(icon: "xmark", help: "Close (Esc)") { model.composeOpen = false }
            }
            ScrollView {
                VStack(spacing: 18.z) {
                    VStack(spacing: 8.z) {
                        Logo(size: 40)
                        Text("What should we build?").font(T.ui(22, .semibold)).foregroundStyle(T.text)
                    }
                    card
                }
                .frame(maxWidth: 760.z)
                .padding(.horizontal, 28.z)
                .frame(maxWidth: .infinity)
                .padding(.top, 72.z).padding(.bottom, 40.z)
            }
            .scrollIndicators(.never)
        }
        .animation(M.snappy, value: direct.v)
        .animation(M.snappy, value: link?.key)
        .modifier(TourFill(text: $text.v, focused: $focused))
        .onAppear {
            focused = true
            text.v = model.composeText
            direct.v = model.composeAsk.direct ?? model.composeDirect
            model.composeText = ""
            project.v = model.composeProject ?? model.projectFilter ?? AppModel.rootId
            let d = model.config["followup"]
            agentPicked.v = false
            projectAgent()
            effort.v = d["effort"].string
            fast.v = d["fast"].bool
            window.v = d["window"].string
            mode.v = d["permissionMode"].nonEmpty ?? "bypassPermissions"
        }
        .onChange(of: project.v) { if !agentPicked.v { projectAgent() } }
        // A picker's popover takes Esc for itself; the page only closes on the next one.
        .onKeyPress(.escape) { if popoverShown { return .ignored }; model.composeOpen = false; return .handled }
        // Closing keeps what you typed for next time; sending clears it.
        .onDisappear { model.composeText = text.v; model.composeDirect = direct.v }
        .onChange(of: model.composeAsk.n) {
            project.v = model.composeProject ?? model.projectFilter ?? AppModel.rootId
            if let d = model.composeAsk.direct { direct.v = d }
        }
        .onChange(of: data.snapshotOpen) {
            if data.snapshotOpen.hasPrefix("compose-") { direct.v = true }
            if data.snapshotOpen == "compose-slack" { text.v = "https://acme.slack.com/archives/C02/p1732530002000200\n\nOnly the API: leave the search page as it is." }
            if data.snapshotOpen == "compose-linear" { text.v = "https://linear.app/acme/issue/WEB-131" }
        }
        .task(id: project.v) {
            // A new project: back to a fresh worktree right away, then its own branches.
            withAnimation(M.snappy) {
                git.v = .null
                workspace.v = "worktree"
                base.v = ""
                branchName.v = ""
            }
            let out = (try? await API.get("/api/git\(gitQuery)")) ?? .null
            guard !Task.isCancelled else { return }
            withAnimation(M.snappy) { git.v = out }
        }
        // The branches again, keeping what you picked.
        .onReload { _ in if let out = try? await API.get("/api/git\(gitQuery)") { git.v = out } }
    }

    var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if direct.v && link == nil && !git.v.isNull {
                WorkspaceBar(git: git.v, workspace: $workspace.v, base: $base.v, branchName: $branchName.v)
                    .padding(.horizontal, 8.z).padding(.top, 2.z).padding(.bottom, 2.z)
                    .transition(.opacity)
            }
            PromptEditor(text: $text.v, placeholder: "Describe what you want built, or paste a Slack or Linear link…  @ files · # sessions · / skills",
                         source: .project(project.v), fontSize: 15, minHeight: 96, maxHeight: 280, menuAbove: false,
                         focused: $focused, onReturn: { _ in submit() }) { a in withAnimation(M.snappy) { items.v.append(a) } }
                .tourAnchor("compose.editor")
                .padding(.horizontal, 14.z).padding(.top, 4.z)
            if !items.v.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10.z) {
                        ForEach(items.v) { a in
                            AttachmentChip(item: a, edit: { inline(a) }) { withAnimation(M.snappy) { items.v.removeAll { $0.id == a.id } } }
                                .transition(.opacity)
                        }
                    }
                    .padding(.horizontal, 18.z).padding(.vertical, 8.z)
                }
            }
            modes.padding(.horizontal, 18.z).padding(.top, 10.z).padding(.bottom, 14.z)
            Hairline()
            footer
        }
        .background(T.raised.opacity(0.6), in: RoundedRectangle(cornerRadius: 14.z, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 14.z, style: .continuous))
    }

    var header: some View {
        HStack(spacing: 8.z) {
            Button { projectOpen.v.toggle() } label: {
                PickerChip(text: model.project(project.v)?.name ?? "Project", open: projectOpen.v) {
                    if let p = model.project(project.v) { ProjectBadge(project: p, size: 14) }
                }
            }
            .buttonStyle(Pressable())
            .help(model.project(project.v)?.path ?? "Project")
            .tourAnchor("compose.project")
            .popover(isPresented: $projectOpen.v, arrowEdge: .bottom) {
                ProjectPanel(current: project.v) { id in projectOpen.v = false; project.v = id } add: { projectOpen.v = false; model.addProject() }
                    .environment(model)
            }
            Spacer()
            // Carry on a chat from Claude Code, Codex, Cursor or Devin in this project.
            Button { model.openImport(into: project.v) } label: {
                PickerChip(text: "Import a chat", open: model.importOpen) {
                    Image(systemName: "square.and.arrow.down.on.square").font(T.ui(11)).foregroundStyle(T.text2)
                }
            }
            .buttonStyle(Pressable())
            .help("Import a chat into \(model.project(project.v)?.name ?? "this project") (\(KeyMap.shared.label("import")))")
            .tourAnchor("compose.import")
        }
        .padding(.horizontal, 16.z).padding(.top, 12.z).padding(.bottom, 4.z)
    }

    @ViewBuilder var modes: some View {
        if let l = link {
            let noun = l.slack ? "thread" : "issue"
            ModeCard(icon: l.slack ? "number" : "circle.lefthalf.filled", tint: l.slack ? T.slack : T.accent, title: l.slack ? "Slack thread" : "Linear issue \(l.key)",
                     detail: l.alone && items.v.isEmpty ? "A worker reads the \(noun), does the work and reports back" : "A worker reads the \(noun) and does the work with your instructions", on: true) {}
                .transition(.opacity)
        } else {
            HStack(spacing: 10.z) {
                ModeCard(icon: "point.3.connected.trianglepath.dotted", tint: T.accent, title: "Plan with the orchestrator",
                         detail: "It writes the brief and picks the agent", on: !direct.v) { direct.v = false }
                ModeCard(icon: "hammer", tint: T.green, title: "Start it now",
                         detail: "A session starts on this text right away", on: direct.v) { direct.v = true }
            }
            .tourAnchor("compose.modes")
            .transition(.opacity)
        }
    }

    var footer: some View {
        HStack(spacing: 4.z) {
            Button { withAnimation(M.snappy) { items.v += Attachment.pick() } } label: { ComposerChip(icon: "paperclip", text: "") }
                .buttonStyle(.plain).help("Attach images or files")
            if starts {
                let a = AgentKind.of(agent.v)
                AgentModelPicker(agent: a, modelId: modelId.v, effort: effort.v, fast: fast.v, window: window.v,
                                 pick: { na, m, o in agent.v = na.rawValue; modelId.v = m; agentPicked.v = true; tune(o) }, tune: tune)
                AccessPicker(agent: a, mode: mode.v) { mode.v = $0 }
                    .transition(.opacity)
            } else {
                HStack(spacing: 6.z) {
                    AgentMark(agent: model.defaultAgent(project: project.v, orchestrator: true), size: 14)
                    Text("The orchestrator chooses the agent").font(T.ui(11.5)).foregroundStyle(T.text3)
                }
                .padding(.horizontal, 6.z)
                .transition(.opacity)
            }
            Spacer()
            Text("↩").font(T.ui(11)).foregroundStyle(T.text3).padding(.trailing, 4.z)
            Button { submit() } label: {
                HStack(spacing: 6.z) {
                    if busy.v { ProgressView().controlSize(.mini.z) }
                    Text(busy.v ? (starts ? "Starting…" : "Sending…") : starts ? "Start" : "Send to orchestrator")
                    Image(systemName: "arrow.up").font(T.ui(10, .bold))
                }
            }
            .buttonStyle(LButton(.primary))
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(busy.v || empty)
            .help(empty ? "Describe the task first, or paste a Slack or Linear link" : "")
            .tourAnchor("compose.send")
        }
        .padding(.horizontal, 12.z).padding(.vertical, 10.z)
        .background(T.panel.opacity(0.35))
    }

    /// The picker's effort and fast mode (and the model, when it left a variant's own id).
    func tune(_ o: [String: Any]) {
        if let e = o["effort"] as? String { effort.v = e }
        if let f = o["fast"] as? Bool { fast.v = f }
        if let w = o["window"] as? String { window.v = w }
        if let m = (o["model"] ?? o["agentModel"]) as? String { modelId.v = m }
    }

    func inline(_ a: Attachment) {
        withAnimation(M.snappy) { items.v.removeAll { $0.id == a.id } }
        text.v = Attachment.inline(a, after: text.v)
        focused = true
    }

    func submit() {
        let full = Attachment.compose(text.v, items.v)
        guard !busy.v, !full.isEmpty else { return }
        busy.v = true
        let isClaude = agent.v == "claude"
        var opts: [String: Any] = ["agent": agent.v, "permissionMode": mode.v, "effort": effort.v, "fast": fast.v, "window": window.v]
        opts[isClaude ? "model" : "agentModel"] = modelId.v
        if isClaude && modelId.v.isEmpty { opts.removeValue(forKey: "model") }
        var ws: [String: Any] = ["workspace": workspace.v]
        if workspace.v == "worktree" {
            if !base.v.isEmpty { ws["base"] = base.v }
            let b = branchName.v.trimmingCharacters(in: .whitespaces)
            if !b.isEmpty { ws["branch"] = b }
        }
        let sent = text.v
        Task {
            if await model.createTask(full, direct: direct.v, project: project.v.isEmpty ? nil : project.v, opts: opts, workspace: ws) {
                text.v = ""
                items.v = []
                // Closed while it went: the draft it kept is the one just sent.
                if model.composeText == sent { model.composeText = "" }
                model.composeOpen = false
            }
            busy.v = false
        }
    }
}

struct ModeCard: View {
    let icon: String
    let tint: Color
    let title: String
    let detail: String
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 10.z) {
                Image(systemName: icon).font(T.ui(12, .semibold)).foregroundStyle(on ? tint : T.text3)
                    .frame(width: 26.z, height: 26.z)
                    .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill((on ? tint : T.text3).opacity(0.13)))
                VStack(alignment: .leading, spacing: 2.z) {
                    Text(title).font(T.ui(12.5, .medium)).foregroundStyle(on ? T.text : T.text2)
                    Text(detail).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                ZStack {
                    Circle().stroke(on ? T.accent : T.line, lineWidth: 1.5)
                    Circle().fill(T.accent).padding(3.5.z).opacity(on ? 1 : 0)
                }
                .frame(width: 14.z, height: 14.z).padding(.top, 2.z)
            }
            .padding(10.z)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(on ? T.accentSoft.opacity(0.55) : hover.v ? T.hover : T.panel.opacity(0.4)))
            .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(on ? T.accent.opacity(0.55) : T.line, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
    }
}

struct ProjectPanel: View {
    @Environment(AppModel.self) var model
    let current: String
    let pick: (String) -> Void
    let add: () -> Void
    @StateObject private var query = Box("")
    @StateObject private var hi = Box(0)

    var body: some View {
        let hits = model.projects.filter { query.v.isEmpty || Fuzzy.score(query.v, $0.name) != nil || $0.path.lowercased().contains(query.v.lowercased()) }
        VStack(spacing: 0) {
            HStack(spacing: 8.z) {
                Image(systemName: "magnifyingglass").font(T.ui(12, .medium)).foregroundStyle(T.text3)
                PickerField(placeholder: "Search projects…", text: $query.v,
                            onMove: { d in if !hits.isEmpty { hi.v = (hi.v + d + hits.count) % hits.count } },
                            onSubmit: { if hits.indices.contains(hi.v) { pick(hits[hi.v].id) } })
                    .frame(height: 20.z)
            }
            .padding(.horizontal, 12.z).frame(height: 40.z)
            Hairline()
            ScrollView {
                VStack(spacing: 1) {
                    ForEach(Array(hits.enumerated()), id: \.element.id) { i, p in
                        Button { pick(p.id) } label: {
                            PickRow(title: p.name, subtitle: p.root ? "\(p.shortPath) · not in a project" : p.shortPath, checked: p.id == current, highlighted: hi.v == i) {
                                ProjectBadge(project: p, size: 16)
                            } trail: { EmptyView() }
                        }
                        .buttonStyle(.plain)
                        .onHover { if $0 { hi.v = i } }
                    }
                }
                .padding(5.z)
            }
            .frame(height: min(CGFloat(hits.count) * 41 + 10, 280).z)
            Hairline()
            Button(action: add) {
                PickRow(title: "Add project…", dim: true, height: 34) { Image(systemName: "plus").font(T.ui(11, .semibold)).foregroundStyle(T.text3) } trail: { EmptyView() }
            }
            .buttonStyle(.plain).padding(5.z)
        }
        .frame(width: 340.z)
        .background(T.raised)
        .onAppear { hi.v = hits.firstIndex { $0.id == current } ?? 0 }
    }
}

// MARK: - Snapshot hook

/// `BRIDGE_SNAPSHOT_COMPOSER=/tmp/dir`: with a chat open, render the
/// composer's menus and pickers (popovers are their own windows, so the
/// page snapshots can't see them) and the New task page to PNGs.
enum ComposerSnapshots {
    @MainActor static func run(model: AppModel, run: String, setText: @escaping (String) -> Void) {
        guard let dir = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_COMPOSER"] else { return }
        // The suggestion's keys go to the picked chat's own composer (BRIDGE_SNAPSHOT_CHAT), first.
        if !suggesting, run == ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_CHAT"] {
            suggesting = true
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                await suggestion(model: model, run: run, dir: dir, setText: setText)
                suggesting = false
            }
        }
        guard !started else { return }
        started = true
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            while suggesting { try? await Task.sleep(nanoseconds: 300_000_000) }
            let data = ComposerData.shared
            let focus = { (NSApp.windows.first { $0.isVisible && $0.frame.width > 800 })?.makeKey() }
            for (name, text) in [("at", "@"), ("at-query", "@readme"), ("hash", "#"), ("slash", "/")] {
                focus()
                setText(text)
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                shoot(dir, name)
            }
            // Grows with long text, then shrinks back once it's deleted.
            focus()
            setText((1...9).map { "Line \($0) of a long prompt" }.joined(separator: "\n"))
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "grow")
            setText("Short again")
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "shrink")
            // ⌘V: a long dictated paragraph stays text; a 300-line log and a
            // one-line wall of 23,800 characters become chips.
            setText("⌘V")
            try? await Task.sleep(nanoseconds: 600_000_000)
            let editor = editor(showing: "⌘V")
            setText("")
            try? await Task.sleep(nanoseconds: 300_000_000)
            paste(String(repeating: "So when I dictate a long prompt it should stay as text I can read and edit. ", count: 27), into: editor, run: run, model)
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "paste-text")
            setText("")
            paste((1...300).map { "2026-12-24T19:04:\(String(format: "%02d", $0 % 60))Z INFO GET /api/runs/\($0) 200 12ms" }.joined(separator: "\n"), into: editor, run: run, model)
            paste(String(repeating: "A dictated sentence that runs on. ", count: 700), into: editor, run: run, model)
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "paste-chips")
            model.attachments[run]?.forEach { try? FileManager.default.removeItem(atPath: $0.path) }
            model.attachments[run] = nil
            data.snapshotOpen = "send"
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            shoot(dir, "send")
            data.snapshotOpen = "none"
            try? await Task.sleep(nanoseconds: 600_000_000)
            setText("")
            for name in ["model", "model-all", "model-claude", "model-codex", "model-cursor", "model-devin", "access", "context", "tasks"] {
                data.snapshotOpen = name
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                shoot(dir, name)
                if name == "model" {
                    // The picker's keys, as typed into its search field: → ↓ ←.
                    for (key, code, char) in [("right", UInt16(124), 0xF703), ("down", 125, 0xF701), ("left", 123, 0xF702)] {
                        press(code, char)
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                        shoot(dir, "model-\(key)")
                    }
                }
                data.snapshotOpen = "none"
                try? await Task.sleep(nanoseconds: 600_000_000)
            }
            data.snapshotOpen = ""
            model.composeText = "Add a dark mode toggle to settings, see @"
            model.composeOpen = true
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            shoot(dir, "compose")
            for name in ["compose-direct", "compose-workspace", "compose-base", "compose-slack", "compose-linear"] {
                data.snapshotOpen = name
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                shoot(dir, name)
            }
            data.snapshotOpen = ""
            model.composeOpen = false
        }
    }

    @MainActor static var started = false
    @MainActor static var suggesting = false

    /// The faded suggestion and its keys, typed into the focused editor: ⇥ takes it, esc and typing wave it off, ↩ sends nothing.
    @MainActor static func suggestion(model: AppModel, run: String, dir: String, setText: @escaping (String) -> Void) async {
        guard !model.suggestion(run).isEmpty, let w = NSApp.windows.first(where: { $0.isVisible && $0.frame.width > 800 }) else { return }
        let wait = { (s: Double) in try? await Task.sleep(nanoseconds: UInt64(s * 1e9)) }
        let key = { (code: UInt16, c: String) in
            guard let e = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber, context: nil,
                                           characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: code) else { return }
            NSApp.sendEvent(e)
        }
        let fresh = {
            model.waved.removeAll()
            setText("")
            w.makeKey()
            model.focusComposer += 1
        }
        let sent = { model.runData(run)["messages"].array.filter { $0["role"].string == "user" }.count }
        let before = sent()
        fresh(); await wait(1.5); shoot(dir, "suggest")
        key(36, "\r"); await wait(1); shoot(dir, "suggest-return")
        if sent() != before { print("snapshot: ↩ sent a message with only a suggestion showing") }
        key(48, "\t"); await wait(1); shoot(dir, "suggest-tab")
        setText(""); await wait(1); shoot(dir, "suggest-taken")
        fresh(); await wait(1.5)
        key(53, "\u{1b}"); await wait(1); shoot(dir, "suggest-esc")
        fresh(); await wait(1.5)
        setText("w"); await wait(0.6); setText(""); await wait(1); shoot(dir, "suggest-typed")
        model.waved.removeAll()
        setText("")
    }

    /// An arrow key into the open popover, the way the keyboard sends it.
    @MainActor static func press(_ code: UInt16, _ char: Int) {
        guard let w = NSApp.windows.first(where: { $0.isVisible && String(describing: type(of: $0)).contains("Popover") }),
              let s = UnicodeScalar(char).map({ String(Character($0)) }),
              let e = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber, context: nil,
                                       characters: s, charactersIgnoringModifiers: s, isARepeat: false, keyCode: code) else { return }
        w.makeKey()
        w.sendEvent(e)
    }

    /// What ⌘V does, from a pasteboard of its own so yours stays as it is.
    @MainActor static func paste(_ text: String, into editor: NSTextView?, run: String, _ model: AppModel) {
        let pb = NSPasteboard(name: .init("Bridge.snapshot"))
        pb.clearContents()
        pb.setString(text, forType: .string)
        if let items = Attachment.fromPasteboard(pb) { model.attachments[run, default: []] += items } else { editor?.readSelection(from: pb) }
    }

    /// The composer's text view: the editable one showing this text.
    @MainActor static func editor(showing text: String) -> NSTextView? {
        func find(_ v: NSView) -> NSTextView? {
            if let tv = v as? NSTextView, tv.isEditable, tv.string == text { return tv }
            return v.subviews.lazy.compactMap(find).first
        }
        return NSApp.windows.lazy.compactMap { $0.contentView.flatMap(find) }.first
    }

    /// Every visible window: the main one and any popover on top of it.
    @MainActor static func shoot(_ dir: String, _ name: String) {
        for (i, w) in NSApp.windows.filter({ $0.isVisible && $0.contentView != nil }).enumerated() {
            guard let view = w.contentView?.superview ?? w.contentView, view.bounds.width > 200,
                  let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
            view.cacheDisplay(in: view.bounds, to: rep)
            let suffix = w.frame.width > 800 ? "" : "-pop\(i)"
            try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/composer-\(name)\(suffix).png"))
        }
    }
}
