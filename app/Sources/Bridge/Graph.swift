import SwiftUI

// MARK: - Source Control (a project's Git page)

/// VS Code's Source Control for a project's checkout, through its
/// orchestrator's run (which works there; `GitPage`). Branch with
/// ahead/behind, fetch / pull / push / sync, a commit box, the changed files
/// as a tree and the commit graph; the right side shows the picked file's
/// diff or the picked commit (`CommitDetail`). Pull only fast-forwards and
/// push never forces.
struct SourceControlView: View {
    @Environment(AppModel.self) var model
    let runId: String
    @StateObject private var status = Box(JSON.null)
    @StateObject private var graph = Box(JSON.null)
    @StateObject private var pick = Box("")          // "file:<path>" or "commit:<sha>"
    @StateObject private var diff = Box("")
    @StateObject private var message = Box("")
    @StateObject private var busy = Box("")
    @StateObject private var collapsed = Box(Set<String>())
    @StateObject private var error = Box("")
    @StateObject private var failed = Box("")
    /// The picked commit's `GET show` answer (null while it loads) or why it failed.
    @StateObject private var shown = Box(JSON.null)
    @StateObject private var shownError = Box("")
    /// The read in flight for the picked commit, cancelled when another is picked.
    @StateObject private var showing = Box<Task<Void, Never>?>(nil)

    var base: String { "/api/runs/\(API.q(runId))" }

    var body: some View {
        Group {
            if status.v.isNull && !failed.v.isEmpty {
                LoadError(title: "Couldn't read the checkout", message: failed.v) { load() }
                    .frame(maxWidth: 460.z).padding(24.z).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if !status.v.isNull && !status.v["repo"].bool {
                EmptyState(icon: "folder.badge.questionmark", title: "Not a git checkout", detail: status.v["dir"].string)
            } else {
                GeometryReader { g in
                    if g.size.width >= 680.z {
                        HSplitView {
                            sidebar.frame(minWidth: 280.z, idealWidth: 360.z, maxWidth: 460.z)
                            detail.frame(minWidth: 300.z, maxWidth: .infinity, maxHeight: .infinity)
                        }
                    } else {
                        VSplitView {
                            sidebar.frame(minHeight: 260.z, idealHeight: g.size.height * 0.6, maxHeight: .infinity)
                            detail.frame(maxWidth: .infinity, minHeight: 140.z, maxHeight: .infinity)
                        }
                    }
                }
            }
        }
        .onAppear { load() }
        .onReload { fresh in
            load()
            if pick.v.hasPrefix("commit:") { openCommit(String(pick.v.dropFirst(7)), again: true, refresh: fresh) }
        }
    }

    var sidebar: some View {
        VStack(spacing: 0) {
            SCMHeader(status: status.v, busy: busy.v, run: run)
            Hairline()
            commitBox
            if !error.v.isEmpty { errorLine }
            // Changes takes what its rows need (up to a third); the graph gets the rest.
            GeometryReader { g in
                let rows = ChangeNode.rows(ChangeNode.tree(status.v["files"].array), collapsed: collapsed.v).count
                VStack(spacing: 0) {
                    changesSection.frame(height: min(max((CGFloat(rows) * 24 + 42).z, 74.z), max(74.z, g.size.height / 3)))
                    graphSection.frame(maxHeight: .infinity)
                }
            }
        }
        .background(T.panel)
    }

    var commitBox: some View {
        let s = status.v
        let dirty = !s["files"].array.isEmpty
        let behind = s["behind"].int, ahead = s["unpushed"].int
        let msg = message.v.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(spacing: 8.z) {
            LField(placeholder: "Message (↩ to commit on \"\(s["branch"].nonEmpty ?? "HEAD")\")", text: $message.v) { commit() }
            if dirty {
                HStack(spacing: 6.z) {
                    Button { commit() } label: { Label(busy.v == "commit" ? "Committing…" : "Commit", systemImage: "checkmark").frame(maxWidth: .infinity) }
                        .buttonStyle(LButton(.primary)).disabled(!busy.v.isEmpty || msg.isEmpty)
                    if behind > 0 || ahead > 0 {
                        Button { run("sync") } label: { Label(syncLabel(behind: behind, ahead: ahead, publish: false).replacingOccurrences(of: "Sync Changes", with: "Sync"), systemImage: "arrow.triangle.2.circlepath") }
                            .buttonStyle(LButton()).disabled(!busy.v.isEmpty)
                            .help("Fast-forward to \(s["upstream"].string), then push")
                    }
                }
            } else if behind > 0 || ahead > 0 || s["upstream"].string.isEmpty && !s["branch"].string.isEmpty {
                Button { run("sync") } label: {
                    Label(busy.v == "sync" ? "Syncing…" : syncLabel(behind: behind, ahead: ahead, publish: s["upstream"].string.isEmpty), systemImage: "arrow.triangle.2.circlepath").frame(maxWidth: .infinity)
                }
                .buttonStyle(LButton(.primary)).disabled(!busy.v.isEmpty)
                .help(s["upstream"].string.isEmpty ? "Push this branch and track it on origin" : "Fast-forward to \(s["upstream"].string), then push")
            } else {
                Text(s.isNull ? " " : "Up to date with \(s["upstream"].nonEmpty ?? "its upstream")").font(T.ui(11.5)).foregroundStyle(T.text3)
                    .frame(maxWidth: .infinity).frame(height: B.regular)
            }
        }
        .padding(12.z)
    }

    func syncLabel(behind: Int, ahead: Int, publish: Bool) -> String {
        if publish { return "Publish Branch" }
        return "Sync Changes" + (behind > 0 ? " \(behind)↓" : "") + (ahead > 0 ? " \(ahead)↑" : "")
    }

    var errorLine: some View {
        HStack(alignment: .top, spacing: 6.z) {
            Image(systemName: "exclamationmark.triangle.fill").font(T.ui(10.5)).foregroundStyle(T.red)
            Text(error.v).font(T.ui(11.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Spacer(minLength: 0)
            IconButton(icon: "xmark", help: "Dismiss", size: B.mini) { error.v = "" }
        }
        .padding(.horizontal, 12.z).padding(.bottom, 10.z)
    }

    var changesSection: some View {
        let files = status.v["files"].array
        return VStack(spacing: 0) {
            SectionBar(title: "Changes", count: files.count) { EmptyView() }
            ScrollView {
                if files.isEmpty && !status.v.isNull {
                    Text("No uncommitted changes in the checkout").font(T.ui(12)).foregroundStyle(T.text3).padding(.horizontal, 14.z).padding(.vertical, 8.z).frame(maxWidth: .infinity, alignment: .leading)
                }
                ChangeList(files: files, selected: pick.v.hasPrefix("file:") ? String(pick.v.dropFirst(5)) : "", collapsed: collapsed, root: status.v["dir"].string) { openFile($0) }
            }
        }
    }

    var graphSection: some View {
        VStack(spacing: 0) {
            SectionBar(title: "Graph", count: nil) {
                IconButton(icon: "arrow.down.circle", help: "Fetch", spinning: busy.v == "fetch", size: B.small) { run("fetch") }.disabled(!busy.v.isEmpty)
            }
            CommitGraph(commits: graph.v["commits"].array, selected: pick.v.hasPrefix("commit:") ? String(pick.v.dropFirst(7)) : "") { openCommit($0) }
        }
    }

    @ViewBuilder var detail: some View {
        if pick.v.hasPrefix("commit:") {
            let sha = String(pick.v.dropFirst(7))
            CommitDetail(base: base, sha: sha, row: graph.v["commits"].array.first { $0["sha"].string == sha } ?? .null, data: shown.v, error: shownError.v) { openCommit(sha, again: true) }
                .id(sha)
                .background(T.bg)
        } else if pick.v.hasPrefix("file:") {
            fileDetail(String(pick.v.dropFirst(5)))
        } else {
            EmptyState(icon: "arrow.triangle.branch", title: "Pick a commit or a file", detail: "A commit opens on its pull request's description; a changed file shows its diff.")
                .background(T.bg)
        }
    }

    /// An uncommitted file's diff, its name first and its folder after, so two of the same name read apart.
    func fileDetail(_ p: String) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 6.z) {
                FileGlyph(name: p, size: 14)
                Text((p as NSString).lastPathComponent).font(T.ui(12, .medium)).foregroundStyle(T.text).lineLimit(1).layoutPriority(1)
                Text((p as NSString).deletingLastPathComponent).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.head)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14.z).frame(height: 34.z)
            .help(p)
            Hairline()
            ScrollView(.vertical) { DiffText(diff: diff.v).padding(12.z) }
                .defaultScrollAnchor(.topLeading)
        }
        .background(T.bg)
    }

    // MARK: Loading and actions

    func load() {
        if busy.v.isEmpty { busy.v = "load" }
        Task {
            async let s = API.get("\(base)/changes")
            async let g = try? API.get("\(base)/graph?limit=120")
            do {
                status.v = try await s
                failed.v = ""
            } catch {
                failed.v = error.localizedDescription
            }
            if let g = await g { graph.v = g }
            if busy.v == "load" { busy.v = "" }
            if pick.v.isEmpty, let f = status.v["files"].array.first?["path"].string { openFile(f) }
        }
    }

    func openFile(_ path: String) {
        showing.v?.cancel()
        pick.v = "file:" + path
        diff.v = ""
        Task {
            let out = try? await API.get("\(base)/diff?file=\(API.q(path))")
            if pick.v == "file:" + path { diff.v = out?["diff"].string ?? "" }
        }
    }

    /// The picked commit, read a beat after the click so racing down the graph
    /// reads only where it stops; picking another cancels the read, and an
    /// answer for an earlier pick is dropped. While GitHub is slow it asks once
    /// more (the server keeps the late answer). `again` reads the same pick anew.
    func openCommit(_ sha: String, again: Bool = false, refresh: Bool = false) {
        let key = "commit:" + sha
        if pick.v == key && !again { return }
        pick.v = key
        shown.v = .null
        shownError.v = ""
        showing.v?.cancel()
        showing.v = Task {
            try? await Task.sleep(for: .milliseconds(again ? 0 : 120))
            for attempt in 0..<2 {
                if Task.isCancelled || pick.v != key { return }
                do {
                    let out = try await API.get("\(base)/show?sha=\(API.q(sha))\(refresh && attempt == 0 ? "&refresh=1" : "")")
                    if Task.isCancelled || pick.v != key { return }
                    shown.v = out
                    if !out["github"]["late"].bool || attempt == 1 { return }
                    try await Task.sleep(for: .seconds(2))
                } catch {
                    if !Task.isCancelled && pick.v == key && shown.v.isNull { shownError.v = error.localizedDescription }
                    return
                }
            }
        }
    }

    func commit() {
        let msg = message.v.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !msg.isEmpty, busy.v.isEmpty, !status.v["files"].array.isEmpty else { return }
        perform("commit", ["message": msg]) { message.v = ""; model.say("Committed") }
    }

    /// fetch, pull, push or sync; git's own message shows under the commit box on failure.
    func run(_ verb: String) {
        guard busy.v.isEmpty else { return }
        let done = ["fetch": "Fetched", "pull": "Pulled", "push": "Pushed", "sync": "Synced"][verb] ?? "Done"
        perform(verb, [:]) { model.say(done) }
    }

    func perform(_ verb: String, _ body: [String: Any], then: @escaping () -> Void) {
        busy.v = verb
        error.v = ""
        Task {
            do {
                status.v = try await API.request("POST", "\(base)/\(verb)", body, timeout: 150)
                then()
            } catch {
                self.error.v = error.localizedDescription
            }
            busy.v = ""
            load()
        }
    }
}

/// Branch, ahead/behind and the pull / push buttons, at the top of Source Control.
struct SCMHeader: View {
    let status: JSON
    let busy: String
    let run: (String) -> Void

    var body: some View {
        HStack(spacing: 8.z) {
            Image(systemName: "arrow.triangle.branch").font(T.ui(11.5)).foregroundStyle(T.text3)
            Text(status["branch"].nonEmpty ?? "—").font(T.mono(12, .medium)).foregroundStyle(T.text).lineLimit(1).truncationMode(.middle)
            if status["behind"].int > 0 || status["unpushed"].int > 0 {
                Text(verbatim: "\(status["behind"].int)↓ \(status["unpushed"].int)↑").font(T.mono(11)).foregroundStyle(T.text2)
                    .help("\(status["behind"].int) to pull from \(status["upstream"].string), \(status["unpushed"].int) to push")
            }
            Spacer(minLength: 4.z)
            IconButton(icon: "arrow.down.to.line", help: "Pull (fast-forward only)", spinning: busy == "pull", size: B.small) { run("pull") }
                .disabled(!busy.isEmpty || status["upstream"].string.isEmpty)
            IconButton(icon: "arrow.up.to.line", help: "Push", spinning: busy == "push", size: B.small) { run("push") }
                .disabled(!busy.isEmpty || status["unpushed"].int == 0 && !status["upstream"].string.isEmpty)
        }
        .padding(.horizontal, 12.z).frame(height: 40.z)
    }
}

/// A pane's title bar inside Source Control: "CHANGES 3" and its buttons.
struct SectionBar<Trailing: View>: View {
    let title: String
    let count: Int?
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 6.z) {
            Text(title.uppercased()).font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text2)
            if let count, count > 0 {
                Text(verbatim: "\(count)").font(T.ui(10, .semibold)).foregroundStyle(T.text2)
                    .padding(.horizontal, 5.z).frame(minWidth: 16.z, minHeight: 16.z).background(Capsule().fill(T.selected))
            }
            Spacer()
            trailing()
        }
        .padding(.leading, 14.z).padding(.trailing, 8.z).frame(height: 30.z)
        .overlay(alignment: .top) { Hairline() }
    }
}

// MARK: - A picked commit

/// A commit picked in the graph, description first: its title, who and
/// when, the pull request GitHub ties it to with that PR's description (else
/// the commit message), and View changes on GitHub, the PR's Files page.
/// Then its files, each one's patch read only when its row opens. The graph
/// row (`row`) fills the title and author while `GET show` (`data`) loads.
struct CommitDetail: View {
    let base: String
    let sha: String
    let row: JSON
    let data: JSON
    let error: String
    let retry: () -> Void
    @StateObject private var opened = Box(Set<String>())
    @StateObject private var patches = Box([String: JSON]())
    @StateObject private var messageOpen = Box(false)

    var github: JSON { data["github"] }
    var pr: JSON { github["pr"] }
    var subject: String { data["subject"].nonEmpty ?? row["subject"].string }
    /// The subject without the " (#12)" a squash merge adds: the PR's number is right under it.
    var title: String {
        let n = pr["number"].int
        let tail = " (#\(n))"
        return n > 0 && subject.hasSuffix(tail) ? String(subject.dropLast(tail.count)) : subject
    }

    var body: some View {
        VStack(spacing: 0) {
            bar
            Hairline()
            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    header.padding(.bottom, 16.z)
                    if !error.isEmpty {
                        LoadError(title: "Couldn't read this commit", message: error, compact: true, retry: retry)
                    } else if data.isNull {
                        placeholder
                    } else {
                        about.padding(.bottom, 20.z)
                        filesHeader
                        ForEach(Array(data["files"].array.enumerated()), id: \.offset) { _, f in fileRow(f) }
                        more
                    }
                }
                .padding(.horizontal, 18.z).padding(.top, 16.z).padding(.bottom, 24.z)
            }
            .defaultScrollAnchor(.topLeading)
        }
    }

    // MARK: Header

    var bar: some View {
        HStack(spacing: 6.z) {
            Image(systemName: "smallcircle.filled.circle").font(T.ui(11)).foregroundStyle(T.text3)
            Text(verbatim: data["short"].nonEmpty ?? row["short"].nonEmpty ?? String(sha.prefix(7))).font(T.mono(11.5)).foregroundStyle(T.text2)
            IconButton(icon: "doc.on.doc", help: "Copy commit ID", size: B.mini) { copyToPasteboard(sha) }
            Spacer(minLength: 6.z)
            githubButton
        }
        .padding(.leading, 14.z).padding(.trailing, 10.z).frame(height: 34.z)
    }

    /// The PR's Files page, else the commit's page when GitHub has it; nothing for a commit only this checkout has.
    @ViewBuilder var githubButton: some View {
        if let files = pr["files"].nonEmpty {
            ViewThatFits(in: .horizontal) {
                Button { openURL(files) } label: { Label("View changes on GitHub", systemImage: "arrow.up.right") }
                    .buttonStyle(LButton(small: true)).help(files)
                IconButton(icon: "arrow.up.right", help: "View changes on GitHub", size: B.small) { openURL(files) }
            }
        } else if let url = github["url"].nonEmpty {
            ViewThatFits(in: .horizontal) {
                Button { openURL(url) } label: { Label("Open in GitHub", systemImage: "arrow.up.right") }
                    .buttonStyle(LButton(small: true)).help(url)
                IconButton(icon: "arrow.up.right", help: "Open in GitHub", size: B.small) { openURL(url) }
            }
        }
    }

    var header: some View {
        VStack(alignment: .leading, spacing: 8.z) {
            Text(title).font(T.ui(17, .semibold)).foregroundStyle(T.text)
                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            byline
            if !row["refs"].array.isEmpty {
                FlowRows(spacing: 6) {
                    ForEach(Array(row["refs"].array.prefix(3).enumerated()), id: \.offset) { _, r in RefMarker(ref: r, color: T.text2) }
                }
            }
        }
    }

    var byline: some View {
        let author = data["author"].nonEmpty ?? row["author"].string
        // When it landed, as the graph row says; the author's own date goes in the tooltip when it differs.
        let at = data["committedAt"].double > 0 ? data["committedAt"].double : row["at"].double
        let authored = data["at"].double
        let full = { (t: Double) in Date(timeIntervalSince1970: t).formatted(date: .complete, time: .shortened) }
        let stamp: String = authored > 0 && abs(authored - at) > 60 ? "\(full(at))\nAuthored \(full(authored))" : full(at)
        let with = data["coAuthors"].array.map(\.string)
        return HStack(spacing: 6.z) {
            Avatar(name: author, size: 16)
            Text(author).font(T.ui(12, .medium)).foregroundStyle(T.text2).lineLimit(1)
            if !with.isEmpty { Text("with \(with.joined(separator: ", "))").font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1) }
            if at > 0 {
                Text("\(Fmt.day(at)), \(Fmt.time(at))").font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1)
                    .help(stamp)
            }
        }
        .frame(height: 18.z)
    }

    var placeholder: some View {
        VStack(alignment: .leading, spacing: 9.z) {
            RoundedRectangle(cornerRadius: 4.z).fill(T.raised).frame(height: 44.z)
            RoundedRectangle(cornerRadius: 4.z).fill(T.raised).frame(height: 12.z)
            RoundedRectangle(cornerRadius: 4.z).fill(T.raised).frame(width: 220.z, height: 12.z)
        }
    }

    // MARK: Pull request and description

    var about: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            if pr.isNull { githubNote } else { prCard }
            summary
        }
    }

    var prCard: some View {
        let (label, icon, tint) = prState
        let other = pr["title"].string != title
        return VStack(alignment: .leading, spacing: 6.z) {
            HStack(spacing: 8.z) {
                Chip(text: label, icon: icon, tint: tint)
                Text(verbatim: "#\(pr["number"].int)").font(T.mono(12, .medium)).foregroundStyle(T.text2)
                Text(other ? pr["title"].string : "Pull request by \(pr["author"].string)").font(T.ui(12.5, other ? .medium : .regular))
                    .foregroundStyle(other ? T.text : T.text3).lineLimit(2)
                Spacer(minLength: 4.z)
                IconButton(icon: "arrow.up.right", help: "Open in GitHub", size: B.mini) { openURL(pr["url"].string) }
            }
            if !pr["branch"].string.isEmpty {
                HStack(spacing: 5.z) {
                    Image(systemName: "arrow.triangle.branch").font(T.ui(10)).foregroundStyle(T.text3)
                    Text(verbatim: "\(pr["branch"].string) → \(pr["base"].string)").font(T.mono(11)).foregroundStyle(T.text3)
                        .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                }
            }
        }
        .padding(10.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.raised.opacity(0.6)))
        .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .contextMenu {
            Button { openURL(pr["url"].string) } label: { Label("Open in GitHub", systemImage: "arrow.up.right") }
            Button { copyToPasteboard(pr["url"].string) } label: { Label("Copy Link", systemImage: "link") }
        }
    }

    var prState: (String, String, Color) {
        switch pr["state"].string {
        case "merged": return ("Merged", "arrow.triangle.merge", T.purple)
        case "closed": return ("Closed", "xmark.circle", T.red)
        default: return pr["draft"].bool ? ("Draft", "arrow.triangle.pull", T.text3) : ("Open", "arrow.triangle.pull", T.green)
        }
    }

    /// What GitHub said when it named no PR: why there's no link, in one line.
    @ViewBuilder var githubNote: some View {
        let remote = data["remote"].string
        switch github.isNull ? "" : github["state"].string {
        case "none": note("arrow.triangle.pull", "No pull request on GitHub for this commit")
        case "local": note("laptopcomputer", "Only in this checkout: GitHub doesn't have this commit yet")
        case "error":
            HStack(alignment: .firstTextBaseline, spacing: 6.z) {
                Image(systemName: github["late"].bool ? "clock" : "exclamationmark.triangle.fill").font(T.ui(10.5)).foregroundStyle(github["late"].bool ? T.text3 : T.orange)
                Text(github["error"].string).font(T.ui(12)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                LinkButton("Retry", action: retry)
            }
        default:
            if !data["hasRemote"].bool { note("network.slash", "No remote: this checkout's history is its own") }
            else { note("network.slash", remote.isEmpty ? "The remote isn't on GitHub: no pull request to show" : "The remote is on \(remote), not GitHub: no pull request to show") }
        }
    }

    func note(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 6.z) {
            Image(systemName: icon).font(T.ui(10.5)).foregroundStyle(T.text3)
            Text(text).font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The PR's description; with none, the commit message. A message that
    /// says more than the description folds under it.
    @ViewBuilder var summary: some View {
        let message = data["body"].string
        let prose = pr["body"].string
        if !pr.isNull && !prose.isEmpty {
            MarkdownText(text: prose, size: 13)
            if !message.isEmpty && message != prose { messageFold(message) }
        } else if !message.isEmpty {
            if !pr.isNull { Text("No description: the commit message").font(T.ui(11.5, .semibold)).foregroundStyle(T.text3) }
            MarkdownText(text: message, size: 13)
        } else {
            Text(pr.isNull ? "No message beyond its title" : "No description").font(T.ui(12)).foregroundStyle(T.text3)
        }
    }

    func messageFold(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 8.z) {
            Button { withAnimation(M.snappy) { messageOpen.v.toggle() } } label: {
                HStack(spacing: 5.z) {
                    Image(systemName: "chevron.right").font(T.ui(8.5, .bold)).rotationEffect(.degrees(messageOpen.v ? 90 : 0))
                    Text("Commit message").font(T.ui(11.5, .semibold))
                }
                .foregroundStyle(T.text3).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if messageOpen.v { MarkdownText(text: message, size: 12.5, color: NT.text2).transition(.opacity) }
        }
    }

    // MARK: Files

    var filesHeader: some View {
        let total = data["filesTotal"].int
        return HStack(spacing: 8.z) {
            Text(verbatim: total == 1 ? "1 file changed" : "\(total) files changed").font(T.ui(11.5, .semibold)).foregroundStyle(T.text3)
            if data["counted"].bool {
                Text(verbatim: "+\(data["additions"].int)").font(T.mono(11)).foregroundStyle(T.green)
                Text(verbatim: "−\(data["deletions"].int)").font(T.mono(11)).foregroundStyle(T.red)
            }
            Spacer(minLength: 0)
        }
        .padding(.bottom, 6.z)
        .overlay(alignment: .bottom) { Hairline() }
        .padding(.bottom, 4.z)
    }

    func fileRow(_ f: JSON) -> some View {
        let p = f["path"].string
        return VStack(alignment: .leading, spacing: 0) {
            Button { toggle(f) } label: { CommitFileRow(file: f, open: opened.v.contains(p)) }
                .buttonStyle(.plain)
                .help(f["from"].string.isEmpty ? p : "\(f["from"].string) → \(p)")
                .contextMenu { Button { copyToPasteboard(p) } label: { Label("Copy Path", systemImage: "doc.on.doc") } }
            if opened.v.contains(p) { patch(f).transition(.opacity) }
        }
    }

    @ViewBuilder func patch(_ f: JSON) -> some View {
        let out = patches.v[f["path"].string]
        Group {
            if let out, let e = out["error"].nonEmpty {
                LoadError(title: "Couldn't read this file's changes", message: e, compact: true) { load(f) }
            } else if let out, out["diff"].string.isEmpty {
                Text("No text changes to show: a binary file or a mode change").font(T.ui(11.5)).foregroundStyle(T.text3).padding(10.z)
            } else if let out {
                VStack(alignment: .leading, spacing: 8.z) {
                    DiffText(diff: out["diff"].string)
                    if out["long"].bool || out["cut"].bool { cutNote(long: out["long"].bool) }
                }
                .padding(10.z)
            } else {
                ProgressView().controlSize(.small.z).padding(10.z)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 6.z, style: .continuous).fill(T.panel))
        .padding(.leading, 22.z).padding(.vertical, 4.z)
    }

    /// Says the patch on screen isn't all of it: DiffText draws its first 4,000 lines, the server sends its first 200 KB.
    func cutNote(long: Bool) -> some View {
        HStack(spacing: 6.z) {
            Text(long ? "Showing the first 4,000 lines." : "Cut at 200 KB.").font(T.ui(11.5)).foregroundStyle(T.text3)
            if let files = pr["files"].nonEmpty { LinkButton("View changes on GitHub") { openURL(files) } }
        }
    }

    /// Past the server's first 1,000 files: says how many more there are, and where to see them.
    @ViewBuilder var more: some View {
        let total = data["filesTotal"].int, shown = data["files"].array.count
        if total > shown {
            HStack(spacing: 6.z) {
                Text(verbatim: "Showing the first \(shown) of \(total) files.").font(T.ui(11.5)).foregroundStyle(T.text3)
                if let files = pr["files"].nonEmpty { LinkButton("View changes on GitHub") { openURL(files) } }
            }
            .padding(.top, 8.z)
        } else if total == 0 {
            Text("No file changes").font(T.ui(12)).foregroundStyle(T.text3).padding(.top, 6.z)
        }
    }

    func toggle(_ f: JSON) {
        let p = f["path"].string
        withAnimation(M.snappy) { opened.v.formSymmetricDifference([p]) }
        if opened.v.contains(p) && patches.v[p] == nil { load(f) }
    }

    /// One file's patch in this commit, cut by the server at 200 KB.
    func load(_ f: JSON) {
        let p = f["path"].string, from = f["from"].string
        patches.v[p] = nil
        Task {
            do {
                let out = try await API.get("\(base)/show?sha=\(API.q(sha))&file=\(API.q(p))\(from.isEmpty ? "" : "&from=\(API.q(from))")")
                var o = out.object
                o["long"] = .bool(out["diff"].string.utf8.lazy.filter { $0 == 10 }.count >= 4000)
                patches.v[p] = .obj(o)
            } catch {
                patches.v[p] = .obj(["error": .str(error.localizedDescription)])
            }
        }
    }
}

/// A file in a picked commit: its name, then its folder (two `index.ts`
/// read apart), its line counts and what happened to it.
struct CommitFileRow: View {
    let file: JSON
    let open: Bool
    @StateObject private var hover = Box(false)

    var body: some View {
        let path = file["path"].string, kind = file["kind"].string
        HStack(spacing: 6.z) {
            Image(systemName: "chevron.right").font(T.ui(8.5, .bold)).foregroundStyle(T.text3)
                .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 10.z)
            FileGlyph(name: path, size: 15)
            Text((path as NSString).lastPathComponent).font(T.ui(12.5, .medium)).foregroundStyle(kind == "deleted" ? T.text3 : T.text)
                .strikethrough(kind == "deleted", color: T.text3).lineLimit(1).layoutPriority(1)
            Text((path as NSString).deletingLastPathComponent).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.head)
            Spacer(minLength: 4.z)
            stats(kind)
        }
        .padding(.horizontal, 6.z).frame(height: 26.z)
        .background(RoundedRectangle(cornerRadius: 5.z, style: .continuous).fill(open ? T.selected : hover.v ? T.hover : .clear))
        .contentShape(Rectangle())
        .hoverBox(hover)
    }

    func stats(_ kind: String) -> some View {
        HStack(spacing: 5.z) {
            if file["binary"].bool { Text("binary").font(T.ui(10.5)).foregroundStyle(T.text3) }
            if file["additions"].int > 0 { Text(verbatim: "+\(file["additions"].int)").font(T.mono(10.5)).foregroundStyle(T.green) }
            if file["deletions"].int > 0 { Text(verbatim: "−\(file["deletions"].int)").font(T.mono(10.5)).foregroundStyle(T.red) }
            Text(kind == "added" ? "A" : kind == "deleted" ? "D" : kind == "renamed" ? "R" : "M")
                .font(T.mono(10.5, .bold)).foregroundStyle(kind == "added" ? T.green : kind == "deleted" ? T.red : T.yellow).frame(width: 12.z)
        }
    }
}

// MARK: - Commit graph

/// One row's share of the graph: where its dot sits and the lane segments
/// above (into the dot or straight through) and below (to its parents).
struct GraphRow {
    let col: Int
    let color: Int
    let up: [Seg]
    let down: [Seg]
    struct Seg { let from: Int; let to: Int; let color: Int }

    /// The usual lane assignment: each lane waits for a commit id; a commit
    /// takes the first lane waiting for it (others waiting for it merge in),
    /// then hands its lane to its first parent and opens lanes for the rest.
    static func layout(_ commits: [JSON]) -> [GraphRow] {
        var lanes: [(sha: String, color: Int)?] = []
        var next = 0
        var out: [GraphRow] = []
        func slot() -> Int {
            if let i = lanes.firstIndex(where: { $0 == nil }) { return i }
            lanes.append(nil)
            return lanes.count - 1
        }
        for c in commits {
            let sha = c["sha"].string
            let parents = c["parents"].array.map(\.string)
            var col = lanes.firstIndex { $0?.sha == sha } ?? -1
            let fresh = col < 0
            if fresh { col = slot(); lanes[col] = (sha, next); next += 1 }
            let color = lanes[col]!.color
            var up: [Seg] = []
            for (i, l) in lanes.enumerated() {
                guard let l, !(fresh && i == col) else { continue }
                up.append(Seg(from: i, to: l.sha == sha ? col : i, color: l.color))
            }
            for i in lanes.indices where i != col && lanes[i]?.sha == sha { lanes[i] = nil }
            var merges: [Int] = []
            if let first = parents.first {
                lanes[col] = (first, color)
                for p in parents.dropFirst() {
                    if let j = lanes.firstIndex(where: { $0?.sha == p }) { merges.append(j) } else {
                        let j = slot(); lanes[j] = (p, next); next += 1; merges.append(j)
                    }
                }
            } else {
                lanes[col] = nil
            }
            var down: [Seg] = []
            for (i, l) in lanes.enumerated() {
                guard let l else { continue }
                if i == col { down.append(Seg(from: col, to: col, color: color)) } else { down.append(Seg(from: i, to: i, color: l.color)) }
                if merges.contains(i) && i != col { down.append(Seg(from: col, to: i, color: l.color)) }
            }
            while let last = lanes.last, last == nil { lanes.removeLast() }
            out.append(GraphRow(col: col, color: color, up: up, down: down))
        }
        return out
    }

    var width: Int { ([col] + up.flatMap { [$0.from, $0.to] } + down.flatMap { [$0.from, $0.to] }).max()! + 1 }
}

/// VS Code's Graph panel: lanes and dots on the left, the subject, and the
/// branch / remote / tag markers on the right. Click a row to open it.
struct CommitGraph: View {
    let commits: [JSON]
    let selected: String
    let open: (String) -> Void

    static let lane: CGFloat = 11
    static let palette: [Color] = [T.accent, T.purple, T.orange, T.green, T.red, T.yellow, Color(nsColor: NT.link), T.slack]

    var body: some View {
        let rows = GraphRow.layout(commits)
        let lanes = min(8, rows.map(\.width).max() ?? 1)
        ScrollView {
            if commits.isEmpty { Text("No commits").font(T.ui(12)).foregroundStyle(T.text3).padding(14.z).frame(maxWidth: .infinity, alignment: .leading) }
            LazyVStack(spacing: 0) {
                ForEach(Array(zip(commits, rows).enumerated()), id: \.offset) { _, pair in row(pair.0, pair.1, lanes: lanes) }
            }
            .padding(.bottom, 6.z)
        }
    }

    /// One row, a button to VoiceOver and accessibility clients too (its subject and refs).
    func row(_ c: JSON, _ r: GraphRow, lanes: Int) -> some View {
        let sha = c["sha"].string
        let label = ([c["subject"].string] + c["refs"].array.map { $0["name"].string }).joined(separator: ", ")
        return CommitRow(commit: c, row: r, lanes: lanes, selected: sha == selected)
            .onTapGesture { open(sha) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { open(sha) }
            .help("\(c["short"].string) · \(c["author"].string) · \(Fmt.ago(Double(c["at"].int)))\n\(c["subject"].string)")
            .contextMenu {
                Button { copyToPasteboard(sha) } label: { Label("Copy Commit ID", systemImage: "number") }
                Button { copyToPasteboard(c["subject"].string) } label: { Label("Copy Subject", systemImage: "textformat") }
            }
    }
}

struct CommitRow: View {
    let commit: JSON
    let row: GraphRow
    let lanes: Int
    let selected: Bool
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(spacing: 6.z) {
            GraphLanes(row: row, head: commit["head"].bool)
                .frame(width: (8 + CGFloat(lanes) * CommitGraph.lane).z, height: 24.z)
                .clipped()
            Text(commit["subject"].string).font(T.ui(12.5, commit["head"].bool ? .semibold : .regular)).foregroundStyle(T.text).lineLimit(1)
            Spacer(minLength: 4.z)
            ForEach(Array(commit["refs"].array.prefix(3).enumerated()), id: \.offset) { _, r in RefMarker(ref: r, color: CommitGraph.palette[row.color % CommitGraph.palette.count]) }
            if hover.v && commit["refs"].array.isEmpty {
                Text(Fmt.ago(Double(commit["at"].int))).font(T.ui(10.5)).foregroundStyle(T.text3)
            }
        }
        .padding(.leading, 6.z).padding(.trailing, 10.z)
        .frame(height: 24.z)
        .background(selected ? T.selected : hover.v ? T.hover : Color.clear)
        .contentShape(Rectangle())
        .hoverBox(hover)
    }
}

/// The lanes for one row: segments in, segments out, and the commit's dot
/// (hollow for HEAD, like VS Code).
struct GraphLanes: View {
    let row: GraphRow
    let head: Bool

    var body: some View {
        let lane = CommitGraph.lane.z, left = 8.z, r = 4.z
        Canvas { ctx, size in
            let x = { (i: Int) in left + CGFloat(i) * lane }
            let mid = size.height / 2
            func stroke(_ s: GraphRow.Seg, _ y0: CGFloat, _ y1: CGFloat) {
                var p = Path()
                p.move(to: CGPoint(x: x(s.from), y: y0))
                if s.from == s.to { p.addLine(to: CGPoint(x: x(s.to), y: y1)) } else {
                    p.addCurve(to: CGPoint(x: x(s.to), y: y1), control1: CGPoint(x: x(s.from), y: (y0 + y1) / 2), control2: CGPoint(x: x(s.to), y: (y0 + y1) / 2))
                }
                ctx.stroke(p, with: .color(CommitGraph.palette[s.color % CommitGraph.palette.count]), lineWidth: 1.6)
            }
            for s in row.up { stroke(s, 0, mid) }
            for s in row.down { stroke(s, mid, size.height) }
            let c = CommitGraph.palette[row.color % CommitGraph.palette.count]
            let dot = CGRect(x: x(row.col) - r, y: mid - r, width: 2 * r, height: 2 * r)
            if head {
                ctx.fill(Path(ellipseIn: dot), with: .color(T.panel))
                ctx.stroke(Path(ellipseIn: dot.insetBy(dx: 0.5, dy: 0.5)), with: .color(c), lineWidth: 2)
            } else {
                ctx.fill(Path(ellipseIn: dot.insetBy(dx: 0.5, dy: 0.5)), with: .color(c))
            }
        }
    }
}

/// A branch (target), remote (cloud) or tag on a commit row.
struct RefMarker: View {
    let ref: JSON
    let color: Color

    var body: some View {
        let kind = ref["kind"].string
        HStack(spacing: 3.z) {
            Image(systemName: kind == "tag" ? "tag.fill" : kind == "remote" ? "cloud.fill" : "smallcircle.filled.circle")
                .font(T.ui(8.5, .bold))
            Text(ref["name"].string).font(T.ui(10.5, .semibold)).lineLimit(1).truncationMode(.middle)
        }
        .foregroundStyle(color)
        .padding(.horizontal, 6.z).frame(height: 17.z)
        .frame(maxWidth: 150.z)
        .background(Capsule().fill(color.opacity(kind == "branch" ? 0.22 : 0.12)))
        .overlay(Capsule().stroke(color.opacity(kind == "branch" ? 0.7 : 0), lineWidth: 1))
        .help(kind == "remote" ? "Remote branch \(ref["name"].string)" : kind == "tag" ? "Tag \(ref["name"].string)" : "Current branch \(ref["name"].string)")
    }
}
