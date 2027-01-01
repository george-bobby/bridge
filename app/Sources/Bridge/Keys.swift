import AppKit
import SwiftTerm
import SwiftUI

// MARK: - Key monitor
//
// One local key monitor runs every shortcut (Shortcuts.swift: `Hotkey`,
// `KeyMap`), ahead of the menus: they can't express ⌃Tab or ⌃⇧`, and a focused
// terminal would eat ⌃ keys first. A key a hotkey turns down goes on to the
// menus, the text view or the shell.

@MainActor enum Keys {
    private static var monitor: Any?

    static func install(_ model: AppModel) {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { e in
            MainActor.assumeIsolated { handle(e, model) } ? nil : e
        }
    }

    static func handle(_ e: NSEvent, _ model: AppModel) -> Bool {
        let keys = KeyMap.shared
        if keys.recording != nil { return keys.capture(e) }
        if Walkthrough.shared.key(e, model) { return true }
        // Esc closes a project's settings, unless a popover over them (a titled window's key only) has it.
        if model.projectSettings != nil, e.keyCode == 53, e.window?.styleMask.contains(.titled) ?? false { model.projectSettings = nil; return true }
        // Every hotkey holds ⌘, ⌃ or ⌥: plain typing never gets past here.
        guard !e.modifierFlags.isDisjoint(with: [.command, .control, .option]), e.window?.isKeyWindow ?? true, NSApp.modalWindow == nil,
              !model.importOpen, model.mcpSheet == nil, model.projectSettings == nil, model.archiveAsk == nil, let c = Combo(e) else { return false }
        let inPanel = ConsoleStore.shared.focused
        let inTerminal = e.window?.firstResponder is TerminalView
        for h in keys.hotkeys(for: c) {
            switch h.scope {
            case .panel: if !inPanel { continue }
            case .global: break
            case .terminal: if model.paletteOpen { continue }
            case .app: if model.paletteOpen || inTerminal && !c.mods.contains(.command) { continue }
            }
            if h.run(model) { return true }
        }
        return false
    }
}

extension AppModel {
    /// The focused pane's tabs in strip order.
    func tabKeys(of run: String) -> [String] {
        var keys = ["chat", "changes"]
        if terminalTabs.contains(run) { keys.append("term") }
        keys += (browserTabs[run] ?? []).map { "web-\($0.id)" }
        keys += (taskTabs[run] ?? []).map { "task-\($0)" }
        keys += (artifactTabs[run] ?? []).map { "art-\($0)" }
        return keys
    }

    /// ⌃Tab / ⌃⇧Tab: the next or previous tab of the focused pane, wrapping.
    @discardableResult func stepTab(_ delta: Int) -> Bool {
        guard isChatRoute, panes.indices.contains(focusedPane) else { return false }
        let p = panes[focusedPane]
        let keys = tabKeys(of: p.run)
        guard let i = keys.firstIndex(of: p.tab) else { return false }
        let next = keys[(i + delta + keys.count) % keys.count]
        showTab(next, of: p.run, in: isSplit ? p.id : nil)
        return true
    }

    /// ⌘W: close the focused pane's browser, terminal, task or artifact tab; on the
    /// chat or Changes side by side, the pane. Anything else is the window's.
    func closeFocusedTab() -> Bool {
        guard isChatRoute, panes.indices.contains(focusedPane) else { return false }
        let p = panes[focusedPane]
        if p.tab == "term" { closeTerminalTab(p.run); return true }
        if p.tab.hasPrefix("web-") { closeBrowser(p.run, String(p.tab.dropFirst(4))); return true }
        if p.tab.hasPrefix("task-") { closeTaskTab(p.run, String(p.tab.dropFirst(5))); return true }
        if p.tab.hasPrefix("art-") { closeArtifact(p.run, String(p.tab.dropFirst(4))); return true }
        if isSplit { closePane(p.id); return true }
        return false
    }
}

/// The Terminal menu, VS Code's names and keys.
struct ConsoleCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandMenu("Terminal") {
            HotkeyItem(model: model, id: "terminal", title: "Toggle Terminal", icon: "terminal")
            HotkeyItem(model: model, id: "new-terminal", title: "New Terminal", icon: "plus.rectangle")
            Button { ConsoleStore.shared.kill() } label: { Label("Kill Terminal", systemImage: "trash") }
            // Its key is the panel's own (⌘K elsewhere is the command menu): said, not bound.
            let clear = KeyMap.shared.label("clear-terminal")
            Button { ConsoleStore.shared.active?.clear() } label: { Label(clear.isEmpty ? "Clear Terminal" : "Clear Terminal (\(clear))", systemImage: "eraser") }
            Divider()
            HotkeyItem(model: model, id: "terminal-panel", title: "Toggle Panel", icon: "rectangle.bottomthird.inset.filled")
            Button { ConsoleStore.shared.toggleMaximized() } label: { Label("Maximize Panel Size", systemImage: "arrow.up.left.and.arrow.down.right") }
        }
    }
}
