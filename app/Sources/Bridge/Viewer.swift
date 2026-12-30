import AppKit
import Quartz
import SwiftUI
import UniformTypeIdentifiers

// A file Changes previews (Review.swift): pages, notebooks, Markdown and code
// render in the artifact sandbox (Sandbox.swift), since what a session wrote
// is untrusted; everything else (Keynote, PowerPoint, Excel, Numbers, PDFs,
// images, CSV) goes to Quick Look, the way Finder shows it.

enum Viewer {
    /// How a file shows: a sandbox format (ArtifactDocument.build), or nil for Quick Look.
    static func format(_ path: String) -> String? {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "ipynb": return "notebook"
        case "md", "markdown", "mdown", "mkd", "mdx": return "markdown"
        case "html", "htm": return "html"
        case "svg": return "svg"
        case "mmd", "mermaid": return "mermaid"
        case "csv", "tsv": return nil
        default: break
        }
        // Past 5 MB a page of it is slow to build: Quick Look reads it in pieces.
        let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int) ?? 0
        guard size <= 5_000_000 else { return nil }
        if ArtifactDocument.language(path) != nil { return "code" }
        if let t = UTType(filenameExtension: ext), t.conforms(to: .sourceCode) || t.conforms(to: .script) || t.conforms(to: .plainText) { return "code" }
        return nil
    }

    private static var next = 0
    /// A sandbox host of its own for each page.
    @MainActor static func host() -> String {
        next += 1
        return "f\(next)"
    }
}

/// The file's name and folder over its preview, with Open and Reveal in Finder.
struct FileViewer: View {
    let path: String
    /// The folder shown as `~`.
    var home = ""
    var header = true

    var body: some View {
        VStack(spacing: 0) {
            if header {
                bar
                Hairline()
            }
            if FileManager.default.fileExists(atPath: path) {
                if let format = Viewer.format(path) {
                    SandboxFile(path: path, format: format).id(path)
                } else {
                    QuickLook(path: path)
                }
            } else {
                EmptyState(icon: "doc.questionmark", title: "The file is gone", detail: path)
            }
        }
        .background(T.panel)
    }

    var bar: some View {
        HStack(spacing: 8.z) {
            FileGlyph(name: path, size: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text((path as NSString).lastPathComponent).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1).truncationMode(.middle)
                Text(Viewer.short((path as NSString).deletingLastPathComponent, home: home)).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.head)
            }
            Spacer(minLength: 8.z)
            IconButton(icon: "arrow.up.forward.app", help: "Open in its app") { NSWorkspace.shared.open(URL(fileURLWithPath: path)) }
            IconButton(icon: "folder", help: "Reveal in Finder") { revealInFinder(path) }
        }
        .padding(.horizontal, 12.z).frame(height: 40.z)
    }
}

extension Viewer {
    /// `path` with `home` (else this Mac's home) as `~`.
    static func short(_ path: String, home: String) -> String {
        let h = home.isEmpty ? NSHomeDirectory() : home
        if path == h { return "~" }
        return path.hasPrefix(h + "/") ? "~" + String(path.dropFirst(h.count)) : path
    }

    /// A `short` path back to the file's own.
    static func full(_ path: String, home: String) -> String {
        guard path == "~" || path.hasPrefix("~/") else { return path }
        return (home.isEmpty ? NSHomeDirectory() : home) + String(path.dropFirst())
    }
}

/// A text file as the sandbox renders it, following the file as it changes.
struct SandboxFile: View {
    @StateObject private var page: ArtifactPage

    init(path: String, format: String) {
        let a = Artifact(JSON(any: ["id": "file", "path": path, "format": format, "title": (path as NSString).lastPathComponent]))
        _page = StateObject(wrappedValue: ArtifactPage(a, run: "", host: Viewer.host()))
    }

    var body: some View {
        ZStack {
            if let v = page.view { WebViewHost(view: v).opacity(page.shown && !page.missing ? 1 : 0) }
            if page.missing { EmptyState(icon: "doc.questionmark", title: "The file is gone", detail: page.artifact.path) }
        }
        .onDisappear { page.stop() }
    }
}

/// Quick Look's own preview of the file: Keynote, Office, Numbers, PDFs, images, CSV.
struct QuickLook: NSViewRepresentable {
    let path: String

    func makeNSView(context: Context) -> QLPreviewView {
        let v = QLPreviewView(frame: .zero, style: .normal)!
        v.autostarts = true
        v.shouldCloseWithWindow = false
        v.previewItem = URL(fileURLWithPath: path) as NSURL
        return v
    }

    func updateNSView(_ v: QLPreviewView, context: Context) {
        if (v.previewItem as? NSURL)?.path != path { v.previewItem = URL(fileURLWithPath: path) as NSURL }
    }

    static func dismantleNSView(_ v: QLPreviewView, coordinator: ()) { v.close() }
}
