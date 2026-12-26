import AppKit
import SwiftUI

// A session's artifacts (`bridge artifact <file>`, server/artifacts.js): every
// `artifact` step in a reply is a card in the transcript; the file opens in a
// tab of its own (`art-<id>`), rendered in the sandbox (Sandbox.swift) and
// kept current as the agent edits it. Only workers make them (the server
// refuses an orchestrator's); one an orchestrator made before that opens in
// the chat in front, its panel having no tabs. The sidebar lists them all by
// chat (`SidebarArtifacts`, from the summaries' `artifacts`), and a new one
// opens beside its chat when that chat is on screen (`artifactArrived`).

// MARK: - Data

struct Artifact: Identifiable, Hashable {
    let id: String
    let path: String
    let format: String
    let title: String

    init(_ j: JSON) {
        id = j["id"].string
        path = j["path"].string
        format = j["format"].string
        title = j["title"].nonEmpty ?? ((j["path"].string as NSString).lastPathComponent)
    }

    var name: String { (path as NSString).lastPathComponent }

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
    /// When its latest card was shown: the sidebar's Artifacts go newest first.
    var artifactsAt: Double { j["artifacts"].array.map { $0["ts"].double }.max() ?? 0 }
}

extension AppModel {
    /// The sidebar's Artifacts: every chat that showed one, archived ones aside, the latest shown first.
    var artifactChats: [Session] { sessions.filter { !$0.archived && !$0.j["artifacts"].array.isEmpty }.sorted { $0.artifactsAt > $1.artifactsAt } }

    /// Every artifact the chat showed, oldest first, each with its latest card's title.
    func artifacts(_ runId: String) -> [Artifact] {
        var out: [Artifact] = [], at: [String: Int] = [:]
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

    /// From the sidebar: a tab of its chat, selected, in the pane already
    /// showing one of that chat's artifacts, else the pane in front (which
    /// switches to the chat when it shows another); never a new pane, which
    /// only the split commands make. An orchestrator's opens in the chat in
    /// front, its project's latest from off the chat page.
    func showArtifact(_ runId: String, _ id: String) {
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

    /// A reply just showed a new one (a live delta, Model.swift `onDelta`) and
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

    /// Publishes it (a gist, or a page on Vercel; `to` nil for its kind's
    /// default) and puts the link on the clipboard. `team` is the Vercel team
    /// checked and asked about: true when the server's default has moved on
    /// from it (nothing went up; the targets are read again to ask anew).
    func shareArtifact(_ runId: String, _ a: Artifact, to: String? = nil, team: String? = nil) async -> Bool {
        var body: [String: Any] = ["artifact": a.id, "to": to ?? ""]
        if let team { body["team"] = team }
        if a.format == "html", let copy = ArtifactDocument.standalone(a) { body["file"] = copy.path }
        do {
            let out = try await API.post("/api/runs/\(API.q(runId))/share", body)
            let url = out["url"].string
            copyToPasteboard(url)
            say(out["updated"].bool ? "Updated, link copied: \(url)" : "Shared, link copied: \(url)")
            await loadShareTargets(runId)
        } catch let e as APIError where !e.body["team"].isNull {
            // Asked again only about a team read just now: a failed read would only offer the refused one again.
            guard await loadShareTargets(runId) else {
                say("Couldn't read your Vercel teams again, so nothing was shared: \(e.localizedDescription)", bad: true)
                return false
            }
            return true
        } catch {
            say(error.localizedDescription, bad: true)
        }
        return false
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

// MARK: - In the sidebar

/// The sidebar's Artifacts (Workspace.swift), folding like Pinned: every chat
/// that showed one, the latest first, its artifacts under its title.
struct SidebarArtifacts: View {
    @Environment(AppModel.self) var model
    let folded: Bool
    let toggle: () -> Void
    @StateObject private var showAll = Box(false)

    var body: some View {
        let chats = model.artifactChats
        if !chats.isEmpty {
            SideHeader("Artifacts", folded: folded, toggle: toggle) {
                if folded { Text(verbatim: "\(chats.reduce(0) { $0 + $1.artifacts.count })").font(T.ui(11.5)).foregroundStyle(T.text3).padding(.trailing, 7.z) }
            }
            if !folded {
                ForEach(showAll.v ? chats : Array(chats.prefix(5))) { s in ArtifactChat(session: s).transition(.opacity) }
                if chats.count > 5 && !showAll.v {
                    // On the artifacts' titles: past an icon and its gap.
                    LinkButton("Show \(chats.count - 5) more") { withAnimation(M.snappy) { showAll.v = true } }.padding(.leading, 38.z).frame(height: 24.z)
                }
            }
        }
    }
}

/// One chat's artifacts: its title (a click opens it on its Chat tab), then a row for each.
struct ArtifactChat: View {
    @Environment(AppModel.self) var model
    let session: Session
    @StateObject private var hover = Box(false)

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Button {
                model.open(session.id)
                if !session.isOrchestrator { model.showTab("chat", of: session.id) }
            } label: {
                Text(session.isOrchestrator ? model.orchestratorTitle(session) : session.title)
                    .font(T.ui(11.5, .medium)).foregroundStyle(hover.v ? T.text2 : T.text3).lineLimit(1)
                    .padding(.horizontal, 10.z).padding(.top, 6.z)
                    .frame(maxWidth: .infinity, minHeight: 22.z, alignment: .bottomLeading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(Pressable())
            .hoverBox(hover)
            .help(session.isOrchestrator ? "Show the orchestrator" : "Open the chat")
            ForEach(session.artifacts) { a in ArtifactRow(artifact: a, runId: session.id) }
        }
    }
}

/// An artifact in the sidebar: a click opens it as a tab of its chat in the
/// pane in front (lit while it's on screen); a worker's drags onto a pane's
/// edge as its card does, for one beside the chat.
struct ArtifactRow: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let runId: String
    @StateObject private var hover = Box(false)

    var body: some View {
        let on = model.isChatRoute && model.panes.contains { $0.tab == "art-\(artifact.id)" }
        HStack(spacing: 10.z) {
            NavIcon(icon: artifact.icon, size: 12.5).frame(width: 18.z).foregroundStyle(on ? T.accent : T.text2)
            Text(artifact.title).font(T.ui(13, on ? .medium : .regular)).foregroundStyle(on ? T.text : T.text2).lineLimit(1)
            Spacer(minLength: 4.z)
        }
        .padding(.horizontal, 10.z)
        .frame(height: 30.z)
        .background(NavHighlight(on: on, hover: hover.v))
        .contentShape(Rectangle())
        .onTapGesture { model.showArtifact(runId, artifact.id) }
        .onDrag { model.isOrchestratorRun(runId) ? NSItemProvider() : NSItemProvider(object: PanePayload.tab(runId, "art-\(artifact.id)") as NSString) }
        .hoverBox(hover)
        // A tap, not a Button (a Button swallows the drag): pressed as one by VoiceOver.
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.showArtifact(runId, artifact.id) }
        .help("Open in its chat")
    }
}

// MARK: - The artifact's tab

struct ArtifactView: View {
    @Environment(AppModel.self) var model
    let runId: String
    let artifactId: String

    var body: some View {
        if let a = model.artifact(runId, artifactId) {
            ArtifactPane(page: model.artifactPages.page(runId, a), runId: runId)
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
            ZStack {
                if let v = page.view { WebViewHost(view: v).opacity(page.shown && !page.missing ? 1 : 0) }
                if page.missing { EmptyState(icon: "doc.questionmark", title: "The file is gone", detail: page.artifact.path).transition(.opacity) }
            }
            .background(T.panel)
            .animation(M.snappy, value: page.shown)
            .animation(M.snappy, value: page.missing)
        }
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
            IconButton(icon: "doc.on.doc", help: a.format == "image" ? "Copy image" : a.format == "pdf" ? "Copy PDF" : "Copy source") { copy(a) }
                .disabled(page.missing)
            ArtifactShareButton(artifact: a, runId: model.artifactSource(runId, a.id))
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

/// Share: a click publishes to the artifact's default place (a secret gist
/// for Markdown and Mermaid, Vercel for the rest) and copies the link; the
/// menu picks another Vercel team, copies or opens the last link. Nothing
/// leaves the Mac until then.
struct ArtifactShareButton: View {
    @Environment(AppModel.self) var model
    let artifact: Artifact
    let runId: String
    @StateObject private var busy = Box(false)

    var gist: Bool { ["markdown", "mermaid"].contains(artifact.format) }
    var info: JSON { model.shareTargets[runId] ?? .null }
    var link: String { info["shares"][artifact.id]["url"].string }

    var body: some View {
        let account = info["gist"]["account"].string, team = info["vercel"]["team"].string
        Menu { items } label: { IconFace(icon: "square.and.arrow.up", spinning: busy.v) } primaryAction: { share(nil) }
            .menuStyle(.borderlessButton).menuIndicator(.visible).fixedSize()
            .help(gist ? "Share as a secret gist\(account.isEmpty ? "" : " on \(account)"): anyone with the link can see it" : "Share on Vercel\(team.isEmpty ? "" : " (\(teamName(team)))"): anyone with the link can see it")
            .task(id: runId) { await model.loadShareTargets(runId) }
    }

    @ViewBuilder var items: some View {
        Section("Anyone with the link can see it") {
            if gist {
                let account = info["gist"]["account"].string
                Button { share("gist") } label: { Text(account.isEmpty ? "Secret Gist" : "Secret Gist on \(account)") }
                    .disabled(!info["gist"]["error"].string.isEmpty)
            } else {
                ForEach(info["vercel"]["teams"].array, id: \.self) { t in
                    let slug = t["slug"].string, sso = t["needsSso"].bool
                    let title = sso ? "Vercel: \(t["name"].string), Needs SSO" : "Vercel: \(t["name"].string)"
                    Button { share("vercel:\(slug)") } label: { if slug == info["vercel"]["team"].string { Label(title, systemImage: "checkmark") } else { Text(title) } }
                        .disabled(sso)
                }
                if !info["vercel"]["error"].string.isEmpty { Text(info["vercel"]["error"].string) }
            }
        }
        if !link.isEmpty {
            Section {
                Button { copyToPasteboard(link); model.say("Link copied") } label: { Label("Copy Link", systemImage: "link") }
                Button { openURL(link) } label: { Label("Open Link", systemImage: "arrow.up.right") }
            }
        }
    }

    /// The Vercel team a share goes to: the one picked, else the default as
    /// this tab last read it; nil for a gist. The server takes it only if it
    /// is still where the share would go.
    func team(_ to: String?) -> String? {
        guard !gist, to != "gist" else { return nil }
        return to.map { String($0.dropFirst(7)) } ?? info["vercel"]["team"].string
    }

    /// Asked before anything leaves: the first share to a team (it creates
    /// Bridge's project there and opens it to anyone), and again when the
    /// default moved on since this tab read it (`moved`).
    func confirm(_ slug: String?, moved: Bool) -> Bool {
        guard let slug else { return true }
        let first = !(info["vercel"]["teams"].array.first { $0["slug"].string == slug }?["ready"].bool ?? false)
        guard first || moved else { return true }
        let a = NSAlert()
        a.messageText = "Share to \(teamName(slug)) on Vercel?"
        a.informativeText = [
            moved ? "Pages now go to \(teamName(slug)): the default team changed since this tab loaded." : "",
            first ? "This creates the project bridge-artifacts in \(teamName(slug)) and turns off its Vercel login, so anyone with the link can open this page and any other you share there." : "",
        ].filter { !$0.isEmpty }.joined(separator: " ")
        a.addButton(withTitle: "Share")
        a.addButton(withTitle: "Cancel")
        return a.runModal() == .alertFirstButtonReturn
    }

    func teamName(_ slug: String) -> String { info["vercel"]["teams"].array.first { $0["slug"].string == slug }?["name"].string ?? slug }

    func share(_ to: String?, moved: Bool = false) {
        let slug = team(to)
        guard !busy.v, confirm(slug, moved: moved) else { return }
        busy.v = true
        Task {
            let changed = await model.shareArtifact(runId, artifact, to: to, team: slug)
            busy.v = false
            if changed { share(to, moved: true) }
        }
    }
}
