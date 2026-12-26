import AppKit
import SwiftUI

// MARK: - Keyboard shortcuts
//
// Every shortcut is a `Hotkey`: an action and its default key combos. Keys.swift
// runs them from its one key monitor (ahead of the menus, so a combo menus
// can't express works too); menu items show the first combo (`HotkeyItem`).
// Settings › Shortcuts records new combos, kept in UserDefaults `shortcuts`
// and applied at once to both.

/// A key and its modifiers. `key` is the character on the key without Shift
/// (⇧⌘] is "]") on the current layout, or a named key (up, tab, f5…).
struct Combo: Hashable {
    var key: String
    var mods: Mods

    struct Mods: OptionSet, Hashable {
        let rawValue: Int
        static let control = Mods(rawValue: 1), option = Mods(rawValue: 2), shift = Mods(rawValue: 4), command = Mods(rawValue: 8)
    }

    static let glyphs: [(Character, Mods)] = [("⌃", .control), ("⌥", .option), ("⇧", .shift), ("⌘", .command)]
    static let named: [(key: String, glyph: String)] = [("up", "↑"), ("down", "↓"), ("left", "←"), ("right", "→"), ("tab", "⇥"), ("return", "↩"),
                                                         ("delete", "⌫"), ("forwarddelete", "⌦"), ("escape", "⎋"), ("space", "Space")]
        + (1...12).map { ("f\($0)", "F\($0)") }
    static let codes: [UInt16: String] = [126: "up", 125: "down", 123: "left", 124: "right", 48: "tab", 36: "return", 76: "return", 51: "delete", 117: "forwarddelete",
                                          53: "escape", 49: "space", 122: "f1", 120: "f2", 99: "f3", 118: "f4", 96: "f5", 97: "f6", 98: "f7", 100: "f8", 101: "f9", 109: "f10", 103: "f11", 111: "f12"]

    /// From its label: "⇧⌘]", "⌃`", "⌥⌘↑".
    init(_ label: String) {
        var rest = Substring(label), m: Mods = []
        while let c = rest.first, let bit = Self.glyphs.first(where: { $0.0 == c })?.1 { m.insert(bit); rest = rest.dropFirst() }
        mods = m
        key = Self.named.first { $0.glyph == rest }?.key ?? rest.lowercased()
    }

    init?(_ e: NSEvent) {
        let f = e.modifierFlags
        var m: Mods = []
        if f.contains(.control) { m.insert(.control) }
        if f.contains(.option) { m.insert(.option) }
        if f.contains(.shift) { m.insert(.shift) }
        if f.contains(.command) { m.insert(.command) }
        mods = m
        if let k = Self.codes[e.keyCode] { key = k; return }
        guard let c = e.characters(byApplyingModifiers: [])?.lowercased(), c.count == 1,
              !c.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { return nil }
        key = c
        // ⌘+ is ⇧⌘= on most layouts: named by the + it types, the way menus show it.
        if m.contains(.shift), e.charactersIgnoringModifiers == "+" { key = "+"; mods.remove(.shift) }
    }

    /// Modifiers in macOS's order, then the key: ⌃⌥⇧⌘K.
    var label: String {
        Self.glyphs.filter { mods.contains($0.1) }.map { String($0.0) }.joined() + (Self.named.first { $0.key == key }?.glyph ?? key.uppercased())
    }

    /// For a menu item (it shows the combo; Keys.swift runs it).
    var shortcut: KeyboardShortcut? {
        let named: [String: KeyEquivalent] = ["up": .upArrow, "down": .downArrow, "left": .leftArrow, "right": .rightArrow, "tab": .tab, "return": .return,
                                              "delete": .delete, "forwarddelete": .deleteForward, "escape": .escape, "space": .space]
        let k: KeyEquivalent
        if let n = named[key] { k = n }
        else if key.count > 1, key.hasPrefix("f"), let n = Int(key.dropFirst()), let u = UnicodeScalar(0xF703 + n) { k = KeyEquivalent(Character(u)) }
        else if let c = key.first, key.count == 1 { k = KeyEquivalent(c) }
        else { return nil }
        var m: EventModifiers = []
        if mods.contains(.control) { m.insert(.control) }
        if mods.contains(.option) { m.insert(.option) }
        if mods.contains(.shift) { m.insert(.shift) }
        if mods.contains(.command) { m.insert(.command) }
        return KeyboardShortcut(k, modifiers: m)
    }

    /// What a recorded combo can't be: the system's, the editors' and the composer's keys.
    static let reserved: [String: String] = [
        "⌘Q": "Quit", "⌘H": "Hide", "⌥⌘H": "Hide Others", "⌘M": "Minimize", "⌃⌘F": "Full Screen", "⌘`": "the next window", "⌃⌘Space": "Emoji & Symbols",
        "⌘C": "Copy", "⌘V": "Paste", "⌘X": "Cut", "⌘A": "Select All", "⌘Z": "Undo", "⇧⌘Z": "Redo",
        "⌘F": "the page filter", "⌘S": "Save", "⌘↩": "queue in the composer", "⌥↩": "interrupt and send in the composer",
    ]
}

/// An action with a key: where it shows in Settings › Shortcuts, its default
/// combos, and where it fires.
struct Hotkey: Identifiable {
    enum Scope {
        /// Anywhere but over ⌘K; in a terminal only with ⌘ (⌃ and ⌥ keys are the shell's).
        case app
        /// In a terminal too.
        case terminal
        /// Only while the terminal panel has focus, ahead of the same keys elsewhere.
        case panel
        /// Anywhere, over ⌘K too.
        case global
    }

    let id: String
    let title: String
    let group: String
    let defaults: [Combo]
    var scope = Scope.app
    var note = ""
    /// True when it acted; false lets the key through (to a menu, a text view, the shell).
    let run: @MainActor (AppModel) -> Bool

    init(_ id: String, _ title: String, _ group: String, _ keys: [String], scope: Scope = .app, note: String = "", run: @escaping @MainActor (AppModel) -> Bool) {
        self.id = id
        self.title = title
        self.group = group
        self.defaults = keys.map(Combo.init)
        self.scope = scope
        self.note = note
        self.run = run
    }

    static let groups = ["General", "Go to", "Chat", "Panes", "Orchestrator", "Terminal"]
    static func navId(_ label: String) -> String { "go-" + label.lowercased().filter(\.isLetter) }

    static let all: [Hotkey] = [
        Hotkey("palette", "Command menu", "General", ["⌘K", "⌘P", "⇧⌘P", "⇧⌘F"]) { $0.paletteOpen = true; return true },
        Hotkey("new-task", "New task", "General", ["⌘N"]) { $0.compose(in: $0.contextProject); return true },
        Hotkey("import", "Import a chat", "General", ["⇧⌘I"]) { $0.openImport(); return true },
        Hotkey("settings", "Settings", "General", ["⌘,"]) { $0.navigate(.settings); return true },
        Hotkey("reload", "Reload page", "General", ["⌘R"]) { m in Task { await m.reload(fresh: false) }; return true },
        Hotkey("reload-fresh", "Reload page without cache", "General", ["⇧⌘R"]) { m in Task { await m.reload(fresh: true) }; return true },
        Hotkey("sidebar", "Show or hide the sidebar", "General", ["⌘B", "⌃⌘S"]) { $0.toggleSidebar(); return true },
        Hotkey("back", "Back", "General", ["⌘[", "⌃-"]) { $0.back(); return true },
        Hotkey("forward", "Forward", "General", ["⌘]", "⌃⇧-"]) { $0.forward(); return true },
        Hotkey("zoom-in", "Zoom in", "General", ["⌘+", "⌘="]) { _ in Zoom.shared.step(1); return true },
        Hotkey("zoom-out", "Zoom out", "General", ["⌘-"]) { _ in Zoom.shared.step(-1); return true },
        Hotkey("zoom-reset", "Actual size", "General", ["⌘0"]) { _ in Zoom.shared.set(100); return true },
    ] + navOrder.enumerated().map { i, n in
        Hotkey(navId(n.label), n.label, "Go to", (i < 9 ? ["⌘\(i + 1)"] : []) + (n.route == .sessions ? ["⇧⌘E"] : [])) { $0.navigate(n.route); return true }
    } + [
        Hotkey("inbox-asks", "Inbox › Needs you", "Go to", ["⌥⌘1"]) { $0.openInbox("asks"); return true },
        Hotkey("inbox-todos", "Inbox › To-dos", "Go to", ["⌥⌘2"]) { $0.openInbox("todos"); return true },
        Hotkey("inbox-activity", "Inbox › Activity", "Go to", ["⌥⌘3"]) { $0.openInbox("activity"); return true },

        Hotkey("prev-chat", "Previous chat", "Chat", ["⌥⌘↑"]) { $0.stepChat(-1); return true },
        Hotkey("next-chat", "Next chat", "Chat", ["⌥⌘↓"]) { $0.stepChat(1); return true },
        Hotkey("prev-prompt", "Previous prompt", "Chat", ["⌥↑"], note: "While the composer is empty") { $0.stepMessage(-1, all: false) },
        Hotkey("next-prompt", "Next prompt", "Chat", ["⌥↓"], note: "While the composer is empty") { $0.stepMessage(1, all: false) },
        Hotkey("prev-message", "Previous message", "Chat", ["⌥⇧↑"], note: "Any message, yours or the agent's") { $0.stepMessage(-1, all: true) },
        Hotkey("next-message", "Next message", "Chat", ["⌥⇧↓"], note: "Any message, yours or the agent's") { $0.stepMessage(1, all: true) },
        Hotkey("prev-tab", "Previous tab", "Chat", ["⌃⇧⇥", "⇧⌘["], scope: .terminal, note: "In the terminal panel: the previous terminal") { m in
            if ConsoleStore.shared.focused { ConsoleStore.shared.step(-1); return true }
            return m.stepTab(-1)
        },
        Hotkey("next-tab", "Next tab", "Chat", ["⌃⇥", "⇧⌘]"], scope: .terminal, note: "In the terminal panel: the next terminal") { m in
            if ConsoleStore.shared.focused { ConsoleStore.shared.step(1); return true }
            return m.stepTab(1)
        },
        Hotkey("close-tab", "Close the tab", "Chat", ["⌘W"], note: "A browser, terminal or task tab, or a pane; in the terminal panel, its terminal") { m in
            if ConsoleStore.shared.focused { ConsoleStore.shared.kill(); return true }
            return m.closeFocusedTab()
        },
        Hotkey("browser-tab", "New browser tab", "Chat", ["⌘T"]) { m in
            guard case .session(let id) = m.route else { return false }
            m.openBrowser(id, url: "")
            return true
        },
        Hotkey("changes", "Show changes", "Chat", ["⇧⌘G"], note: "On a project's page: its Source Control") { $0.showChanges() },
        Hotkey("details", "Show or hide details", "Chat", ["⌥⌘I"]) { $0.toggleDetails(); return true },
        Hotkey("quote", "Quote in reply", "Chat", ["⌘L"], note: "The selected text, or just the cursor in the composer") { $0.quoteSelection(); return true },
        Hotkey("stop", "Stop the turn", "Chat", ["⌘."]) { m in
            let id = m.openId
            guard m.isChatRoute, let s = m.sessions.first(where: { $0.id == id }), m.isLive(s) else { return false }
            Task { await m.stop(id) }
            return true
        },
        Hotkey("explain", "Explain this chat", "Chat", ["⇧⌘U"], note: "The chat explains itself in plain words; in the orchestrator's composer, the orchestrator explains the chat beside it") { $0.quickAsk(explain: true) },
        Hotkey("brief", "Ask for a summary", "Chat", ["⇧⌘B"], note: "In a chat: where its work stands. In the orchestrator's composer or off a chat: the project's catch-up on the last 8 hours") { $0.quickAsk() },

        Hotkey("split", "Split right", "Panes", ["⌘\\"]) { m in
            guard m.isChatRoute else { return false }
            m.splitRight()
            return true
        },
        Hotkey("close-pane", "Close the pane", "Panes", ["⇧⌘W"]) { m in
            guard m.isChatRoute, m.isSplit else { return false }
            m.closeFocusedPane()
            return true
        },
        Hotkey("prev-pane", "Focus the previous pane", "Panes", ["⌥⌘←"]) { m in
            guard m.isChatRoute, m.isSplit else { return false }
            m.stepPane(-1)
            return true
        },
        Hotkey("next-pane", "Focus the next pane", "Panes", ["⌥⌘→"]) { m in
            guard m.isChatRoute, m.isSplit else { return false }
            m.stepPane(1)
            return true
        },

        Hotkey("orchestrator", "Ask the orchestrator", "Orchestrator", ["⌘O"], note: "The cursor in its composer, in the panel") { $0.showOrchestrator(); return true },
        Hotkey("panel", "Show or hide the orchestrator", "Orchestrator", ["⌥⌘O"]) { m in
            if m.onChatPage { m.togglePanel() } else { m.showOrchestrator(focus: false) }
            return true
        },

        Hotkey("terminal", "Show or hide the terminal", "Terminal", ["⌃`"], scope: .global) { m in
            m.paletteOpen = false
            ConsoleStore.shared.toggle()
            return true
        },
        Hotkey("new-terminal", "New terminal", "Terminal", ["⌃⇧`"], scope: .global) { m in
            m.paletteOpen = false
            ConsoleStore.shared.add(m.contextFolder)
            return true
        },
        Hotkey("terminal-panel", "Show or hide the panel", "Terminal", ["⌘J"]) { _ in ConsoleStore.shared.togglePanel(); return true },
        Hotkey("clear-terminal", "Clear the terminal", "Terminal", ["⌘K"], scope: .panel, note: "In the terminal panel") { _ in
            ConsoleStore.shared.active?.clear()
            return true
        },
    ]

    static let byId = Dictionary(uniqueKeysWithValues: all.map { ($0.id, $0) })
}

/// The combos in use: the defaults with your changes over them.
@MainActor @Observable final class KeyMap {
    static let shared = KeyMap()
    static let storeKey = "shortcuts"

    struct Slot: Equatable { let id: String; let index: Int }

    /// Your changes by hotkey id; a hotkey that isn't here has its defaults.
    private(set) var custom: [String: [Combo]] = ((UserDefaults.standard.dictionary(forKey: storeKey) as? [String: [String]]) ?? [:])
        .filter { Hotkey.byId[$0.key] != nil }.mapValues { $0.map(Combo.init) }
    /// The combo Settings › Shortcuts is recording, and why the last key typed there wasn't taken.
    var recording: Slot? = nil { didSet { problem = "" } }
    var problem = ""
    /// Hotkeys by combo, the panel's first (they win in the terminal panel).
    @ObservationIgnored private var index: [Combo: [Hotkey]]? = nil

    /// Your combos for a hotkey, else its defaults but any you gave another
    /// hotkey of its scope (yours win; a panel key and an app key may share one).
    func combos(_ id: String) -> [Combo] {
        if let mine = custom[id] { return mine }
        let panel = Hotkey.byId[id]?.scope == .panel
        let others = custom.filter { $0.key != id && (Hotkey.byId[$0.key]?.scope == .panel) == panel }
        let taken = Set(others.values.flatMap { $0 })
        return (Hotkey.byId[id]?.defaults ?? []).filter { !taken.contains($0) }
    }
    func label(_ id: String) -> String { combos(id).first?.label ?? "" }
    func shortcut(_ id: String) -> KeyboardShortcut? { combos(id).first?.shortcut }

    func hotkeys(for c: Combo) -> [Hotkey] {
        if let index { return index[c] ?? [] }
        var built: [Combo: [Hotkey]] = [:]
        for h in Hotkey.all.sorted(by: { ($0.scope == .panel ? 0 : 1) < ($1.scope == .panel ? 0 : 1) }) {
            for c in combos(h.id) { built[c, default: []].append(h) }
        }
        index = built
        return built[c] ?? []
    }

    func set(_ id: String, _ list: [Combo]) {
        let unique = list.reduce(into: [Combo]()) { if !$0.contains($1) { $0.append($1) } }
        custom[id] = unique == Hotkey.byId[id]?.defaults ? nil : unique
        save()
    }

    func reset(_ id: String) { custom[id] = nil; save() }
    func resetAll() { custom = [:]; save() }

    private func save() {
        index = nil
        UserDefaults.standard.set(custom.mapValues { $0.map(\.label) }, forKey: Self.storeKey)
    }

    /// The other hotkey with `c`. A panel-only key shadows the rest on purpose,
    /// so it only clashes with another panel key.
    func clash(_ c: Combo, with h: Hotkey) -> Hotkey? {
        Hotkey.all.first { $0.id != h.id && ($0.scope == .panel) == (h.scope == .panel) && combos($0.id).contains(c) }
    }

    /// A key typed while a row records: Esc stops, ⌫ removes that combo, and
    /// anything else becomes it unless it's plain typing, reserved or taken.
    func capture(_ e: NSEvent) -> Bool {
        guard let slot = recording, let h = Hotkey.byId[slot.id] else { recording = nil; return false }
        guard let c = Combo(e) else { return true }
        var list = combos(h.id)
        if c.mods.isEmpty, c.key == "escape" { recording = nil; return true }
        if c.mods.isEmpty, c.key == "delete" || c.key == "forwarddelete" {
            if list.indices.contains(slot.index) { list.remove(at: slot.index); set(h.id, list) }
            recording = nil
            return true
        }
        if c.mods.isDisjoint(with: [.command, .control, .option]) { problem = "Hold ⌘, ⌃ or ⌥ with the key"; return true }
        if let what = Combo.reserved[c.label] { problem = "\(c.label) is \(what)"; return true }
        if let o = clash(c, with: h) { problem = "\(c.label) is already \(o.title)"; return true }
        if list.indices.contains(slot.index) { list[slot.index] = c } else { list.append(c) }
        set(h.id, list)
        recording = nil
        return true
    }
}

/// A menu item bound to a hotkey: its action, and its first combo as set.
struct HotkeyItem: View {
    let model: AppModel
    let id: String
    let title: String
    let icon: String

    var body: some View {
        Button { _ = Hotkey.byId[id]?.run(model) } label: { Label { Text(title) } icon: { menuImage(icon) } }
            .keyboardShortcut(KeyMap.shared.shortcut(id))
    }
}

extension AppModel {
    /// ⌘L: the selected text as a quote in the composer, else just the cursor there.
    func quoteSelection() {
        // A transcript's text: into the composer of the chat it's in.
        if let v = NSApp.keyWindow?.firstResponder as? RichTextView, v.selectedRange().length > 0 { return v.quoteSelection() }
        let pb = NSPasteboard.general
        let before = pb.changeCount
        let saved = pb.string(forType: .string)
        NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: nil)
        if pb.changeCount != before, let picked = pb.string(forType: .string), !picked.isEmpty {
            quoteIntoComposer(picked)
            if let saved { pb.clearContents(); pb.setString(saved, forType: .string) }
        } else {
            focusComposer += 1
        }
    }

    /// ⌥↑/⌥↓ (⌥⇧ for any message) in the focused pane's chat; a composer with
    /// text keeps them for its cursor.
    func stepMessage(_ delta: Int, all: Bool) -> Bool {
        guard isChatRoute, !paletteOpen, !composeOpen else { return false }
        if let tv = NSApp.keyWindow?.firstResponder as? NSTextView, tv.isEditable, !tv.string.isEmpty { return false }
        guard panes.indices.contains(focusedPane), panes[focusedPane].tab == "chat", let nav = messageNavs[panes[focusedPane].run] else { return false }
        nav.step(delta, all: all)
        return true
    }

    /// ⇧⌘G: the focused chat's Changes; on a project's page, its Source Control.
    func showChanges() -> Bool {
        switch route {
        case .session(let id): showTab("changes", of: id)
        case .project(let p), .git(let p): toggleGit(p)
        default: return false
        }
        return true
    }

    /// Explain or Summary from a key, a menu or ⌘K, on the focused chat: the
    /// one whose composer has the keys, else the focused pane's. A chat asks
    /// itself; the orchestrator explains the chat open beside it and sums up
    /// its project, as off a chat (where Explain does nothing).
    @discardableResult
    func quickAsk(explain: Bool = false) -> Bool {
        if let own = composerFocus ?? explainTarget, !isOrchestratorRun(own) {
            Task { await ask(own, explain: explain) }
            return true
        }
        let chat = explain ? explainTarget : nil
        if explain, chat == nil { return false }
        let pid = contextProject ?? panelProject, run = orchestratorId(pid)
        Task {
            await ensureOrchestrator(pid)
            if let chat { await self.explain(orchestrator: run, chat: chat) } else { await brief(run) }
        }
        return true
    }

    func openInbox(_ tab: String) {
        inboxTab = tab
        navigate(.inbox)
    }
}

// MARK: - Settings › Shortcuts

struct ShortcutsSettings: View {
    let q: String
    private var keys: KeyMap { KeyMap.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Hotkey.groups, id: \.self) { g in
                SSection(title: g) {
                    ForEach(Hotkey.all.filter { $0.group == g && Prefs.hit(q, $0.title, g, $0.note, keys.combos($0.id).map(\.label).joined(separator: " "), "keyboard shortcut keys") }) { h in
                        ShortcutRow(hotkey: h)
                    }
                } trailing: {
                    if g == Hotkey.groups.first, !keys.custom.isEmpty, q.isEmpty {
                        Button("Reset all") { keys.resetAll() }.buttonStyle(LButton(small: true)).help("Every shortcut back to its default")
                    }
                }
            }
            SSection(title: "Fixed", detail: "Where you type; these don't change") {
                ForEach(Self.fixed.filter { Prefs.hit(q, $0.0, $0.1, "keyboard shortcut keys fixed composer") }, id: \.0) { f in
                    HStack(spacing: 12.z) {
                        Text(f.0).font(T.ui(13, .medium)).foregroundStyle(T.text)
                        Spacer()
                        Kbd(keys: f.1)
                    }
                    .padding(.horizontal, 16.z).frame(minHeight: 40.z)
                }
            }
        }
        .onDisappear { keys.recording = nil }
    }

    static let fixed = [("Send", "↩"), ("New line", "⇧↩"), ("Queue after the turn", "⌘↩"), ("Interrupt and send", "⌥↩"), ("Save an editor", "⌘S"), ("Filter the page", "⌘F"), ("Close a menu or clear a filter", "esc")]
}

/// A hotkey's row: its combos as keys (click one to record a new one, ⌫
/// while recording removes it), + for another, ↺ back to the defaults.
struct ShortcutRow: View {
    let hotkey: Hotkey
    @StateObject private var hover = Box(false)
    private var keys: KeyMap { KeyMap.shared }

    var body: some View {
        let combos = keys.combos(hotkey.id)
        let recording = keys.recording?.id == hotkey.id
        HStack(spacing: 12.z) {
            VStack(alignment: .leading, spacing: 2.z) {
                Text(hotkey.title).font(T.ui(13, .medium)).foregroundStyle(T.text)
                if recording && !keys.problem.isEmpty {
                    Text(keys.problem).font(T.ui(11.5)).foregroundStyle(T.orange).transition(.opacity)
                } else if recording {
                    Text("Type the new keys: esc stops, ⌫ removes this one").font(T.ui(11.5)).foregroundStyle(T.text3)
                } else if !hotkey.note.isEmpty {
                    Text(hotkey.note).font(T.ui(11.5)).foregroundStyle(T.text3)
                }
            }
            Spacer(minLength: 8.z)
            ForEach(Array(combos.enumerated()), id: \.offset) { i, c in cap(c.label, i) }
            if combos.isEmpty || keys.recording == KeyMap.Slot(id: hotkey.id, index: combos.count) { cap("None", combos.count) }
            else {
                IconButton(icon: "plus", help: "Add another shortcut", size: B.mini) { keys.recording = .init(id: hotkey.id, index: combos.count) }
                    .opacity(hover.v ? 1 : 0)
            }
            IconButton(icon: "arrow.uturn.backward", help: "Back to \(hotkey.defaults.isEmpty ? "none" : hotkey.defaults.map(\.label).joined(separator: ", "))", size: B.mini) { keys.reset(hotkey.id) }
                .opacity(keys.custom[hotkey.id] != nil ? 1 : 0)
                .disabled(keys.custom[hotkey.id] == nil)
        }
        .padding(.horizontal, 16.z).padding(.vertical, 8.z).frame(minHeight: 44.z)
        .contentShape(Rectangle())
        .hoverBox(hover)
        .animation(M.snappy, value: keys.problem)
    }

    func cap(_ text: String, _ i: Int) -> some View {
        let slot = KeyMap.Slot(id: hotkey.id, index: i)
        let on = keys.recording == slot
        return Button { keys.recording = on ? nil : slot } label: {
            Text(on ? "Type the keys…" : text).font(T.ui(12, .medium)).monospacedDigit().frame(minWidth: 34.z)
        }
        .buttonStyle(LButton(on ? .primary : .secondary, small: true))
        .help(on ? "Esc stops; ⌫ removes it" : "Click, then type the new keys")
    }
}
