import AppKit
import Combine
import SwiftUI

// MARK: - Chat

struct ChatView: View {
    @Environment(AppModel.self) var model
    let id: String

    var session: Session? { model.sessions.first { $0.id == id } }
    var run: JSON { model.runData(id) }

    var body: some View {
        VStack(spacing: 0) {
            // Side by side, each pane carries its own header and tabs; the
            // page keeps the layout controls.
            if model.isSplit {
                splitHeader.transition(.opacity)
            } else {
                header.transition(.opacity)
                SessionTabs(runId: id, session: session)
                    .tourAnchor("chat.tabs")
            }
            HStack(spacing: 0) {
                PaneArea()
                    .frame(maxWidth: .infinity)
                // One pane: a trailing column. Side by side, each pane has
                // its own (PaneView).
                if model.showsDetails && !model.isSplit {
                    HStack(spacing: 0) {
                        DetailsResizer(maxWidth: nil)
                        DetailsPanel(id: id).frame(width: model.detailsWidth.z)
                    }
                    // A drag let go over the details still means "beside it".
                    .overlay { if model.paneDragActive { inspectorCatcher } }
                    .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .clipped()
        }
        .animation(M.snappy, value: model.showsDetails)
        .animation(M.snappy, value: model.isSplit)
        .task(id: id) {
            let tab = model.chatTab
            if !model.sessionTabs(id).contains(tab), model.panes.indices.contains(model.focusedPane) {
                model.chatTab = model.nextTab(model.focusedPane, without: tab) ?? "chat"
            }
        }
        // Each agent has its own slash commands: the list follows the chat's agent.
        .task(id: "\(id) \(model.agentFor(id).rawValue)") { await model.loadCommands(for: id) }
    }

    var inspectorCatcher: some View {
        let target = model.panes.indices.contains(model.focusedPane) ? model.panes[model.focusedPane].id : ""
        return DropCatcher(split: false, fixed: .trailing,
                           allows: { raw in model.canDrop(raw) },
                           refuse: { raw in model.refuseDrop(raw) },
                           update: { edge in model.hintDrop(target, edge) },
                           perform: { raw, _ in model.landDrop(raw, at: target, edge: .trailing) })
    }

    /// Panes side by side: every pane has its own header, so the page only
    /// arranges the panes. (Chats step with ⌥⌘↑ / ⌥⌘↓; messages with the
    /// transcript's own stepper.)
    var splitHeader: some View {
        let n = model.panes.count
        let even = Set(model.panes.filter { !$0.collapsed }.map(\.weight)).count <= 1
        return HStack(spacing: 10.z) {
            // Panes are one project's, so the row says whose (Layouts.swift).
            HStack(spacing: 6.z) {
                Image(systemName: n >= 3 ? "rectangle.split.3x1" : "rectangle.split.2x1").font(T.ui(12, .medium))
                if let p = model.project(model.panelProject), model.projects.count > 1 {
                    Text(verbatim: "\(p.name) · \(n) panes").font(T.ui(13, .medium)).lineLimit(1)
                } else {
                    Text(verbatim: "\(n) panes").font(T.ui(13, .medium))
                }
            }
            .foregroundStyle(T.text2)
            Spacer(minLength: 12.z)
            if !even {
                Button { model.evenOutPanes() } label: { Label("Even out", systemImage: "equal") }
                    .buttonStyle(LButton())
            }
            if n < AppModel.maxPanes {
                IconButton(icon: "rectangle.split.2x1", help: "Split right (\(KeyMap.shared.label("split")))") { model.splitRight() }
            }
            IconButton(icon: "rectangle", help: "Close other panes: back to one chat") { model.closeOtherPanes() }
        }
        .padding(.horizontal, 20.z)
        .padding(.leading, model.sidebarHidden ? T.lightsInset : 0)
        .frame(height: T.headerHeight)
        .overlay(alignment: .bottom) { Rectangle().fill(T.line).frame(height: 1) }
    }

    var header: some View {
        HStack(spacing: 10.z) {
            if let s = session, let p = model.project(s.project), model.projects.count > 1 {
                Button { model.projectFilter = p.id; model.navigate(.sessions) } label: { Text(p.name).font(T.ui(13.5)).foregroundStyle(T.text2) }.buttonStyle(.plain)
                Image(systemName: "chevron.right").font(T.ui(9, .semibold)).foregroundStyle(T.text3)
            }
            if let s = session {
                SessionIcon(session: s, size: 14)
                if !s.issueKey.isEmpty && !model.noLinear(s) && !s.title.hasPrefix(s.issueKey) { Text(s.issueKey).font(T.mono(12.5)).foregroundStyle(T.text3) }
                Text(s.title).font(T.ui(14, .semibold)).foregroundStyle(T.text).lineLimit(1)
                    .onTapGesture(count: 2) { model.renameChat(s) }
                    .help("Double-click to rename")
                IconButton(icon: model.inspectorShown ? "info.circle.fill" : "info.circle", help: "\(model.inspectorShown ? "Hide" : "Show") details (\(KeyMap.shared.label("details")))", size: B.small, on: model.inspectorShown) {
                    model.toggleDetails()
                }
                .tourAnchor("chat.details")
            } else {
                Text(run["who"].nonEmpty ?? id).font(T.ui(14, .semibold))
            }
            Spacer(minLength: 12.z)
            if let s = session {
                if s.archived {
                    Button { Task { await model.setArchived(s.id, false) } } label: { Label("Unarchive", systemImage: "tray.and.arrow.up") }
                        .buttonStyle(LButton())
                        .help("This chat is archived")
                }
                OpenInButton(session: s)
                IconButton(icon: s.pinned ? "pin.fill" : "pin", help: s.pinned ? "Unpin from sidebar" : "Pin to sidebar") { Task { await model.setPinned(s.id, !s.pinned) } }
                MoreMenu {
                    if !s.permalink.isEmpty { Button { model.openThread(s.permalink) } label: { Label("Read the Slack Thread", systemImage: "number") } }
                    SessionMenu(session: s, inChat: true, ownHeader: true)
                }
            }
        }
        .padding(.horizontal, 20.z)
        .padding(.leading, model.sidebarHidden ? T.lightsInset : 0)
        .frame(height: T.headerHeight)
    }
}

struct SessionTabs: View {
    @Environment(AppModel.self) var model
    let runId: String
    let session: Session?
    /// A split pane's own strip: its tab, not the page's, and compact.
    var pane: Pane? = nil
    /// Too narrow for labels: tabs other than the current one are icons.
    var narrow = false
    /// The strip's width: past what its labels need, it is `crowded` too.
    @StateObject private var room = Box<CGFloat>(.infinity)

    var current: String { pane?.tab ?? model.chatTab }

    /// More tabs than labels fit (each browser, task or artifact tab adds one):
    /// tabs other than the current one are icons, rather than the strip widening the page.
    var crowded: Bool {
        if narrow { return true }
        let cap = pane == nil ? 26 : 18
        let perChar: CGFloat = pane == nil ? 7 : 6.5
        let pad: CGFloat = pane == nil ? 52 : 44
        let need = labels.reduce(CGFloat(48)) { sum, label in sum + CGFloat(min(label.count, cap)) * perChar + pad }
        return need.z > room.v
    }

    /// The tabs in this strip: every one the chat has open, or side by side
    /// only this pane's (`AppModel.paneTabs`), so no tab is listed twice.
    var keys: [String] { pane.map { model.paneTabs($0) } ?? model.sessionTabs(runId) }

    /// Every tab's label, in the strip's order (split up for CI's slower type-checker).
    var labels: [String] { keys.map(label) }

    func label(_ key: String) -> String {
        guard key.hasPrefix("web-") else { return model.tabLabel(key, of: runId).label }
        return (model.browserTabs[runId] ?? []).first { "web-\($0.id)" == key }.map { model.web.existing($0.id)?.label ?? $0.url } ?? "Browser"
    }

    var body: some View {
        let keys = keys
        HStack(spacing: pane == nil ? 4.z : 2.z) {
            ForEach(keys, id: \.self) { key in
                item(key).transition(.opacity)
            }
            newTabMenu
            Spacer()
        }
        .background(GeometryReader { g in Color.clear.onAppear { room.v = g.size.width }.onChange(of: g.size.width) { _, w in room.v = w } })
        .padding(.horizontal, pane == nil ? 16.z : 8.z)
        .padding(.leading, pane == nil && model.sidebarHidden ? T.lightsInset : 0)
        .frame(height: pane == nil ? 42.z : 34.z)
        .overlay(alignment: .bottom) { Rectangle().fill(T.line).frame(height: 1) }
        .animation(M.snappy, value: keys)
    }

    @ViewBuilder func item(_ key: String) -> some View {
        if key.hasPrefix("web-"), let t = (model.browserTabs[runId] ?? []).first(where: { "web-\($0.id)" == key }) {
            WebSessionTab(page: model.web.page(for: t), on: current == key, compact: pane != nil, iconOnly: crowded && current != key,
                          close: { model.closeBrowser(runId, t.id) },
                          action: { model.showTab(key, of: runId, in: pane?.id) })
                .onDrag { NSItemProvider(object: PanePayload.tab(runId, key) as NSString) }
        } else if key != "chat" && key != "changes" {
            let l = model.tabLabel(key, of: runId)
            tab(key, icon: l.icon, label: l.label, close: { close(key) })
        } else {
            let l = model.tabLabel(key, of: runId)
            tab(key, icon: l.icon, label: l.label)
        }
    }

    func close(_ key: String) {
        if key == "term" { model.closeTerminalTab(runId) }
        else if key.hasPrefix("task-") { model.closeTaskTab(runId, String(key.dropFirst(5))) }
        else if key.hasPrefix("art-") { model.closeArtifact(runId, String(key.dropFirst(4))) }
    }

    func tab(_ key: String, icon: String, label: String, close: (() -> Void)? = nil) -> some View {
        let on = current == key
        return SessionTab(icon: icon, label: label, on: on, compact: pane != nil, iconOnly: crowded && !on, close: close) {
            model.showTab(key, of: runId, in: pane?.id)
        }
        .onDrag { NSItemProvider(object: PanePayload.tab(runId, key) as NSString) }
        .help("Drag to the edge of the chat to open it side by side")
    }

    var newTabMenu: some View {
        let s = session
        let ports = s.map { model.servers(for: $0) } ?? []
        let shown = model.artifacts(runId)
        return MoreMenu(help: "Open a tab", size: pane == nil ? B.regular : B.small, icon: "plus") {
            if !shown.isEmpty {
                Section("Artifacts") {
                    ForEach(shown) { a in Button { model.openArtifact(runId, a.id, in: pane?.id) } label: { Label(a.title, systemImage: a.icon) } }
                }
            }
            Section("Browser") {
                ForEach(ports) { sv in
                    ForEach(sv.ports, id: \.self) { p in
                        Button { model.openBrowser(runId, url: "http://localhost:\(p)") } label: { Label("localhost:\(p)  ·  \(sv.command)", systemImage: "play.circle") }
                    }
                }
                if let s, !s.prUrl.isEmpty { Button { model.openBrowser(runId, url: s.prUrl) } label: { Label("Pull Request #\(s.prNumber)", systemImage: "arrow.triangle.pull") } }
                if let s, !s.linearUrl.isEmpty, !model.noLinear(s) { Button { model.openBrowser(runId, url: s.linearUrl) } label: { Label("Linear Issue", systemImage: "circle.lefthalf.filled") } }
                Button { model.openBrowser(runId, url: "") } label: { Label("New Browser Tab", systemImage: "globe") }
            }
            Section {
                Button { model.openTerminalTab(runId) } label: { Label("Terminal", systemImage: "terminal") }
                Button { model.splitRight() } label: { Label("Split Right", systemImage: "rectangle.split.2x1") }
            }
        }
    }
}

struct WebSessionTab: View {
    @ObservedObject var page: WebPage
    let on: Bool
    var compact = false
    var iconOnly = false
    let close: () -> Void
    let action: () -> Void
    var body: some View {
        SessionTab(icon: page.loading ? "arrow.triangle.2.circlepath" : "globe", label: page.label, on: on, compact: compact, iconOnly: iconOnly, close: close, action: action)
    }
}

struct SessionTab: View {
    let icon: String
    let label: String
    let on: Bool
    /// A split pane's strip: shorter tabs and labels.
    var compact = false
    var iconOnly = false
    var close: (() -> Void)? = nil
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        let limit = compact ? 18 : 26
        HStack(spacing: compact ? 6.z : 7.z) {
            Image(systemName: icon).font(T.ui(compact ? 10.5 : 11, .medium))
            if !iconOnly {
                Text(label.count > limit ? label.prefix(limit - 1) + "…" : label).font(T.ui(compact ? 12 : 12.5, on ? .medium : .regular)).lineLimit(1)
                    .transition(.opacity)
            }
            if let close, !iconOnly {
                Button(action: close) {
                    Image(systemName: "xmark").font(T.ui(8.5, .bold)).foregroundStyle(T.text2)
                        .frame(width: 16.z, height: 16.z)
                        .background(Circle().fill(hover.v ? T.hover : .clear))
                }
                .buttonStyle(Pressable())
                .opacity(on || hover.v ? 1 : 0)
                .help("Close tab")
            }
        }
        .foregroundStyle(on ? T.text : T.text2)
        .padding(.leading, compact ? (iconOnly ? 9.z : 10.z) : 12.z).padding(.trailing, close == nil || iconOnly ? (compact ? (iconOnly ? 9.z : 10.z) : 12.z) : (compact ? 5.z : 7.z))
        .frame(height: compact ? 26.z : 30.z)
        .background {
            if on {
                RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.selected)
                    .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.line, lineWidth: 1))
            } else if hover.v {
                RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.hover.opacity(0.7))
            }
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: action)
        .hoverBox(hover)
    }
}

struct Transcript: View {
    let box: RunBox
    let runId: String
    @StateObject private var holder = NavHolder()

    var body: some View {
        TranscriptScroll(box: box, runId: runId, nav: holder.nav, selection: holder.selection, window: holder.nav.window)
    }
}

/// The transcript itself, observing only its chat's run and its window
/// (Messages.swift): a scroll or a flash never re-renders it. Messages are
/// numbered in the whole chat; the box holds them from `box.from` on.
private struct TranscriptScroll: View {
    @Environment(AppModel.self) var model
    @Environment(\.paneNarrow) var narrow
    let box: RunBox
    let runId: String
    let nav: MessageNav
    let selection: TranscriptSelection
    @ObservedObject var window: TranscriptWindow

    // No scroll view until the chat is here, so it opens at its end (below).
    var body: some View {
        if box.run.isNull {
            Group {
                if box.failed.isEmpty {
                    ProgressView().controlSize(.small.z).frame(maxWidth: .infinity).padding(40.z)
                } else {
                    LoadError(title: "Couldn't load this chat", message: box.failed) { Task { await model.reloadRun(runId, hard: false) } }
                        .frame(maxWidth: 460.z).padding(40.z).frame(maxWidth: .infinity)
                }
            }
            .padding(.top, 28.z)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        } else {
            transcript
        }
    }

    @ViewBuilder var transcript: some View {
        let run = box.run, lo = box.from
        let messages = run["messages"].array
        let total = lo + messages.count
        let full = model.toolsInFull
        let from = window.start(box, full: full)
        // The stepper and the jumps under it, apart.
        let room = 190.z
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 26.z) {
                    if messages.isEmpty {
                        let orchestrator = model.sessions.first { $0.id == runId }?.isOrchestrator ?? false
                        EmptyState(icon: orchestrator ? "point.3.connected.trianglepath.dotted" : "bubble.left", title: "No messages yet")
                    }
                    let who = run["who"].string, channel = run["channel"].string
                    let lastTurn = messages.lastIndex { $0["role"].string == "assistant" }.map { lo + $0 } ?? -1
                    ForEach(window.rows(box, from: from, full: full, live: model.turns[runId]?["id"].string)) { r in
                        // Equatable: while a reply streams only its own
                        // message re-renders, not every one above it.
                        MessageView(m: messages[r.message - lo], who: who, channel: channel, runId: runId, last: r.message == lastTurn, full: full, steps: r.steps, first: r.first, end: r.last)
                            .equatable()
                            .background(FlashMark(flash: nav.flash, index: r.first ? r.message : -1))
                    }
                }
                .scrollTargetLayout()
                .padding(.horizontal, narrow ? 16.z : 40.z)
                .frame(maxWidth: 920.z, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.never)
            // The air above and below as margins, not padding or a spacer row: a
            // row scrolled to the top (a jump, the scroll position) sits below
            // the top one, its highlight unclipped; the last message scrolled to
            // the bottom is the end of the content, where an `end` row the lazy
            // stack never drew counted a guessed height of hundreds of points.
            .contentMargins(.top, 28.z, for: .scrollContent)
            .contentMargins(.bottom, 62.z, for: .scrollContent)
            // Opens at the end, laying out the last rows first, and keeps
            // the end where it is when sizes change: streaming text, a new
            // step, rows measured other than guessed.
            // Scrolled to the last row by `toEnd` instead, it went by the
            // guessed heights of every row above, and could land past the
            // last one, blank until a click, `atBottom` true all the same.
            // Away from the end, the scroll position keeps your place.
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.bottom, for: .sizeChanges)
            .environment(\.transcriptSelection, selection)
            .background(SelectionAnchor(selection: selection))
            .background(WheelWatch(nav: nav))
            // Following the end, no row to hold in place: the bottom anchor
            // above keeps the end.
            .scrollPosition(id: Binding(get: { nav.following ? nil : nav.topRow }, set: { v in if nav.topRow != v { nav.topRow = v } }), anchor: .top)
            .onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.maxY >= g.contentSize.height + g.contentInsets.bottom - 24
            } action: { _, bottom in
                nav.bottomChanged(bottom)
            }
            // Scrolled by hand near the top of what's laid out: lay out more of the chat.
            .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y < 600 } action: { _, near in
                nav.topChanged(near)
            }
            .onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.minY <= 24 - g.contentInsets.top
            } action: { _, edge in
                nav.topEdgeChanged(edge)
            }
            .onScrollGeometryChange(for: Bool.self) { $0.containerSize.height >= room } action: { _, tall in
                nav.roomChanged(tall)
            }
            // The selection chip moves with its text.
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, _ in
                DispatchQueue.main.async { selection.refresh() }
            }
            // Rewrapped to a new width (Details, the panel, a split): every row
            // above the end changes height, which the bottom anchor alone
            // doesn't follow, so back to the end, once the width is in.
            .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.width } action: { old, new in
                if abs(new - old) > 0.5 { nav.resized() }
            }
            .onScrollTargetVisibilityChange(idType: Int.self, threshold: 0.01) { nav.shownChanged($0) }
            .onScrollPhaseChange { _, phase in
                nav.userScrolling = phase == .interacting || phase == .decelerating
                if phase == .interacting { nav.scrolledByHand() }
            }
            // A scroll or a resize moves the text from under the selection chip.
            .onScrollGeometryChange(for: CGRect.self) { $0.visibleRect } action: { _, _ in selection.hide() }
            .overlay { SelectionChip(selection: selection) }
            .overlay(alignment: .topTrailing) {
                MessageStepper(nav: nav, list: nav.list)
                    .padding(.top, 14.z).padding(.trailing, 10.z).padding(.leading, 16.z)
            }
            // In the bottom margin at the end, clear of the last message.
            .overlay(alignment: .bottomTrailing) {
                MessageJumps(nav: nav, runId: runId)
                    .padding(.bottom, 8.z).padding(.trailing, 10.z)
            }
            .onAppear {
                nav.proxy = proxy
                selection.runId = runId
                model.messageNavs[runId] = nav
                let m = model
                window.load = { [weak m] target in await m?.loadOlder(runId, to: target) }
                window.unload = { [weak m] in m?.dropOlder(runId) }
                // Not `defaultScrollAnchor(.bottom)`: it asks the lazy stack
                // for its bottom before any row is measured (see `toEnd`).
                if nav.following { DispatchQueue.main.async { nav.toEnd(proxy, count: total) } }
            }
            .onDisappear {
                if model.messageNavs[runId] === nav { model.messageNavs[runId] = nil }
                model.dropOlder(runId)
            }
            .onChange(of: "\(total)|\(lo)|\(box.index.prompts.count)", initial: true) { nav.update(box, jumpOnSend: model.jumpOnSend) }
            .onChange(of: MessageNav.Tail(box), initial: true) { _, t in nav.tailChanged(t) }
        }
    }
}

struct MessageView: View, Equatable {
    let m: JSON
    /// The chat's Slack author and channel, for messages from the thread.
    let who: String
    let channel: String
    let runId: String
    /// The chat's latest reply: a failed one offers Retry and Resume.
    var last = false
    /// Settings › General › Show tool calls in full (Fold.swift).
    var full = false
    /// One row of a long reply (`TranscriptWindow.Row`): its step rows, and
    /// whether it carries the head and the end.
    var steps: Range<Int>? = nil
    var first = true
    var end = true

    var body: some View {
        switch m["role"].string {
        case "assistant":
            if m["versions"].array.isEmpty {
                AssistantMessage(m: m, runId: runId, last: last, full: full, steps: steps, first: first, end: end)
            } else {
                ReplyVersions(current: m, runId: runId, last: last, full: full).id(m["id"].string)
            }
        case "event": EventLine(m: m)
        case _ where m["parts"].array.count > 1: MergedTurn(m: m, who: who, channel: channel, runId: runId)
        case "relay", "harness": HarnessMessage(m: m)
        default: UserMessage(m: m, who: who, channel: channel, runId: runId)
        }
    }
}

struct MessageHead: View {
    let name: String
    var detail: String = ""
    let ts: Double
    var body: some View {
        // Narrow, the detail gives way first, then the time; the name truncates last.
        ViewThatFits(in: .horizontal) {
            line(detail: true, time: true)
            line(detail: false, time: true)
            line(detail: false, time: false)
        }
    }

    func line(detail shown: Bool, time: Bool) -> some View {
        HStack(spacing: 7.z) {
            Text(name).font(T.ui(13, .semibold)).foregroundStyle(T.text).lineLimit(1)
            if shown && !detail.isEmpty { Text(detail).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1) }
            if time { Text(Fmt.clock(ts)).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1) }
        }
    }
}

struct UserMessage: View {
    let m: JSON
    let who: String
    let channel: String
    var runId = ""
    /// One of your parts of a turn that carried several (MergedTurn): its text, and whether it leads with the head.
    var part: String? = nil
    var head = true
    @StateObject private var hover = Box(false)
    var body: some View {
        let role = m["role"].string
        let fromSlack = role == "slack"
        // A turn the orchestrator sent (bin/bridge followup, server store.promptMessage `by`).
        let orchestrator = !fromSlack && m["by"].nonEmpty != nil
        let name = fromSlack ? (m["who"].nonEmpty ?? (who.isEmpty ? nil : who) ?? "Slack") : orchestrator ? "Orchestrator" : "You"
        let raw = fromSlack ? Session.plain(m["text"].string) : part ?? m["text"].string
        let (text, files) = fromSlack ? (raw, []) : Attachment.split(raw)
        HStack(alignment: .top, spacing: 14.z) {
            if !head { Color.clear.frame(width: 28.z, height: 1) } else if orchestrator { OrchestratorAvatar(size: 28) } else { Avatar(name: name, size: 28) }
            VStack(alignment: .leading, spacing: 6.z) {
                if head { messageHead(name: name, role: role, fromSlack: fromSlack, raw: raw) }
                if !text.isEmpty { MarkdownText(text: text) }
                if !files.isEmpty { MessageFiles(files: files) }
                if m["queued"].bool { Chip(text: "Queued", icon: "clock") }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .contentShape(Rectangle())
        .hoverBox(hover)
    }

    func messageHead(name: String, role: String, fromSlack: Bool, raw: String) -> some View {
        MessageHead(name: name, detail: fromSlack ? (channel.isEmpty ? "Slack" : "in \(channel)") : m["schedule"].isNull ? "" : "Scheduled", ts: m["ts"].double)
            .frame(maxWidth: .infinity, minHeight: 18.z, maxHeight: 18.z, alignment: .leading)
            .overlay(alignment: .trailing) {
                // A compaction's prompt has nothing to redo.
                if hover.v && role == "user" && !m["queued"].bool && !runId.isEmpty && !raw.hasPrefix("/compact") { RewindButtons(runId: runId, message: m["id"].string, retry: true).transition(.opacity) }
            }
    }
}

/// A turn that carried several queued parts (server/store.js promptMessage):
/// what you said as your message, Bridge's and the orchestrator's notes each
/// a quieter card, in the order they were sent. The agent got them as one.
struct MergedTurn: View {
    let m: JSON
    let who: String
    let channel: String
    let runId: String
    static func mine(_ p: JSON) -> Bool { p["role"].string == "user" && p["by"].string.isEmpty }
    var body: some View {
        let parts = m["parts"].array
        let lead = parts.firstIndex(where: Self.mine)
        VStack(alignment: .leading, spacing: 10.z) {
            ForEach(Array(parts.enumerated()), id: \.offset) { i, p in
                if Self.mine(p) {
                    UserMessage(m: m, who: who, channel: channel, runId: runId, part: p["text"].string, head: i == lead)
                } else {
                    HarnessMessage(m: m, part: p)
                }
            }
        }
    }
}

/// Browsing never changes the live transcript, the agent session or the files.
struct ReplyVersions: View {
    @Environment(AppModel.self) var model
    let current: JSON
    let runId: String
    let last: Bool
    let full: Bool
    @StateObject private var previous = Box<JSON?>(nil)
    @StateObject private var loading = Box(false)

    var body: some View {
        let versions = current["versions"].array
        let index = versions.firstIndex { $0.string == previous.v?["id"].string } ?? versions.count
        let shown = previous.v ?? current
        VStack(alignment: .leading, spacing: 6.z) {
            HStack(spacing: 2.z) {
                IconButton(icon: "chevron.left", help: "Previous answer", size: B.small) { show(index - 1) }
                    .disabled(index == 0)
                Text(verbatim: "\(index + 1) of \(versions.count + 1)")
                    .font(T.ui(11.5)).monospacedDigit().foregroundStyle(T.text2)
                IconButton(icon: "chevron.right", help: "Next answer", size: B.small) { show(index + 1) }
                    .disabled(index == versions.count)
                RewindButtons(runId: runId, message: current["id"].string, retry: true)
            }
            .disabled(loading.v)
            .padding(.leading, 42.z)
            AssistantMessage(m: shown, runId: runId, last: last && previous.v == nil, full: full, historical: previous.v != nil)
                .id(shown["id"].string)
        }
    }

    func show(_ index: Int) {
        let versions = current["versions"].array
        guard versions.indices.contains(index) else { previous.v = nil; return }
        loading.v = true
        Task {
            defer { loading.v = false }
            await model.act {
                let result = try await API.get("/api/runs/\(API.q(runId))/version?message=\(API.q(current["id"].string))&version=\(API.q(versions[index].string))")
                previous.v = result["reply"]
            }
        }
    }
}

struct AssistantMessage: View {
    @Environment(AppModel.self) var model
    let m: JSON
    let runId: String
    var last = false
    var full = false
    var historical = false
    /// One row of a long reply in the transcript: these step rows, the head
    /// (avatar, name, time) in the first, the footer in the last.
    var steps: Range<Int>? = nil
    var first = true
    var end = true
    @StateObject private var hover = Box(false)

    /// Step rows per row of the transcript, for a reply longer than that.
    static let part = 8

    var body: some View {
        if first {
            HStack(alignment: .top, spacing: 14.z) {
                AgentMark(agent: AgentKind.of(m["agent"].string), size: 22).frame(width: 28.z, height: 28.z)
                content
            }
            .contentShape(Rectangle())
            .hoverBox(hover)
        } else {
            // Under the avatar's column, 10pt below the row above, as in one view.
            content.padding(.leading, 42.z).padding(.top, -16.z)
        }
    }

    var content: some View {
        let state = m["state"].string
        let running = state == "running" && model.turns[runId]?["id"].string == m["id"].string
        let list = m["steps"].array
        return VStack(alignment: .leading, spacing: 10.z) {
            if first {
                MessageHead(name: AgentKind.of(m["agent"].string).label, detail: m["model"].string, ts: m["ts"].double)
                    .frame(maxWidth: .infinity, minHeight: 18.z, maxHeight: 18.z, alignment: .leading)
                    .overlay(alignment: .trailing) {
                        if hover.v && !historical && state != "running" && m["kind"].string != "compact" { RewindButtons(runId: runId, message: m["id"].string, fork: true).transition(.opacity) }
                    }
                if list.isEmpty && !m["text"].string.isEmpty { MarkdownText(text: m["text"].string) }
            }
            // Inside one row of the transcript, never a lazy stack of its own.
            StepList(steps: list, tasks: m["tasks"].array, runId: runId, live: running, full: full, only: steps, lazy: false)
            if end {
                if state != "running" || running { footer(state, steps: list) }
                if last && (state == "error" || state == "stopped") { TurnRecovery(runId: runId, message: m["id"].string, retry: m["kind"].string != "compact") }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder func footer(_ state: String, steps: [JSON]) -> some View {
        if state == "running" {
            if !Self.showsWork(steps) { HStack(spacing: 7.z) { LiveIcon(size: 11); Text("Working…").font(T.ui(12)).foregroundStyle(T.text3) } }
        } else if state == "error" {
            Label(m["error"].nonEmpty ?? "The session ended with an error", systemImage: "exclamationmark.triangle.fill")
                .font(T.ui(12)).foregroundStyle(T.red)
        } else if state == "stopped" && m["durationMs"].double == 0 && m["turns"].int == 0 {
            Label("Stopped", systemImage: "stop.circle").font(T.ui(11.5)).foregroundStyle(T.orange)
        } else if m["durationMs"].double > 0 || m["turns"].int > 0 {
            // Narrow, the tokens and ACUs give way rather than a word breaking.
            ViewThatFits(in: .horizontal) {
                stats(state, all: true)
                stats(state, all: false)
            }
            .font(T.ui(11.5)).foregroundStyle(T.text3).monospacedDigit()
        }
    }

    func stats(_ state: String, all: Bool) -> some View {
        HStack(spacing: 10.z) {
            if m["durationMs"].double > 0 { Text(duration(m["durationMs"].double)) }
            if all && m["usage"]["output"].int > 0 { Text(verbatim: "\(Fmt.tokens(m["usage"]["output"].int)) out") }
            if m["turns"].int > 0 { Text(verbatim: Fmt.plural(m["turns"].int, "turn")) }
            if all && m["acu"].double > 0 { Text(String(format: "%.2f ACUs", m["acu"].double)) }
            if state == "stopped" { Text("stopped").foregroundStyle(T.orange) }
        }
        .lineLimit(1)
    }

    func duration(_ ms: Double) -> String {
        let s = Int(ms / 1000)
        return s < 60 ? "\(s)s" : "\(s / 60)m \(s % 60)s"
    }

    /// A running turn's own steps show it working: text or thinking still
    /// streaming, a tool call without its result, a question waiting for you.
    /// "Working…" only fills the gaps, before the first event and between them.
    static func showsWork(_ steps: [JSON]) -> Bool {
        if let last = steps.last, ["text", "thinking"].contains(last["kind"].string), last["streaming"].bool { return true }
        return steps.contains { $0["kind"].string == "tool" && $0["ok"].isNull && $0["result"].string.isEmpty }
    }
}

/// On a hovered message, never while its chat runs: Retry on a prompt (send
/// it again from where it was sent), Fork from here on a worker's reply (a new
/// chat that carries on from it, in a worktree of its own).
struct RewindButtons: View {
    @Environment(AppModel.self) var model
    let runId: String
    let message: String
    var retry = false
    var fork = false

    var body: some View {
        let s = model.sessions.first { $0.id == runId }
        if let s, !model.isLive(s), retry || s.isTask {
            HStack(spacing: 2.z) {
                if retry {
                    IconButton(icon: "arrow.counterclockwise", help: "Retry from here", size: B.small) { Task { await model.retry(runId, message: message) } }
                }
                if fork {
                    IconButton(icon: "arrow.triangle.branch", help: "Fork from here", size: B.small) { Task { await model.fork(runId, message: message) } }
                }
            }
        }
    }
}

/// Under the latest reply when it stopped or failed partway: Retry sends its
/// prompt again from where it was sent, Resume carries on from where it stopped.
struct TurnRecovery: View {
    @Environment(AppModel.self) var model
    let runId: String
    let message: String
    /// Not a compaction's: there's nothing to redo, only to carry on from.
    var retry = true

    var body: some View {
        if let s = model.sessions.first(where: { $0.id == runId }), !model.isLive(s) {
            ViewThatFits(in: .horizontal) {
                buttons(iconOnly: false)
                buttons(iconOnly: true)
            }
            .transition(.opacity)
        }
    }

    func buttons(iconOnly: Bool) -> some View {
        HStack(spacing: 8.z) {
            if retry {
                Button { Task { await model.retry(runId, message: message) } } label: { label("Retry", "arrow.counterclockwise", iconOnly) }
                    .buttonStyle(LButton(small: true, square: iconOnly))
                    .help("Send its prompt again")
            }
            Button { Task { await model.resume(runId) } } label: { label("Resume", "play", iconOnly) }
                .buttonStyle(LButton(small: true, square: iconOnly))
                .help("Carry on where it stopped")
        }
        .fixedSize()
    }

    @ViewBuilder func label(_ title: String, _ icon: String, _ iconOnly: Bool) -> some View {
        if iconOnly { Image(systemName: icon) } else { Label(title, systemImage: icon) }
    }
}

struct StepView: View, Equatable {
    let step: JSON
    let runId: String
    /// The message's subagents and background commands, for their cards.
    var tasks: [JSON] = []
    /// Its turn is still running: a tool call without a result is in flight.
    var live = false
    /// An edit's diff waits for a click (its tool calls are folded), unless it waits on your approval.
    var closedEdits = false

    /// The task this tool call started, if it started one.
    var task: AgentTask? {
        let id = step["id"].string
        guard !id.isEmpty, step["kind"].string == "tool" else { return nil }
        return tasks.first { $0["toolUseId"].string == id }.map(AgentTask.init)
    }

    var body: some View {
        switch step["kind"].string {
        case "text":
            if !step["text"].string.isEmpty { MarkdownText(text: step["text"].string) }
        case "thinking":
            ThinkingView(step: step)
        case "steer":
            SteerStep(step: step)
        case "note":
            NoteStep(step: step)
        case "mode":
            ModeStep(step: step)
        case "artifact":
            ArtifactCard(artifact: Artifact(step), runId: runId)
        case "tool":
            // A question or plan reads as one record; its controls are over the composer (Decide.swift).
            if Decision.tools.contains(step["ask"]["tool"].string) {
                AskRecord(ask: step["ask"], runId: runId)
            } else {
                VStack(alignment: .leading, spacing: 8.z) {
                    if let t = task { TaskCard(task: t, runId: runId) } else { ToolView(step: step, live: live, closed: closedEdits && step["ask"]["state"].string != "pending") }
                    if !step["ask"].isNull { AskCard(ask: step["ask"], runId: runId, ok: step["ok"]) }
                }
            }
        default:
            EmptyView()
        }
    }
}

struct ThinkingView: View {
    let step: JSON
    @StateObject private var open = Box(false)
    var body: some View {
        let text = step["text"].string
        let streaming = step["streaming"].bool
        if streaming && text.isEmpty {
            HStack(spacing: 6.z) { Image(systemName: "brain").font(T.ui(11)); Text("Thinking…").font(T.ui(12)) }.foregroundStyle(T.text3)
        } else if !text.isEmpty {
            VStack(alignment: .leading, spacing: 6.z) {
                Button { withAnimation(M.snappy) { open.v.toggle() } } label: {
                    HStack(spacing: 6.z) {
                        Image(systemName: "brain").font(T.ui(11))
                        Text(streaming ? "Thinking…" : "Thought").font(T.ui(12))
                        if step["tokens"].int > 0 { Text(verbatim: "· \(Fmt.tokens(step["tokens"].int)) tokens").font(T.ui(12)) }
                        Image(systemName: "chevron.right").font(T.ui(8, .bold))
                            .rotationEffect(.degrees(open.v ? 90 : 0))
                    }
                    .foregroundStyle(T.text3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open.v {
                    RichText(markdown: text, size: 12.5, color: NT.text2)
                        .padding(.leading, 12.z)
                        .overlay(alignment: .leading) { Rectangle().fill(T.line).frame(width: 2.z) }
                        .transition(.opacity)
                }
            }
        }
    }
}

struct ToolView: View {
    let step: JSON
    /// Its turn is still running.
    var live = false
    @StateObject private var open = Box(false)
    /// Edits show their diff until you fold it, or (`closed`) once you open it.
    @StateObject private var folded: Box<Bool>
    @StateObject private var hover = Box(false)

    init(step: JSON, live: Bool = false, closed: Bool = false) {
        self.step = step
        self.live = live
        _folded = StateObject(wrappedValue: Box(closed))
    }

    var body: some View {
        let name = step["name"].string
        let raw = JSON.parse(text: step["raw"].string)
        // An edit opens to its change only when it has one to show; else to its result, as any call.
        let change = ["Edit", "MultiEdit", "Write"].contains(name) ? EditChange.of(step, live: live) : EditChange()
        let result = change.failure ?? step["result"].string
        let failed = step["ok"] == .bool(false) || change.failure != nil
        let isEdit = !change.isEmpty
        let expandable = isEdit || !result.isEmpty
        let expanded = isEdit ? !folded.v : open.v
        if name == "TodoWrite" || name == "update_plan", !raw.isNull {
            TodoList(raw: raw)
        } else {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                guard expandable else { return }
                withAnimation(M.snappy) { if isEdit { folded.v.toggle() } else { open.v.toggle() } }
            } label: {
                HStack(spacing: 8.z) {
                    Image(systemName: ToolView.icon(name)).font(T.ui(11)).foregroundStyle(T.text3).frame(width: 14.z)
                    Text(ToolView.display(name)).font(T.ui(12, .medium)).foregroundStyle(T.text2).lineLimit(1).layoutPriority(1)
                    Text(step["detail"].string).font(T.mono(11.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 6.z)
                    if live && step["ok"].isNull && result.isEmpty && step["ask"]["state"].string != "pending" { LiveIcon(size: 11) }
                    if step["ok"].isNull && result.isEmpty && step["ask"].isNull && !isEdit {
                        EmptyView()
                    } else {
                        if failed { Image(systemName: "xmark").font(T.ui(9, .bold)).foregroundStyle(T.red) }
                        if isEdit, let added = change.added, let removed = change.removed { ToolView.stats(added, removed) }
                        if !isEdit && step["resultLines"].int > 0 { Text(verbatim: step["resultLines"].int == 1 ? "1 line" : "\(step["resultLines"].int) lines").font(T.ui(11)).foregroundStyle(T.text3).lineLimit(1) }
                        if expandable {
                            Image(systemName: "chevron.right").font(T.ui(8, .bold)).foregroundStyle(hover.v ? T.text2 : T.text3)
                                .rotationEffect(.degrees(expanded ? 90 : 0))
                        }
                    }
                }
                .padding(.horizontal, 10.z).frame(height: 28.z)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(expandable ? (expanded ? "Collapse" : "Expand") : "")
            if isEdit && !folded.v {
                EditPreview(change: change).padding(.horizontal, 8.z).padding(.bottom, 8.z)
                    .transition(.opacity)
            }
            if (!isEdit && open.v) || (isEdit && failed && !folded.v) {
                Hairline()
                ScrollView {
                    RichText(plain: result, color: failed ? NT.red : NT.text2)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(10.z)
                }
                .frame(maxHeight: 320.z)
                .transition(.opacity)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 7.z))
        .background(RoundedRectangle(cornerRadius: 7.z).fill(hover.v ? T.hover.opacity(0.5) : T.raised.opacity(0.45)))
        .overlay(RoundedRectangle(cornerRadius: 7.z).stroke(T.lineSoft, lineWidth: 1))
        .hoverBox(hover)
        }
    }

    /// Lines an edit added and removed, when the agent said.
    static func stats(_ added: Int, _ removed: Int) -> some View {
        HStack(spacing: 5.z) {
            if added > 0 { Text(verbatim: "+\(added)").foregroundStyle(T.green) }
            if removed > 0 { Text(verbatim: "−\(removed)").foregroundStyle(T.red) }
        }
        .font(T.mono(10.5)).lineLimit(1).fixedSize()
    }

    static func display(_ name: String) -> String {
        if name.hasPrefix("mcp__") {
            let parts = name.split(separator: "_", omittingEmptySubsequences: true)
            return parts.dropFirst().joined(separator: " ").replacingOccurrences(of: "  ", with: " ")
        }
        return name
    }

    static func icon(_ name: String) -> String {
        switch name {
        case "Bash": return "terminal"
        case "Read": return "doc.text"
        case "Edit", "MultiEdit", "Write", "NotebookEdit": return "pencil"
        case "Grep", "Glob": return "magnifyingglass"
        case "Task", "Agent": return "person.2"
        case "WebFetch", "WebSearch": return "globe"
        case "TodoWrite": return "checklist"
        case "AskUserQuestion", "askQuestion": return "questionmark.bubble"
        case "ExitPlanMode", "createPlan": return "list.bullet.clipboard"
        default: return name.hasPrefix("mcp__") ? "puzzlepiece.extension" : "wrench.and.screwdriver"
        }
    }
}

struct EventLine: View {
    let m: JSON
    var body: some View {
        // Narrow, the time gives way before the words break.
        ViewThatFits(in: .horizontal) {
            line(time: true)
            line(time: false)
        }
        .padding(.leading, 38.z)
    }

    func line(time: Bool) -> some View {
        HStack(spacing: 8.z) {
            Rectangle().fill(T.lineSoft).frame(height: 1).frame(maxWidth: 40.z)
            Image(systemName: icon).font(T.ui(10.5)).foregroundStyle(T.text3)
            Text(inline(m["text"].string)).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(3).layoutPriority(1)
            if time { Text(Fmt.clock(m["ts"].double)).font(T.ui(11)).foregroundStyle(T.text3.opacity(0.7)).fixedSize() }
            Rectangle().fill(T.lineSoft).frame(height: 1)
        }
    }

    var icon: String {
        switch m["phase"].string {
        case "outcome": return "flag"
        case "spawned", "setup": return "arrow.triangle.branch"
        case "restart": return "arrow.triangle.2.circlepath"
        case "compacted": return "arrow.down.right.and.arrow.up.left"
        case "imported": return "square.and.arrow.down"
        default: return "circle.fill"
        }
    }
}

struct HarnessMessage: View {
    let m: JSON
    /// A part of a turn that carried several (MergedTurn): Bridge's or the
    /// orchestrator's, under your message's time. A long one folds to its first line.
    var part: JSON? = nil
    @StateObject private var open = Box(false)
    var raw: String { (part ?? m)["text"].string }
    /// A worker's report or `bridge tell` (server `from`): under its name, its header line dropped.
    var worker: String { (part ?? m)["from"].string }
    var headLine: String { worker.isEmpty ? "" : raw.components(separatedBy: "\n").first ?? "" }
    var text: String {
        let body = headLine.isEmpty ? raw : String(raw.dropFirst(headLine.count)).trimmingCharacters(in: .newlines)
        return body.replacingOccurrences(of: #"^\[harness\]\s*"#, with: "", options: .regularExpression)
    }
    /// What the worker sent: its outcome ("Report", "Stuck") or a message.
    var workerDetail: String {
        guard let r = headLine.range(of: #"(?<=OUTCOME )\S+"#, options: .regularExpression) else { return "Message" }
        return headLine[r].replacingOccurrences(of: "-", with: " ").capitalizedFirst
    }
    var workerTitle: String { headLine.range(of: #"(?<=")[^"]*(?="\]?$)"#, options: .regularExpression).map { String(headLine[$0]) } ?? worker }
    var fromOrchestrator: Bool { part?["by"].nonEmpty != nil }
    /// What relay settled for the session (an answer, an approved plan) reads as relay's.
    var relay: Bool { raw.hasPrefix("[harness] Relay is on") }
    var folds: Bool { part != nil && (text.contains("\n") || text.count > 140) }
    var summary: String { text.split(separator: "\n", omittingEmptySubsequences: true).first.map(String.init) ?? "" }
    var body: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            if folds {
                // A worker's name opens its chat, so it stays out of the fold's button.
                HStack(spacing: 6.z) {
                    if !worker.isEmpty { sender }
                    Button { withAnimation(M.snappy) { open.v.toggle() } } label: { head(sender: worker.isEmpty) }.buttonStyle(.plain)
                }
                .foregroundStyle(T.text3)
            } else {
                head(sender: true)
            }
            if !folds || open.v {
                MarkdownText(text: text, size: 12.5, color: NT.text2).transition(.opacity)
            }
        }
        .padding(part == nil ? 12.z : 10.z)
        .background(RoundedRectangle(cornerRadius: 8.z).fill(T.raised.opacity(0.4)))
        .overlay(RoundedRectangle(cornerRadius: 8.z).stroke(T.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .padding(.leading, 38.z)
    }

    func head(sender shown: Bool) -> some View {
        HStack(spacing: 6.z) {
            if shown { sender }
            if folds {
                Text(inline(summary)).font(T.ui(11.5)).lineLimit(1).truncationMode(.tail)
                Image(systemName: "chevron.right").font(T.ui(8, .bold)).rotationEffect(.degrees(open.v ? 90 : 0))
            }
            Spacer(minLength: 6.z)
            if part == nil { Text(Fmt.clock(m["ts"].double)).font(T.ui(11)) }
        }
        .foregroundStyle(T.text3)
        .contentShape(Rectangle())
    }

    @ViewBuilder var sender: some View {
        if worker.isEmpty {
            Image(systemName: fromOrchestrator ? "point.3.connected.trianglepath.dotted" : relay ? "arrow.triangle.swap" : "arrow.triangle.turn.up.right.diamond").font(T.ui(10.5))
            Text(fromOrchestrator ? "Orchestrator" : relay ? "Relay" : "Bridge").font(T.ui(11.5, .medium)).fixedSize()
        } else {
            WorkerName(id: worker, title: workerTitle).layoutPriority(1)
            Text(workerDetail).font(T.ui(11.5)).fixedSize()
        }
    }
}

/// The worker a message in the orchestrator's chat came from: its status icon and title, which opens its chat.
struct WorkerName: View {
    @Environment(AppModel.self) var model
    let id: String
    let title: String
    var body: some View {
        let s = model.sessions.first { $0.id == id }
        HStack(spacing: 5.z) {
            if let s { SessionIcon(session: s, size: 11) }
            LinkButton(s?.title ?? title) { model.open(id) }.lineLimit(1).help("Open session")
        }
    }
}

// MARK: - Asks

/// A permission prompt on the call it's about: Allow or Deny, with what to do
/// instead. Questions and plans are `AskRecord`s, answered over the composer.
struct AskCard: View {
    @Environment(AppModel.self) var model
    let ask: JSON
    let runId: String
    /// The call's outcome once it ran (the step's `ok`): a message reads as sent only then.
    var ok: JSON = .null
    @StateObject private var note = Box("")
    @StateObject private var busy = Box(false)

    var body: some View {
        let pending = ask["state"].string == "pending"
        VStack(alignment: .leading, spacing: 12.z) {
            HStack(spacing: 8.z) {
                Image(systemName: pending ? "hand.raised.fill" : ask["state"].string == "allowed" ? "checkmark.circle.fill" : "xmark.circle.fill")
                    .foregroundStyle(pending ? T.orange : ask["state"].string == "allowed" ? T.green : T.red)
                Text(title).font(T.ui(13, .semibold)).foregroundStyle(T.text)
                Spacer()
            }
            if sends { message(pending) } else { call(pending) }
        }
        .padding(14.z)
        .background(RoundedRectangle(cornerRadius: 10.z).fill(pending ? T.orange.opacity(0.06) : T.raised.opacity(0.4)))
        .overlay(RoundedRectangle(cornerRadius: 10.z).stroke(pending ? T.orange.opacity(0.4) : T.line, lineWidth: 1))
        .disabled(busy.v)
    }

    @ViewBuilder func call(_ pending: Bool) -> some View {
        if !pending {
            Text(ask["state"].string == "allowed" ? "Allowed\(answerSuffix)" : "Denied\(answerSuffix)").font(T.ui(12.5)).foregroundStyle(T.text2)
        } else {
            if !ask["detail"].string.isEmpty {
                RichText(plain: ask["detail"].string, font: .monospacedSystemFont(ofSize: 11.5, weight: .regular), color: NT.text)
                    .padding(10.z).frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 6.z).fill(T.panel))
            }
            if let why = ask["reason"].nonEmpty ?? ask["blockedPath"].nonEmpty.map({ "Outside the working directory: \($0)" }) {
                Text(why).font(T.ui(12)).foregroundStyle(T.text2)
            }
            decision(yes: "Allow", no: "Deny", why: "What to do instead (optional)")
        }
    }

    @ViewBuilder func message(_ pending: Bool) -> some View {
        if pending {
            MessageApproval(message: ask["message"], keys: true, note: $note.v) { behavior, text in reply(behavior, text: text) }
        } else {
            settledMessage
        }
    }

    var answerSuffix: String { ask["answer"].nonEmpty.map { ": \($0)" } ?? "" }

    /// A message it would send (server/asks.js `message`): read, edited and sent from the card.
    var sends: Bool { !ask["message"].isNull }

    var title: String { sends ? "Send this message?" : "Allow \(ask["display"].nonEmpty ?? ask["tool"].string)?" }

    func approved(_ edited: Bool) -> String {
        switch ok {
        case .bool(true): edited ? "Sent as you edited it" : "Sent"
        case .bool(false): edited ? "Approved as you edited it, but it didn't send" : "Approved, but it didn't send"
        default: edited ? "Approved as you edited it" : "Approved"
        }
    }

    /// What became of a message: approved (sent once the call succeeded, or
    /// failed), as it was or as you edited it, or (an agent that can't take
    /// an edit) handed back to send as you wrote it.
    @ViewBuilder var settledMessage: some View {
        let edited = ask["edited"].nonEmpty
        let allowed = ask["state"].string == "allowed"
        VStack(alignment: .leading, spacing: 8.z) {
            Text(allowed ? approved(edited != nil) : edited == nil ? "Denied\(answerSuffix)" : "Handed back to send as you edited it")
                .font(T.ui(12.5)).foregroundStyle(T.text2)
            if allowed || edited != nil {
                MessageTo(message: ask["message"])
                MessageText(text: edited ?? ask["message"]["text"].string)
            }
        }
    }

    func decision(yes: String, no: String, why: String) -> some View {
        HStack(spacing: 8.z) {
            LField(placeholder: why, text: $note.v)
            Button(no) { reply("deny") }.buttonStyle(LButton(.danger))
            Button(yes) { reply("allow") }.buttonStyle(LButton(.primary)).keyboardShortcut(.return, modifiers: [.command, .shift])
        }
    }

    func reply(_ behavior: String, text: String? = nil) {
        busy.v = true
        Task { await model.answer(run: runId, askId: ask["id"].string, behavior: behavior, message: note.v, text: text); busy.v = false }
    }
}

// MARK: - Composer

struct Composer: View {
    @Environment(AppModel.self) var model
    let runId: String
    @StateObject private var text = Box("")
    @StateObject private var sending = Box(false)
    @StateObject private var dropping = Box(false)
    @StateObject private var barWidth = Box<CGFloat>(800)
    @StateObject private var fit = ChipFit()
    @FocusState private var focused: Bool

    /// The one gap between the bar's controls, every one `B.regular` tall.
    static var gap: CGFloat { 6.z }

    var items: [Attachment] { model.attachments[runId] ?? [] }

    var live: Bool { model.inTurn(runId) }
    var trimmedEmpty: Bool { text.v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var draft: String { model.drafts[runId] ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            attachmentStrip
            editor
            toolbar
        }
        .animation(M.snappy, value: items.map(\.id))
        .overlay { dropOverlay }
        .dropDestination(for: URL.self) { urls, _ in
            for u in urls {
                if u.isFileURL { add(.file(u)) } else { text.v += (text.v.isEmpty || text.v.hasSuffix(" ") ? "" : " ") + u.absoluteString }
            }
            return !urls.isEmpty
        } isTargeted: { dropping.v = $0 }
        .modifier(ComposerFrame(focused: focused))
        .onAppear {
            text.v = draft
            ComposerSnapshots.run(model: model, run: runId) { t in text.v = t }
        }
        .onChange(of: text.v) {
            if draft != text.v { model.drafts[runId] = text.v }
            if !text.v.isEmpty { model.dismissSuggestion(runId) }
        }
        .onChange(of: text.v.isEmpty && items.isEmpty, initial: true) { model.suggestFocus(runId, $1) }
        .onChange(of: draft) { if text.v != draft { text.v = draft } }
        .onChange(of: model.focusComposer, focusIfOpen)
        .onChange(of: focused) { if focused { model.composerFocus = runId } else if model.composerFocus == runId { model.composerFocus = nil } }
        .onDisappear {
            if model.composerFocus == runId { model.composerFocus = nil }
            model.suggestFocus(runId, false)
        }
        .onChange(of: model.focusPanel, initial: true) {
            guard model.focusPanel, runId == model.panelRun else { return }
            model.focusPanel = false
            DispatchQueue.main.async { focused = true }
        }
    }

    @ViewBuilder var attachmentStrip: some View {
        if !items.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10.z) {
                    ForEach(items) { a in
                        AttachmentChip(item: a, edit: { inline(a) }) { remove(a) }
                            .transition(.opacity)
                    }
                }
                .padding(.horizontal, 12.z).padding(.top, 14.z).padding(.bottom, 2.z)
            }
            .transition(.opacity)
        }
    }

    var editor: some View {
        PromptEditor(text: $text.v, placeholder: placeholder,
                     source: .run(runId), exclude: runId, focused: $focused, onReturn: { send(SendKeys.mode($0, last: model.sendMode)) },
                     suggestion: items.isEmpty ? model.suggestion(runId) : "", onSuggestion: takeSuggestion) { a in
            if !items.contains(where: { $0.id == a.id }) { add(a) }
        }
        .padding(.horizontal, 12.z).padding(.top, 12.z)
    }

    /// ⇥ puts the suggestion in the box to edit or send; esc waves it off.
    func takeSuggestion(_ take: Bool) {
        let s = model.suggestion(runId)
        model.dismissSuggestion(runId)
        if take { text.v = s }
    }

    /// Narrow, only what the box is for: the keys and triggers are in the tooltips and the hint.
    var placeholder: String {
        let short = barWidth.v > 0 && barWidth.v < 420.z
        if !live { return short ? "Reply…" : "Reply, paste an image, @ a file, # a session, / a skill…" }
        return SendKeys.placeholder(short: short, steers: model.canSteer(runId), last: model.sendMode)
    }

    /// Inset 8pt, so the paperclip sits on the editor's text edge.
    var toolbar: some View {
        let agent = model.agentFor(runId)
        let labels = chipLabels(agent)
        return HStack(spacing: Self.gap) {
            // A narrow split pane drops the chips' labels first, then scrolls
            // them rather than overflowing.
            chips(agent, labels)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { fit.slot = $0; ChipFit.slots[runId == model.panelRun] = $0 }
                .layoutPriority(1)
            Spacer(minLength: 0)
            ContextButton(runId: runId, run: model.runData(runId), agent: agent, live: live, compact: barWidth.v > 0 && barWidth.v < 360.z)
            if barWidth.v > 620.z && !(live && trimmedEmpty && items.isEmpty) { Text(keyHint).font(T.ui(11)).foregroundStyle(T.text3).fixedSize() }
            if live { stopButton }
            if !live || !trimmedEmpty || !items.isEmpty { sendButton.tourAnchor(Tour.chat("chat.send", run: runId, model)) }
        }
        .padding(8.z)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { barWidth.v = $0 }
    }

    /// The labels the chips show, which are all their widths depend on.
    func chipLabels(_ agent: AgentKind) -> ChipLabels {
        let m = AgentModelPicker.labels(model, agent, value(agent == .claude ? "model" : "agentModel").string, effort: value("effort").string, fast: value("fast").bool, window: value("window").string)
        let adaptive = adaptiveLabel
        return ChipLabels(agent: agent, model: adaptive.isEmpty ? m.label : adaptive, detail: adaptive.isEmpty ? m.detail : "", access: model.access(agent, value("permissionMode").string), zoom: Zoom.shared.factor)
    }

    var adaptiveLabel: String {
        guard model.isOrchestratorRun(runId) else { return "" }
        let pick = model.projectPick(model.project(ofOrchestrator: runId), orchestrator: true)
        if pick.mode == "adaptive-agent" { return "Adaptive agent" }
        if pick.mode == "adaptive-model" { return "\(pick.agent.label) · Adaptive model" }
        return ""
    }

    /// The first of the chips' forms that fits, as `ViewThatFits` picks it.
    /// It built and measured all five on every layout of the chat, a quarter
    /// of what opening one cost; each form's width is measured once per
    /// labels instead (`ChipFit`), and only the one that fits is built.
    @ViewBuilder func chips(_ agent: AgentKind, _ labels: ChipLabels) -> some View {
        if let widths = ChipFit.widths[labels] {
            let slot = fit.slot > 0 ? fit.slot : ChipFit.slots[runId == model.panelRun] ?? 0
            chipForm(agent, widths.firstIndex { $0 <= slot + 0.01 } ?? widths.count)
        } else {
            ViewThatFits(in: .horizontal) {
                chipForm(agent, 0)
                chipForm(agent, 1)
                chipForm(agent, 2)
                chipForm(agent, 3)
                chipForm(agent, 4)
            }
            .background(alignment: .leading) { ChipMeasure(labels: labels, fit: fit).id(labels) }
        }
    }

    @ViewBuilder func chipForm(_ agent: AgentKind, _ form: Int) -> some View {
        switch form {
        case 0: toolbarChips(agent, compact: false)
        case 1: toolbarChips(agent, compact: false, access: true)
        case 2: toolbarChips(agent, compact: true)
        case 3: toolbarChips(agent, compact: true, bare: true)
        default:
            ScrollView(.horizontal, showsIndicators: false) { toolbarChips(agent, compact: true, bare: true) }
                .scrollBounceBehavior(.basedOnSize)
                // Fades out under the trailing controls instead of a hard cut.
                .mask(LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: 0.9), .init(color: .clear, location: 1)], startPoint: .leading, endPoint: .trailing))
        }
    }

    /// `access`: the access chip's label goes first, the model's effort and fast mode after,
    /// then (`bare`) the model's name, leaving the agent's mark.
    func toolbarChips(_ agent: AgentKind, compact: Bool, access: Bool? = nil, bare: Bool = false) -> some View {
        HStack(spacing: Self.gap) {
            Button { Attachment.pick().forEach { add($0) } } label: { ComposerChip(icon: "paperclip", text: "") }
                .buttonStyle(.plain).help("Attach images or files (or paste / drop them here)")
            AgentModelPicker(agent: agent, modelId: value(agent == .claude ? "model" : "agentModel").string, effort: value("effort").string, fast: value("fast").bool, window: value("window").string,
                             pick: { a, m, o in pickModel(a, m, was: agent, with: o) }, tune: { o in retune(o) }, compact: compact, bare: bare, adaptive: adaptiveLabel)
                .tourAnchor(Tour.chat("chat.model", run: runId, model))
            AccessPicker(agent: agent, mode: value("permissionMode").string, compact: access ?? compact) { m in retune(["permissionMode": m]) }
                .tourAnchor(Tour.chat("chat.access", run: runId, model))
        }
    }

    var keyHint: String {
        guard live else { return "↩ send" }
        return SendKeys.hint(steers: model.canSteer(runId), last: model.sendMode)
    }

    /// While a turn streams: stop it, like every chat app's stop square (⌘.).
    var stopButton: some View {
        Button { Task { await model.stop(runId) } } label: {
            RoundedRectangle(cornerRadius: 2.5.z).fill(T.panel).frame(width: 10.z, height: 10.z)
                .frame(width: SendButton.size, height: SendButton.size)
                .background(SendButton.shape.fill(T.text))
        }
        .buttonStyle(Pressable())
        .tooltip("Stop the running turn (\(KeyMap.shared.label("stop")))")
    }

    var sendButton: some View {
        SendButton(runId: runId, live: live, empty: trimmedEmpty && items.isEmpty, busy: sending.v) { m in
            send(m)
            focused = true
        }
    }

    @ViewBuilder var dropOverlay: some View {
        if dropping.v {
            RoundedRectangle(cornerRadius: 12.z, style: .continuous).fill(T.accent.opacity(0.12))
                .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(T.accent, style: StrokeStyle(lineWidth: 1.5, dash: [5, 4])))
                .overlay(Label("Drop to attach", systemImage: "paperclip").font(T.ui(13, .medium)).foregroundStyle(T.accent))
                .transition(.opacity)
                .allowsHitTesting(false)
        }
    }

    /// ⌘L and friends focus the open chat's composer, not every pane's.
    func focusIfOpen() { if runId == model.openId { focused = true } }

    func value(_ key: String) -> JSON { model.runOpt(runId, key) }

    /// Agent and model change together. Switching agents mid-session hands
    /// the work over: the next agent's first turn opens with a briefing.
    func pickModel(_ a: AgentKind, _ m: String, was: AgentKind, with opts: [String: Any] = [:]) {
        var patch: [String: Any] = opts.merging(["agent": a.rawValue]) { $1 }
        patch[a == .claude ? "model" : "agentModel"] = m
        if a != was && model.runData(runId)["messages"].array.contains(where: { $0["role"].string == "assistant" }) {
            Task { await model.setOpts(runId, patch) }
            model.say(model.inTurn(runId) ? "This turn finishes on \(was.label); the next goes to \(a.label), with a handoff briefing" : "Next turn goes to \(a.label), with a handoff briefing")
        } else { retune(patch) }
    }

    /// A model, effort, speed, window or mode picked mid-turn applies from the next turn: the running one keeps what it started with.
    func retune(_ patch: [String: Any]) {
        Task { await model.setOpts(runId, patch) }
        if model.inTurn(runId) { model.say("This turn keeps its settings; the next one uses the new ones") }
    }

    /// The draft is cleared only once the server has taken it, and only if
    /// you haven't typed something new in the meantime.
    func send(_ mode: SendMode = .steer) {
        let t = text.v
        let attached = items
        let full = Attachment.compose(t, attached)
        guard !full.isEmpty, !sending.v else { return }
        sending.v = true
        if model.inTurn(runId) { SendKeys.remember(mode, steers: model.canSteer(runId), in: model) }
        // Cleared now, draft included: a composer redrawn as the turn starts
        // must not bring the sent text back. A failed send puts it back.
        text.v = ""
        model.drafts[runId] = ""
        model.attachments[runId]?.removeAll { a in attached.contains { $0.id == a.id } }
        Task {
            // A failed send comes back ahead of anything typed since.
            if !(await model.send(full, to: runId, mode: mode)) {
                text.v = text.v.isEmpty ? t : t + "\n" + text.v
                model.drafts[runId] = text.v
                model.attachments[runId] = attached + (model.attachments[runId] ?? [])
            }
            sending.v = false
        }
    }

    func add(_ a: Attachment?) {
        guard let a else { return }
        model.attachments[runId, default: []].append(a)
    }

    func remove(_ a: Attachment) { model.attachments[runId]?.removeAll { $0.id == a.id } }

    func inline(_ a: Attachment) {
        remove(a)
        text.v = Attachment.inline(a, after: text.v)
        focused = true
    }
}

/// What the composer's chips show: their forms' widths depend on nothing else.
struct ChipLabels: Hashable {
    let agent: AgentKind
    let model: String
    let detail: String
    let access: AccessMode
    let zoom: CGFloat
}

/// The width the composer's chips have, and each of their forms' widths
/// (`Composer.chipForm`, the scrolling one aside) for the labels they show.
@MainActor final class ChipFit: ObservableObject {
    static var widths: [ChipLabels: [CGFloat]] = [:]
    /// The last width the chat's and the panel's chips had: a new composer's
    /// first guess, so opening a chat doesn't build a form it then swaps out.
    static var slots: [Bool: CGFloat] = [:]
    @Published var slot: CGFloat = 0
    /// Bumped once a form's widths are in, to draw it.
    @Published var measured = 0
}

/// The chips' four fixed forms as bare labels, out of sight, measured once.
struct ChipMeasure: View {
    let labels: ChipLabels
    let fit: ChipFit
    @StateObject private var seen = Box<[Int: CGFloat]>([:])

    var body: some View {
        ZStack(alignment: .leading) {
            ForEach(0..<4, id: \.self) { form in
                row(form)
                    .fixedSize()
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { record(form, $0) }
            }
        }
        .hidden()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    func row(_ form: Int) -> some View {
        HStack(spacing: Composer.gap) {
            ComposerChip(icon: "paperclip", text: "")
            AgentModelPicker.chip(labels.agent, label: form == 3 ? "" : labels.model, detail: form >= 2 ? "" : labels.detail)
            AccessPicker.chip(labels.access, compact: form >= 1)
        }
    }

    func record(_ form: Int, _ w: CGFloat) {
        seen.v[form] = w
        guard seen.v.count == 4, ChipFit.widths[labels] == nil else { return }
        if ChipFit.widths.count > 64 { ChipFit.widths.removeAll() }
        ChipFit.widths[labels] = (0..<4).map { seen.v[$0] ?? .infinity }
        fit.measured += 1
    }
}

struct ComposerChip: View {
    let icon: String
    let text: String
    var warn = false
    @StateObject private var hover = Box(false)
    var body: some View {
        HStack(spacing: 5.z) {
            Image(systemName: icon).font(T.ui(11))
            if !text.isEmpty { Text(text).font(T.ui(12, .medium)) }
        }
        .foregroundStyle(warn ? T.orange : T.text2)
        .padding(.horizontal, 8.z).frame(minWidth: B.regular.z).frame(height: B.regular.z)
        .background(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).fill(hover.v ? T.hover : .clear))
        .hoverBox(hover)
    }
}

// MARK: - Markdown

func inline(_ s: String) -> AttributedString {
    var out = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
    for r in out.runs.compactMap({ $0.link.map(isWebLink) == false ? $0.range : nil }) { out[r].link = nil }
    return out
}

/// Block-level Markdown the way a transcript needs it: paragraphs, headings,
/// lists, quotes, fenced code and GFM tables. Inline styling comes from AttributedString.
struct MarkdownText: View {
    let text: String
    var size: CGFloat = 13
    var color: NSColor = NT.text

    enum Block: Hashable {
        case para(String), heading(Int, String), bullet(String, Int), numbered(String, String), quote(String), code(String, String), rule
        /// Header cells, column alignments, body rows (each as wide as the header).
        case table([String], [NSTextAlignment], [[String]])
    }

    var body: some View { RichText(markdown: text, size: size, color: color) }

    static func parse(_ text: String) -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        var code: [String]? = nil
        var lang = ""
        func flush() {
            if !para.isEmpty { out.append(.para(para.joined(separator: "\n"))); para = [] }
        }
        let lines = text.components(separatedBy: "\n").map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\r")) }
        var i = 0
        while i < lines.count {
            let line = lines[i]
            let t = line.trimmingCharacters(in: .whitespaces)
            i += 1
            if code != nil {
                if t.hasPrefix("```") { out.append(.code(lang, code!.joined(separator: "\n"))); code = nil } else { code!.append(line) }
                continue
            }
            if t.hasPrefix("```") { flush(); lang = String(t.dropFirst(3)); code = []; continue }
            if t.isEmpty { flush(); continue }
            if t.contains("|"), i < lines.count, let align = tableAlignments(lines[i]) {
                let header = tableCells(t)
                if header.count == align.count {
                    flush()
                    i += 1
                    var rows: [[String]] = []
                    while i < lines.count, case let r = lines[i].trimmingCharacters(in: .whitespaces), !r.isEmpty, r.contains("|") {
                        let cells = tableCells(r)
                        rows.append((0..<header.count).map { $0 < cells.count ? cells[$0] : "" })
                        i += 1
                    }
                    out.append(.table(header, align, rows))
                    continue
                }
            }
            if t == "---" || t == "***" { flush(); out.append(.rule); continue }
            if let r = t.range(of: #"^#{1,6}\s+"#, options: .regularExpression) {
                flush()
                out.append(.heading(t[r].filter { $0 == "#" }.count, String(t[r.upperBound...])))
                continue
            }
            if let r = line.range(of: #"^\s*[-*+]\s+"#, options: .regularExpression) {
                flush()
                let indent = line.prefix { $0 == " " }.count / 2
                out.append(.bullet(String(line[r.upperBound...]), min(indent, 3)))
                continue
            }
            if let r = t.range(of: #"^\d+[.)]\s+"#, options: .regularExpression) {
                flush()
                out.append(.numbered(String(t[r].trimmingCharacters(in: .whitespaces)), String(t[r.upperBound...])))
                continue
            }
            if t.hasPrefix(">") { flush(); out.append(.quote(String(t.dropFirst()).trimmingCharacters(in: .whitespaces))); continue }
            para.append(line)
        }
        if let code { out.append(.code(lang, code.joined(separator: "\n"))) }
        flush()
        return out
    }

    /// A table row's cells: outer pipes dropped, `\|` kept as a literal pipe.
    static func tableCells(_ row: String) -> [String] {
        var t = row.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") && !t.hasSuffix("\\|") { t.removeLast() }
        var cells: [String] = [], cell = "", escaped = false
        for c in t {
            if escaped { cell.append(c == "|" ? "|" : "\\\(c)"); escaped = false; continue }
            if c == "\\" { escaped = true; continue }
            if c == "|" { cells.append(cell.trimmingCharacters(in: .whitespaces)); cell = ""; continue }
            cell.append(c)
        }
        if escaped { cell.append("\\") }
        cells.append(cell.trimmingCharacters(in: .whitespaces))
        return cells
    }

    /// The `|---|:--:|--:|` line under a header, as each column's alignment; nil if it isn't one.
    static func tableAlignments(_ line: String) -> [NSTextAlignment]? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("-"), t.range(of: #"^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$"#, options: .regularExpression) != nil,
              t.contains("|") || t.hasPrefix(":") else { return nil }
        return tableCells(t).map { c in
            switch (c.hasPrefix(":"), c.hasSuffix(":")) {
            case (true, true): return .center
            case (false, true): return .right
            default: return .left
            }
        }
    }
}


private struct ComposerFrame: ViewModifier {
    @Environment(\.paneNarrow) var narrow
    let focused: Bool

    func body(content: Content) -> some View {
        content
            .background(RoundedRectangle(cornerRadius: 12.z, style: .continuous).fill(T.raised))
            .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(focused ? T.focus : T.line, lineWidth: 1))
            .padding(.horizontal, narrow ? 12.z : 32.z).padding(.bottom, narrow ? 12.z : 20.z).padding(.top, 8.z)
            .frame(maxWidth: 920.z)
            .frame(maxWidth: .infinity)
    }
}
