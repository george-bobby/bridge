import SwiftUI

// MARK: - Per-project layouts
//
// The chat page is on one project at a time (`panelProject`): its panes hold
// that project's chats and only those, and the panel on its right is that
// project's orchestrator. Leaving a project keeps its page as it stands and
// opening one puts it back: the same chats, tabs, widths, strips, details and
// focused pane, or its Source Control when that's where you were. A project
// opened for the first time gets its latest chat, or its own empty page.
// Layouts outlive a launch (UserDefaults `chat.layouts`, the chat page's
// project in `chat.project`); tabs whose content the app doesn't keep either
// (terminals, browser tabs, subagents, artifacts) come back as the chat.

/// A pane as it is kept: what it shows and how it sits, without its live id.
struct SavedPane: Codable {
    var run: String
    var tab: String
    var weight: Double
    var details: Bool
    var collapsed: Bool
}

/// One project's chat page.
struct SavedLayout: Codable {
    var panes: [SavedPane]
    var focused: Int
    /// It was showing the project's Source Control, with the panes behind it.
    var git: Bool
}

extension AppModel {
    static let layoutsKey = "chat.layouts"
    static let projectKey = "chat.project"
    /// A snapshot run shares the installed app's defaults: it keeps its
    /// layouts in memory, as walkthroughs keep what they've seen, so a run of
    /// the pages never moves yours.
    static let keepsLayouts = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_DIR"] == nil && ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_COMPOSER"] == nil
    /// The demo shares those defaults too, and its projects are its own, so it
    /// remembers its layouts in a file of its own.
    static let demoStore = UserDefaults(suiteName: "bridge.demo")

    /// Where this run's layouts live, or nil for memory alone.
    var layoutStore: UserDefaults? {
        guard Self.keepsLayouts else { return nil }
        return demoServer ? Self.demoStore : .standard
    }

    /// The project the chat page was on last.
    static var lastProject: String { keepsLayouts ? UserDefaults.standard.string(forKey: projectKey) ?? rootId : rootId }

    /// The demo's own layouts, once the first `state` says it is the demo: the
    /// ones read at launch were yours, and its chats are nothing like them.
    /// A snapshot run reads none, so its pages are the same every time.
    func adoptDemoLayouts() {
        guard demoServer, let store = layoutStore else { return }
        layouts = Self.loadLayouts(store)
        if let p = store.string(forKey: Self.projectKey), project(p) != nil { panelProject = p }
    }

    /// The project a chat belongs to, when Bridge knows it and it still exists.
    func projectOf(_ run: String) -> String? {
        guard let p = sessions.first(where: { $0.id == run })?.project, project(p) != nil else { return nil }
        return p
    }

    /// A chat that left the chat page's project: archived, or moved to another.
    func leftProject(_ run: String) -> Bool {
        guard !run.isEmpty, let s = sessions.first(where: { $0.id == run }) else { return false }
        return s.archived || (s.project != panelProject && project(s.project) != nil)
    }

    /// The chats ⌥⌘↑/↓ step and ⌘\ splits to: the chat page's project alone,
    /// its pinned chats first, then the sidebar's order under it.
    var projectChats: [String] {
        let pid = panelProject
        let pinned = boardSessions.filter { $0.pinned && $0.project == pid }.sorted { $0.updatedAt > $1.updatedAt }
        return pinned.map(\.id) + sidebarSessions(in: pid).map(\.id)
    }

    // MARK: switching

    /// Put the chat page on a project: the one you leave is kept as it stands,
    /// the one you open comes back as you left it. `keepRoute` is for a caller
    /// that opens something itself (a chat of that project): it restores the
    /// panes and leaves the route alone.
    func enterProject(_ pid: String, keepRoute: Bool = false) {
        guard !switching, project(pid) != nil else { return }
        // Its panes are already the row on screen (`layoutLive`; false until
        // one is put up, so the first chat page of a launch gets the kept
        // one): only the route may need moving, off Source Control or back
        // from another page.
        if pid == panelProject, layoutLive, liveRow(pid) {
            if !keepRoute, !onChatPage || route == .git(pid) { showPanes(pid) }
            return
        }
        rememberLayout()
        switching = true
        panelProject = pid
        let kept = layouts[pid]
        let saved = restorable(kept, pid)
        panes = saved?.panes.map { Pane(run: $0.run, tab: $0.tab, weight: CGFloat($0.weight), details: $0.details, collapsed: $0.collapsed) }
            ?? [Pane(run: sidebarSessions(in: pid).max(by: { $0.updatedAt < $1.updatedAt })?.id ?? "")]
        focusedPane = min(max(0, saved?.focused ?? 0), max(0, panes.count - 1))
        if let one = saved?.panes, one.count == 1 { inspectorShown = one[0].details }
        layoutLive = true
        switching = false
        if keepRoute { syncLayout() } else if kept?.git == true { route = .git(pid) } else { showPanes(pid) }
    }

    /// The row on screen is still this project's to show: a pane whose chat
    /// was archived, moved or removed while you were off the chat page (where
    /// `syncLayout` doesn't run) makes it stale, and what was kept is used
    /// instead.
    private func liveRow(_ pid: String) -> Bool {
        panes.allSatisfy { p in
            p.run.isEmpty || sessions.first { $0.id == p.run }.map { !$0.archived && $0.project == pid } ?? sessions.isEmpty
        }
    }

    /// The route for the project's panes as they are: the focused chat, its
    /// latest when the panes hold none, else its empty page.
    private func showPanes(_ pid: String) {
        let run = panes.indices.contains(focusedPane) ? panes[focusedPane].run : ""
        if !run.isEmpty { return open(run) }
        guard let latest = sidebarSessions(in: pid).max(by: { $0.updatedAt < $1.updatedAt })?.id else { return route = .project(pid) }
        placeInPanes(latest)
        open(latest)
    }

    // MARK: keeping them

    /// The chat page as it stands, kept under its project. Called on every
    /// pane, focus and route change, so a layout is never a switch behind; a
    /// pane whose chat has just left the project isn't kept.
    func syncLayout() {
        guard !switching, layoutLive, onChatPage, project(panelProject) != nil else { return }
        var kept: [SavedPane] = []
        var focus = 0
        for (i, p) in panes.enumerated() where !p.run.isEmpty && !leftProject(p.run) {
            if i == focusedPane { focus = kept.count }
            // One pane's details are the window's (`paneShowsDetails`), so
            // that's what comes back with it.
            kept.append(SavedPane(run: p.run, tab: p.tab, weight: Double(p.weight), details: isSplit ? p.details : inspectorShown, collapsed: p.collapsed))
        }
        let git = route == .git(panelProject)
        // Nothing of its own left (every chat moved or archived, or it never
        // had one): it starts fresh next time rather than keep an empty row.
        layouts[panelProject] = kept.isEmpty && !git ? nil : SavedLayout(panes: kept, focused: focus, git: git)
        saveLayouts()
    }

    func rememberLayout() { syncLayout() }

    /// A chat archived or moved away leaves every layout it sits in (the
    /// page it's open on follows it: `followRoute`).
    func dropFromLayouts(_ run: String) {
        var changed = false
        for (pid, l) in layouts {
            let kept = l.panes.filter { $0.run != run }
            guard kept.count != l.panes.count else { continue }
            changed = true
            layouts[pid] = even(l, kept)
        }
        if changed { saveLayouts() }
    }

    func forgetLayout(_ pid: String) {
        guard layouts.removeValue(forKey: pid) != nil else { return }
        saveLayouts()
    }

    /// What of a kept layout can still be shown: its chats as they are now,
    /// nothing archived, nothing another project's. Nil is "start it fresh".
    private func restorable(_ saved: SavedLayout?, _ pid: String) -> SavedLayout? {
        guard var l = saved else { return nil }
        // Before the first `runs` payload nothing is known: trust what was kept.
        if !sessions.isEmpty {
            let kept = l.panes.filter { p in
                guard !p.run.isEmpty, let s = sessions.first(where: { $0.id == p.run }) else { return false }
                return !s.archived && s.project == pid
            }
            if kept.count != l.panes.count { l = even(l, kept) }
        }
        guard !l.panes.isEmpty, l.panes.count <= Self.maxPanes else { return nil }
        if !l.panes.contains(where: { !$0.collapsed }) { l.panes[0].collapsed = false }
        l.focused = min(max(0, l.focused), l.panes.count - 1)
        return l
    }

    /// A layout that lost panes evens the rest out rather than keep one wide,
    /// and keeps the focus on the pane that had it, wherever it has moved to.
    private func even(_ l: SavedLayout, _ kept: [SavedPane]) -> SavedLayout {
        let had = l.panes.indices.contains(l.focused) ? l.panes[l.focused] : nil
        let focus = had.flatMap { h in kept.firstIndex { $0.run == h.run && $0.tab == h.tab } } ?? min(l.focused, max(0, kept.count - 1))
        return SavedLayout(panes: kept.map { var p = $0; p.weight = 1; return p }, focused: focus, git: l.git)
    }

    // MARK: across launches

    /// Written a beat after the last change: a divider drag changes a weight
    /// on every frame.
    private func saveLayouts() {
        layoutSave?.cancel()
        layoutSave = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled else { return }
            self?.writeLayouts()
        }
    }

    func writeLayouts() {
        guard let store = layoutStore else { return }
        let known = Set(projects.map(\.id))
        let keep = known.isEmpty ? layouts : layouts.filter { known.contains($0.key) }
        guard let data = try? JSONEncoder().encode(keep) else { return }
        store.set(data, forKey: Self.layoutsKey)
    }

    /// Only the tabs that outlive a launch come back: a terminal, browser,
    /// subagent or artifact tab is gone with the window, so its pane is the chat.
    static func loadLayouts(_ store: UserDefaults?) -> [String: SavedLayout] {
        guard let store, let data = store.data(forKey: layoutsKey),
              let saved = try? JSONDecoder().decode([String: SavedLayout].self, from: data) else { return [:] }
        var out: [String: SavedLayout] = [:]
        for (pid, l) in saved {
            var panes: [SavedPane] = []
            for var p in l.panes where !p.run.isEmpty {
                if p.tab != "chat" && p.tab != "changes" { p.tab = "chat" }
                if panes.contains(where: { $0.run == p.run && $0.tab == p.tab }) { continue }
                panes.append(p)
            }
            guard panes.count <= maxPanes, !panes.isEmpty || l.git else { continue }
            if !panes.isEmpty, !panes.contains(where: { !$0.collapsed }) { panes[0].collapsed = false }
            out[pid] = SavedLayout(panes: panes, focused: min(max(0, l.focused), max(0, panes.count - 1)), git: l.git)
        }
        return out
    }
}
