import AppKit
import SwiftUI

// MARK: - Shared rows

struct PortChips: View {
    let servers: [DevServer]
    var body: some View {
        ForEach(servers) { sv in
            ForEach(sv.ports.prefix(2), id: \.self) { port in
                Button { openURL("http://localhost:\(port)") } label: { Chip(text: ":\(port)", icon: "play.fill", tint: T.green, mono: true) }
                    .buttonStyle(.plain)
                    .help("\(sv.command) in \(sv.cwd)")
            }
        }
    }
}

/// Stops a dev server's process (every port it listens on) after a confirm; spins while it stops.
struct StopServerButton: View {
    @Environment(AppModel.self) var model
    let server: DevServer
    var size: CGFloat = B.small

    var body: some View {
        let busy = model.stoppingServers.contains(server.id)
        IconButton(icon: busy ? "arrow.triangle.2.circlepath" : "stop.circle", help: "Stop \(server.command) (pid \(server.id))", spinning: busy, size: size) {
            Task { await model.stopServer(server) }
        }
        .disabled(busy)
    }
}

struct ChecksIcon: View {
    let pr: PullRequest
    var body: some View {
        switch pr.checks {
        case "SUCCESS": Image(systemName: "checkmark.circle.fill").foregroundStyle(T.green).help("Checks pass")
        case "FAILURE", "ERROR": Image(systemName: "xmark.circle.fill").foregroundStyle(T.red).help("Checks failing")
        case "PENDING", "EXPECTED": Image(systemName: "clock.fill").foregroundStyle(T.yellow).help("Checks running")
        default: Image(systemName: "circle.dotted").foregroundStyle(T.text3)
        }
    }
}

extension PullRequest {
    /// GitHub's state glyph and colour: merged purple, closed red, draft grey, open green.
    var stateSymbol: String { state == "MERGED" ? "arrow.triangle.merge" : state == "CLOSED" ? "xmark.circle" : "arrow.triangle.pull" }
    var stateTint: Color { state == "MERGED" ? T.purple : state == "CLOSED" ? T.red : draft ? T.text3 : T.green }
}

struct PRStateIcon: View {
    let pr: PullRequest
    var body: some View {
        Image(systemName: pr.stateSymbol).font(T.ui(12, .semibold)).foregroundStyle(pr.stateTint).frame(width: 16.z)
    }
}

/// "#482" with its state glyph, opening the PR.
struct PRChip: View {
    let pr: PullRequest
    var body: some View {
        Button { openURL(pr.url) } label: { Chip(text: "#\(pr.number)", icon: pr.stateSymbol, tint: pr.state == "MERGED" ? T.purple : nil, mono: true) }
            .buttonStyle(.plain)
    }
}

/// A PR in a few glyphs: its state icon and number, then "Merged"/"Draft"/
/// "Closed" when it isn't plain open. Sits under a sidebar row's title.
struct PRBadge: View {
    let pr: PullRequest
    var size: CGFloat = 11.5

    var body: some View {
        HStack(spacing: 3.z) {
            Image(systemName: pr.stateSymbol).font(T.ui(size - 1.5, .semibold)).foregroundStyle(pr.stateTint)
            Text(verbatim: "\(pr.number)").font(T.ui(size)).foregroundStyle(T.text3).monospacedDigit()
            if !pr.open || pr.draft { Text(pr.stateLabel).font(T.ui(size)).foregroundStyle(pr.stateTint) }
        }
        .fixedSize()
        .help("\(pr.stateLabel) pull request #\(String(pr.number))")
    }
}

/// The head commit's CI as an icon, with the number failing beside a red
/// one and every count in the tooltip.
struct ChecksBadge: View {
    let pr: PullRequest
    var size: CGFloat = 11.5

    var body: some View {
        if let (icon, label, tint) = look {
            HStack(spacing: 3.z) {
                Image(systemName: icon).font(T.ui(size - 1.5, .semibold))
                if !label.isEmpty { Text(verbatim: label).font(T.ui(size)) }
            }
            .foregroundStyle(tint)
            .fixedSize()
            .help(ChecksBadge.detail(pr))
        }
    }

    var look: (String, String, Color)? {
        if pr.failing { return ("xmark.circle", pr.failCount > 0 ? "\(pr.failCount)" : "", T.red) }
        if pr.running { return ("circle.dashed", "", T.orange) }
        if pr.checks == "SUCCESS" { return ("checkmark.circle", "", T.green) }
        return nil
    }

    static func detail(_ pr: PullRequest) -> String {
        let parts = [(pr.passCount, "passed"), (pr.failCount, "failing"), (pr.pendingCount, "running"), (pr.skippedCount, "skipped")]
            .filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
        return parts.isEmpty ? "Checks" : "Checks: " + parts.joined(separator: ", ")
    }
}

/// Check counts as GitHub shows them: ✓ 6  ✗ 1  ◌ 2.
struct CheckCounts: View {
    let pr: PullRequest
    var body: some View {
        HStack(spacing: 8.z) {
            if pr.passCount + pr.failCount + pr.pendingCount + pr.skippedCount == 0 {
                ChecksBadge(pr: pr, size: 11.5)
            } else {
                count(pr.passCount, "checkmark.circle", T.green)
                count(pr.failCount, "xmark.circle", T.red)
                count(pr.pendingCount, "circle.dashed", T.orange)
                count(pr.skippedCount, "slash.circle", T.text3)
            }
        }
        .help(ChecksBadge.detail(pr))
    }

    @ViewBuilder func count(_ n: Int, _ icon: String, _ tint: Color) -> some View {
        if n > 0 {
            HStack(spacing: 3.z) {
                Image(systemName: icon).font(T.ui(10.5, .semibold))
                Text(verbatim: "\(n)").font(T.ui(11.5)).monospacedDigit()
            }
            .foregroundStyle(tint)
        }
    }
}

/// What a sidebar session's hover shows: its PR's title, state, size,
/// author, branch, folder and checks.
struct SessionHoverCard: View {
    let session: Session
    let pr: PullRequest

    var body: some View {
        VStack(alignment: .leading, spacing: 9.z) {
            Text(session.title).font(T.ui(13, .semibold)).foregroundStyle(T.text).lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8.z) {
                PRBadge(pr: pr, size: 12)
                if pr.review == "APPROVED" { Text("Approved").font(T.ui(12)).foregroundStyle(T.green) }
                if pr.review == "CHANGES_REQUESTED" { Text("Changes requested").font(T.ui(12)).foregroundStyle(T.red) }
                if pr.open && pr.mergeable == "CONFLICTING" { Text("Conflicts").font(T.ui(12)).foregroundStyle(T.orange) }
            }
            row("doc.text") {
                Text(verbatim: "+\(pr.additions)").foregroundStyle(T.green)
                Text(verbatim: "−\(pr.deletions)").foregroundStyle(T.red)
            }
            if !pr.author.isEmpty { row("person") { Text(pr.author).foregroundStyle(T.text2) } }
            if !pr.branch.isEmpty { row("arrow.triangle.branch") { Text(pr.branch).foregroundStyle(T.text2).lineLimit(1) } }
            if !session.worktree.isEmpty { row("folder") { Text(URL(fileURLWithPath: session.worktree).lastPathComponent).foregroundStyle(T.text2).lineLimit(1) } }
            Divider().overlay(T.line)
            HStack(spacing: 8.z) {
                Image(systemName: "checklist").font(T.ui(11)).foregroundStyle(T.text3).frame(width: 14.z)
                Text("Checks").font(T.ui(12)).foregroundStyle(T.text2)
                Spacer(minLength: 12.z)
                CheckCounts(pr: pr)
            }
        }
        .padding(14.z)
        .frame(width: 270.z, alignment: .leading)
    }

    func row<C: View>(_ icon: String, @ViewBuilder _ content: () -> C) -> some View {
        HStack(spacing: 8.z) {
            Image(systemName: icon).font(T.ui(11)).foregroundStyle(T.text3).frame(width: 14.z)
            HStack(spacing: 5.z) { content() }.font(T.ui(12))
        }
    }
}

struct ReviewChip: View {
    let pr: PullRequest
    /// The icon alone, its word in the tooltip.
    var compact = false
    var body: some View {
        switch pr.review {
        case "APPROVED": chip("Approved", "checkmark", T.green)
        case "CHANGES_REQUESTED": chip("Changes requested", "arrow.uturn.backward", T.red)
        case "REVIEW_REQUIRED": chip("Review required", "eye", nil)
        default: EmptyView()
        }
    }
    func chip(_ text: String, _ icon: String, _ tint: Color?) -> some View {
        Chip(text: compact ? "" : text, icon: icon, tint: tint).help(compact ? text : "")
    }
}

struct SessionRow: View {
    @Environment(AppModel.self) var model
    let session: Session
    var unarchive = false

    var body: some View {
        HoverRow(height: 46) {
            HStack(spacing: 12.z) {
                SessionIcon(session: session)
                // As on the board: only a Slack thread says what it is; a task is what a session is by default.
                if !session.isTask { Text("SLACK").font(T.mono(10, .semibold)).foregroundStyle(T.slack) }
                if !session.issueKey.isEmpty && !model.noLinear(session) && !session.title.hasPrefix(session.issueKey) { Text(session.issueKey).font(T.mono(11.5)).foregroundStyle(T.text3) }
                Text(session.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                Text(model.isAwaiting(session) ? session.askedFor : session.snippet)
                    .font(T.ui(12.5)).foregroundStyle(model.isAwaiting(session) ? T.orange : T.text3).lineLimit(1)
                Spacer(minLength: 8.z)
                PortChips(servers: model.servers(for: session))
                ProjectChip(session: session)
                if let pr = model.pr(for: session.prUrl) {
                    ChecksBadge(pr: pr, size: 11.5)
                    PRBadge(pr: pr, size: 11.5)
                } else if !session.prUrl.isEmpty {
                    Chip(text: "#\(session.prNumber)", icon: "arrow.triangle.pull", mono: true)
                }
                if unarchive {
                    Button { Task { await model.setArchived(session.id, false) } } label: { Label("Unarchive", systemImage: "tray.and.arrow.up") }
                        .buttonStyle(LButton())
                }
                Text(Fmt.ago(session.updatedAt)).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 34.z, alignment: .trailing)
            }
        }
        .onTapGesture { model.open(session.id) }
        .draggable(session.id)
        .contextMenu { SessionMenu(session: session) }
    }
}

/// Every session's right-click menu (sidebar, board, lists, panes, the chat's
/// and the orchestrator panel's ⋯): open, then where else it opens, its
/// name and state, copy, and archive or clear last.
struct SessionMenu: View {
    @Environment(AppModel.self) var model
    let session: Session
    /// In the chat's own ⋯ menu: no Open, Open to the Side or terminal (the
    /// tab strip's + has it), and no Stop (the composer's stop square, ⌘.).
    var inChat = false
    /// The single chat's header shows the pin, Open in and Unarchive;
    /// a split pane's ⋯ is their only home.
    var ownHeader: Bool { inChat && !model.isSplit }

    var body: some View {
        let s = session
        // An orchestrator lives in the panel: no pane or tab of its own.
        if !inChat && !s.isOrchestrator {
            Section {
                Button { model.open(s.id) } label: { Label("Open", systemImage: "arrow.up.forward.app") }
                Button { model.openToSide(s.id) } label: { Label("Open to the Side", systemImage: "rectangle.split.2x1") }
                    .disabled(model.isChatRoute && model.panes.contains { $0.run == s.id && $0.tab == "chat" })
                Button { model.open(s.id); model.openTerminalTab(s.id) } label: { Label("Open Terminal Tab", systemImage: "terminal") }
            }
        }
        if !ownHeader {
            Section { OpenInMenu(session: s) }
        }
        // An orchestrator isn't on the board or in the pinned list, and its project is its own.
        if !s.isOrchestrator {
            Section {
                Button { model.renameChat(s) } label: { Label("Rename…", systemImage: "pencil") }
                if !ownHeader {
                    Button { Task { await model.setPinned(s.id, !s.pinned) } } label: {
                        Label(s.pinned ? "Unpin from Sidebar" : "Pin to Sidebar", systemImage: s.pinned ? "pin.slash" : "pin")
                    }
                }
                Menu { StatusItems(session: s) } label: { Label("Set Status", systemImage: s.status.symbol) }
                if model.projects.count > 1 {
                    Menu {
                        ForEach(model.projects) { p in
                            Button { Task { await model.setProject(s.id, p.id) } } label: { Label(p.name, systemImage: p.id == s.project ? "checkmark" : "folder") }
                                .disabled(p.id == s.project)
                        }
                    } label: { Label("Move to Project", systemImage: "folder") }
                }
            }
        }
        if !s.archived {
            Section { ScheduleMenuItems(session: s) }
        }
        Menu {
            if !s.branch.isEmpty { Button { copyToPasteboard(s.branch) } label: { Label("Branch Name", systemImage: "arrow.triangle.branch") } }
            if !s.prUrl.isEmpty { Button { copyToPasteboard(s.prUrl) } label: { Label("Pull Request Link", systemImage: "link") } }
            if !s.issueKey.isEmpty && !model.noLinear(s) { Button { copyToPasteboard(s.issueKey) } label: { Label("Issue ID", systemImage: "number.square") } }
            Button { copyToPasteboard(s.title) } label: { Label("Title", systemImage: "textformat") }
            Button { copyToPasteboard(s.id) } label: { Label("Session ID", systemImage: "barcode") }
        } label: { Label("Copy", systemImage: "doc.on.doc") }
        if s.isOrchestrator || !s.archived || !ownHeader {
            Section {
                if model.isLive(s) && !inChat {
                    Button { Task { await model.stop(s.id) } } label: { Label("Stop", systemImage: "stop.circle") }
                }
                if s.isOrchestrator {
                    Button { Task { await model.brief(s.id) } } label: { Label("Ask for a Summary", systemImage: ChatAsks.summaryIcon) }
                    Button(role: .destructive) { Task { await model.clearChat(s.id) } } label: { Label("Clear Chat…", systemImage: "eraser") }
                        .disabled(model.isLive(s))
                } else if s.archived {
                    Button { Task { await model.setArchived(s.id, false) } } label: { Label("Unarchive", systemImage: "tray.and.arrow.up") }
                } else {
                    if s.isTask {
                        Button { Task { await model.fork(s.id) } } label: { Label("Fork Chat", systemImage: "arrow.triangle.branch") }
                            .disabled(model.isLive(s))
                    }
                    Button { model.confirmArchive(s.id) } label: { Label("Archive…", systemImage: "archivebox") }
                        .disabled(model.isLive(s))
                }
            }
        }
    }
}

/// Every status, then Automatic (Follow Linear when its issue decides it),
/// naming what that gives: the session menu's Set Status and the details
/// panel's Status. A pick stays in Bridge: it never moves the Linear issue.
struct StatusItems: View {
    @Environment(AppModel.self) var model
    let session: Session

    var body: some View {
        let s = session
        ForEach(ChatStatus.allCases) { c in
            Button { Task { await model.move(s.id, to: c) } } label: {
                Label(c.menuLabel, systemImage: s.pick == c ? "checkmark" : c.symbol)
            }
        }
        Divider()
        Button { Task { await model.move(s.id, to: nil) } } label: {
            Label(s.linearState.isEmpty ? "Automatic (\(s.statusAuto.menuLabel))" : "Follow Linear (\(s.linearState))", systemImage: s.pick == nil ? "checkmark" : "arrow.uturn.backward")
        }
    }
}

struct PRRow: View {
    @Environment(AppModel.self) var model
    let pr: PullRequest
    var mine = true

    /// How many chips the row's width leaves beside a readable title: 3 all
    /// of them; 2 without the dev server and preview (both in its menu); 1
    /// without the issue key; 0 the review and conflicts as their icons.
    @StateObject private var room = Box(3)

    static func room(_ width: CGFloat) -> Int { width >= 1150.z ? 3 : width >= 1000.z ? 2 : width >= 930.z ? 1 : 0 }

    var body: some View {
        HoverRow(height: 46) {
            HStack(spacing: 12.z) {
                PRStateIcon(pr: pr)
                Text(verbatim: "\(pr.repoName)#\(pr.number)").font(T.mono(11.5)).foregroundStyle(T.text3).frame(width: 108.z, alignment: .leading)
                Text(pr.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                Spacer(minLength: 8.z)
                if room.v >= 3 {
                    PortChips(servers: pr.open ? model.servers(forBranch: pr.branch) : [])
                    if pr.open, let p = pr.preview { PreviewChip(preview: p, run: model.session(forPR: pr)?.id, size: 11, boxed: true) }
                }
                if room.v >= 2 && !pr.issueKey.isEmpty { Chip(text: pr.issueKey, mono: true) }
                ReviewChip(pr: pr, compact: room.v == 0)
                if pr.mergeable == "CONFLICTING" && pr.open { Chip(text: room.v == 0 ? "" : "Conflicts", icon: "exclamationmark.triangle", tint: T.orange).help("Conflicts") }
                if pr.draft { Chip(text: "Draft") }
                HStack(spacing: 3.z) {
                    Text(verbatim: "+\(pr.additions)").foregroundStyle(T.green)
                    Text(verbatim: "−\(pr.deletions)").foregroundStyle(T.red)
                }
                .font(T.mono(11)).frame(width: 84.z, alignment: .trailing)
                HStack(spacing: 3.z) {
                    Image(systemName: "bubble.left").font(T.ui(10))
                    Text(verbatim: "\(pr.comments)").font(T.ui(11.5)).monospacedDigit()
                }
                .foregroundStyle(T.text3).frame(width: 38.z, alignment: .trailing)
                ChecksIcon(pr: pr).font(T.ui(12.5)).frame(width: 16.z)
                // Read as several accounts: your own PRs show which one wrote them.
                if !mine || model.pullsAccounts.count > 1 { Avatar(name: pr.author, url: pr.avatar, size: 18).help(pr.author) }
                Text(Fmt.ago(pr.updatedAt)).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 34.z, alignment: .trailing)
            }
        }
        .onGeometryChange(for: Int.self) { Self.room($0.size.width) } action: { room.v = $0 }
        .onTapGesture(count: 2) { openURL(pr.url) }
        .onTapGesture { if let s = model.session(forPR: pr) { model.open(s.id) } else { openURL(pr.url) } }
        .contextMenu { PRMenu(pr: pr, mine: mine) }
    }
}

struct PRMenu: View {
    @Environment(AppModel.self) var model
    let pr: PullRequest
    let mine: Bool
    var body: some View {
        Section {
            Button { openURL(pr.url) } label: { Label("Open in GitHub", systemImage: "safari") }
            if let s = model.session(forPR: pr) { Button { model.open(s.id) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") } }
            if pr.open, let p = pr.preview {
                Button { model.openPreview(p.url, run: model.session(forPR: pr)?.id) } label: { Label("Open \(p.name) Preview", systemImage: "globe") }
            }
            if pr.open, !model.servers(forBranch: pr.branch).isEmpty, let port = model.servers(forBranch: pr.branch).first?.ports.first {
                Button { openURL("http://localhost:\(port)") } label: { Label("Open Dev Server :\(port)", systemImage: "play.circle") }
            }
        }
        // Each one asks the orchestrator, which starts a worker on the PR's branch.
        if pr.open {
            Section("Ask the Orchestrator") {
                if mine {
                    if pr.failing { Button { ask("Spawn a worker for \(pr.url) (branch \(pr.branch)): checks are failing. Check out the existing PR branch, find why CI fails, fix it and push to the same branch.") } label: { Label("Fix CI", systemImage: "wrench.and.screwdriver") } }
                    Button { ask("Spawn a worker for \(pr.url) (branch \(pr.branch)): check out the existing PR branch and work every review thread on it (the /resolve skill where installed).") } label: { Label("Resolve Comments", systemImage: "text.bubble") }
                    if pr.mergeable == "CONFLICTING" { Button { ask("Spawn a worker for \(pr.url) (branch \(pr.branch)): check out the PR branch, merge the base branch in, resolve the conflicts, verify, and push.") } label: { Label("Fix Conflicts", systemImage: "arrow.triangle.merge") } }
                } else {
                    Button { ask("Spawn a worker to review \(pr.url): review it (the /review skill where installed) and report findings. Do not approve or merge.") } label: { Label("Review", systemImage: "eye") }
                }
            }
        }
        Section {
            Button { copyToPasteboard(pr.url) } label: { Label("Copy Link", systemImage: "link") }
            Button { copyToPasteboard(pr.branch) } label: { Label("Copy Branch Name", systemImage: "arrow.triangle.branch") }
            Button { copyToPasteboard("\(pr.repoName)#\(pr.number)") } label: { Label("Copy Reference", systemImage: "number") }
        }
    }
    func ask(_ t: String) { Task { await model.askOrchestrator(t) } }
}

// MARK: - Home

struct HomeView: View {
    @Environment(AppModel.self) var model

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Home", icon: "house")
            ScrollView {
                VStack(alignment: .leading, spacing: 28.z) {
                    stats
                    let live = model.runningSessions
                    Card(title: "Needs you", count: model.needsCount, icon: AnyView(StatusIcon(kind: .attention, size: 13))) {
                        if model.needsCount == 0 { CardEmpty(text: "Nothing is waiting on you.") }
                        ForEach(model.permissions.prefix(4), id: \.self) { p in
                            AskRow(icon: "lock.open", title: p["title"].nonEmpty ?? p["runId"].string,
                                   text: "Allow \(p["display"].nonEmpty ?? p["tool"].string)? `\(p["command"].nonEmpty ?? p["summary"].string)`")
                        }
                        ForEach(model.asks.prefix(4), id: \.self) { d in
                            AskRow(icon: ["action": "hand.raised", "resume": "arrow.clockwise"][d["kind"].string] ?? "questionmark.bubble", title: d["title"].nonEmpty ?? d["taskId"].string, text: d["question"].nonEmpty ?? d["text"].string)
                        }
                        ForEach(model.chatAsks.prefix(4)) { s in
                            AskRow(icon: Decision.planTools.contains(s.j["ask"]["tool"].string) ? "list.bullet.clipboard" : "questionmark.bubble", title: s.title, text: s.askedFor, run: s.id, ask: s.j["ask"]["id"].string)
                        }
                        ForEach(model.stuckForYou.prefix(4), id: \.self) { s in
                            AskRow(icon: "pause.circle", title: s["title"].nonEmpty ?? s["runId"].string, text: s["text"].string, tab: .stuck)
                        }
                        ForEach(model.needsSessions.prefix(6)) { SessionRow(session: $0) }
                    }
                    if !live.isEmpty {
                        Card(title: "Running", count: live.count, icon: AnyView(LiveIcon(size: 13))) { ForEach(live) { SessionRow(session: $0) } }
                    }
                    if !model.watchFeed["load"].isNull { MacCard(load: model.watchFeed["load"]) }
                    HStack(alignment: .top, spacing: 18.z) {
                        let prs = model.openPulls.filter(\.needsAttention) + model.reviewPulls
                        Card(title: "Pull requests", count: prs.count, icon: AnyView(NavIcon(icon: SourceKind.github.icon, size: 12).foregroundStyle(T.text2)), more: ("All", { model.route = .pulls })) {
                            if prs.isEmpty { CardEmpty(text: model.loading.contains("pulls") ? "Loading…" : "Nothing failing or waiting on your review.") }
                            ForEach(prs.prefix(7)) { CompactPR(pr: $0) }
                        }
                        let issues = model.issues.filter { $0.stateType == "started" || $0.stateType == "unstarted" }.sorted { ($0.status == .progress ? 0 : 1, $0.priority == 0 ? 9 : $0.priority) < ($1.status == .progress ? 0 : 1, $1.priority == 0 ? 9 : $1.priority) }
                        Card(title: "Linear", count: issues.count, icon: AnyView(NavIcon(icon: SourceKind.linear.icon, size: 12).foregroundStyle(T.text2)), more: ("All", { model.route = .linear })) {
                            if issues.isEmpty { CardEmpty(text: model.loading.contains("linear") ? "Loading…" : "Nothing in progress or to do.") }
                            ForEach(issues.prefix(7)) { CompactIssue(issue: $0) }
                        }
                    }
                    Card(title: "Dev servers", count: model.servers.count, icon: AnyView(Image(systemName: "server.rack").font(T.ui(11)).foregroundStyle(T.text2))) {
                        if model.servers.isEmpty { CardEmpty(text: "No dev server is listening in your folders.") }
                        ForEach(model.servers) { sv in
                            HoverRow {
                                HStack(spacing: 10.z) {
                                    PortChips(servers: [sv])
                                    Text(sv.folder).font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.head)
                                    Spacer()
                                    Text(sv.command).font(T.mono(11)).foregroundStyle(T.text3)
                                    StopServerButton(server: sv)
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 36.z)
                .padding(.top, 28.z)
                .padding(.bottom, 40.z)
                .frame(maxWidth: 1240.z, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
    }

    var stats: some View {
        HStack(spacing: 0) {
            Stat(value: "\(model.liveCount)", label: "Running", tint: model.liveCount == 0 ? nil : T.yellow) { model.navigate(.sessions) }
            Stat(value: "\(model.needsCount)", label: "Need you", tint: model.needsCount > 0 ? T.orange : nil) { model.route = .inbox }
            Stat(value: model.pulls.isNull ? "–" : "\(model.openPulls.count)", label: "Open PRs", sub: "\(model.openPulls.filter(\.needsAttention).count) need attention") { model.route = .pulls }
            Stat(value: model.pulls.isNull ? "–" : "\(model.reviewPulls.count)", label: "Reviews for you") { model.route = .pulls }
            Stat(value: model.linear.isNull ? "–" : "\(model.issues.filter { $0.stateType == "started" }.count)", label: "Issues in progress", last: true) { model.route = .linear }
        }
        .fixedSize(horizontal: false, vertical: true)
        .card()
        .tourAnchor("home.stats")
    }
}

/// Home's This Mac, only while the Mac is overloaded (the watches feed's
/// `load`, server/load.js): how busy it is, the sessions using the most
/// (a click opens one) and what outside Bridge burns CPU, with a one-time
/// hint for the known ones (Spotlight, backup).
private struct MacCard: View {
    @Environment(AppModel.self) var model
    let load: JSON

    var body: some View {
        Card(title: "This Mac", count: nil, icon: AnyView(Image(systemName: "gauge.with.dots.needle.67percent").font(T.ui(11)).foregroundStyle(T.orange))) {
            summary
            ForEach(load["sessions"].array, id: \.["runId"].string) { session($0) }
            ForEach(load["outside"].array, id: \.self) { outside($0) }
        }
    }

    var summary: some View {
        let memory = load["why"].array.contains { $0.string == "memory" }
        let pressure = load["pressure"].string
        let text = "Load \(load["load"].int) on \(load["cores"].int) cores" + (memory && !pressure.isEmpty ? ", memory pressure \(pressure)" : "") + ", since \(Fmt.time(load["since"].double)). Heavy sessions were told to ease off."
        return Text(text).font(T.ui(12.5)).foregroundStyle(T.text2)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 20.z).padding(.vertical, 12.z)
    }

    func session(_ s: JSON) -> some View {
        let id = s["runId"].string
        let zombies = s["zombies"].int
        return HoverRow {
            HStack(spacing: 10.z) {
                Image(systemName: s["heavy"].bool ? "flame" : "cpu").foregroundStyle(s["heavy"].bool ? T.orange : T.text3).frame(width: 14.z)
                Text(model.sessionTitle(id)).font(T.ui(13, .medium)).lineLimit(1)
                Text(s["top"].string).font(T.mono(11.5)).foregroundStyle(T.text3).lineLimit(1)
                Spacer()
                if zombies > 0 { Text(verbatim: "\(zombies) unreaped").font(T.ui(11.5)).foregroundStyle(T.orange).help("Finished processes its parent never collected") }
                usage(s)
            }
        }
        .onTapGesture { model.open(id) }
        .help("Open the session")
    }

    func outside(_ p: JSON) -> some View {
        HoverRow {
            HStack(spacing: 10.z) {
                Image(systemName: "macwindow").foregroundStyle(T.text3).frame(width: 14.z)
                Text(p["name"].string).font(T.ui(13, .medium)).lineLimit(1).help(p["what"].string)
                Text(p["hint"].nonEmpty ?? "Outside Bridge").font(T.ui(12.5)).foregroundStyle(T.text3).lineLimit(1)
                Spacer()
                usage(p)
            }
        }
    }

    func usage(_ j: JSON) -> some View {
        let memory = j["memory"].double
        return Text(Fmt.cores(j["cores"].double) + (memory > 0 ? " · \(Fmt.gb(memory))" : ""))
            .font(T.ui(11.5)).foregroundStyle(T.text2).monospacedDigit()
    }
}

/// One Inbox ask on Home: what it is, whose it is, and a line of it; a click
/// opens Needs you to answer it (a stuck turn: Stuck), or a chat's question
/// or plan in its chat (`run`, `ask`).
private struct AskRow: View {
    @Environment(AppModel.self) var model
    let icon: String
    let title: String
    let text: String
    var tab = InboxTab.asks
    var run = ""
    var ask = ""

    var body: some View {
        HoverRow {
            HStack(spacing: 10.z) {
                Image(systemName: icon).foregroundStyle(T.orange).frame(width: 14.z)
                Text(title).font(T.ui(13, .medium)).lineLimit(1)
                Text(inline(text.replacingOccurrences(of: "\n", with: " "))).font(T.ui(12.5)).foregroundStyle(T.text3).lineLimit(1)
                Spacer()
            }
        }
        .onTapGesture { if run.isEmpty { model.openInbox(tab.rawValue) } else { model.openAsk(run, ask) } }
    }
}

struct Stat: View {
    let value: String
    let label: String
    var sub: String = ""
    var tint: Color? = nil
    var last = false
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 3.z) {
                Text(value).font(T.ui(22, .semibold)).monospacedDigit().foregroundStyle(tint ?? T.text)
                Text(label).font(T.ui(12)).foregroundStyle(T.text2)
                if !sub.isEmpty { Text(sub).font(T.ui(11)).foregroundStyle(T.text3) }
            }
            .padding(.horizontal, 20.z).padding(.vertical, 18.z)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(hover.v ? T.hover.opacity(0.6) : .clear)
            .overlay(alignment: .trailing) { if !last { Rectangle().fill(T.line).frame(width: 1) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverBox(hover)
    }
}

struct Card<Content: View>: View {
    let title: String
    let count: Int?
    var icon: AnyView? = nil
    var more: (String, () -> Void)? = nil
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8.z) {
                if let icon { icon }
                Text(title).font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                if let count { Text(verbatim: "\(count)").font(T.ui(12)).foregroundStyle(T.text3) }
                Spacer()
                if let more { LinkButton(more.0, action: more.1) }
            }
            .padding(.horizontal, 20.z).frame(height: 46.z)
            Hairline()
            // No bottom padding: the last row's divider lands under the card's border.
            VStack(spacing: 0) { content() }.padding(.top, 4.z)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12.z, style: .continuous).fill(T.raised.opacity(0.35)))
        .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 12.z, style: .continuous))
    }
}

struct CardEmpty: View {
    let text: String
    var body: some View { Text(text).font(T.ui(12.5)).foregroundStyle(T.text3).padding(.horizontal, 20.z).padding(.vertical, 14.z) }
}

struct CompactPR: View {
    @Environment(AppModel.self) var model
    let pr: PullRequest
    var body: some View {
        HoverRow(height: 40) {
            HStack(spacing: 10.z) {
                PRStateIcon(pr: pr)
                Text(verbatim: "#\(pr.number)").font(T.mono(11.5)).foregroundStyle(T.text3)
                Text(pr.title).font(T.ui(12.5)).foregroundStyle(T.text).lineLimit(1)
                Spacer(minLength: 6.z)
                if pr.review == "CHANGES_REQUESTED" { Image(systemName: "arrow.uturn.backward.circle.fill").foregroundStyle(T.red) }
                if !model.pullsAccounts.contains(pr.author) { Avatar(name: pr.author, url: pr.avatar, size: 16) }
                ChecksIcon(pr: pr).font(T.ui(12))
            }
        }
        .onTapGesture { openURL(pr.url) }
        .contextMenu { PRMenu(pr: pr, mine: model.pullsAccounts.contains(pr.author)) }
    }
}

struct CompactIssue: View {
    @Environment(AppModel.self) var model
    let issue: Issue
    var body: some View {
        HoverRow(height: 40) {
            HStack(spacing: 10.z) {
                PriorityIcon(priority: issue.priority)
                StatusIcon(kind: issue.status, color: hexColor(issue.stateColor, fallback: issue.status.color), size: 13)
                Text(issue.key).font(T.mono(11.5)).foregroundStyle(T.text3)
                Text(issue.title).font(T.ui(12.5)).foregroundStyle(T.text).lineLimit(1)
                Spacer(minLength: 6.z)
                if !issue.children.isEmpty {
                    HStack(spacing: 4.z) { Ring(done: issue.childrenDone, total: issue.children.count, size: 11); Text(verbatim: "\(issue.childrenDone)/\(issue.children.count)").font(T.ui(11)).foregroundStyle(T.text3) }
                }
            }
        }
        .onTapGesture { openURL(issue.url) }
        .contextMenu { IssueMenu(issue: issue) }
    }
}

// MARK: - Board

/// The Sessions page's header tools, on the board and the list alike.
struct SessionsTools: View {
    @Environment(AppModel.self) var model
    @Binding var query: String

    var body: some View {
        LayoutPicker()
        ArchivedToggle()
        ProjectFilterMenu()
        SearchField(text: $query).frame(width: 200.z)
            .tourAnchor("sessions.search")
        IconButton(icon: "plus", help: "New task (\(KeyMap.shared.label("new-task")))") { model.compose(in: model.contextProject) }
            .tourAnchor("sessions.new")
    }
}

extension AppModel {
    /// Sessions in the project filter whose title, text, channel, issue or branch has `query`.
    func searched(_ list: [Session], _ query: String) -> [Session] {
        let q = query.lowercased()
        return list.filter { inFilter($0) && (q.isEmpty || "\($0.title) \($0.text) \($0.channel) \($0.issueKey) \($0.branch)".lowercased().contains(q)) }
    }
}

struct BoardView: View {
    @Environment(AppModel.self) var model
    @StateObject private var query = Box("")

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Sessions", subtitle: "\(shown.count)", icon: "rectangle.stack") {
                SessionsTools(query: $query.v)
            }
            GeometryReader { g in
                // Columns share the width, down to 220pt each; below that the board scrolls.
                let n = CGFloat(Lane.all.count)
                let width = max(220, (g.size.width - 40 - 12 * (n - 1)) / n)
                let cols = columns
                ScrollView(.horizontal) {
                    HStack(alignment: .top, spacing: 12.z) {
                        ForEach(Lane.all) { l in BoardColumn(lane: l, sessions: cols[l] ?? []).frame(width: width) }
                    }
                    .padding(20.z)
                    .frame(height: g.size.height, alignment: .top)
                }
            }
            .tourAnchor("sessions.lanes")
            .tourAnchor("sessions.board")
        }
    }

    var shown: [Session] { model.searched(model.boardSessions, query.v).sorted { $0.updatedAt > $1.updatedAt } }

    var columns: [Lane: [Session]] { Dictionary(grouping: shown) { model.lane(of: $0) } }
}

/// A board column's icon: Linear's circle for a state, a pin for Pinned.
struct LaneIcon: View {
    let lane: Lane
    var size: CGFloat = 13

    var body: some View {
        switch lane {
        case .pinned: Image(systemName: "pin.fill").font(T.ui(size * 0.9)).foregroundStyle(T.text2).frame(width: size.z, height: size.z)
        case .status(let c): StatusIcon(kind: c.kind, size: size)
        }
    }
}

struct BoardColumn: View {
    @Environment(AppModel.self) var model
    let lane: Lane
    let sessions: [Session]
    @StateObject private var targeted = Box(false)
    @StateObject private var showAll = Box(false)

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8.z) {
                LaneIcon(lane: lane)
                Text(lane.label).font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                Text(verbatim: "\(sessions.count)").font(T.ui(12)).foregroundStyle(T.text3).monospacedDigit()
                Spacer()
            }
            .padding(.horizontal, 12.z).frame(height: 42.z)
            ScrollView {
                LazyVStack(spacing: 8.z) {
                    let shown = lane == .status(.done) && !showAll.v ? Array(sessions.prefix(30)) : sessions
                    ForEach(shown) { s in
                        BoardCard(session: s).transition(.opacity)
                            .tourAnchor("sessions.card")
                    }
                    if shown.count < sessions.count {
                        LinkButton("Show \(sessions.count - shown.count) more") { showAll.v = true }.padding(6.z)
                    }
                    if sessions.isEmpty {
                        RoundedRectangle(cornerRadius: 8.z).stroke(targeted.v ? T.accent.opacity(0.7) : T.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                            .frame(height: 64.z)
                            .overlay(Text("Drop here").font(T.ui(12)).foregroundStyle(targeted.v ? T.accent : T.text3))
                            .transition(.opacity)
                    }
                }
                .padding(.horizontal, 6.z).padding(.bottom, 14.z)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(targeted.v ? T.accentSoft : T.raised.opacity(0.28)))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(targeted.v ? T.accent.opacity(0.6) : Color.clear, lineWidth: 1))
        .dropDestination(for: String.self) { ids, _ in
            guard let id = ids.first, let s = model.sessions.first(where: { $0.id == id }) else { return false }
            Task {
                switch lane {
                // The sidebar's pin: one concept, two places.
                case .pinned: if !s.pinned { await model.setPinned(id, true) }
                // Dropping where it would land on its own hands it back to its work.
                case .status(let c): await model.move(id, to: s.statusAuto == c ? nil : c, unpin: s.pinned)
                }
            }
            return true
        } isTargeted: { targeted.v = $0 }
    }
}

struct BoardCard: View {
    @Environment(AppModel.self) var model
    let session: Session
    @StateObject private var hover = Box(false)

    var body: some View {
        let pr = model.pr(for: session.prUrl)
        VStack(alignment: .leading, spacing: 9.z) {
            HStack(spacing: 6.z) {
                if !session.isTask { Text("SLACK").font(T.mono(10, .semibold)).foregroundStyle(T.slack) }
                if !session.issueKey.isEmpty && !model.noLinear(session) && !session.title.hasPrefix(session.issueKey) { Text(session.issueKey).font(T.mono(11)).foregroundStyle(T.text3).fixedSize() }
                ProjectChip(session: session).lineLimit(1)
                Spacer(minLength: 4.z)
                if session.pick != nil {
                    Button { Task { await model.move(session.id, to: nil) } } label: {
                        Image(systemName: "lock.fill").font(T.ui(9)).foregroundStyle(T.text3)
                    }
                    .buttonStyle(.plain).help("You set its status. Click to let it follow its work again.")
                }
                Text(Fmt.ago(session.updatedAt)).font(T.ui(11)).foregroundStyle(T.text3).fixedSize()
            }
            HStack(alignment: .top, spacing: 8.z) {
                SessionIcon(session: session, size: 13).padding(.top, 1.5.z)
                Text(session.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(2)
            }
            if !session.snippet.isEmpty {
                Text(session.snippet).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(2)
            }
            // The icon and outline already say where it stands: only what it asks you.
            if model.isAwaiting(session), !session.askedFor.isEmpty {
                Text(session.askedFor).font(T.ui(11.5, .medium)).foregroundStyle(T.orange).lineLimit(1)
            }
            let ports = model.servers(for: session)
            if !session.prUrl.isEmpty || !ports.isEmpty {
                // A narrow column (a high zoom) drops the dev servers, then the preview, never overflowing the card.
                ViewThatFits(in: .horizontal) {
                    chips(pr, ports: ports, preview: true)
                    chips(pr, ports: [], preview: true)
                    chips(pr, ports: [], preview: false)
                }
            }
        }
        .padding(12.z)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(hover.v ? T.hover : T.raised))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(model.isAwaiting(session) ? T.orange.opacity(0.45) : hover.v ? T.text3.opacity(0.5) : T.line, lineWidth: 1))
        .shadow(color: T.shade.opacity(0.18), radius: 2, y: 1)
        .contentShape(Rectangle())
        .hoverBox(hover)
        .onTapGesture { model.open(session.id) }
        .draggable(session.id) {
            Text(session.title).font(T.ui(12.5, .medium)).padding(8.z)
                .background(RoundedRectangle(cornerRadius: 7.z).fill(T.raised))
        }
        .contextMenu { SessionMenu(session: session) }
    }

    func chips(_ pr: PullRequest?, ports: [DevServer], preview: Bool) -> some View {
        HStack(spacing: 5.z) {
            if let pr {
                Button { openURL(session.prUrl) } label: { PRBadge(pr: pr, size: 11.5) }.buttonStyle(.plain)
                ChecksBadge(pr: pr, size: 11.5)
                if preview, pr.open, let p = pr.preview { PreviewChip(preview: p, run: session.id) }
            } else if !session.prUrl.isEmpty {
                Button { openURL(session.prUrl) } label: { Chip(text: "#\(session.prNumber)", icon: "arrow.triangle.pull", mono: true) }.buttonStyle(.plain)
            }
            PortChips(servers: ports)
            Spacer(minLength: 0)
        }
    }
}

// MARK: - Sessions list

struct SessionsView: View {
    @Environment(AppModel.self) var model
    @StateObject private var query = Box("")

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: model.showArchived ? "Archived" : "Sessions", subtitle: "\(model.showArchived ? archived.count : filtered.count)", icon: model.showArchived ? "archivebox" : "rectangle.stack") {
                SessionsTools(query: $query.v)
            }
            if model.showArchived { archivedList } else { liveList }
        }
    }

    var archivedList: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(archived) { s in
                    SessionRow(session: s, unarchive: true).transition(.opacity)
                }
                if archived.isEmpty {
                    EmptyState(icon: "archivebox", title: "Nothing archived")
                }
            }
        }
    }

    var archived: [Session] { model.searched(model.archivedSessions, query.v) }

    var liveList: some View {
        let all = filtered
        return VStack(spacing: 0) {
            ScrollView {
                LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                    // The board's order: Pinned first, as in the sidebar, then what's waiting on you.
                    ForEach(Lane.all) { l in
                        let rows = all.filter { model.lane(of: $0) == l }
                        if !rows.isEmpty {
                            Section {
                                ForEach(rows) { SessionRow(session: $0).transition(.opacity).tourAnchor("sessions.card") }
                            } header: {
                                GroupHeader(title: l.label, count: rows.count, icon: AnyView(LaneIcon(lane: l)))
                            }
                        }
                    }
                    if model.boardSessions.isEmpty {
                        EmptyState(icon: "bubble.left.and.text.bubble.right", title: "No sessions yet") {
                            Button { model.compose(in: model.contextProject) } label: { Label("New task", systemImage: "square.and.pencil") }
                                .buttonStyle(LButton())
                                .help("New task (\(KeyMap.shared.label("new-task")))")
                        }
                    }
                }
            }
            .tourAnchor("sessions.lanes")
        }
    }

    var filtered: [Session] { model.searched(model.boardSessions, query.v).sorted { $0.updatedAt > $1.updatedAt } }
}

// MARK: - GitHub

struct PullsView: View {
    @Environment(AppModel.self) var model
    @AppStorage("pulls.tab") private var tab = "all"

    var list: PullList { model.pullList }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "GitHub", subtitle: subtitle, icon: SourceKind.github.icon) {
                if model.githubAccounts.count > 1 { GithubAccountPicker() }
                GithubRepoPicker()
                SlidingTabs(tabs: [
                    .init(id: "all", label: "All", count: list.total),
                    // No orange badge: most PRs need attention most of the time, so it's noise. The tab still filters.
                    .init(id: "attention", label: "Needs attention", count: list.attention.count),
                    .init(id: "review", label: "Reviews", count: list.reviews.count),
                    .init(id: "open", label: "Open", count: list.open.count),
                    .init(id: "merged", label: "Merged", count: list.merged.count),
                ], selection: $tab)
            }
            ErrorBar(id: "pulls")
            ErrorBar(id: "pulls.failed")
            if model.pulls.isNull {
                EmptyState(icon: "arrow.triangle.pull", title: model.loading.contains("pulls") ? "Loading from GitHub…" : "Nothing loaded")
            } else {
                ScrollView {
                    LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                        if tab == "all" || tab == "attention" { group("Needs attention", list.attention, icon: AnyView(Image(systemName: "exclamationmark.circle").font(T.ui(11)).foregroundStyle(T.text2)), mine: true) }
                        if tab == "all" || tab == "review" { group("Review requested", list.reviews, icon: AnyView(Image(systemName: "eye").font(T.ui(11)).foregroundStyle(T.yellow)), mine: false) }
                        if tab == "all" { group("Open", list.other, icon: AnyView(StatusIcon(kind: .review, size: 13)), mine: true) }
                        if tab == "open" { group("Open", list.open, icon: AnyView(StatusIcon(kind: .review, size: 13)), mine: true) }
                        if tab == "all" || tab == "merged" { group("Merged · last 14 days", list.merged, icon: AnyView(StatusIcon(kind: .done, size: 13)), mine: true) }
                        if empty { EmptyState(icon: "checkmark.circle", title: "No pull requests") }
                    }
                }
            }
        }
        .task { await model.loadGithubAccounts() }
        .onReload { await model.loadGithubAccounts(refresh: $0) }
    }

    /// The account read, or "All accounts" when every one of several is.
    var subtitle: String {
        if let login = model.pulls["login"].nonEmpty { return "@\(login)" }
        if model.githubAccounts.count > 1 { return "All accounts" }
        return model.pullsAccounts.first.map { "@\($0)" } ?? ""
    }

    var empty: Bool {
        switch tab {
        case "attention": return list.attention.isEmpty
        case "review": return list.reviews.isEmpty
        case "open": return list.open.isEmpty
        case "merged": return list.merged.isEmpty
        default: return list.total == 0
        }
    }

    @ViewBuilder
    func group(_ title: String, _ prs: [PullRequest], icon: AnyView, mine: Bool) -> some View {
        if !prs.isEmpty {
            Section {
                ForEach(prs) { PRRow(pr: $0, mine: mine) }
            } header: {
                GroupHeader(title: title, count: prs.count, icon: icon)
            }
        }
    }
}

private struct GithubRepoPicker: View {
    @Environment(AppModel.self) var model
    @StateObject private var open = Box(false)
    @StateObject private var search = Box("")

    var selected: Set<String> { model.pullList.selected }
    var title: String {
        if selected.isEmpty { return "All repos" }
        if selected.count == 1, let repo = selected.first { return repo }
        return "\(selected.count) repos"
    }

    var body: some View {
        Button { open.v.toggle() } label: {
            PickerChip(text: title, open: open.v) {
                Image(systemName: "books.vertical").font(T.ui(12, .medium))
            }
            .frame(maxWidth: 170.z)
            .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(Pressable())
        .help(selected.isEmpty ? "Filter by repository" : selected.sorted().joined(separator: ", "))
        .popover(isPresented: $open.v, arrowEdge: .bottom) { options }
        .onChange(of: open.v) { _, shown in if !shown { search.v = "" } }
    }

    var options: some View {
        let all = model.pullRepos
        let query = search.v
        let rows = query.isEmpty ? all : all.filter { $0.key.localizedCaseInsensitiveContains(query) }
        return VStack(spacing: 0) {
            if all.count > 10 || !query.isEmpty {
                SearchField(placeholder: "Find a repo", text: $search.v).padding(8.z)
            }
            PopCheckRow(label: "All repos", on: selected.isEmpty, count: model.openPulls.count + model.reviewPulls.count + model.mergedPulls.count) {
                Image(systemName: "books.vertical")
            } action: { model.selectRepos([]) }
            PopDivider()
            if rows.isEmpty {
                PopLabel(query.isEmpty ? "No repositories" : "No matching repositories")
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(rows, id: \.key) { repo in
                            PopCheckRow(label: repo.key, on: selected.contains(repo.key), count: repo.value) {
                                Image(systemName: "book.closed")
                            } action: { model.selectRepos(selected.symmetricDifference([repo.key])) }
                            .help(repo.key)
                        }
                    }
                }
                .frame(height: (30 * min(rows.count, 10)).z)
            }
        }
        .padding(.vertical, 8.z)
        .frame(width: 340.z)
    }
}

/// Which of gh's accounts the GitHub page reads as, All Accounts or one, for
/// this app session; the default is Settings › Feeds › GitHub. Shown with two or more.
struct GithubAccountPicker: View {
    @Environment(AppModel.self) var model

    var body: some View {
        let current = model.pulls["login"].string
        Menu {
            Section("GitHub Accounts") {
                item("All Accounts", as: "*", checked: current.isEmpty)
                Divider()
                ForEach(model.githubAccounts, id: \.self) { item($0, as: $0, checked: $0 == current) }
            }
            Button { model.openSettings(.sources) } label: { Label("Default Account in Settings…", systemImage: "gearshape") }
        } label: {
            PickerChip(text: "") { Image(systemName: "person.crop.circle").font(T.ui(12, .medium)) }
        }
        .chipMenu()
        .help("Read GitHub as all accounts or one")
    }

    func item(_ title: String, as login: String, checked: Bool) -> some View {
        Button { model.readPulls(as: login) } label: {
            if checked { Label(title, systemImage: "checkmark") } else { Text(title) }
        }
    }
}

/// An error above a page's content, with a close button. A feed's bar takes its
/// text from `model.feedError(id)`; closed, it stays away until that text
/// changes or a read comes back without it (`model.closedErrors`).
struct ErrorBar: View {
    @Environment(AppModel.self) var model
    let id: String
    var text: String? = nil

    var body: some View {
        if let shown = text ?? model.feedError(id), !shown.isEmpty, model.closedErrors[id] != shown {
            HStack(spacing: 8.z) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(T.orange)
                Text(shown).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(2).textSelection(.enabled)
                Spacer(minLength: 8.z)
                IconButton(icon: "xmark", help: "Close: it shows again if the error changes", size: B.small) {
                    withAnimation(M.snappy) { model.closedErrors[id] = shown }
                }
            }
            .padding(.leading, 16.z).padding(.trailing, 10.z).padding(.vertical, 6.z)
            .background(T.orange.opacity(0.08))
            .help(shown)
        }
    }
}

// MARK: - Linear

struct IssueTree: View {
    @Environment(AppModel.self) var model
    let issue: Issue
    let showSubs: Bool
    @StateObject private var open = Box(true)

    var body: some View {
        VStack(spacing: 0) {
            IssueRow(issue: issue, expandable: showSubs && !issue.children.isEmpty, expanded: open.v) { withAnimation(M.snappy) { open.v.toggle() } }
            if showSubs && open.v && !issue.children.isEmpty {
                ForEach(issue.children) { child in
                    SubIssueRow(child: child, mine: model.issue(child.key))
                        .transition(.opacity)
                }
            }
        }
    }
}

struct IssueRow: View {
    @Environment(AppModel.self) var model
    let issue: Issue
    var expandable = false
    var expanded = true
    var toggle: () -> Void = {}
    @AppStorage("linear.props") private var propsRaw = LinearProps.defaults

    var body: some View {
        let props = csvSet(propsRaw)
        HoverRow(height: 40) {
            HStack(spacing: 10.z) {
                ZStack {
                    if expandable {
                        Button(action: toggle) {
                            Image(systemName: "chevron.right").font(T.ui(9, .bold)).foregroundStyle(T.text3).frame(width: 12.z, height: 20.z)
                                .rotationEffect(.degrees(expanded ? 90 : 0))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .frame(width: 12.z)
                if props.contains("priority") { PriorityIcon(priority: issue.priority).help(issue.priorityLabel) }
                if props.contains("id") { Text(issue.key).font(T.mono(11.5)).foregroundStyle(T.text3).frame(width: 74.z, alignment: .leading) }
                if props.contains("status") { StatusIcon(kind: issue.status, color: hexColor(issue.stateColor, fallback: issue.status.color)).help(issue.state) }
                if !issue.parentKey.isEmpty && model.issue(issue.parentKey) == nil {
                    Text(issue.parentTitle).font(T.ui(12.5)).foregroundStyle(T.text3).lineLimit(1).frame(maxWidth: 180.z, alignment: .leading)
                    Image(systemName: "chevron.right").font(T.ui(8, .bold)).foregroundStyle(T.text3)
                }
                Text(issue.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                if !issue.children.isEmpty {
                    HStack(spacing: 4.z) {
                        Ring(done: issue.childrenDone, total: issue.children.count, size: 12)
                        Text(verbatim: "\(issue.childrenDone)/\(issue.children.count)").font(T.ui(11.5)).foregroundStyle(T.text3).monospacedDigit()
                    }
                    .padding(.horizontal, 6.z).frame(height: 20.z)
                    .overlay(RoundedRectangle(cornerRadius: 5.z).stroke(T.line, lineWidth: 1))
                    .help("\(issue.childrenDone) of \(issue.children.count) sub-issues done")
                }
                Spacer(minLength: 8.z)
                if props.contains("labels") { ForEach(issue.labels.prefix(2), id: \.0) { l in Chip(text: l.0, dot: hexColor(l.1)) } }
                ForEach(props.contains("prs") ? Array(model.pulls(forIssue: issue.key).prefix(2)) : []) { pr in
                    PRChip(pr: pr)
                    if pr.open { ChecksIcon(pr: pr).font(T.ui(11.5)) }
                }
                if props.contains("project") && !issue.project.isEmpty { Chip(text: issue.project, icon: "cube") }
                if props.contains("cycle"), let c = issue.cycle { Chip(text: "Cycle \(c)", icon: "arrow.triangle.2.circlepath") }
                if props.contains("session") { IssueSessionButton(issue: issue) }
                if props.contains("assignee") { Avatar(name: issue.assignee.isEmpty ? "?" : issue.assignee, url: issue.assigneeAvatar, size: 18) }
                if props.contains("updated") { Text(Fmt.ago(issue.updatedAt)).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 30.z, alignment: .trailing) }
            }
        }
        .onTapGesture(count: 2) { openURL(issue.url) }
        .contextMenu { IssueMenu(issue: issue) }
    }
}

struct SubIssueRow: View {
    @Environment(AppModel.self) var model
    let child: ChildIssue
    let mine: Issue?

    var body: some View {
        HoverRow(height: 34) {
            HStack(spacing: 10.z) {
                Color.clear.frame(width: 12.z)
                // The tree line from the parent.
                ZStack(alignment: .leading) {
                    Rectangle().fill(T.line).frame(width: 1).frame(maxHeight: .infinity).offset(x: 6.z)
                    Rectangle().fill(T.line).frame(width: 8.z, height: 1).offset(x: 6.z)
                }
                .frame(width: 14.z, height: 34.z)
                PriorityIcon(priority: child.priority)
                Text(child.key).font(T.mono(11.5)).foregroundStyle(T.text3).frame(width: 74.z, alignment: .leading)
                StatusIcon(kind: child.status, color: hexColor(child.stateColor, fallback: child.status.color), size: 13).help(child.state)
                Text(child.title).font(T.ui(12.5)).foregroundStyle(child.status == .done || child.status == .canceled ? T.text3 : T.text2).lineLimit(1)
                    .strikethrough(child.status == .canceled, color: T.text3)
                Spacer(minLength: 8.z)
                ForEach(model.pulls(forIssue: child.key).prefix(1)) { pr in
                    PRChip(pr: pr)
                    if pr.open { ChecksIcon(pr: pr).font(T.ui(11.5)) }
                }
                if let mine { IssueSessionButton(issue: mine) }
                Text(child.state).font(T.ui(11.5)).foregroundStyle(T.text3).frame(width: 82.z, alignment: .trailing)
                Avatar(name: child.assignee.isEmpty ? "?" : child.assignee, url: child.assigneeAvatar, size: 18)
                    .opacity(child.assignee.isEmpty ? 0.35 : 1)
                    .help(child.assignee.isEmpty ? "Unassigned" : child.assignee)
                Color.clear.frame(width: 30.z)
            }
        }
        .background(T.raised.opacity(0.18))
        .onTapGesture(count: 2) { openURL(child.url) }
        .contextMenu {
            if let mine {
                IssueMenu(issue: mine)
            } else {
                Section {
                    Button { openURL(child.url) } label: { Label("Open in Linear", systemImage: "arrow.up.forward.app") }
                    if let pr = model.pulls(forIssue: child.key).first {
                        Button { openURL(pr.url) } label: { Label("Open #\(pr.number) in GitHub", systemImage: pr.stateSymbol) }
                    }
                }
                Section {
                    Button { copyToPasteboard(child.url) } label: { Label("Copy Link", systemImage: "link") }
                    Button { copyToPasteboard(child.key) } label: { Label("Copy ID", systemImage: "number.square") }
                }
            }
        }
    }
}

struct IssueSessionButton: View {
    @Environment(AppModel.self) var model
    let issue: Issue
    @StateObject private var busy = Box(false)

    var body: some View {
        if let s = model.session(forIssue: issue.key) {
            Button { model.open(s.id) } label: {
                HStack(spacing: 4.z) { SessionIcon(session: s, size: 11); Text("Session").font(T.ui(11, .medium)) }
                    .foregroundStyle(T.text2).padding(.horizontal, 6.z).frame(height: 20.z)
                    .overlay(RoundedRectangle(cornerRadius: 5.z).stroke(T.line, lineWidth: 1))
            }
            .buttonStyle(.plain).help("Open the session working on \(issue.key)")
        } else if issue.active {
            Button {
                busy.v = true
                Task { await model.startIssue(issue); busy.v = false }
            } label: {
                HStack(spacing: 4.z) {
                    if busy.v { ProgressView().controlSize(.mini.z) } else { Image(systemName: "play").font(T.ui(9.5, .semibold)) }
                    Text("Start").font(T.ui(11, .medium))
                }
                .foregroundStyle(T.accent).padding(.horizontal, 6.z).frame(height: 20.z)
                .background(RoundedRectangle(cornerRadius: 5.z).fill(T.accentSoft))
            }
            .buttonStyle(.plain).disabled(busy.v).help("Start a session on \(issue.key) in its own worktree")
        }
    }
}

struct IssueMenu: View {
    @Environment(AppModel.self) var model
    let issue: Issue
    var body: some View {
        Section {
            Button { openURL(issue.url) } label: { Label("Open in Linear", systemImage: "arrow.up.forward.app") }
            if let s = model.session(forIssue: issue.key) {
                Button { model.open(s.id) } label: { Label("Open Session", systemImage: "bubble.left.and.text.bubble.right") }
            } else if issue.active {
                StartWithMenu(issue: issue)
            }
        }
        let prs = model.pulls(forIssue: issue.key)
        if !prs.isEmpty {
            Section {
                ForEach(prs.prefix(3)) { pr in
                    Button { openURL(pr.url) } label: { Label("Open #\(pr.number) in GitHub", systemImage: pr.stateSymbol) }
                }
            }
        }
        Section {
            Button { copyToPasteboard(issue.url) } label: { Label("Copy Link", systemImage: "link") }
            if !issue.branch.isEmpty { Button { copyToPasteboard(issue.branch) } label: { Label("Copy Branch Name", systemImage: "arrow.triangle.branch") } }
            Button { copyToPasteboard(issue.key) } label: { Label("Copy ID", systemImage: "number.square") }
            Button { copyToPasteboard("\(issue.key) \(issue.title)") } label: { Label("Copy ID and Title", systemImage: "doc.on.doc") }
        }
    }
}
