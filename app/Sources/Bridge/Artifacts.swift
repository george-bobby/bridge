import AppKit
import SwiftUI

// A session's artifacts (`bridge artifact <file>`, server/artifacts.js): every
// `artifact` step in a reply is a card in the transcript; the file opens in a
// tab of its own (`art-<id>`), rendered in the sandbox (Sandbox.swift) and
// kept current as the agent edits it. An orchestrator's (Explain's) opens in
// the chat in front, its panel having no tabs.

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

extension AppModel {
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

    /// A chat's artifact, or the panel orchestrator's when it opened there.
    func artifact(_ runId: String, _ id: String) -> Artifact? {
        artifacts(runId).first { $0.id == id } ?? (runId == panelRun ? nil : artifacts(panelRun).first { $0.id == id })
    }

    /// Where a card opens: its chat, or for the orchestrator's the chat in front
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

    func openArtifactInBrowser(_ runId: String, _ id: String) {
        guard let a = artifact(runId, id), let url = ArtifactDocument.standalone(a) else { return say("The file is gone", bad: true) }
        guard let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!) else { NSWorkspace.shared.open(url); return }
        NSWorkspace.shared.open([url], withApplicationAt: browser, configuration: NSWorkspace.OpenConfiguration())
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
        Image(systemName: artifact.icon).font(.system(size: size * 0.42, weight: .medium)).foregroundStyle(T.text2)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).fill(T.selected))
            .overlay(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).stroke(T.line, lineWidth: 1))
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
        HStack(spacing: 10) {
            ArtifactMark(artifact: a)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: "\(a.kindLabel) · \(a.name)").font(T.ui(11.5, .medium)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                Text(a.title).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            }
            Spacer(minLength: 8)
            IconButton(icon: "rectangle.split.2x1", help: "Open beside the chat", size: B.small) { model.openArtifactBeside(runId, a.id) }
            HStack(spacing: 4) {
                Text("Open").font(T.ui(11.5, .medium))
                Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .bold))
            }
            .foregroundStyle(hover.v ? T.text : T.text3)
        }
        .padding(.leading, 10).padding(.trailing, 12).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(hover.v ? T.hover.opacity(0.6) : T.raised.opacity(0.5)))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(T.lineSoft, lineWidth: 1))
        .contentShape(Rectangle())
        .onTapGesture { model.openArtifact(runId, a.id) }
        .onDrag { NSItemProvider(object: PanePayload.tab(runId, "art-\(a.id)") as NSString) }
        .hoverBox(hover)
        .help("Open in its own tab")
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
            .animation(M.page, value: page.shown)
            .animation(M.page, value: page.missing)
        }
    }

    var toolbar: some View {
        let a = page.artifact
        return HStack(spacing: 10) {
            ArtifactMark(artifact: a, size: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(a.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                Text(a.name).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 12)
            IconButton(icon: "doc.on.doc", help: a.format == "image" ? "Copy image" : a.format == "pdf" ? "Copy PDF" : "Copy source") { copy(a) }
                .disabled(page.missing)
            ShareLink(item: ArtifactShare(artifact: a), preview: SharePreview(a.title)) { IconFace(icon: "square.and.arrow.up") }
                .buttonStyle(Pressable(scale: B.press))
                .help("Share")
                .disabled(page.missing)
            IconButton(icon: "safari", help: "Open in default browser") { model.openArtifactInBrowser(runId, a.id) }
                .disabled(page.missing)
            IconButton(icon: "folder", help: "Reveal in Finder") { revealInFinder(a.path) }
                .disabled(page.missing)
        }
        .padding(.horizontal, 14).frame(height: 48)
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

/// What Share hands the share menu: the same standalone file Open in Browser
/// opens (`ArtifactDocument.standalone`), written once a service is picked.
struct ArtifactShare: Transferable {
    let artifact: Artifact

    static var transferRepresentation: some TransferRepresentation {
        ProxyRepresentation(exporting: { (s: ArtifactShare) in
            guard let url = ArtifactDocument.standalone(s.artifact) else { throw CocoaError(.fileNoSuchFile) }
            return url
        })
    }
}
