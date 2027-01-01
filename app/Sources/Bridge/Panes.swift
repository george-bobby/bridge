import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Split panes
//
// The chat page is a row of panes. Each pane shows one tab of one session
// (its chat, Changes, Terminal or a browser tab); one pane is the plain
// chat, with the page header, tab strip and details column. Side by side,
// every pane is self-contained: its own header (title, tabs, details, menu,
// minimize, close) and its own details (a column when it's wide, a drawer
// otherwise). The focused pane is the route's session and `model.chatTab`,
// so shortcuts act on it. No two panes show the same (session, tab): a web
// view or a terminal can only live in one place, and two composers on one
// chat would only confuse. Nor do two strips list one: a chat in two panes
// splits its tabs between them (`tabOwner`), and the second pane beside the
// first shares its header rather than repeat the title (`PaneHeader.continued`).

struct Pane: Identifiable, Hashable {
    let id = UUID().uuidString
    var run: String
    var tab = "chat"
    var weight: CGFloat = 1
    /// Side by side: this pane's details drawer is unfolded (one pane uses
    /// `inspectorShown`).
    var details = false
    /// Minimized to a narrow strip with its icon and title.
    var collapsed = false
}

enum PaneEdge { case leading, trailing, center }

struct DropZone: Equatable { let pane: String; let edge: PaneEdge }

/// What a drag carries: a sidebar session is its bare id (`.draggable(s.id)`),
/// a tab is `bridge-tab:<run>\t<tab>`, a pane header or strip the whole pane,
/// `bridge-pane:<pane id>`.
enum PanePayload {
    static let prefix = "bridge-tab:"
    static let panePrefix = "bridge-pane:"
    static func tab(_ run: String, _ tab: String) -> String { prefix + run + "\t" + tab }
    static func pane(_ id: String) -> String { panePrefix + id }

    static func paneId(_ raw: String) -> String? {
        raw.hasPrefix(panePrefix) ? String(raw.dropFirst(panePrefix.count)) : nil
    }

    @MainActor static func parse(_ raw: String, in model: AppModel) -> (run: String, tab: String)? {
        if let id = paneId(raw) {
            guard let j = model.pane(id) else { return nil }
            return (model.panes[j].run, model.panes[j].tab)
        }
        if raw.hasPrefix(prefix) {
            let parts = raw.dropFirst(prefix.count).split(separator: "\t", maxSplits: 1).map(String.init)
            guard parts.count == 2, !parts[0].isEmpty else { return nil }
            return (parts[0], parts[1])
        }
        let id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return model.sessions.contains(where: { $0.id == id }) ? (id, "chat") : nil
    }
}

extension AppModel {
    static let maxPanes = 4

    /// What the page container keys its transition on: chats, a project's
    /// page and its Source Control share the chat page, so moving between
    /// them (or focus between panes) never rebuilds the panel or the panes.
    var pageId: String { onChatPage ? "chat" : "\(route)" }

    var isSplit: Bool { panes.count > 1 }
    /// Sessions shown in a pane other than the focused one, and the panel's
    /// orchestrator (kept current off the chat page too, so it's never stale).
    var paneRuns: Set<String> {
        var runs = Set(panes.map(\.run))
        let o = panelRun
        if sessions.contains(where: { $0.id == o }) { runs.insert(o) }
        return runs.filter { !$0.isEmpty && $0 != openId }
    }

    func pane(_ id: String) -> Int? { panes.firstIndex { $0.id == id } }

    /// open(id) lands here first: a session already on screen gets focus,
    /// anything else replaces the focused pane's content.
    func placeInPanes(_ id: String) {
        guard panes.indices.contains(focusedPane) else { panes = [Pane(run: id)]; focusedPane = 0; return }
        if panes[focusedPane].run == id { return }
        if let j = panes.firstIndex(where: { $0.run == id }) { focusedPane = j; return }
        showIn(focusedPane, run: id, tab: panes[focusedPane].tab == "changes" ? "changes" : "chat")
    }

    /// A pane's chat and tab in one write: two would let `claimLeftTabs` file
    /// the old tab under the new chat.
    func showIn(_ j: Int, run: String, tab: String) {
        var p = panes[j]
        p.run = run
        p.tab = tab
        panes[j] = p
    }

    func focusPane(_ j: Int) {
        guard panes.indices.contains(j) else { return }
        if panes[j].collapsed { withAnimation(M.snappy) { panes[j].collapsed = false } }
        if focusedPane != j { focusedPane = j }
        let run = panes[j].run
        if !run.isEmpty, route != .session(run) || openId != run { open(run) }
    }

    func stepPane(_ delta: Int) {
        guard isSplit else { return }
        var j = focusedPane
        for _ in panes.indices {
            j = (j + delta + panes.count) % panes.count
            if !panes[j].collapsed { return focusPane(j) }
        }
    }

    /// A tab clicked in a pane's own strip (or opened from its + menu): shown
    /// in that pane, unless another pane has it (then it shows there, focused).
    func showTab(_ key: String, of run: String, in paneId: String?) {
        guard let paneId, let j = pane(paneId) else { return showTab(key, of: run) }
        if panes[j].tab == key { return focusPane(j) }
        if let k = tabClaim(run, key), k != j { return show(key, at: k) }
        panes[j].tab = key
        focusPane(j)
    }

    private func show(_ key: String, at j: Int) {
        if panes[j].tab != key { panes[j].tab = key }
        focusPane(j)
    }

    // MARK: each tab in one strip

    /// Every tab a chat has open, in its strip's order.
    func sessionTabs(_ run: String) -> [String] {
        var out = ["chat", "changes"]
        if terminalTabs.contains(run) { out.append("term") }
        out += (browserTabs[run] ?? []).map { "web-\($0.id)" }
        out += (taskTabs[run] ?? []).map { "task-\($0)" }
        out += (artifactTabs[run] ?? []).map { "art-\($0)" }
        return out
    }

    /// The pane a tab is in: the one showing it, else the one of its chat that showed it last.
    func tabClaim(_ run: String, _ tab: String) -> Int? {
        if let j = panes.firstIndex(where: { $0.run == run && $0.tab == tab }) { return j }
        guard let id = tabHomes[run + "\t" + tab], let j = pane(id), panes[j].run == run else { return nil }
        return j
    }

    /// The pane whose strip lists a tab: where it is (`tabClaim`), else with
    /// the chat's own tab (a tab never shown yet), else the chat's first pane.
    func tabOwner(_ run: String, _ tab: String) -> Int? {
        tabClaim(run, tab) ?? tabClaim(run, "chat") ?? panes.firstIndex { $0.run == run }
    }

    /// The tabs in a pane's strip: all of its chat's when no other pane shows
    /// that chat, else only the ones it owns.
    func paneTabs(_ p: Pane) -> [String] {
        let all = sessionTabs(p.run)
        guard panes.filter({ $0.run == p.run }).count > 1 else { return all }
        return all.filter { t in tabOwner(p.run, t).map { panes[$0].id == p.id } ?? true }
    }

    /// What pane `j` shows once `tab` leaves it: another of its own tabs (the
    /// chat or Changes first), or nil when it has none left.
    func nextTab(_ j: Int, without tab: String) -> String? {
        let rest = paneTabs(panes[j]).filter { $0 != tab }
        return ["chat", "changes"].first(where: rest.contains) ?? rest.last
    }

    /// Records the tab a pane switched away from as that pane's, and forgets a
    /// pane's tabs once it shows another chat (`panes`' didSet).
    func claimLeftTabs(_ old: [Pane]) {
        for o in old where !o.run.isEmpty {
            guard let n = panes.first(where: { $0.id == o.id }) else { continue }
            if n.run != o.run {
                tabHomes = tabHomes.filter { $0.value != o.id }
            } else if n.tab != o.tab {
                tabHomes[o.run + "\t" + o.tab] = o.id
            }
        }
    }

    /// A pane moved off with one tab leaves the rest of its tabs to the pane standing in for it.
    private func rehome(_ from: String, to: String, except tab: String) {
        for (k, v) in tabHomes where v == from && !k.hasSuffix("\t" + tab) { tabHomes[k] = to }
    }

    /// The details are for a chat and its changes; a browser or terminal
    /// wants the room. One pane follows ⌥⌘I; side by side, each pane its own.
    func paneShowsDetails(_ p: Pane) -> Bool {
        !p.run.isEmpty && (isSplit ? p.details && detailsPane(p.run) == p.id : inspectorShown) && (p.tab == "chat" || p.tab == "changes")
    }

    /// Side by side, a chat's details go under one pane: its first on the chat
    /// or Changes, an expanded one before a minimized one (which has no drawer).
    func detailsPane(_ run: String) -> String? {
        let hosts = panes.filter { $0.run == run && ($0.tab == "chat" || $0.tab == "changes") }
        return (hosts.first { !$0.collapsed } ?? hosts.first)?.id
    }

    /// The chat's details are open, under whichever pane has them.
    func detailsShown(_ run: String) -> Bool {
        guard isSplit else { return inspectorShown }
        return detailsPane(run).flatMap(pane).map { paneShowsDetails(panes[$0]) } ?? false
    }

    /// By id, as the server names them (projects.js `isOrchestrator`): no scan of
    /// `sessions`, so the views asking per render don't observe the session list.
    func isOrchestratorRun(_ run: String) -> Bool { run == "orchestrator" || run.hasPrefix("orchestrator-") }

    /// ⌥⌘I, the title's info button and a pane's drawer: that pane's details (one
    /// pane: the column). On a browser, terminal or task tab they open on the
    /// session's chat: only the chat and Changes show them, and side by side
    /// only under one pane of it (`detailsPane`).
    func toggleDetails(_ paneId: String? = nil) {
        guard let j = paneId.flatMap(pane) ?? (panes.indices.contains(focusedPane) ? focusedPane : nil) else { return inspectorShown.toggle() }
        var p = panes[j]
        let onChat = p.tab == "chat" || p.tab == "changes"
        if isChatRoute, !p.run.isEmpty, !onChat || (isSplit && detailsPane(p.run) != p.id) {
            // The chat may already be in another pane: its details open there.
            if let k = detailsPane(p.run).flatMap(pane) {
                if !onChat { focusPane(k) }
                p = panes[k]
            } else {
                showTab("chat", of: p.run, in: isSplit ? p.id : nil)
                guard let k = tabClaim(p.run, "chat") else { return }
                p = panes[k]
            }
            // ⌥⌘I from another tab shows them; a pane's info button toggles them.
            if !onChat && paneId == nil && paneShowsDetails(p) { return }
        }
        flipDetails(isSplit ? p.id : nil)
    }

    private func flipDetails(_ paneId: String?) {
        withAnimation(M.snappy) {
            guard isSplit, let j = paneId.flatMap(pane) else { return inspectorShown.toggle() }
            panes[j].details.toggle()
        }
        if let j = paneId.flatMap(pane), panes[j].details {
            let run = panes[j].run
            Task { await loadTask(run) }
        }
    }


    /// Minimize a pane to a strip; the last expanded pane stays put.
    func collapsePane(_ id: String) {
        guard isSplit, let j = pane(id), panes.filter({ !$0.collapsed }).count > 1 else { return }
        withAnimation(M.snappy) { panes[j].collapsed = true }
        if j == focusedPane {
            let order = Array(panes.indices[j...]) + panes.indices[..<j].reversed()
            if let k = order.first(where: { !panes[$0].collapsed }) { focusPane(k) }
        }
    }

    func evenOutPanes() {
        withAnimation(M.snappy) { for i in panes.indices { panes[i].weight = 1 } }
    }

    /// Back to one chat: the focused pane stays.
    func closeOtherPanes() {
        guard isSplit, panes.indices.contains(focusedPane) else { return }
        withAnimation(M.snappy) {
            var keep = panes[focusedPane]
            keep.weight = 1
            keep.collapsed = false
            panes = [keep]
            focusedPane = 0
        }
    }

    func loadTask(_ run: String) async {
        guard !run.isEmpty, run != openId else { return }
        let kind = runData(run)["kind"].string
        guard kind == "task" || kind == "slack" || kind.isEmpty else { return }
        if let t = try? await API.get("/api/tasks/\(API.q(run))") { taskCache[run] = t }
    }

    /// Switch to a tab of a session: in the pane that has it (`tabClaim`),
    /// otherwise the focused pane when it's on that session, else its first.
    func showTab(_ key: String, of run: String) {
        if let j = tabClaim(run, key) { return show(key, at: j) }
        if panes.indices.contains(focusedPane), panes[focusedPane].run == run { chatTab = key; return }
        if let j = panes.firstIndex(where: { $0.run == run }) { return show(key, at: j) }
        chatTab = key
    }

    /// A tab went away (closed browser, terminal, task or artifact): a pane on
    /// it shows another of its own tabs, or closes when it has none left.
    func vacate(_ run: String, _ tab: String) {
        for p in panes where p.run == run && p.tab == tab {
            guard let j = pane(p.id) else { continue }
            if let next = nextTab(j, without: tab) { panes[j].tab = next }
            else if isSplit { closePane(p.id) }
            else { panes[j].tab = "chat" }
        }
    }

    func forgetPanes(of run: String) {
        for p in panes where p.run == run && isSplit { closePane(p.id) }
    }

    func closePane(_ id: String) {
        guard isSplit, let j = pane(id) else { return }
        let wasFocused = j == focusedPane
        withAnimation(M.snappy) {
            let w = panes[j].weight
            panes.remove(at: j)
            panes[max(0, j - 1)].weight += w
            if focusedPane > j || focusedPane >= panes.count { focusedPane = max(0, focusedPane - 1) }
            // Never leave only strips behind.
            if panes.count == 1 || !panes.contains(where: { !$0.collapsed }) { panes[focusedPane].collapsed = false }
        }
        if wasFocused { focusPane(min(max(0, j - 1), panes.count - 1)) }
    }

    func closeFocusedPane() {
        if panes.indices.contains(focusedPane) { closePane(panes[focusedPane].id) }
    }

    /// Put (run, tab) beside `target` or into it. A tab moves, never
    /// duplicates: the pane it leaves keeps its other tabs and shows one of
    /// them (`nextTab`), or goes when it has none left.
    func dropInPane(run: String, tab: String, at target: String, edge: PaneEdge) {
        guard let t = pane(target) else { return }
        if tab.hasPrefix("web-") && !(browserTabs[run] ?? []).contains(where: { "web-\($0.id)" == tab }) { return }
        if tab.hasPrefix("task-") && !(taskTabs[run] ?? []).contains(String(tab.dropFirst(5))) { taskTabs[run, default: []].append(String(tab.dropFirst(5))) }
        if tab.hasPrefix("art-") && !(artifactTabs[run] ?? []).contains(String(tab.dropFirst(4))) { artifactTabs[run, default: []].append(String(tab.dropFirst(4))) }
        if tab == "term" { terminalTabs.insert(run) }
        let existing = panes.firstIndex { $0.run == run && $0.tab == tab }
        let rest = existing.flatMap { nextTab($0, without: tab) }
        withAnimation(M.snappy) {
            if edge == .center { dropInto(t, run: run, tab: tab, from: existing, rest: rest) } else { dropBeside(t, run: run, tab: tab, edge: edge, from: existing, rest: rest) }
        }
        focusPane(focusedPane)
    }

    /// Into pane `t`: it shows the tab. The pane it came from shows its next
    /// tab, or goes (into `t`'s room; a pane of another chat moves in as itself).
    private func dropInto(_ target: Int, run: String, tab: String, from e: Int?, rest: String?) {
        var t = target
        defer { panes[t].collapsed = false; focusedPane = t }
        guard let e, e != t else {
            if e == nil { showIn(t, run: run, tab: tab) }
            return
        }
        if let rest {
            panes[e].tab = rest
        } else if panes[t].run != run {
            // A pane already on screen moves as itself (same id): a new one
            // would rebuild its whole chat, a long stall on every move.
            var placed = panes.remove(at: e)
            if e < t { t -= 1 }
            placed.weight += panes[t].weight
            panes[t] = placed
            return
        } else {
            let w = panes.remove(at: e).weight
            if e < t { t -= 1 }
            panes[t].weight += w
        }
        showIn(t, run: run, tab: tab)
    }

    /// Beside pane `t`: a pane of its own. Taken from a pane with other tabs,
    /// that pane moves with it as itself (its view kept) and a new one stays
    /// in its place with the rest; with none, the pane itself moves.
    private func dropBeside(_ target: Int, run: String, tab: String, edge: PaneEdge, from e: Int?, rest: String?) {
        var t = target
        var placed = Pane(run: run, tab: tab)
        guard e != nil && rest == nil || panes.count < Self.maxPanes else {
            return say("Up to \(Self.maxPanes) panes side by side", bad: true)
        }
        if let e, let rest {
            placed = panes[e]
            let stay = Pane(run: run, tab: rest, weight: placed.weight, details: placed.details, collapsed: placed.collapsed)
            panes[e] = stay
            rehome(placed.id, to: stay.id, except: tab)
            placed.collapsed = false
            placed.details = false
        } else if let e, e == t {
            // Its only tab, onto its own edge: the pane goes to that end of the row.
            guard isSplit else { return }
            let moved = panes.remove(at: e)
            let at = edge == .leading ? 0 : panes.count
            panes.insert(moved, at: at)
            focusedPane = at
            return
        } else if let e {
            placed = panes.remove(at: e)
            placed.collapsed = false
            if e < t { t -= 1 }
        }
        // A new split evens the row out; the divider tunes it from there.
        let at = edge == .leading ? t : t + 1
        panes.insert(placed, at: at)
        for i in panes.indices { panes[i].weight = 1 }
        focusedPane = at
    }

    /// A whole pane dragged by its header or strip: beside `target`, or into
    /// it, where a pane of the same chat takes its tabs and it goes.
    func dropPane(_ id: String, at target: String, edge: PaneEdge) {
        guard let s = pane(id), let t = pane(target), s != t || edge != .center else { return }
        let moving = panes[s]
        withAnimation(M.snappy) {
            if edge == .center, panes[t].run == moving.run {
                for (k, v) in tabHomes where v == moving.id { tabHomes[k] = panes[t].id }
                let shown = moving.tab
                closePane(moving.id)
                if let k = pane(target) { panes[k].tab = shown; focusedPane = k }
            } else if edge == .center {
                dropInto(t, run: moving.run, tab: moving.tab, from: s, rest: nil)
            } else {
                dropBeside(t, run: moving.run, tab: moving.tab, edge: edge, from: s, rest: nil)
            }
        }
        focusPane(focusedPane)
    }

    /// "Open to the Side" / ⌥-click: the session's chat beside the focused
    /// pane (or focus it, when it's already on screen). Off the chat page,
    /// this is just open; another project's chat opens beside its own
    /// project's panes, never beside this project's (Layouts.swift).
    func openToSide(_ run: String) {
        if let p = projectOf(run) { enterProject(p, keepRoute: true) }
        guard isChatRoute, panes.indices.contains(focusedPane), !panes[focusedPane].run.isEmpty else { return open(run) }
        if let j = panes.firstIndex(where: { $0.run == run && $0.tab == "chat" }) { return focusPane(j) }
        if panes.count >= Self.maxPanes, let last = panes.last {
            return dropInPane(run: run, tab: "chat", at: last.id, edge: .center)
        }
        dropInPane(run: run, tab: "chat", at: panes[focusedPane].id, edge: .trailing)
    }

    /// ⌘\: open something useful beside the focused pane: this session's
    /// Changes (from its chat) or chat (from anything else), else the next
    /// chat in sidebar order that isn't on screen yet.
    func splitRight() {
        guard panes.indices.contains(focusedPane) else { return }
        let cur = panes[focusedPane]
        guard !cur.run.isEmpty else { return }
        let want = cur.tab == "chat" ? "changes" : "chat"
        if !panes.contains(where: { $0.run == cur.run && $0.tab == want }) {
            return dropInPane(run: cur.run, tab: want, at: cur.id, edge: .trailing)
        }
        let shown = Set(panes.filter { $0.tab == "chat" }.map(\.run))
        let order = projectChats
        let start = order.firstIndex(of: cur.run) ?? -1
        let next = (order[(start + 1)...] + order[..<max(0, start)]).first { !shown.contains($0) }
        if let next { dropInPane(run: next, tab: "chat", at: cur.id, edge: .trailing) }
    }

    /// Loads the panes' runs that aren't loaded; `all` re-reads every one (on
    /// reconnect). Loaded panes stay current through streamed deltas and
    /// per-run refreshes, so opening a chat never re-downloads its neighbours.
    func refreshPanes(all: Bool = false) async {
        let todo = paneRuns.filter { all || !isLoaded($0) }
        await withTaskGroup(of: Void.self) { g in
            for run in todo { g.addTask { await self.fetchRun(run) } }
        }
        for p in panes where p.details && isSplit && todo.contains(p.run) { await loadTask(p.run) }
    }

    // MARK: the orchestrator panel

    static let panelShareRange: ClosedRange<CGFloat> = 0.2...0.6

    /// The panel's orchestrator: the chat page's project's.
    var panelRun: String { orchestratorId(panelProject) }
    var panelSession: Session? { let o = panelRun; return sessions.first { $0.id == o } }

    // MARK: terminal tabs

    func openTerminalTab(_ run: String) {
        withAnimation(M.snappy) {
            terminalTabs.insert(run)
            showTab("term", of: run)
        }
    }

    func closeTerminalTab(_ run: String) {
        withAnimation(M.snappy) {
            terminalTabs.remove(run)
            vacate(run, "term")
        }
        terms.drop(run)
    }

    func tabLabel(_ tab: String, of run: String) -> (icon: String, label: String) {
        switch tab {
        case "chat": return ("bubble.left", "Chat")
        case "changes": return ("plusminus", "Changes")
        case "term": return ("terminal", "Terminal")
        case _ where tab.hasPrefix("task-"):
            let t = agentTask(run, String(tab.dropFirst(5)))
            return (t?.icon ?? "square.stack.3d.down.right", t?.title ?? "Task")
        case _ where tab.hasPrefix("art-"):
            let a = artifact(run, String(tab.dropFirst(4)))
            return (a?.icon ?? "doc", a?.title ?? "Artifact")
        default:
            let id = String(tab.dropFirst(4))
            let page = web.existing(id)
            return ("globe", page?.label ?? "Browser")
        }
    }

    func sessionTitle(_ run: String) -> String {
        guard let s = sessions.first(where: { $0.id == run }) else { return runData(run)["who"].nonEmpty ?? run }
        return s.isOrchestrator ? orchestratorTitle(s) : s.title
    }
}

// MARK: - Layout

/// Pane frames in window coordinates, for click-to-focus.
@MainActor final class PaneFrames {
    static let shared = PaneFrames()
    var frames: [String: CGRect] = [:]
    private var monitor: Any?
    private var dragTimer: Timer?
    private var dragCount = 0
    weak var model: AppModel?

    /// One event hook, installed once. A click inside a pane focuses it
    /// (whatever view takes the click: text views, the terminal and web views
    /// never let a SwiftUI gesture see it). And a drag of a session or tab
    /// arms the drop zones: the drag pasteboard is polled while the button is
    /// down, since a drag session runs its own event loop.
    func install(_ model: AppModel) {
        self.model = model
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] e in
            MainActor.assumeIsolated { self?.mouseDown(e) }
            return e
        }
    }

    private func mouseDown(_ e: NSEvent) {
        guard let model, let view = e.window?.contentView else { return }
        dragCount = NSPasteboard(name: .drag).changeCount
        watchDrag()
        // Under a walkthrough's scrim a click focuses nothing (Walkthrough.swift).
        guard case .session = model.route, model.isSplit, !model.paletteOpen, !model.composeOpen, Walkthrough.shared.tour == nil else { return }
        let p = CGPoint(x: e.locationInWindow.x, y: view.bounds.height - e.locationInWindow.y)
        // A minimized strip expands from its own controls, not any click.
        if let hit = frames.first(where: { $0.value.contains(p) })?.key, let j = model.pane(hit), j != model.focusedPane, !model.panes[j].collapsed {
            model.focusPane(j)
        }
    }

    private func watchDrag() {
        dragTimer?.invalidate()
        let t = Timer(timeInterval: 0.08, repeats: true) { [weak self] timer in
            MainActor.assumeIsolated {
                guard let self, let model = self.model else { return timer.invalidate() }
                if NSEvent.pressedMouseButtons & 1 == 0 {
                    timer.invalidate()
                    // Let a drop land before the catchers go away.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { if model.paneDragActive { model.paneDragActive = false; model.dropZone = nil } }
                    return
                }
                let pb = NSPasteboard(name: .drag)
                guard !model.paneDragActive, pb.changeCount != self.dragCount else { return }
                self.dragCount = pb.changeCount
                if case .session = model.route, let raw = pb.string(forType: .string), PanePayload.parse(raw, in: model) != nil {
                    model.paneDragActive = true
                }
            }
        }
        RunLoop.main.add(t, forMode: .common)
        dragTimer = t
    }
}

struct PaneArea: View {
    @Environment(AppModel.self) var model

    static var stripWidth: CGFloat { 40.z }
    /// Narrower than this a pane can't hold a chat (at a high zoom, say).
    static var minWidth: CGFloat { 220.z }

    /// The panes shown as strips: the minimized ones, plus, while the rest
    /// would be narrower than `minWidth`, the ones farthest from the focused
    /// pane, until there's room (a click on one focuses it, and it gets the room).
    static func strips(_ panes: [Pane], focused: Int, width: CGFloat) -> Set<String> {
        var out = Set(panes.filter(\.collapsed).map(\.id))
        let gaps = CGFloat(max(panes.count - 1, 0))
        var open = panes.indices.filter { !panes[$0].collapsed }.sorted { (abs($0 - focused), $0) < (abs($1 - focused), $1) }
        while open.count > 1, (width - gaps - CGFloat(out.count) * stripWidth) / CGFloat(open.count) < minWidth {
            out.insert(panes[open.removeLast()].id)
        }
        return out
    }

    /// Pane `i` shows the chat of the pane to its left, both open: they share
    /// one title row (`PaneHeader.continued`).
    static func continues(_ panes: [Pane], _ i: Int, strip: Set<String>) -> Bool {
        i > 0 && !panes[i].run.isEmpty && panes[i - 1].run == panes[i].run
            && !strip.contains(panes[i].id) && !strip.contains(panes[i - 1].id)
    }

    var body: some View {
        GeometryReader { g in
            let panes = model.panes
            let strip = Self.strips(panes, focused: model.focusedPane, width: g.size.width)
            let open = panes.filter { !strip.contains($0.id) }
            let total = max(open.reduce(0) { $0 + $1.weight }, 0.001)
            let gaps = CGFloat(max(panes.count - 1, 0))
            let strips = CGFloat(strip.count) * Self.stripWidth
            let usable = max(g.size.width - gaps - strips, 1)
            HStack(spacing: 0) {
                ForEach(Array(panes.enumerated()), id: \.element.id) { i, p in
                    let shared = Self.continues(panes, i, strip: strip)
                    if i > 0 {
                        PaneDivider(left: panes[i - 1].id, right: p.id, usable: usable, total: total,
                                    fixed: strip.contains(p.id) || strip.contains(panes[i - 1].id), shared: shared)
                    }
                    let w = strip.contains(p.id) ? Self.stripWidth : usable * p.weight / total
                    PaneView(pane: p, index: i, width: w, strip: strip.contains(p.id), continued: shared)
                        .frame(width: w)
                        .clipped()
                        .transition(.opacity)
                }
            }
        }
        .onAppear { PaneFrames.shared.install(model) }
    }
}

struct PaneDivider: View {
    @Environment(AppModel.self) var model
    let left: String
    let right: String
    let usable: CGFloat
    let total: CGFloat
    /// Next to a minimized strip: a plain hairline, nothing to resize.
    var fixed = false
    /// Between two panes of one chat: no line through their shared title row.
    var shared = false
    @StateObject private var hover = Box(false)
    @StateObject private var start = Box<(CGFloat, CGFloat)?>(nil)

    var body: some View {
        if fixed {
            Rectangle().fill(T.line).frame(width: 1)
        } else {
            handle
        }
    }

    var handle: some View {
        Rectangle().fill(hover.v || start.v != nil ? T.accent.opacity(0.7) : T.line)
            .padding(.top, shared ? PaneHeader.titleHeight : 0)
            .background(T.panel)
            .frame(width: 1)
            .overlay {
                Color.clear.frame(width: 9.z).contentShape(Rectangle())
                    .onHover { inside in
                        hover.v = inside
                        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
                    }
                    .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                        .onChanged { v in
                            guard let l = model.pane(left), let r = model.pane(right) else { return }
                            if start.v == nil { start.v = (model.panes[l].weight, model.panes[r].weight) }
                            guard let (wl, wr) = start.v else { return }
                            let pair = wl + wr
                            let minW = 300 * total / usable
                            let delta = v.translation.width * total / usable
                            let nl = min(max(wl + delta, minW), pair - minW)
                            guard pair > 2 * minW else { return }
                            model.panes[l].weight = nl
                            model.panes[r].weight = pair - nl
                        }
                        .onEnded { _ in start.v = nil })
                    .onTapGesture(count: 2) {
                        guard let l = model.pane(left), let r = model.pane(right) else { return }
                        let pair = model.panes[l].weight + model.panes[r].weight
                        withAnimation(M.snappy) { model.panes[l].weight = pair / 2; model.panes[r].weight = pair / 2 }
                    }
            }
            .help("Drag to resize; double-click to even out")
            .zIndex(1)
    }
}

/// The details column's leading hairline; drag it to resize (wider to the
/// left), the width is shared by every column and remembered.
struct DetailsResizer: View {
    @Environment(AppModel.self) var model
    /// A split pane's column never takes more than half of it.
    let maxWidth: CGFloat?
    @StateObject private var hover = Box(false)
    @StateObject private var start = Box<CGFloat?>(nil)

    var body: some View {
        Rectangle().fill(hover.v || start.v != nil ? T.accent.opacity(0.7) : T.line)
            .frame(width: 1)
            .overlay {
                Color.clear.frame(width: 9.z).contentShape(Rectangle())
                    .onHover { inside in
                        hover.v = inside
                        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
                    }
                    .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                        .onChanged { v in
                            // The width is kept in points at 100%.
                            let f = Zoom.shared.factor, most = (maxWidth ?? .infinity) / f
                            if start.v == nil { start.v = min(model.detailsWidth, most) }
                            let lo = AppModel.detailsRange.lowerBound
                            let hi = max(lo, min(AppModel.detailsRange.upperBound, most))
                            model.detailsWidth = min(max((start.v ?? 312) - v.translation.width / f, lo), hi)
                        }
                        .onEnded { _ in start.v = nil })
                    .onTapGesture(count: 2) { withAnimation(M.snappy) { model.detailsWidth = 312 } }
            }
            .help("Drag to resize; double-click to reset")
            .zIndex(1)
    }
}

/// The sidebar's trailing edge, the page panel's leading one: drag it to
/// resize the sidebar; the width is the app's, remembered.
struct SidebarResizer: View {
    @Environment(AppModel.self) var model
    /// The widest this window allows, in points at 100% (`RootView.sidebarMost`).
    let most: CGFloat
    @StateObject private var hover = Box(false)
    @StateObject private var start = Box<CGFloat?>(nil)

    var body: some View {
        ZStack {
            Color.clear.contentShape(Rectangle())
            Rectangle().fill(T.accent.opacity(0.7)).frame(width: 1)
                .padding(.vertical, T.panelInset + 10)
                .opacity(hover.v || start.v != nil ? 1 : 0)
        }
        .frame(width: 9.z)
        .offset(x: 4.5.z)
        .onHover { inside in
            hover.v = inside
            if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
        }
        .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
            .onChanged { v in
                let lo = AppModel.sidebarRange.lowerBound
                if start.v == nil { start.v = min(model.sidebarWidth, most) }
                model.sidebarWidth = min(max((start.v ?? AppModel.sidebarDefault) + v.translation.width / Zoom.shared.factor, lo), max(lo, most))
            }
            .onEnded { _ in start.v = nil })
        .onTapGesture(count: 2) { withAnimation(M.snappy) { model.sidebarWidth = AppModel.sidebarDefault } }
        .help("Drag to resize; double-click to reset")
    }
}

private struct PaneNarrowKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    /// The chat pane is narrow (`PaneView.narrow`): its insets shrink and labels give way to icons.
    var paneNarrow: Bool {
        get { self[PaneNarrowKey.self] }
        set { self[PaneNarrowKey.self] = newValue }
    }
}

struct PaneView: View {
    @Environment(AppModel.self) var model
    let pane: Pane
    let index: Int
    let width: CGFloat
    /// Shown as a strip: minimized, or squeezed out (`PaneArea.strips`).
    var strip = false
    /// Its title row continues the pane to its left (`PaneArea.continues`).
    var continued = false

    static func narrow(_ width: CGFloat) -> Bool { width < 430.z }

    var focused: Bool { model.focusedPane == index }
    var details: Bool { model.isSplit && model.paneShowsDetails(pane) }
    /// Side by side, a chat or its changes keep the details folded under them
    /// (under one pane of the chat, `detailsPane`).
    var drawer: Bool { model.isSplit && !pane.run.isEmpty && model.detailsPane(pane.run) == pane.id }

    var body: some View {
        ZStack {
            if strip {
                CollapsedPane(pane: pane)
                    .transition(.opacity)
            } else {
                full.transition(.opacity)
            }
        }
        .animation(M.snappy, value: strip)
        .background(T.panel)
        .clipped()
        .contentShape(Rectangle())
        .overlay { if model.paneDragActive { DropZones(zone: model.dropZone?.pane == pane.id ? model.dropZone?.edge : nil).allowsHitTesting(false) } }
        .overlay {
            if model.paneDragActive {
                DropCatcher(
                    split: model.isSplit,
                    allows: { raw in model.canDrop(raw) },
                    refuse: { raw in model.refuseDrop(raw) },
                    update: { edge in model.hintDrop(pane.id, edge) },
                    perform: { raw, edge in
                        model.landDrop(raw, at: pane.id, edge: edge)
                    })
            }
        }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { PaneFrames.shared.frames[pane.id] = $0 }
        .onDisappear { PaneFrames.shared.frames[pane.id] = nil }
    }

    var full: some View {
        VStack(spacing: 0) {
            if model.isSplit { PaneHeader(pane: pane, focused: focused, width: width, continued: continued).transition(.opacity) }
            ZStack { PaneContent(run: pane.run, tab: pane.tab).id(pane.run + "|" + pane.tab) }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
                .environment(\.paneNarrow, Self.narrow(width))
            if drawer {
                DetailsDrawer(id: pane.run, open: details) { model.toggleDetails(pane.id) }
                    .environment(\.paneNarrow, Self.narrow(width))
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(M.snappy, value: drawer)
        .task(id: details ? pane.run : "") { if details { await model.loadTask(pane.run) } }
    }
}

/// A split pane's own header: what it shows, its tabs and its controls, so
/// each pane reads (and works) as a chat of its own. A pane right after one
/// of the same chat continues that pane's title row instead (`continued`):
/// one header across both, each with its own tabs under it.
struct PaneHeader: View {
    @Environment(AppModel.self) var model
    let pane: Pane
    let focused: Bool
    let width: CGFloat
    /// The pane to its left shows the same chat: its title row carries the
    /// chat's title and actions, and this one only the pane's own controls.
    var continued = false

    static var titleHeight: CGFloat { 40.z }

    var narrow: Bool { PaneView.narrow(width) }

    var body: some View {
        let s = model.sessions.first { $0.id == pane.run }
        VStack(spacing: 0) {
            titleRow(s)
            SessionTabs(runId: pane.run, session: s, pane: pane, narrow: narrow)
        }
        .overlay(alignment: .top) {
            Rectangle().fill(T.accent).frame(height: 2.z).opacity(focused ? 1 : 0)
        }
    }

    func titleRow(_ s: Session?) -> some View {
        HStack(spacing: 8.z) {
            handle(s)
            if let s, !continued { actions(s) }
            controls(continued ? nil : s)
        }
        .padding(.leading, 14.z).padding(.trailing, 8.z)
        .frame(height: Self.titleHeight)
    }

    /// The title, or a continued pane's empty stretch: click to focus the
    /// pane, drag to move it with all its tabs.
    func handle(_ s: Session?) -> some View {
        HStack(spacing: 8.z) {
            if !continued { title(s) }
            Spacer(minLength: 6.z)
        }
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
        .onTapGesture { if let j = model.pane(pane.id) { model.focusPane(j) } }
        .onDrag { NSItemProvider(object: PanePayload.pane(pane.id) as NSString) }
        .help("Drag onto another pane's edge to move it")
    }

    @ViewBuilder func title(_ s: Session?) -> some View {
        if let s {
            SessionIcon(session: s, size: 13)
            if !narrow && !s.issueKey.isEmpty && !model.noLinear(s) && !s.title.hasPrefix(s.issueKey) {
                Text(s.issueKey).font(T.mono(11.5)).foregroundStyle(T.text3).fixedSize()
            }
        }
        Text(model.sessionTitle(pane.run))
            .font(T.ui(13, .semibold)).foregroundStyle(focused ? T.text : T.text2)
            .lineLimit(1).truncationMode(.tail)
            .onTapGesture(count: 2) { if let s { model.renameChat(s) } }
        if let s, !s.isOrchestrator {
            let on = model.detailsShown(pane.run)
            IconButton(icon: on ? "info.circle.fill" : "info.circle", help: "\(on ? "Hide" : "Show") details (\(KeyMap.shared.label("details")))", size: B.small, on: on) {
                model.toggleDetails(pane.id)
            }
        }
    }

    /// What the single chat's header has beside its ⋯: wide enough, here
    /// too; narrow, they're in the ⋯ (`SessionMenu.ownHeader`).
    @ViewBuilder func actions(_ s: Session) -> some View {
        if !narrow {
            HStack(spacing: 4.z) {
                if s.archived {
                    Button { Task { await model.setArchived(s.id, false) } } label: { Label("Unarchive", systemImage: "tray.and.arrow.up") }
                        .buttonStyle(LButton(small: true))
                        .help("This chat is archived")
                }
                OpenInButton(session: s, size: B.small)
                IconButton(icon: s.pinned ? "pin.fill" : "pin", help: s.pinned ? "Unpin from sidebar" : "Pin to sidebar", size: B.small) { Task { await model.setPinned(s.id, !s.pinned) } }
            }
        }
    }

    @ViewBuilder func controls(_ s: Session?) -> some View {
        HStack(spacing: 1) {
            if s != nil || narrow {
                MoreMenu(size: B.small) {
                    if narrow {
                        Section {
                            Button { model.collapsePane(pane.id) } label: { Label("Minimize Pane", systemImage: "arrow.right.and.line.vertical.and.arrow.left") }
                                .disabled(model.panes.filter { !$0.collapsed }.count < 2)
                        }
                    }
                    if let s {
                        if !s.permalink.isEmpty { Section { Button { model.openThread(s.permalink) } label: { Label("Read the Slack Thread", systemImage: "number") } } }
                        SessionMenu(session: s, inChat: true, ownHeader: !narrow)
                    }
                }
            }
            if !narrow {
                IconButton(icon: "minus", help: "Minimize pane", size: B.small) { model.collapsePane(pane.id) }
                    .disabled(model.panes.filter { !$0.collapsed }.count < 2)
            }
            IconButton(icon: "xmark", help: "Close pane (\(KeyMap.shared.label("close-pane")))", size: B.small) { model.closePane(pane.id) }
        }
    }
}

/// A minimized pane: a narrow strip with the session's icon and title.
/// Clicking it (or its expand button) brings the pane back.
struct CollapsedPane: View {
    @Environment(AppModel.self) var model
    let pane: Pane
    @StateObject private var hover = Box(false)

    var body: some View {
        let s = model.sessions.first { $0.id == pane.run }
        let t = model.tabLabel(pane.tab, of: pane.run)
        VStack(spacing: 10.z) {
            IconButton(icon: "arrow.left.and.right", help: "Expand pane", size: B.small) { expand() }
                .padding(.top, 8.z)
            if let s {
                SessionIcon(session: s, size: 13)
                if model.inTurn(s.id) && !model.isAwaiting(s) { LiveIcon(size: 10) }
            }
            Image(systemName: t.icon).font(T.ui(10.5, .medium)).foregroundStyle(T.text3)
            GeometryReader { g in
                Text(model.sessionTitle(pane.run))
                    .font(T.ui(12.5, .medium)).foregroundStyle(hover.v ? T.text : T.text2)
                    .lineLimit(1).truncationMode(.tail)
                    .frame(width: g.size.height, height: 20.z, alignment: .leading)
                    .rotationEffect(.degrees(90))
                    .frame(width: g.size.width, height: g.size.height)
            }
            IconButton(icon: "xmark", help: "Close pane", size: B.small) { model.closePane(pane.id) }
                .padding(.bottom, 8.z)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(hover.v ? T.hover.opacity(0.5) : T.bg.opacity(0.35))
        .contentShape(Rectangle())
        .onTapGesture { expand() }
        .onDrag { NSItemProvider(object: PanePayload.pane(pane.id) as NSString) }
        .hoverBox(hover)
        .help("Expand \(model.sessionTitle(pane.run))")
    }

    func expand() {
        if let j = model.pane(pane.id) { model.focusPane(j) }
    }
}

/// One pane's content: the same views the single chat always showed.
struct PaneContent: View {
    @Environment(AppModel.self) var model
    let run: String
    let tab: String

    var body: some View {
        if run.isEmpty {
            Color.clear
        } else if tab == "changes" {
            ChangesView(runId: run)
        } else if tab == "term" {
            TerminalTab(runId: run)
        } else if tab.hasPrefix("web-"), let t = model.browserTabs[run]?.first(where: { "web-\($0.id)" == tab }) {
            BrowserView(page: model.web.page(for: t))
        } else if tab.hasPrefix("task-") {
            TaskView(runId: run, taskId: String(tab.dropFirst(5)))
        } else if tab.hasPrefix("art-") {
            ArtifactView(runId: run, artifactId: String(tab.dropFirst(4)))
        } else {
            // Not a VStack: it asks the transcript's scroll view for its
            // ideal height first, which makes the lazy stack size its rows.
            ChatColumn {
                Transcript(box: model.box(run), runId: run)
                QueueStrip(runId: run)
                ChatAsks(runId: run)
                DecisionPanel(runId: run)
                Composer(runId: run).tourAnchor(Tour.chat("chat.composer", run: run, model))
            }
            // A cached pane may have missed the result while another project was open.
            .task(id: run) { if run != model.openId { await model.fetchRun(run) } }
        }
    }
}

/// A chat pane's column: the strips and composer at the bottom at their own
/// height, the transcript in what's left, each at the pane's width (a
/// composer or card that can't shrink further must not widen and off-center
/// the transcript).
struct ChatColumn: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let first = subviews.first else { return }
        var y = bounds.maxY
        for s in subviews.dropFirst().reversed() {
            let h = s.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)).height
            y -= h
            s.place(at: CGPoint(x: bounds.minX, y: y), anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: h))
        }
        first.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: max(0, y - bounds.minY)))
    }
}

struct DropZones: View {
    let zone: PaneEdge?

    var body: some View {
        GeometryReader { g in
            let w = g.size.width
            ZStack(alignment: zone == .trailing ? .trailing : .leading) {
                Color.clear
                if let zone {
                    RoundedRectangle(cornerRadius: 10.z, style: .continuous)
                        .fill(T.accent.opacity(0.14))
                        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.accent.opacity(0.7), lineWidth: 1.5))
                        .overlay {
                            Label(zone == .center ? "Open here" : zone == .leading ? "Split left" : "Split right", systemImage: zone == .center ? "rectangle" : "rectangle.split.2x1")
                                .font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                                .padding(.horizontal, 12.z).frame(height: 30.z)
                                .background(Capsule().fill(T.raised))
                                .overlay(Capsule().stroke(T.line, lineWidth: 1))
                        }
                        .frame(width: zone == .center ? w - 16.z : w / 2 - 12.z)
                        .padding(8.z)
                }
            }
        }
    }
}

/// The drop target, as a plain NSView laid over the pane while a drag is on:
/// web views, text views and the terminal all register for text drops
/// themselves, and an AppKit view above them is the one sure way to win.
struct DropCatcher: NSViewRepresentable {
    let split: Bool
    /// Every point is this edge (the details column: "beside the chat").
    var fixed: PaneEdge? = nil
    /// Whether this drag can land here at all: another project's chat can't,
    /// so the pane never highlights for it and the cursor says no (Layouts.swift).
    var allows: (String) -> Bool = { _ in true }
    /// Why it can't, said once for the drag: AppKit skips `perform` for a drag
    /// this view refuses, so nothing downstream gets to explain it.
    var refuse: (String) -> Void = { _ in }
    let update: (PaneEdge?) -> Void
    let perform: (String, PaneEdge) -> Bool

    func makeNSView(context: Context) -> CatcherView {
        let v = CatcherView()
        v.registerForDraggedTypes([.string])
        return v
    }

    func updateNSView(_ v: CatcherView, context: Context) {
        v.update = update
        v.perform = perform
        v.allows = allows
        v.refuse = refuse
        v.split = split
        v.fixed = fixed
    }

    final class CatcherView: NSView {
        var update: (PaneEdge?) -> Void = { _ in }
        var perform: (String, PaneEdge) -> Bool = { _, _ in false }
        var allows: (String) -> Bool = { _ in true }
        var refuse: (String) -> Void = { _ in }
        var split = false
        var fixed: PaneEdge?
        private var edge: PaneEdge = .center
        /// The drag this view has already turned away, so crossing its panes
        /// says it once.
        private var turnedAway = 0

        /// One pane: either half splits. Split: the outer bands split, the
        /// middle replaces that pane.
        func zone(_ info: NSDraggingInfo) -> PaneEdge {
            if let fixed { return fixed }
            let x = convert(info.draggingLocation, from: nil).x
            if !split { return x < bounds.width / 2 ? .leading : .trailing }
            let band = min(bounds.width * 0.3, 220)
            return x < band ? .leading : x > bounds.width - band ? .trailing : .center
        }

        override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { draggingUpdated(sender) }
        override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
            let raw = sender.draggingPasteboard.string(forType: .string) ?? ""
            guard allows(raw) else {
                update(nil)
                if turnedAway != sender.draggingSequenceNumber {
                    turnedAway = sender.draggingSequenceNumber
                    refuse(raw)
                }
                return []
            }
            edge = zone(sender)
            update(edge)
            return .move
        }
        override func draggingExited(_ sender: NSDraggingInfo?) { update(nil) }
        override func draggingEnded(_ sender: NSDraggingInfo) { update(nil) }
        override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
            guard let raw = sender.draggingPasteboard.string(forType: .string) else { return false }
            return perform(raw, zone(sender))
        }
    }
}

// MARK: - Menu

struct PaneCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandMenu("Pane") {
            HotkeyItem(model: model, id: "split", title: "Split Right", icon: "rectangle.split.2x1")
                .disabled(!model.isChatRoute)
            HotkeyItem(model: model, id: "close-pane", title: "Close Pane", icon: "xmark.rectangle")
                .disabled(!model.isSplit || !model.isChatRoute)
            Divider()
            HotkeyItem(model: model, id: "prev-pane", title: "Focus Previous Pane", icon: "arrow.left.to.line")
                .disabled(!model.isSplit || !model.isChatRoute)
            HotkeyItem(model: model, id: "next-pane", title: "Focus Next Pane", icon: "arrow.right.to.line")
                .disabled(!model.isSplit || !model.isChatRoute)
            Divider()
            HotkeyItem(model: model, id: "panel", title: model.onChatPage && !model.panelCollapsed ? "Hide Orchestrator" : "Show Orchestrator", icon: "sidebar.right")
            Divider()
            // One stop for the focused chat on any tab; the composer's stop square says ⌘. too.
            HotkeyItem(model: model, id: "stop", title: "Stop Turn", icon: "stop.fill")
                .disabled(!model.onChatPage || !model.inTurn(model.composerTarget))
            Divider()
            HotkeyItem(model: model, id: "changes", title: "Changes", icon: "plusminus")
                .disabled(!model.onChatPage)
            Button { if case .session(let id) = model.route { model.openTerminalTab(id) } } label: { Label("Terminal", systemImage: "terminal") }
                .disabled(!model.isChatRoute)
        }
    }
}

extension AppModel {
    func hintDrop(_ pane: String, _ edge: PaneEdge?) {
        guard let edge else {
            if dropZone?.pane == pane { dropZone = nil }
            return
        }
        let z = DropZone(pane: pane, edge: edge)
        if dropZone != z { dropZone = z }
    }

    /// A drag names a pane of this project's page, so only this project's
    /// chats can land in one (Layouts.swift).
    func canDrop(_ raw: String) -> Bool {
        guard let (run, _) = PanePayload.parse(raw, in: self) else { return false }
        return projectOf(run).map { $0 == panelProject } ?? true
    }

    /// Why a drag was turned away, said as it crosses a pane: the catcher
    /// refuses it before AppKit would ever offer it to `landDrop`.
    func refuseDrop(_ raw: String) {
        guard let (run, _) = PanePayload.parse(raw, in: self), !canDrop(raw) else { return }
        let name = projectOf(run).flatMap { project($0)?.name } ?? "another project"
        say("\(sessionTitle(run)) is in \(name): open it to switch", bad: true)
    }

    @discardableResult func landDrop(_ raw: String, at pane: String, edge: PaneEdge) -> Bool {
        dropZone = nil
        guard let (run, tab) = PanePayload.parse(raw, in: self) else { return false }
        guard canDrop(raw) else {
            refuseDrop(raw)
            paneDragActive = false
            return false
        }
        if let id = PanePayload.paneId(raw) { dropPane(id, at: pane, edge: edge) } else { dropInPane(run: run, tab: tab, at: pane, edge: edge) }
        paneDragActive = false
        return true
    }

    var showsDetails: Bool { panes.indices.contains(focusedPane) ? paneShowsDetails(panes[focusedPane]) : false }
    /// A chat in the panes (not a project's page or its Source Control).
    var isChatRoute: Bool { if case .session = route { return true }; return false }
    /// The page with the orchestrator panel: a chat, a project's page, its Source Control.
    var onChatPage: Bool { Self.isChatPage(route) }
    static func isChatPage(_ r: Route) -> Bool {
        switch r {
        case .session, .project, .git: return true
        default: return false
        }
    }
}
