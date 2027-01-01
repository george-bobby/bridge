import AppKit
import SwiftUI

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
    /// A project's adaptive role, shown until picking a concrete model exits it.
    var adaptive = ""
    /// New task: Auto has Bridge pick the thinking (`ModelPanel.autoPicks`).
    var autoPicks = false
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
        let shown = adaptive.isEmpty ? label : adaptive
        let shownDetail = adaptive.isEmpty ? detail : ""
        Button { open.v.toggle() } label: {
            Self.chip(agent, label: bare ? "" : shown, detail: compact ? "" : shownDetail, open: open.v)
        }
        .buttonStyle(Pressable())
        .accessibilityLabel("\(agent.label) · \(shown)\(shownDetail.isEmpty ? "" : " · \(shownDetail)")")
        .help(adaptive.isEmpty ? "\(agent.label) · \(label)\(detail.isEmpty ? "" : " · \(detail)"). \(agent.hint)" : "\(shown). Pick a fixed model to override it")
        .popover(isPresented: $open.v, arrowEdge: .top) {
            ModelPanel(agent: agent, modelId: modelId, effort: effort, fast: fast, window: window, pick: { a, m, o in open.v = false; pick(a, m, o) }, tune: tune, close: { open.v = false }, autoPicks: autoPicks)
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
    /// Off in Overview › Projects: the agent and model alone (thinking, fast mode
    /// and the window are each chat's), no row checked while it follows Settings.
    var tuning = true
    var checks = true
    /// New task: Auto has Bridge pick the new worker's thinking from its task.
    var autoPicks = false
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
                ModelTuning(item: model.modelItem(agent, modelId), agent: agent, modelId: modelId, effort: effort, fast: fast, window: window, tune: tune, autoPicks: autoPicks)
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
    /// New task: Auto has Bridge pick the thinking (`ModelPanel.autoPicks`).
    var autoPicks = false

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
            // Largest ("") first.
            Segments(items: ["", "standard"].map { .init(id: $0, label: labels[$0] ?? ($0.isEmpty ? "Largest" : "Standard")) },
                     selected: has && runsIn == "standard" ? "standard" : "") { set(["window": $0]) }
        }
    }

    var effortRow: some View {
        let levels = item?.efforts ?? Effort.levels
        let shown = levels.isEmpty ? "" : pinned || !effort.isEmpty ? ran.effort : ""
        return TuningRow(icon: "brain", title: "Thinking", tip: levels.isEmpty ? noEffort : effortTip, enabled: !levels.isEmpty) {
            Segments(items: ([""] + levels).map { .init(id: $0, label: Effort.label($0), help: $0.isEmpty ? autoTip : "") }, selected: shown) { set(["effort": $0]) }
                .animation(M.snappy, value: shown)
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
        if autoPicks { return "Bridge picks it from the task and plan usage" }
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

/// A few choices as one segmented control: a model's context windows, its thinking levels.
struct Segments: View {
    struct Item { let id: String, label: String; var help = "" }
    let items: [Item]
    let selected: String
    let pick: (String) -> Void

    var body: some View {
        HStack(spacing: 2.z) {
            ForEach(items, id: \.id) { item in
                let on = selected == item.id
                Button { pick(item.id) } label: {
                    Text(item.label).font(T.ui(11.5, .medium))
                        .foregroundStyle(on ? T.text : T.text3)
                        .padding(.horizontal, 8.z).frame(height: 22.z)
                        .background(RoundedRectangle(cornerRadius: 5.z, style: .continuous).fill(on ? T.selected : .clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(item.help)
            }
        }
        .padding(2.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.panel))
    }
}
