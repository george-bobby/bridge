import AppKit
import SwiftUI

// MARK: - The user guide
//
// Settings › Docs renders the guide in Bridge's own checkout: docs/guide/
// index.json lists the pages in order ([{id, title, file, section}]) and the
// Markdown files sit beside it. A link to another page (`slack.md`,
// `./slack.md#setup`) becomes a `bridge-doc:<id>` link: clicked anywhere, it
// opens that page here (`model.openDocs`).

struct GuidePage: Identifiable, Hashable {
    let id: String
    let title: String
    let file: String
    let section: String
    var text = ""
}

enum Guide {
    static let scheme = "bridge-doc"

    static func dir(_ root: String) -> URL { URL(fileURLWithPath: root).appendingPathComponent("docs/guide", isDirectory: true) }

    /// The pages with their text; nil when the guide isn't there. A file is a
    /// plain name beside the index, never a path out of it.
    static func load(_ root: String) -> [GuidePage]? {
        guard !root.isEmpty, let data = try? Data(contentsOf: dir(root).appendingPathComponent("index.json")), let index = JSON.parse(data) else { return nil }
        return index.array.compactMap { p in
            let file = p["file"].string
            guard let id = p["id"].nonEmpty, file.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]*\.md$"#, options: .regularExpression) != nil,
                  let text = try? String(contentsOf: dir(root).appendingPathComponent(file), encoding: .utf8) else { return nil }
            return GuidePage(id: id, title: p["title"].nonEmpty ?? id, file: file, section: p["section"].string, text: text)
        }
    }

    /// Links to other pages, by file name, as `bridge-doc:<id>`; the rest stay as written.
    static func linked(_ text: String, _ pages: [GuidePage]) -> String {
        let ids = Dictionary(pages.map { ($0.file.lowercased(), $0.id) }, uniquingKeysWith: { a, _ in a })
        guard let rx = try? NSRegularExpression(pattern: #"\]\((?:\./)?([A-Za-z0-9._-]+\.md)(?:#[^)\s]*)?\)"#) else { return text }
        let ns = text as NSString
        var out = "", last = 0
        for m in rx.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            guard let id = ids[ns.substring(with: m.range(at: 1)).lowercased()] else { continue }
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last)) + "](\(scheme):\(id))"
            last = NSMaxRange(m.range)
        }
        return out + ns.substring(from: last)
    }
}

extension Notification.Name {
    /// A `bridge-doc:` link was clicked in a RichText; the object is the page id.
    static let richDocLink = Notification.Name("bridge.richDocLink")
}

extension AppModel {
    /// Settings › Docs on one page, by id or file name ("" is the first).
    func openDocs(_ page: String = "") {
        docsPage = page
        openSettings(.docs)
    }
}

struct DocsSettings: View {
    @Environment(AppModel.self) var model
    let q: String
    @StateObject private var pages = Box([GuidePage]?.none)
    @StateObject private var loaded = Box(false)

    var body: some View {
        Group {
            if !q.isEmpty { results }
            else if !loaded.v { ProgressView().controlSize(.small.z).frame(maxWidth: .infinity, maxHeight: .infinity) }
            else if let all = pages.v, !all.isEmpty { reader(all) }
            else { missing }
        }
        .task(id: model.bridgeRoot) {
            pages.v = Guide.load(model.bridgeRoot)
            loaded.v = true
        }
        .onReload { _ in pages.v = Guide.load(model.bridgeRoot) }
    }

    /// The pages by section on the left, the open one on the right.
    func reader(_ all: [GuidePage]) -> some View {
        let open = all.first { !model.docsPage.isEmpty && ($0.id == model.docsPage || $0.file == model.docsPage) } ?? all[0]
        return HStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(sections(all), id: \.0) { section, list in
                        if !section.isEmpty { SectionLabel(text: section).padding(.top, 6.z) }
                        ForEach(list) { p in DocsRow(page: p, on: p.id == open.id) { withAnimation(M.snappy) { model.docsPage = p.id } } }
                    }
                }
                .padding(8.z)
            }
            .scrollIndicators(.never)
            .frame(width: 230.z)
            Rectangle().fill(T.line).frame(width: 1)
            ScrollView {
                MarkdownText(text: Guide.linked(open.text, all), size: 13.5)
                    .padding(.horizontal, 32.z).padding(.vertical, 26.z)
                    .frame(maxWidth: 760.z, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollIndicators(.never)
            .id(open.id)
        }
        .card(radius: 10)
    }

    /// Consecutive pages of one section, in the index's order.
    func sections(_ all: [GuidePage]) -> [(String, [GuidePage])] {
        var out: [(String, [GuidePage])] = []
        for p in all {
            if out.last?.0 == p.section { out[out.count - 1].1.append(p) } else { out.append((p.section, [p])) }
        }
        return out
    }

    /// In a Settings search: the pages that mention it, each opening here.
    @ViewBuilder var results: some View {
        let hits = (pages.v ?? []).filter { Prefs.hit(q, $0.title, $0.section, $0.text, "docs guide help") }
        SSection(title: "User guide") {
            ForEach(hits) { p in
                SRow(title: p.title, detail: p.section) {
                    Button("Read") { model.openDocs(p.id) }.buttonStyle(LButton(small: true))
                }
            }
        }
    }

    var missing: some View {
        EmptyState(icon: "book", title: "No user guide here",
                   detail: model.bridgeRoot.isEmpty ? "Bridge's folder is unknown until the server answers." : "It's read from docs/guide in Bridge's folder (\(model.bridgeRoot)). Check for updates to bring Bridge up to date.")
            .card(radius: 10)
    }
}

/// A page in the guide's list.
struct DocsRow: View {
    let page: GuidePage
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Text(page.title).font(T.ui(13, on ? .medium : .regular)).foregroundStyle(on ? T.text : T.text2).lineLimit(1)
            .padding(.horizontal, 10.z).frame(maxWidth: .infinity, minHeight: 30.z, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.selected : hover.v ? T.hover : .clear))
            .contentShape(Rectangle())
            .onTapGesture(perform: action)
            .hoverBox(hover)
    }
}
