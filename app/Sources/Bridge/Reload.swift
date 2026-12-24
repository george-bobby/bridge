import SwiftUI

// MARK: - Reload Page (⌘R) and Reload Page Without Cache (⇧⌘R)
//
// ⌘R reads what's on screen again: the page, or the chats in the panes with
// their task records and slash commands, plus what the sidebar counts (the
// sessions, the Inbox, the feeds and usage). The server answers from its
// caches while they're in date, so a feed read a few seconds ago comes back
// as it was. ⇧⌘R reads the same past every cache on the way: `?refresh=1`
// to the server, the chats' runs read whole, the composers' file and command
// lists and a browser tab's web cache dropped. Views holding data of their
// own read it again through `.onReload`. Every cache, its lifetime and what
// drops it: docs/dev/server.md › Caches.

/// Bumped by every reload: what `.onReload` views on screen act on.
struct ReloadTick: Equatable {
    var n = 0
    var fresh = false
}

extension AppModel {
    func reload(fresh: Bool) async {
        reloadTick = ReloadTick(n: reloadTick.n + 1, fresh: fresh)
        if fresh { ComposerData.shared.forget() }
        reloadWeb(fresh: fresh)
        // What the composers and Settings › Agents pick from (⇧⌘R runs every agent's CLI again: seconds, so beside the rest).
        let agents = onChatPage || route == .compose || route == .settings
        await withTaskGroup(of: Void.self) { g in
            g.addTask { await self.reloadLive() }
            g.addTask { await self.loadSources(refresh: fresh) }
            g.addTask {
                await self.loadSlack(fresh: fresh)
                await self.reloadSlackThread()
            }
            g.addTask { await self.loadUsage(refresh: fresh) }
            g.addTask { await self.reloadChats(fresh: fresh) }
            if agents { g.addTask { await self.loadAgents(refresh: fresh) } }
        }
        updateBadge()
    }

    /// What the live stream opens with (the state, the sessions, the Inbox),
    /// read again: anything a dropped or missed event left behind shows.
    func reloadLive() async {
        for (event, path) in [("state", "/api/state"), ("runs", "/api/runs"), ("inbox", "/api/inbox")] {
            if let d = try? await API.get(path) { handle(event, d) }
        }
    }

    /// The Slack page's open thread, kept on screen while it's read.
    private func reloadSlackThread() async {
        let link = slackSelected
        guard route == .slack, !link.isEmpty else { return }
        if let t = try? await API.get("/api/slack/thread?url=\(API.q(link))"), slackSelected == link { slackThread = t }
    }

    /// The chat page's chats: their runs, task records and slash commands.
    private func reloadChats(fresh: Bool) async {
        guard onChatPage else { return }
        if fresh {
            for id in paneRuns.union([openId]) where !id.isEmpty { await forgetRun(id) }
        } else if !openId.isEmpty {
            await refreshOpen()
        }
        if !openId.isEmpty { await loadCommands(for: openId, refresh: fresh) }
        await refreshPanes(all: true)
    }

    /// ⇧⌘R on a chat: nothing held for it answers its next read, neither its
    /// task record nor its run (`reloadRun(hard:)`: its stamp, its messages
    /// and the pages loaded above them), read again from its end.
    func forgetRun(_ id: String) async {
        taskCache[id] = nil
        await reloadRun(id, hard: true)
    }

    /// A browser tab in the focused pane reloads its page; ⇧⌘R from the
    /// origin, past WebKit's cache.
    private func reloadWeb(fresh: Bool) {
        guard onChatPage, chatTab.hasPrefix("web-"), let page = web.existing(String(chatTab.dropFirst(4))) else { return }
        if fresh { page.view.reloadFromOrigin() } else { page.view.reload() }
    }
}

extension View {
    /// Reads this view's own data again on ⌘R (`fresh` false: the server's
    /// caches answer while in date) and ⇧⌘R (`fresh`: past them). Only views
    /// on screen hear it.
    func onReload(_ action: @escaping @MainActor (Bool) async -> Void) -> some View {
        modifier(OnReload(action: action))
    }
}

private struct OnReload: ViewModifier {
    @Environment(AppModel.self) var model
    let action: @MainActor (Bool) async -> Void

    func body(content: Content) -> some View {
        content.onChange(of: model.reloadTick) { _, tick in Task { await action(tick.fresh) } }
    }
}
