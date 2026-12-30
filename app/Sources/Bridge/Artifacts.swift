import AppKit
import SwiftUI

// A session's artifacts (`bridge artifact <file>`, server/artifacts.js): every
// `artifact` step in a reply is a card in the transcript; the file opens in a
// tab of its own (`art-<id>`), rendered in the sandbox (Sandbox.swift) and
// kept current as the agent edits it. Only workers make them (the server
// refuses an orchestrator's); one an orchestrator made before that opens in
// the chat in front, its panel having no tabs. The Artifacts page shows them
// all as cards (`ArtifactsView`, from the summaries' `artifacts`), a chat's +
// menu its own, and a new one opens beside its chat when that chat is on
// screen (`artifactArrived`), unless the server found it unshown in the
// chat's folder (`found`).

// MARK: - Data

struct Artifact: Identifiable, Hashable {
    let id: String
    private(set) var path: String
    let format: String
    let title: String
    /// When its latest card was shown.
    let ts: Double

    init(_ j: JSON) {
        id = j["id"].string
        path = j["path"].string
        format = j["format"].string
        title = j["title"].nonEmpty ?? ((j["path"].string as NSString).lastPathComponent)
        ts = j["ts"].double
    }

    var name: String { (path as NSString).lastPathComponent }
    /// Its file's extension, as the Artifacts page's cards show it.
    var ext: String { (path as NSString).pathExtension.uppercased() }

    /// The same artifact read from another file: a version's copy.
    func at(_ file: String) -> Artifact {
        var a = self
        a.path = file
        return a
    }

    var icon: String {
        switch format {
        case "html": return "chevron.left.forwardslash.chevron.right"
        case "svg": return "square.on.circle"
        case "mermaid": return "point.3.connected.trianglepath.dotted"
        case "markdown": return "doc.richtext"
        case "image": return "photo"
        case "pdf": return "doc.text"
        default: return "doc"
        }
    }

    var kindLabel: String {
        switch format {
        case "html": return "Page"
        case "svg": return "SVG"
        case "mermaid": return "Diagram"
        case "markdown": return "Document"
        case "image": return "Image"
        case "pdf": return "PDF"
        default: return "File"
        }
    }
}

extension Session {
    /// Every artifact it showed (store.js `summariseRun`), in the order shown, each with its latest card's title.
    var artifacts: [Artifact] { j["artifacts"].array.map(Artifact.init) }
    /// When its latest card was shown: the Artifacts page goes newest first.
    var artifactsAt: Double { j["artifacts"].array.map { $0["ts"].double }.max() ?? 0 }
}

extension AppModel {
    /// The Artifacts page: every chat that showed one, archived ones aside, the latest shown first.
    var artifactChats: [Session] { sessions.filter { !$0.archived && !$0.j["artifacts"].array.isEmpty }.sorted { $0.artifactsAt > $1.artifactsAt } }

    /// Every artifact the chat showed, oldest first, each with its latest card's title: its summary's,
    /// so a reply above the loaded page counts, under the loaded replies' cards (one just streamed in).
    func artifacts(_ runId: String) -> [Artifact] {
        var out = sessions.first { $0.id == runId }?.artifacts ?? [], at: [String: Int] = [:]
        for (i, a) in out.enumerated() { at[a.id] = i }
        for m in runData(runId)["messages"].array {
            for s in m["steps"].array where s["kind"].string == "artifact" {
                let a = Artifact(s)
                if let i = at[a.id] { out[i] = a } else { at[a.id] = out.count; out.append(a) }
            }
        }
        return out
    }

    /// A chat's artifact; one opened in another chat (an orchestrator's, in the
    /// chat in front) or before its chat has loaded comes from the summaries.
    func artifact(_ runId: String, _ id: String) -> Artifact? {
        artifacts(runId).first { $0.id == id } ?? sessions.lazy.flatMap(\.artifacts).first { $0.id == id }
    }

    /// The chat that showed it: this one, or the one whose summary lists it (an orchestrator's opened here).
    func artifactSource(_ runId: String, _ id: String) -> String {
        artifacts(runId).contains { $0.id == id } ? runId : sessions.first { $0.artifacts.contains { $0.id == id } }?.id ?? runId
    }

    /// Where a card opens: its chat, or for an orchestrator's the chat in front
    /// (nil off the chat page: the default browser shows it instead).
    func artifactHost(_ runId: String) -> String? {
        guard isOrchestratorRun(runId) else { return runId }
        guard isChatRoute, panes.indices.contains(focusedPane), !panes[focusedPane].run.isEmpty else { return nil }
        return panes[focusedPane].run
    }

    func openArtifact(_ runId: String, _ id: String, in pane: String? = nil) {
        guard let host = artifactHost(runId) else { return openArtifactInBrowser(runId, id) }
        withAnimation(M.snappy) {
            if !(artifactTabs[host] ?? []).contains(id) { artifactTabs[host, default: []].append(id) }
            showTab("art-\(id)", of: host, in: pane)
        }
    }

    /// Beside the chat: a pane of its own to the chat's right (or the pane
    /// already showing it); with every pane taken, the last one shows it.
    func openArtifactBeside(_ source: String, _ id: String) {
        guard let runId = artifactHost(source) else { return openArtifactInBrowser(source, id) }
        let key = "art-\(id)"
        guard isChatRoute, let at = panes.first(where: { $0.run == runId }) ?? (panes.indices.contains(focusedPane) ? panes[focusedPane] : nil) else { return openArtifact(runId, id) }
        if let j = panes.firstIndex(where: { $0.run == runId && $0.tab == key }) { return focusPane(j) }
        if panes.count >= Self.maxPanes, let last = panes.last { return dropInPane(run: runId, tab: key, at: last.id, edge: .center) }
        dropInPane(run: runId, tab: key, at: at.id, edge: .trailing)
    }

    /// From the Artifacts page: a tab of its chat, selected, in the pane already
    /// showing one of that chat's artifacts, else the pane in front (which
    /// switches to the chat when it shows another); never a new pane, which
    /// only the split commands make. From the Artifacts page, the chat page
    /// comes back with its panes as they were first, so the same rules hold.
    /// An orchestrator's opens in the chat in front, its project's latest
    /// from off the chat page.
    func showArtifact(_ runId: String, _ id: String) {
        // Another project's artifact takes the page to that project first, so
        // its tab lands in that project's panes (Layouts.swift).
        if !isOrchestratorRun(runId), let p = projectOf(runId) { enterProject(p) }
        if !isOrchestratorRun(runId), !isChatRoute, panes.indices.contains(focusedPane), !panes[focusedPane].run.isEmpty { open(panes[focusedPane].run) }
        if isOrchestratorRun(runId) {
            if !isChatRoute { selectProject(project(ofOrchestrator: runId)) }
        } else if isChatRoute, let j = panes.firstIndex(where: { $0.run == runId && $0.tab.hasPrefix("art-") }) {
            focusPane(j)
        } else if isChatRoute, panes.indices.contains(focusedPane), panes[focusedPane].run != runId {
            // The pane in front takes it, even when another pane shows that chat: the chat stays on screen there.
            let at = panes[focusedPane].id
            dropInPane(run: runId, tab: "art-\(id)", at: at, edge: .center)
            if let j = pane(at) { focusPane(j) }
            return
        } else {
            open(runId)
        }
        openArtifact(runId, id)
    }

    /// A reply just showed a new one (a live delta, Streaming.swift `onDelta`) and
    /// its chat is on screen: beside the chat, in the pane already showing one
    /// of its artifacts or a new one, never over another pane, the focus left
    /// where it was. Off screen or out of panes, its card and the sidebar have it.
    func artifactArrived(_ runId: String, _ id: String) {
        guard isChatRoute, let chat = panes.firstIndex(where: { $0.run == runId && $0.tab == "chat" }) else { return }
        let key = "art-\(id)"
        if !(artifactTabs[runId] ?? []).contains(id) { artifactTabs[runId, default: []].append(id) }
        if let j = panes.firstIndex(where: { $0.run == runId && $0.tab.hasPrefix("art-") }) { panes[j].tab = key; return }
        guard panes.count < Self.maxPanes else { return }
        // Inserted here rather than dropped (`dropInPane` focuses what it
        // places): the focused pane stays the one it was, never moved off and back.
        withAnimation(M.snappy) {
            panes.insert(Pane(run: runId, tab: key), at: chat + 1)
            for i in panes.indices { panes[i].weight = 1 }
            if focusedPane > chat { focusedPane += 1 }
        }
    }

    func openArtifactInBrowser(_ runId: String, _ id: String) {
        guard let a = artifact(runId, id), let url = ArtifactDocument.standalone(a) else { return say("The file is gone", bad: true) }
        guard let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!) else { NSWorkspace.shared.open(url); return }
        NSWorkspace.shared.open([url], withApplicationAt: browser, configuration: NSWorkspace.OpenConfiguration())
    }

    /// Where artifacts can be shared and this chat's shared links (server/share.js), kept per chat; false when they couldn't be read.
    @discardableResult
    func loadShareTargets(_ runId: String, refresh: Bool = false) async -> Bool {
        guard let j = try? await API.get("/api/share/targets?run=\(API.q(runId))\(refresh ? "&refresh=1" : "")") else { return false }
        shareTargets[runId] = j
        return true
    }

    /// Publishes it to Vercel team `team` (server/share.js): the page Open in
    /// Browser shows (`ArtifactDocument.standalone`), an image or PDF as it
    /// is. The link goes on the clipboard; answers it and whether it was the
    /// artifact's link there already (updated in place).
    func shareArtifact(_ runId: String, _ a: Artifact, team: String) async throws -> (url: String, updated: Bool) {
        var body: [String: Any] = ["artifact": a.id, "team": team]
        if ArtifactDocument.textual.contains(a.format) {
            guard let copy = ArtifactDocument.standalone(a) else { throw APIError(message: "The file is gone") }
            body["file"] = copy.path
        }
        let out = try await API.post("/api/runs/\(API.q(runId))/share", body)
        let url = out["url"].string
        copyToPasteboard(url)
        sharedHere(runId, a.id, team: team, url: url)
        await loadShareTargets(runId)
        return (url, out["updated"].bool)
    }

    /// The link just published, in this chat's targets at once (the team now
    /// `ready`), so the panel has it even when the read after it fails.
    private func sharedHere(_ runId: String, _ id: String, team: String, url: String) {
        guard let info = shareTargets[runId], !info.isNull else { return }
        let mine = info["shares"][id]
        let links = mine["links"].with(team, .str(url))
        let shares = info["shares"].with(id, mine.with("team", .str(team)).with("links", links))
        let teams = info["vercel"]["teams"].array.map { $0["slug"].string == team ? $0.with("ready", .bool(true)) : $0 }
        shareTargets[runId] = info.with("shares", shares).with("vercel", info["vercel"].with("teams", .arr(teams)))
    }

    func closeArtifact(_ runId: String, _ id: String) {
        withAnimation(M.snappy) {
            artifactTabs[runId]?.removeAll { $0 == id }
            vacate(runId, "art-\(id)")
        }
        artifactPages.drop(runId, id)
    }
}

// MARK: - Pieces

/// The artifact's kind, as a small neutral tile.
struct ArtifactMark: View {
    let artifact: Artifact
    var size: CGFloat = 24

    var body: some View {
        Image(systemName: artifact.icon).font(T.ui(size * 0.42, .medium)).foregroundStyle(T.text2)
            .frame(width: size.z, height: size.z)
            .background(RoundedRectangle(cornerRadius: (size * 0.28).z, style: .continuous).fill(T.selected))
            .overlay(RoundedRectangle(cornerRadius: (size * 0.28).z, style: .continuous).stroke(T.line, lineWidth: 1))
    }
}

/// Where the agent showed it: what it is, and the ways into its tab (a click,
/// the split icon for beside the chat, or a drag onto a pane's edge).
struct ArtifactCard: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let runId: String
    @StateObject private var hover = Box(false)

    var body: some View {
        let a = artifact
        HStack(spacing: 10.z) {
            ArtifactMark(artifact: a)
            VStack(alignment: .leading, spacing: 2.z) {
                Text(verbatim: "\(a.kindLabel) · \(a.name)").font(T.ui(11.5, .medium)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                Text(a.title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            }
            Spacer(minLength: 8.z)
            IconButton(icon: "rectangle.split.2x1", help: "Open beside the chat", size: B.small) { model.openArtifactBeside(runId, a.id) }
            HStack(spacing: 4.z) {
                Text("Open").font(T.ui(11.5, .medium))
                Image(systemName: "arrow.up.right").font(T.ui(9, .bold))
            }
            .foregroundStyle(hover.v ? T.text : T.text3)
        }
        .padding(.leading, 10.z).padding(.trailing, 12.z).padding(.vertical, 8.z)
        .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(hover.v ? T.hover.opacity(0.6) : T.raised.opacity(0.5)))
        .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.lineSoft, lineWidth: 1))
        .contentShape(Rectangle())
        .onTapGesture { model.openArtifact(runId, a.id) }
        .onDrag { NSItemProvider(object: PanePayload.tab(runId, "art-\(a.id)") as NSString) }
        .hoverBox(hover)
        .help("Open in its own tab")
    }
}

// MARK: - The Artifacts page

/// Overview › Artifacts: every artifact a chat showed, as a grid of cards, the
/// newest first, each naming the chat that made it. A click opens it as a tab
/// of its chat (`showArtifact`); filtered by the Sessions page's project and
/// its own text.
struct ArtifactsView: View {
    @Environment(AppModel.self) var model
    @StateObject private var query = Box("")

    var body: some View {
        let chats = model.artifactChats
        let items = filtered(chats)
        VStack(spacing: 0) {
            PageHeader(title: "Artifacts", subtitle: chats.isEmpty ? "" : "\(chats.reduce(0) { $0 + $1.artifacts.count })", icon: ArtifactsView.icon) {
                if !chats.isEmpty {
                    ProjectFilterMenu()
                    SearchField(text: $query.v).frame(width: 200.z)
                }
            }
            if chats.isEmpty {
                EmptyState(icon: ArtifactsView.icon, title: "No artifacts yet", detail: "When a worker makes a chart, a diagram or a write-up, it's kept here with the chat that made it.")
            } else if items.isEmpty {
                EmptyState(icon: "magnifyingglass", title: "No artifacts match", detail: query.v.isEmpty ? "None in this project." : "Nothing in \(model.projectFilter == nil ? "any chat" : "this project") matches \u{201C}\(query.v)\u{201D}.")
            } else {
                grid(items)
            }
        }
    }

    static let icon = "chart.bar.doc.horizontal"

    /// As many columns as the width takes, each card at least 230pt wide.
    func grid(_ items: [(Session, Artifact)]) -> some View {
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 230.z), spacing: 14.z, alignment: .top)], alignment: .leading, spacing: 14.z) {
                ForEach(items, id: \.1.id) { s, a in ArtifactTile(artifact: a, session: s) }
            }
            .padding(20.z)
        }
    }

    /// Every chat's artifacts that match, the newest first; a chat whose title matches keeps all of its own.
    func filtered(_ chats: [Session]) -> [(Session, Artifact)] {
        let q = query.v.lowercased()
        return chats.filter(model.inFilter).flatMap { s -> [(Session, Artifact)] in
            let title = s.isOrchestrator ? model.orchestratorTitle(s) : s.title
            let list = q.isEmpty || title.lowercased().contains(q) ? s.artifacts : s.artifacts.filter { "\($0.title) \($0.name) \($0.kindLabel)".lowercased().contains(q) }
            return list.map { (s, $0) }
        }
        .sorted { $0.1.ts > $1.1.ts }
    }
}

/// One artifact on the page: its kind, title and file, the chat that made it and when.
struct ArtifactTile: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let session: Session
    @StateObject private var hover = Box(false)

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            preview
            Rectangle().fill(T.line).frame(height: 1)
            info
        }
        .background(hover.v ? T.hover : T.raised)
        .clipShape(RoundedRectangle(cornerRadius: 10.z, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(hover.v ? T.text3.opacity(0.5) : T.line, lineWidth: 1))
        .contentShape(Rectangle())
        .hoverBox(hover)
        .onTapGesture { model.showArtifact(session.id, artifact.id) }
        .contextMenu { ArtifactItems(artifact: artifact, session: session) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: "\(artifact.title), \(artifact.kindLabel) · \(artifact.name), \(chatTitle), \(Fmt.ago(artifact.ts))"))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.showArtifact(session.id, artifact.id) }
        .help("Open in its chat")
    }

    var chatTitle: String { session.isOrchestrator ? model.orchestratorTitle(session) : session.title }

    /// Its kind, large: an artifact renders only in its sandboxed tab, so the card says what it is rather than drawing it.
    var preview: some View {
        VStack(spacing: 8.z) {
            Image(systemName: artifact.icon).font(T.ui(24)).foregroundStyle(T.text3)
            Text(verbatim: artifact.ext).font(T.mono(10.5, .medium)).foregroundStyle(T.text3)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 104.z)
        .background(T.panel)
    }

    var info: some View {
        VStack(alignment: .leading, spacing: 4.z) {
            Text(artifact.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(2, reservesSpace: true)
            Text(verbatim: "\(artifact.kindLabel) · \(artifact.name)").font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
            chat.padding(.top, 6.z)
        }
        .padding(12.z)
    }

    /// The chat that made it (as in the Sessions list, only a Slack thread says what it is), when it was shown and the way into the chat.
    var chat: some View {
        HStack(spacing: 6.z) {
            if session.isOrchestrator {
                NavIcon(icon: "point.3.connected.trianglepath.dotted", size: 11).foregroundStyle(T.text2).frame(width: 12.z)
            } else {
                SessionIcon(session: session, size: 12)
                if !session.isTask { Text("SLACK").font(T.mono(9.5, .semibold)).foregroundStyle(T.slack) }
            }
            Text(chatTitle).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(1)
            Spacer(minLength: 6.z)
            Text(Fmt.ago(artifact.ts)).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize()
            IconButton(icon: "bubble.left", help: session.isOrchestrator ? "Show the orchestrator" : "Open the chat", size: B.small) { ArtifactItems.openChat(session, model) }
        }
    }
}

/// An artifact card's right-click menu on the Artifacts page.
struct ArtifactItems: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let session: Session

    var body: some View {
        let id = session.id, a = artifact
        Button { model.showArtifact(id, a.id) } label: { Label("Open", systemImage: "arrow.up.right") }
        if !session.isOrchestrator {
            Button { model.open(id); model.showTab("chat", of: id); model.openArtifactBeside(id, a.id) } label: { Label("Open Beside the Chat", systemImage: "rectangle.split.2x1") }
        }
        Button { Self.openChat(session, model) } label: { Label("Open Session", systemImage: "bubble.left") }
        Divider()
        Button { model.openArtifactInBrowser(id, a.id) } label: { Label("Open in Default Browser", systemImage: "safari") }
        Button { revealInFinder(a.path) } label: { Label("Reveal in Finder", systemImage: "folder") }
    }

    /// The chat on its Chat tab (an orchestrator in its panel).
    @MainActor static func openChat(_ s: Session, _ model: AppModel) {
        model.open(s.id)
        if !s.isOrchestrator { model.showTab("chat", of: s.id) }
    }
}
// MARK: - The artifact's tab

struct ArtifactView: View {
    @Environment(AppModel.self) var model
    let runId: String
    let artifactId: String

    var body: some View {
        if let a = model.artifact(runId, artifactId) {
            ArtifactPane(page: model.artifactPages.page(runId, a, source: model.artifactSource(runId, a.id)), runId: runId)
        } else {
            EmptyState(icon: "doc.questionmark", title: "This artifact is gone", detail: "The reply that showed it was retried or cleared.")
        }
    }
}

struct ArtifactPane: View {
    @Environment(AppModel.self) var model
    @ObservedObject var page: ArtifactPage
    let runId: String

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Hairline()
            if let n = page.picked { earlier(n) }
            ZStack {
                if let v = page.view { WebViewHost(view: v).opacity(page.shown && !page.missing ? 1 : 0) }
                if page.missing { EmptyState(icon: "doc.questionmark", title: "The file is gone", detail: page.artifact.path).transition(.opacity) }
            }
            .background(T.panel)
            .animation(M.snappy, value: page.shown)
            .animation(M.snappy, value: page.missing)
        }
        // Read again on each change seen in the file, and when a turn ends (it keeps one).
        .task(id: "\(page.revision)|\(model.running.contains(page.run))") { await page.loadVersions() }
    }

    /// An earlier version on screen: which, and the way back.
    func earlier(_ n: Int) -> some View {
        let v = page.versions.first { $0.n == n }
        return HStack(spacing: 8.z) {
            Image(systemName: "clock.arrow.circlepath").font(T.ui(11, .medium)).foregroundStyle(T.text3)
            Text(verbatim: "Version \(n) of \(page.versions.last?.n ?? n), kept \(ArtifactPage.Version.since(v?.ts ?? 0)). The agent's edits go to the latest.")
                .font(T.ui(12)).foregroundStyle(T.text2).lineLimit(1)
            Spacer(minLength: 8.z)
            LinkButton("Back to latest") { page.pick(nil) }
        }
        .padding(.horizontal, 14.z).frame(height: 32.z)
        .background(T.raised.opacity(0.5))
        .overlay(alignment: .bottom) { Hairline() }
    }

    var toolbar: some View {
        let a = page.artifact
        return HStack(spacing: 10.z) {
            ArtifactMark(artifact: a, size: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(a.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                Text(a.name).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 12.z)
            if page.versions.count > 1 { VersionPicker(page: page) }
            if ArtifactDocument.textual.contains(a.format) {
                IconTabs(items: [.init(id: "preview", icon: "eye", help: "Preview"), .init(id: "code", icon: "chevron.left.forwardslash.chevron.right", help: "Code")],
                         selection: Binding(get: { page.code ? "code" : "preview" }, set: { page.setCode($0 == "code") }))
            }
            IconButton(icon: "doc.on.doc", help: a.format == "image" ? "Copy image" : a.format == "pdf" ? "Copy PDF" : "Copy source") { copy(page.shownArtifact) }
                .disabled(page.missing)
            ArtifactShareButton(artifact: a, runId: model.artifactSource(runId, a.id))
                .id(a.id)
                .disabled(page.missing)
            IconButton(icon: "safari", help: "Open in default browser") { model.openArtifactInBrowser(runId, a.id) }
                .disabled(page.missing)
            IconButton(icon: "folder", help: "Reveal in Finder") { revealInFinder(a.path) }
                .disabled(page.missing)
        }
        .padding(.horizontal, 14.z).frame(height: 48.z)
    }

    func copy(_ a: Artifact) {
        let pb = NSPasteboard.general
        pb.clearContents()
        let url = URL(fileURLWithPath: a.path)
        switch a.format {
        case "image": if let img = NSImage(contentsOf: url) { pb.writeObjects([img]) }
        case "pdf": pb.writeObjects([url as NSURL])
        default: if let text = try? String(contentsOf: url, encoding: .utf8) { pb.setString(text, forType: .string) }
        }
    }
}

/// Which version the tab shows: v1, v2… as Claude numbers them, the newest
/// the file as it is now ("being edited" while a turn has changed it since),
/// and which of the oldest the server removed to stay under its size cap.
struct VersionPicker: View {
    @ObservedObject var page: ArtifactPage

    var body: some View {
        let latest = page.versions.last?.n ?? 1
        let n = page.picked ?? latest
        Menu {
            ForEach(page.versions.reversed(), id: \.n) { v in
                Button { page.pick(v.n) } label: {
                    if v.n == n { Label("Version \(String(v.n))", systemImage: "checkmark") } else { Text(verbatim: "Version \(v.n)") }
                    Text(v.n == latest ? (v.editing ? "Latest, being edited" : "Latest") : "Kept \(ArtifactPage.Version.since(v.ts))")
                }
            }
            if page.dropped > 0 {
                Divider()
                Text(page.dropped == 1 ? "Version 1 was removed to save space" : "Versions 1 to \(page.dropped) were removed to save space")
            }
        } label: {
            PickerChip(text: "v\(n)", detail: "of \(latest)") { Image(systemName: "clock.arrow.circlepath").font(T.ui(11, .medium)) }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Version \(n) of \(latest)")
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .help("Versions: one for each reply that changed it")
    }
}

/// Share: the button opens a panel (`ArtifactSharePanel`) that says where
/// the artifact goes and who can open the link before anything leaves the
/// Mac; only its Publish sends it. A publish runs on with the panel closed,
/// its outcome then a toast.
struct ArtifactShareButton: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let runId: String
    @StateObject private var open = Box(false)
    @StateObject private var flow = ShareFlow()

    var body: some View {
        IconButton(icon: "square.and.arrow.up", help: "Share on Vercel", spinning: flow.phase == .publishing, on: open.v) { open.v.toggle() }
            .popover(isPresented: $open.v, arrowEdge: .bottom) {
                ArtifactSharePanel(artifact: artifact, runId: runId, flow: flow, publish: publish) { open.v = false }
                    .environment(model)
            }
            .task(id: runId) { await model.loadShareTargets(runId) }
            // Opened again: where things stand now, not how the last publish went.
            .onChange(of: open.v) { if open.v, flow.phase != .publishing { flow.phase = .idle } }
    }

    func publish() {
        let team = flow.team, a = artifact, run = runId
        guard flow.phase != .publishing, !team.isEmpty else { return }
        flow.phase = .publishing
        Task {
            do {
                let out = try await model.shareArtifact(run, a, team: team)
                flow.phase = .published(updated: out.updated)
                if !open.v { model.say(out.updated ? "Updated, link copied: \(out.url)" : "Shared, link copied: \(out.url)") }
            } catch {
                flow.phase = .failed(error.localizedDescription, sso: (error as? APIError)?.body["needsSso"].bool ?? false)
                if !open.v { model.say(error.localizedDescription, bad: true) }
            }
        }
    }
}

/// One artifact's Share, kept while its tab shows it: the team picked and how the last publish went.
@MainActor
final class ShareFlow: ObservableObject {
    enum Phase: Equatable {
        case idle, publishing
        case failed(String, sso: Bool)
        case published(updated: Bool)
    }

    @Published var team = ""
    @Published var phase = Phase.idle
}

/// Share's panel: the Vercel team (where this artifact went last, else
/// Settings' default), who can open the link, what a first share to a team
/// does, then Publish, its progress or error, and the link with Copy and Open.
/// Publishing again updates the same link.
struct ArtifactSharePanel: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let runId: String
    @ObservedObject var flow: ShareFlow
    let publish: () -> Void
    let close: () -> Void
    @StateObject private var hover = Box(false)
    /// A read of the targets in flight: with none and no targets, the read failed.
    @StateObject private var reading = Box(true)

    var info: JSON { model.shareTargets[runId] ?? .null }
    var teams: [JSON] { info["vercel"]["teams"].array }
    var picked: JSON? { teams.first { $0["slug"].string == flow.team } }
    var name: String { picked?["name"].string ?? flow.team }
    var link: String { info["shares"][artifact.id]["links"][flow.team].string }
    var busy: Bool { flow.phase == .publishing }
    var done: Bool { if case .published = flow.phase { return true } else { return false } }

    var body: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            HStack(spacing: 8.z) {
                NavIcon(icon: SourceKind.vercel.icon, size: 13).foregroundStyle(T.text)
                Text("Share on Vercel").font(T.ui(13.5, .semibold)).foregroundStyle(T.text)
            }
            if info.isNull && reading.v {
                HStack(spacing: 8.z) {
                    ProgressView().controlSize(.small.z)
                    Text("Reading your Vercel teams…").font(T.ui(12.5)).foregroundStyle(T.text2)
                }
            } else if info.isNull {
                retry("Couldn't read your Vercel teams from Bridge's server.")
            } else if teams.isEmpty {
                unavailable
            } else {
                form
            }
        }
        .padding(16.z)
        .frame(width: 400.z, alignment: .leading)
        .background(T.raised)
        .onChange(of: teams.map { $0["slug"].string }, initial: true) { pickDefault() }
        .task { await read() }
    }

    func read(refresh: Bool = false) async {
        reading.v = true
        await model.loadShareTargets(runId, refresh: refresh)
        reading.v = false
    }

    func retry(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 10.z) {
            Text(text).font(T.ui(12.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("Try again") { Task { await read(refresh: true) } }.buttonStyle(LButton())
            }
        }
    }

    /// Where it goes first: the team this artifact went to last, else Settings' default.
    func pickDefault() {
        let slugs = teams.map { $0["slug"].string }
        guard !slugs.contains(flow.team) else { return }
        let last = info["shares"][artifact.id]["team"].string
        flow.team = slugs.contains(last) ? last : info["vercel"]["team"].string
    }

    /// Vercel not signed in, its teams unreadable, or none at all.
    var unavailable: some View {
        let error = info["vercel"]["error"].string
        return VStack(alignment: .leading, spacing: 10.z) {
            Text(error.isEmpty ? "Your Vercel login has no team to share to." : error)
                .font(T.ui(12.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8.z) {
                Spacer()
                Button("Try again") { Task { await read(refresh: true) } }.buttonStyle(LButton())
                Button("Vercel settings") { close(); model.openSettings(.sources, query: "vercel") }.buttonStyle(LButton(.primary))
            }
        }
    }

    var form: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            field("Team") { teamMenu }
            field("Who can open it") {
                VStack(alignment: .leading, spacing: 2.z) {
                    Label("Anyone with the link", systemImage: "globe").font(T.ui(12.5, .medium)).foregroundStyle(T.text).labelStyle(ButtonLabel())
                    Text("Its address can't be guessed, and it isn't listed or indexed.").font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
                }
            }
            if !link.isEmpty { field("Link") { linkBox } }
            notice
            status
            HStack(spacing: 8.z) {
                Spacer()
                Button(done ? "Done" : "Cancel") { close() }.buttonStyle(LButton())
                Button(link.isEmpty ? "Publish" : "Update link") { publish() }
                    .buttonStyle(LButton(.primary))
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || picked == nil || picked?["needsSso"].bool == true)
            }
        }
    }

    func field<V: View>(_ label: String, @ViewBuilder value: () -> V) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12.z) {
            Text(label).font(T.ui(12)).foregroundStyle(T.text3).frame(width: 96.z, alignment: .leading)
            value().frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    var teamMenu: some View {
        let fallback = info["vercel"]["team"].string
        return Menu {
            ForEach(teams, id: \.self) { t in
                let slug = t["slug"].string, sso = t["needsSso"].bool
                Button { flow.team = slug; flow.phase = .idle } label: {
                    if slug == flow.team { Label(t["name"].string, systemImage: "checkmark") } else { Text(t["name"].string) }
                    if sso { Text("Needs SSO") } else if slug == fallback { Text("Default") }
                }
                .disabled(sso)
            }
        } label: { SelectFace(text: name, hover: hover.v) }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize().hoverBox(hover)
            .disabled(busy)
    }

    var linkBox: some View {
        HStack(spacing: 4.z) {
            Text(verbatim: link).font(T.mono(11.5)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                .padding(.horizontal, 8.z).frame(maxWidth: .infinity, minHeight: 26.z, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 6.z, style: .continuous).fill(T.panel))
                .overlay(RoundedRectangle(cornerRadius: 6.z, style: .continuous).stroke(T.line, lineWidth: 1))
            IconButton(icon: "doc.on.doc", help: "Copy link", size: B.small) { copyToPasteboard(link); model.say("Link copied") }
            IconButton(icon: "arrow.up.right", help: "Open link", size: B.small) { openURL(link) }
        }
    }

    /// What publishing does here: the first share to a team, a team that needs SSO, or the same link updated.
    @ViewBuilder var notice: some View {
        if picked?["needsSso"].bool == true {
            note("\(name) needs SSO: log in to it in Settings › Feeds › Vercel before sharing there.", settings: true)
        } else if picked?["ready"].bool != true {
            note("First share to \(name): Bridge creates its bridge-artifacts project there and turns off its Vercel login, so this link and every other one shared to \(name) open for anyone who has them.")
        } else if !link.isEmpty, flow.phase == .idle, artifact.format == "svg", !link.hasSuffix("/") {
            note("Publishing again gives it a new link: an SVG now goes up as the page Bridge renders, so no script in it runs, and this link stops working.")
        } else if !link.isEmpty, flow.phase == .idle {
            note("Publishing again updates this link with the artifact as it is now.")
        }
    }

    func note(_ text: String, settings: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6.z) {
            Text(text).font(T.ui(12)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            if settings { LinkButton("Vercel settings") { close(); model.openSettings(.sources, query: "vercel") } }
        }
    }

    @ViewBuilder var status: some View {
        switch flow.phase {
        case .idle: EmptyView()
        case .publishing:
            HStack(spacing: 6.z) {
                ProgressView().controlSize(.mini.z)
                Text("Publishing to \(name)…").font(T.ui(12)).foregroundStyle(T.text2)
            }
        case .published(let updated):
            Label(updated ? "Updated, link copied" : "Published, link copied", systemImage: "checkmark.circle.fill")
                .font(T.ui(12, .medium)).foregroundStyle(T.green).labelStyle(ButtonLabel())
        case .failed(let message, let sso):
            VStack(alignment: .leading, spacing: 4.z) {
                Text(message).font(T.ui(12)).foregroundStyle(T.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                if sso { LinkButton("Vercel settings") { close(); model.openSettings(.sources, query: "vercel") } }
            }
        }
    }
}
