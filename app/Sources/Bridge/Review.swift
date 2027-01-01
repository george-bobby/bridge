import AppKit
import SwiftUI

// MARK: - Changes (diff, commit, push, PR)

/// What the session's working folder changed, file by file, with the actions
/// you take on it: commit, push, open a PR; and the files it wrote outside
/// that checkout (server/written.js), each previewed (Viewer.swift).
struct ChangesView: View {
    @Environment(AppModel.self) var model
    let runId: String
    @StateObject private var status = Box(JSON.null)
    /// The git file shown (relative to the checkout), or "".
    @StateObject private var selected = Box("")
    /// The written file shown (absolute), or "".
    @StateObject private var picked = Box("")
    /// A git file as its diff or as the file (`preview`).
    @StateObject private var mode = Box("diff")
    @StateObject private var diff = Box("")
    @StateObject private var message = Box("")
    @StateObject private var busy = Box("")
    @StateObject private var collapsed = Box(Set<String>())
    /// Folders folded in the written files' trees, a set per section: two worktrees can each hold `src`.
    @StateObject private var outsideFolds = FoldSets()
    @AppStorage("changes.folds") private var foldsRaw = ""
    @StateObject private var failed = Box("")
    /// Snapshots (App.swift `changes-<ext>`): the written file with this extension opens first.
    @MainActor static var snapshotPick: String?

    var body: some View {
        let s = status.v
        VStack(spacing: 0) {
            topBar
            Hairline()
            if s.isNull && !failed.v.isEmpty {
                LoadError(title: "Couldn't read the changes", message: failed.v) { load() }
                    .frame(maxWidth: 460.z).padding(24.z).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if !s["repo"].bool && !s.isNull && s["written"].array.isEmpty {
                EmptyState(icon: "folder.badge.questionmark", title: "Not a git checkout", detail: "Files the session writes show here.")
            } else {
                // Side by side when there's room; stacked in a narrow split pane.
                GeometryReader { g in
                    if g.size.width >= 620.z {
                        HSplitView {
                            files.frame(minWidth: 240.z, idealWidth: 300.z, maxWidth: 380.z)
                            detail.frame(minWidth: 300.z, maxWidth: .infinity, maxHeight: .infinity)
                        }
                    } else {
                        VSplitView {
                            files.frame(width: g.size.width).frame(minHeight: 200.z, idealHeight: min(g.size.height * 0.45, 380.z), maxHeight: .infinity)
                            detail.frame(width: g.size.width).frame(minHeight: 160.z, maxHeight: .infinity)
                        }
                    }
                }
            }
        }
        .onAppear(perform: load)
        .onReload { _ in load() }
    }

    /// The branch and its counts; a plain folder's name and how many files it wrote.
    @ViewBuilder var topBar: some View {
        let s = status.v
        HStack(spacing: 8.z) {
            if s["repo"].bool || s.isNull {
                Image(systemName: "arrow.triangle.branch").foregroundStyle(T.text3)
                Text(s["branch"].nonEmpty ?? "—").font(T.mono(12)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.middle).layoutPriority(1).help(s["branch"].string)
                if s["unpushed"].int > 0 { Chip(text: "\(s["unpushed"].int) unpushed", icon: "arrow.up", tint: T.orange).fixedSize() }
                if s["behind"].int > 0 { Chip(text: "\(s["behind"].int) behind", icon: "arrow.down", tint: T.accent).fixedSize() }
                if !s.isNull { Text(verbatim: "\(s["files"].array.count) changed").font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1) }
            } else {
                Image(systemName: "folder").foregroundStyle(T.text3)
                Text(Viewer.short(s["dir"].string, home: s["home"].string)).font(T.mono(12)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.middle).layoutPriority(1).help(s["dir"].string)
                Text(verbatim: "\(s["written"].array.count) written").font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer()
        }
        .padding(.horizontal, 16.z).frame(height: 40.z)
    }

    var files: some View {
        let s = status.v
        return VStack(spacing: 0) {
            ScrollView {
                if s["repo"].bool {
                    if s["files"].array.isEmpty { Text("Nothing uncommitted").font(T.ui(12)).foregroundStyle(T.text3).padding(14.z).frame(maxWidth: .infinity, alignment: .leading) }
                    ChangeList(files: s["files"].array, selected: selected.v, collapsed: collapsed, root: s["dir"].string) { open($0) }
                        .padding(.vertical, 4.z)
                }
                if !s["written"].array.isEmpty { writtenList }
            }
            if s["repo"].bool {
                Hairline()
                actions
            }
        }
    }

    /// What it wrote elsewhere: in a checkout, a folding section for the rest
    /// and one for each other worktree of the repo; a plain folder's whole list.
    var writtenList: some View {
        let s = status.v
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(WrittenGroup.of(s["written"].array), id: \.key) { g in
                if s["repo"].bool { writtenSection(g) } else { writtenTree(g) }
            }
        }
    }

    @ViewBuilder func writtenSection(_ g: WrittenGroup) -> some View {
        let folded = isFolded(g.key)
        FoldHeader(title: g.title, name: g.name, help: g.help(home: status.v["home"].string), count: g.files.count, folded: folded) { toggleFold(g.key) }
        if !folded { writtenTree(g) }
    }

    /// Outside any worktree: a tree from `~`; in one: from its root (the
    /// server sends both real, so each file is under it; else shown whole).
    func writtenTree(_ g: WrittenGroup) -> some View {
        let home = status.v["home"].string
        let root = g.tree["path"].string
        let shown: (String) -> String = { root.isEmpty ? Viewer.short($0, home: home) : $0.hasPrefix(root + "/") ? String($0.dropFirst(root.count + 1)) : $0 }
        let full: (String) -> String = { root.isEmpty ? Viewer.full($0, home: home) : $0.hasPrefix("/") ? $0 : (root as NSString).appendingPathComponent($0) }
        let items = g.files.map { f in JSON(any: ["path": shown(f["path"].string), "kind": f["kind"].string]) }
        return ChangeList(files: items, selected: shown(picked.v), collapsed: outsideFolds.box(g.key), full: full) { pick(full($0)) }
            .padding(.vertical, 4.z)
    }

    /// The sections you folded or unfolded, per chat ("<run>\t<section>\t1" for folded); the rest follow `isFolded`'s default.
    var folds: [String: Bool] {
        var out: [String: Bool] = [:]
        for line in foldsRaw.split(separator: "\n") {
            guard let tab = line.lastIndex(of: "\t") else { continue }
            out[String(line[..<tab])] = line[line.index(after: tab)...] == "1"
        }
        return out
    }

    /// Folded unless you opened it, while the checkout has changes of its own:
    /// those are what the tab is about. With none, open, so a chat that only
    /// wrote elsewhere shows it.
    func isFolded(_ key: String) -> Bool {
        if Self.snapshotPick != nil { return false }
        return folds["\(runId)\t\(key)"] ?? !status.v["files"].array.isEmpty
    }

    /// A chat that's gone drops out of the list.
    func toggleFold(_ key: String) {
        let known = Set(model.sessions.map(\.id))
        var set = folds.filter { known.contains(String($0.key.prefix { $0 != "\t" })) }
        set["\(runId)\t\(key)"] = !isFolded(key)
        withAnimation(M.snappy) { foldsRaw = set.map { "\($0.key)\t\($0.value ? "1" : "0")" }.sorted().joined(separator: "\n") }
    }

    /// The written file's preview, or the git file's diff or preview.
    @ViewBuilder var detail: some View {
        if !picked.v.isEmpty {
            FileViewer(path: picked.v, home: status.v["home"].string)
        } else if !selected.v.isEmpty {
            VStack(spacing: 0) {
                HStack(spacing: 8.z) {
                    FileGlyph(name: selected.v, size: 16)
                    Text(selected.v).font(T.mono(11.5)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.head)
                    Spacer(minLength: 8.z)
                    IconTabs(items: [.init(id: "diff", icon: "plusminus", help: "Diff"), .init(id: "preview", icon: "eye", help: "Preview")], selection: $mode.v)
                }
                .padding(.horizontal, 12.z).frame(height: 36.z)
                Hairline()
                if mode.v == "preview" { FileViewer(path: (status.v["dir"].string as NSString).appendingPathComponent(selected.v), header: false) } else { diffView }
            }
        } else {
            diffView
        }
    }

    var diffView: some View {
        ScrollView(.vertical) { DiffText(diff: diff.v).padding(12.z) }
            .defaultScrollAnchor(.topLeading)
            .background(T.bg)
    }

    var actions: some View {
        let s = status.v
        let session = model.sessions.first { $0.id == runId }
        return VStack(alignment: .leading, spacing: 8.z) {
            LField(placeholder: "Commit message", text: $message.v) { commit() }
            // A narrow column puts the PR's button under the other two.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6.z) { commitButton(s); pushButton(s); prButton(session) }
                VStack(alignment: .leading, spacing: 6.z) {
                    HStack(spacing: 6.z) { commitButton(s); pushButton(s) }
                    prButton(session)
                }
            }
            ForEach(Array(s["commits"].array.prefix(3).enumerated()), id: \.offset) { _, c in
                HStack(spacing: 6.z) {
                    Text(c["sha"].string).font(T.mono(10.5)).foregroundStyle(T.text3).fixedSize()
                    Text(c["subject"].string).font(T.ui(11.5)).foregroundStyle(T.text2).lineLimit(1)
                    Spacer(minLength: 4.z)
                    Text(c["when"].string).font(T.ui(10.5)).foregroundStyle(T.text3).fixedSize()
                }
            }
        }
        .padding(12.z)
    }

    func commitButton(_ s: JSON) -> some View {
        Button(busy.v == "commit" ? "Committing…" : "Commit all") { commit() }
            .buttonStyle(LButton(.primary)).fixedSize()
            .disabled(!busy.v.isEmpty || s["files"].array.isEmpty || message.v.trimmingCharacters(in: .whitespaces).isEmpty)
    }

    func pushButton(_ s: JSON) -> some View {
        Button(busy.v == "push" ? "Pushing…" : "Push") { act("push") }
            .buttonStyle(LButton()).fixedSize()
            .disabled(!busy.v.isEmpty || s["unpushed"].int == 0 && !s["upstream"].string.isEmpty)
    }

    @ViewBuilder func prButton(_ session: Session?) -> some View {
        if let pr = session?.prUrl, !pr.isEmpty {
            Button { openURL(pr) } label: { Label("PR #\(session?.prNumber ?? "")", systemImage: "arrow.up.right") }.buttonStyle(LButton()).fixedSize()
        } else {
            Button(busy.v == "pr" ? "Opening…" : "Create PR") { act("pr") }.buttonStyle(LButton()).fixedSize().disabled(!busy.v.isEmpty)
        }
    }

    func load() {
        Task {
            do {
                status.v = try await API.get("/api/runs/\(API.q(runId))/changes")
                failed.v = ""
            } catch {
                failed.v = error.localizedDescription
            }
            guard selected.v.isEmpty, picked.v.isEmpty else { return }
            if let ext = Self.snapshotPick, let f = status.v["written"].array.first(where: { $0["path"].string.hasSuffix(".\(ext)") }) { return pick(f["path"].string) }
            if let first = status.v["files"].array.first?["path"].string { open(first) } else if let first = status.v["written"].array.first?["path"].string { pick(first) }
        }
    }

    func pick(_ path: String) {
        picked.v = path
        selected.v = ""
    }

    func open(_ path: String) {
        selected.v = path
        picked.v = ""
        diff.v = ""
        Task {
            let out = try? await API.get("/api/runs/\(API.q(runId))/diff?file=\(API.q(path))")
            if selected.v == path { diff.v = out?["diff"].string ?? "" }
        }
    }

    func commit() {
        let msg = message.v.trimmingCharacters(in: .whitespaces)
        guard !msg.isEmpty else { return }
        busy.v = "commit"
        Task {
            await model.act {
                self.status.v = try await API.post("/api/runs/\(API.q(self.runId))/commit", ["message": msg])
                self.message.v = ""
                self.model.say("Committed")
            }
            busy.v = ""
            load()
        }
    }

    func act(_ verb: String) {
        busy.v = verb
        Task {
            await model.act {
                let out = try await API.post("/api/runs/\(API.q(self.runId))/\(verb)")
                if verb == "pr" { self.model.say("Opened \(out["prUrl"].string)"); openURL(out["prUrl"].string) } else { self.model.say("Pushed") }
            }
            busy.v = ""
            load()
        }
    }
}

/// The written files by where they are: those outside any checkout of the
/// repo first, then one group per other worktree (`worktree` from
/// server/written.js), in the order the server listed them.
struct WrittenGroup {
    /// "outside", or the worktree's path.
    let key: String
    /// `{path, branch, main}`, or null outside.
    let tree: JSON
    var files: [JSON]

    static func of(_ written: [JSON]) -> [WrittenGroup] {
        var groups = [WrittenGroup(key: "outside", tree: .null, files: [])]
        for f in written {
            let key = f["worktree"]["path"].string
            if key.isEmpty { groups[0].files.append(f) } else if let i = groups.firstIndex(where: { $0.key == key }) { groups[i].files.append(f) } else { groups.append(WrittenGroup(key: key, tree: f["worktree"], files: [f])) }
        }
        return groups.filter { !$0.files.isEmpty }
    }

    var title: String { tree.isNull ? "Outside the checkout" : tree["main"].bool ? "Main checkout" : "Another worktree" }
    var name: String { tree.isNull ? "" : URL(fileURLWithPath: tree["path"].string).lastPathComponent }

    func help(home: String) -> String {
        if tree.isNull { return "Files the session wrote outside its git checkout" }
        let at = Viewer.short(tree["path"].string, home: home)
        return tree["branch"].string.isEmpty ? "\(at), detached" : "\(at), on branch \(tree["branch"].string)"
    }
}

/// One folded-folders set per key, made on first use; each set is what its tree observes.
final class FoldSets: ObservableObject {
    private var sets: [String: Box<Set<String>>] = [:]

    func box(_ key: String) -> Box<Set<String>> {
        if let b = sets[key] { return b }
        let b = Box(Set<String>())
        sets[key] = b
        return b
    }
}

/// A folding section of the Changes list, VS Code's way: chevron, title and count.
struct FoldHeader: View {
    let title: String
    var name = ""
    var help = ""
    let count: Int
    let folded: Bool
    let toggle: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: toggle) { label }
            .buttonStyle(Pressable())
            .hoverBox(hover)
            .help(help)
            .accessibilityValue(folded ? "Collapsed" : "Expanded")
    }

    var label: some View {
        HStack(spacing: 5.z) {
            Image(systemName: "chevron.right").font(T.ui(8.5, .bold)).foregroundStyle(T.text3)
                .rotationEffect(.degrees(folded ? 0 : 90)).frame(width: 10.z)
            Text(title.uppercased()).font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text2).lineLimit(1).fixedSize()
            if !name.isEmpty { Text(name).font(T.mono(11)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.middle) }
            Spacer(minLength: 4.z)
            Text(verbatim: "\(count)").font(T.ui(10, .semibold)).foregroundStyle(T.text2)
                .padding(.horizontal, 5.z).frame(minWidth: 16.z, minHeight: 16.z).background(Capsule().fill(T.selected))
        }
        .padding(.leading, 8.z).padding(.trailing, 10.z).frame(height: 28.z)
        .background(hover.v ? T.hover : Color.clear)
        .overlay(alignment: .top) { Hairline() }
        .contentShape(Rectangle())
    }
}

// MARK: - Changed files as a folder tree

/// A folder or a changed file in the tree. Folders that hold only one folder
/// fold into one row ("app/Sources/Bridge"), the way VS Code compacts them.
struct ChangeNode {
    let path: String
    let name: String
    var file: JSON? = nil
    var children: [ChangeNode] = []
    var count = 0

    /// Folders first, then files, each by name.
    static func tree(_ files: [JSON]) -> [ChangeNode] {
        final class Dir { var dirs: [String: Dir] = [:]; var files: [JSON] = [] }
        let root = Dir()
        for f in files {
            var d = root
            for part in f["path"].string.split(separator: "/").dropLast() {
                let k = String(part)
                if d.dirs[k] == nil { d.dirs[k] = Dir() }
                d = d.dirs[k]!
            }
            d.files.append(f)
        }
        func nodes(_ d: Dir, _ prefix: String) -> [ChangeNode] {
            let folders = d.dirs.keys.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.map { k -> ChangeNode in
                var name = k, path = prefix + k, sub = d.dirs[k]!
                while sub.files.isEmpty, sub.dirs.count == 1, let (k2, d2) = sub.dirs.first { name += "/" + k2; path += "/" + k2; sub = d2 }
                let kids = nodes(sub, path + "/")
                return ChangeNode(path: path, name: name, children: kids, count: kids.reduce(0) { $0 + ($1.file == nil ? $1.count : 1) })
            }
            let leaves = d.files.sorted { $0["path"].string.localizedStandardCompare($1["path"].string) == .orderedAscending }
                .map { ChangeNode(path: $0["path"].string, name: URL(fileURLWithPath: $0["path"].string).lastPathComponent, file: $0) }
            return folders + leaves
        }
        return nodes(root, "")
    }

    /// The visible rows, depth-first, skipping what's inside collapsed folders.
    static func rows(_ nodes: [ChangeNode], collapsed: Set<String>, depth: Int = 0) -> [(node: ChangeNode, depth: Int)] {
        nodes.flatMap { n -> [(node: ChangeNode, depth: Int)] in
            [(n, depth)] + (n.file == nil && !collapsed.contains(n.path) ? rows(n.children, collapsed: collapsed, depth: depth + 1) : [])
        }
    }
}

/// The Changes tree: chevrons, indent guides, file icons, +/− and the status letter.
struct ChangeList: View {
    let files: [JSON]
    let selected: String
    @ObservedObject var collapsed: Box<Set<String>>
    /// The checkout the paths are relative to, for each row's file menu.
    var root = ""
    /// The home `~` stands for, when the paths start with it instead.
    var home = ""
    /// A row's path as the file's own, when neither of those says it.
    var full: ((String) -> String)? = nil
    let open: (String) -> Void

    var body: some View {
        let rows = ChangeNode.rows(ChangeNode.tree(files), collapsed: collapsed.v)
        LazyVStack(spacing: 0) {
            ForEach(rows, id: \.node.path) { r in
                ChangeRow(node: r.node, depth: r.depth, selected: r.node.file != nil && r.node.path == selected, folded: collapsed.v.contains(r.node.path))
                    .onTapGesture {
                        if r.node.file != nil { open(r.node.path) } else { withAnimation(M.snappy) { collapsed.v.formSymmetricDifference([r.node.path]) } }
                    }
                    .contextMenu {
                        if let full { FileMenu(path: full(r.node.path)) } else if !home.isEmpty { FileMenu(path: Viewer.full(r.node.path, home: home)) } else if !root.isEmpty { FileMenu(path: (root as NSString).appendingPathComponent(r.node.path)) }
                    }
            }
        }
    }
}

struct ChangeRow: View {
    let node: ChangeNode
    let depth: Int
    let selected: Bool
    let folded: Bool
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(spacing: 5.z) {
            Image(systemName: "chevron.right").font(T.ui(8.5, .bold)).foregroundStyle(T.text3)
                .rotationEffect(.degrees(folded ? 0 : 90)).frame(width: 10.z)
                .opacity(node.file == nil ? 1 : 0)
            FileGlyph(name: node.path, folder: node.file == nil, size: 15)
            Text(node.name).font(T.ui(12.5)).foregroundStyle(node.file?["kind"].string == "deleted" ? T.text3 : T.text)
                .strikethrough(node.file?["kind"].string == "deleted", color: T.text3).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 4.z)
            if let f = node.file { stats(f) } else { Text(verbatim: "\(node.count)").font(T.ui(10.5, .medium)).foregroundStyle(T.text3) }
        }
        .padding(.leading, (8 + CGFloat(depth) * 14).z).padding(.trailing, 10.z)
        .frame(height: 24.z)
        .background(alignment: .leading) { guides }
        .background(selected ? T.selected : hover.v ? T.hover : Color.clear)
        .contentShape(Rectangle())
        .hoverBox(hover)
        .help(node.path)
    }

    /// VS Code's indent guides: a hairline under each ancestor's chevron.
    var guides: some View {
        HStack(spacing: 0) {
            ForEach(0..<depth, id: \.self) { _ in
                Rectangle().fill(T.line).frame(width: 1).padding(.leading, 12.5.z).frame(width: 14.z, alignment: .leading)
            }
        }
        .padding(.leading, 0)
    }

    func stats(_ f: JSON) -> some View {
        let kind = f["kind"].string
        return HStack(spacing: 5.z) {
            if f["additions"].int > 0 { Text(verbatim: "+\(f["additions"].int)").font(T.mono(10.5)).foregroundStyle(T.green) }
            if f["deletions"].int > 0 { Text(verbatim: "−\(f["deletions"].int)").font(T.mono(10.5)).foregroundStyle(T.red) }
            Text(kind == "added" ? "A" : kind == "deleted" ? "D" : kind == "renamed" ? "R" : "M")
                .font(T.mono(10.5, .bold)).foregroundStyle(kind == "added" ? T.green : kind == "deleted" ? T.red : T.yellow).frame(width: 12.z)
        }
    }
}

/// A unified diff, coloured line by line, selectable across lines.
struct DiffText: View {
    let diff: String
    var body: some View {
        if diff.isEmpty {
            Text("Pick a file").font(T.ui(12)).foregroundStyle(T.text3)
        } else {
            RichText(key: "unified|\(diff.hashValue)") { DiffText.render(diff) }
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    static func render(_ diff: String) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        let add = RichBlock(.band(NT.green.withAlphaComponent(0.08))), del = RichBlock(.band(NT.red.withAlphaComponent(0.08)))
        let lines = diff.split(separator: "\n", omittingEmptySubsequences: false).prefix(4000)
        for (i, line) in lines.enumerated() {
            let l = String(line)
            let header = l.hasPrefix("+++") || l.hasPrefix("---") || l.hasPrefix("diff ") || l.hasPrefix("index ")
            let color: NSColor = header ? NT.text3 : l.hasPrefix("@@") ? NT.accent : l.hasPrefix("+") ? NT.green : l.hasPrefix("-") ? NT.red : NT.text2
            let p = NSMutableParagraphStyle()
            p.lineBreakMode = .byCharWrapping
            p.lineSpacing = 1.5
            if !header && l.hasPrefix("+") { p.textBlocks = [add] } else if !header && l.hasPrefix("-") { p.textBlocks = [del] } else { p.headIndent = 0 }
            if !header && l.hasPrefix("@@") { p.paragraphSpacingBefore = i == 0 ? 0 : 6 }
            out.append(NSAttributedString(string: (l.isEmpty ? " " : l) + (i == lines.count - 1 ? "" : "\n"), attributes: [.font: font, .foregroundColor: color, .paragraphStyle: p]))
        }
        return out
    }
}

// MARK: - Inline edits and to-dos in the transcript

/// What an Edit / Write / MultiEdit step changed, read from its call: the
/// agent's own diff when it sent one (Cursor's `diff`), else the old and new
/// text (Claude's and Devin's), else the text it sent (Cursor's
/// `streamContent`), shown as that and never as lines it added. A Cursor edit
/// saved before its diff was kept has Cursor's answer as its result, cut at 900
/// characters: its diff when that ended inside them, else the text it sent,
/// whose call input may be cut mid-way too; a refusal (`failure`) in words.
struct EditChange: Hashable {
    enum Kind: Hashable { case removed, added, context, hunk, text }
    struct Line: Hashable {
        let kind: Kind
        let text: String
    }
    var file = ""
    var lines: [Line] = []
    /// Says what the lines are when they aren't a diff, or that there are none.
    var note = ""
    /// Lines left out: a count, or -1 when only the start was kept.
    var cut = 0
    var added: Int? = nil
    var removed: Int? = nil
    /// What a refused or failed edit's result says, when it was saved as Cursor's answer.
    var failure: String? = nil

    var isEmpty: Bool { lines.isEmpty && note.isEmpty }

    static func of(_ step: JSON, live: Bool) -> EditChange {
        let text = step["raw"].string
        let raw = JSON.parse(text: text)
        var c = EditChange()
        c.file = raw["file_path"].nonEmpty ?? step["detail"].string
        c.cut = raw["cut"].int
        if !raw["added"].isNull {
            c.added = raw["added"].int
            c.removed = raw["removed"].int
        }
        let result = step["result"].string
        c.failure = refusal(result, file: c.file)
        if !raw["diff"].isNull {
            c.lines = diff(raw["diff"].string)
            if c.lines.isEmpty && c.cut == 0 && (c.added ?? 0) + (c.removed ?? 0) == 0 { c.note = "No changes" }
            return c
        }
        c.lines = edits(raw)
        if !c.lines.isEmpty { return c }
        if result.hasPrefix("{\"success\":") {
            c.added = number("linesAdded", in: result)
            c.removed = number("linesRemoved", in: result)
            if let d = string("diffString", in: result), d.whole { c.lines = diff(d.text) }
            if !c.lines.isEmpty { return c }
            if c.added == 0 && c.removed == 0 && !result.contains("\"diffString\":") {
                c.note = "No changes"
                return c
            }
        }
        var sent = (text: raw["streamContent"].string, whole: true)
        if raw.isNull, let s = string("streamContent", in: text) { sent = s }
        guard !sent.text.isEmpty else { return c }
        c.lines = sent.text.split(separator: "\n", omittingEmptySubsequences: false).map { Line(kind: .text, text: String($0)) }
        if !sent.whole { c.cut = -1 }
        c.note = note(c.failure == nil ? step["ok"] : .bool(false), live: live)
        return c
    }

    /// Cursor's answer for an edit that didn't go through, in its own words.
    static func refusal(_ result: String, file: String) -> String? {
        guard result.hasPrefix("{\""), !result.hasPrefix("{\"success\":") else { return nil }
        let kind = String(result.dropFirst(2).prefix { $0 != "\"" })
        let said = string("error", in: result)?.text ?? ""
        switch kind {
        case "rejected":
            let why = string("reason", in: result)?.text ?? ""
            return why.isEmpty ? "Rejected" : "Rejected: \(why)"
        case "error": return said.isEmpty ? "Failed" : said
        case "writePermissionDenied": return said.isEmpty ? "Permission denied writing \(file)" : said
        case "readPermissionDenied": return "Permission denied reading \(file)"
        case "fileNotFound": return "File not found: \(file)"
        default: return nil
        }
    }

    /// What the text an agent sent is, by how its call went.
    static func note(_ ok: JSON, live: Bool) -> String {
        if ok == .bool(false) { return "The text the agent sent" }
        if !ok.isNull { return "The text the agent sent; its diff wasn't kept" }
        return live ? "The text the agent is sending" : "The text the agent sent; the edit never finished"
    }

    /// Claude's Edit and MultiEdit (old and new text) and Write (content): every
    /// line, signed; an empty side (a new file) adds nothing.
    static func edits(_ raw: JSON) -> [Line] {
        var pairs: [(String, String)] = []
        if !raw["edits"].array.isEmpty {
            pairs = raw["edits"].array.map { ($0["old_string"].string, $0["new_string"].string) }
        } else if !raw["old_string"].isNull || !raw["new_string"].isNull {
            pairs = [(raw["old_string"].string, raw["new_string"].string)]
        } else if !raw["content"].isNull {
            pairs = [("", raw["content"].string)]
        }
        func split(_ s: String) -> [String] { s.isEmpty ? [] : s.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) }
        return pairs.flatMap { p -> [Line] in
            split(p.0).map { Line(kind: .removed, text: $0) } + split(p.1).map { Line(kind: .added, text: $0) }
        }
    }

    /// A unified diff's lines from its first hunk on (its file header is the
    /// step's file); "\ No newline at end of file" left out.
    static func diff(_ d: String) -> [Line] {
        var all = d.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if all.last == "" { all.removeLast() }
        if let at = all.firstIndex(where: { $0.hasPrefix("@@") }) {
            all = Array(all[at...])
        } else if all.count >= 2, all[0].hasPrefix("--- "), all[1].hasPrefix("+++ ") {
            all = Array(all.dropFirst(2))
        }
        return all.compactMap { l -> Line? in
            let rest = String(l.dropFirst())
            if l.hasPrefix("@@") { return Line(kind: .hunk, text: l) }
            if l.hasPrefix("\\") { return nil }
            if l.hasPrefix("+") { return Line(kind: .added, text: rest) }
            if l.hasPrefix("-") { return Line(kind: .removed, text: rest) }
            return Line(kind: .context, text: l.hasPrefix(" ") ? rest : l)
        }
    }

    /// A whole number under `key` in JSON text cut anywhere.
    static func number(_ key: String, in text: String) -> Int? {
        guard let r = text.range(of: "\"\(key)\":") else { return nil }
        return Int(text[r.upperBound...].prefix { $0.isASCII && $0.isNumber })
    }

    /// The string under `key` in JSON text cut anywhere: up to its closing
    /// quote (`whole`), or as far as the text goes.
    static func string(_ key: String, in text: String) -> (text: String, whole: Bool)? {
        guard let start = text.range(of: "\"\(key)\":\"")?.upperBound else { return nil }
        var out = String.UnicodeScalarView()
        var it = text[start...].unicodeScalars.makeIterator()
        var high: UInt32? = nil
        while let c = it.next() {
            if c == "\"" { return (String(out), true) }
            if c != "\\" {
                out.append(c)
                continue
            }
            guard let e = it.next() else { break }
            switch e {
            case "n": out.append("\n")
            case "t": out.append("\t")
            case "r": out.append("\r")
            case "b": out.append("\u{8}")
            case "f": out.append("\u{C}")
            case "u":
                var digits = ""
                while digits.unicodeScalars.count < 4, let h = it.next() { digits.unicodeScalars.append(h) }
                guard digits.unicodeScalars.count == 4, let v = UInt32(digits, radix: 16) else { return (String(out), false) }
                if let h = high, (0xDC00...0xDFFF).contains(v), let s = Unicode.Scalar(0x10000 + ((h - 0xD800) << 10) + (v - 0xDC00)) {
                    out.append(s)
                    high = nil
                    continue
                }
                high = (0xD800...0xDBFF).contains(v) ? v : nil
                if high == nil { out.append(Unicode.Scalar(v) ?? "\u{FFFD}") }
            default: out.append(e)
            }
        }
        return (String(out), false)
    }
}

/// An edit step's change under its row: the file, then its lines, selectable;
/// long ones fold to a few lines with a toggle for the rest.
struct EditPreview: View {
    let change: EditChange
    @StateObject private var all = Box(false)
    private let folded = 14

    var body: some View {
        let lines = change.lines
        let shown = all.v ? lines : Array(lines.prefix(folded))
        VStack(alignment: .leading, spacing: 0) {
            if !change.file.isEmpty { file }
            if !change.note.isEmpty { quiet(change.note).padding(.bottom, shown.isEmpty ? 6.z : 0) }
            if !shown.isEmpty {
                RichText(key: "edit|\(shown.count)|\(change.hashValue)") { EditPreview.render(shown) }
                    .padding(.vertical, 4.z)
            }
            if lines.count > folded { toggle(lines.count) }
            if change.cut != 0 { quiet(change.cut < 0 ? "The rest wasn't kept" : change.cut == 1 ? "1 more line wasn't kept" : "\(change.cut) more lines weren't kept").padding(.vertical, 5.z).overlay(alignment: .top) { Hairline() } }
        }
        .background(RoundedRectangle(cornerRadius: 6.z).fill(T.bg))
        .clipShape(RoundedRectangle(cornerRadius: 6.z))
    }

    /// The file: its name, then the folder it's in.
    var file: some View {
        let path = change.file as NSString
        let folder = (path.deletingLastPathComponent as NSString).abbreviatingWithTildeInPath
        return HStack(spacing: 6.z) {
            FileGlyph(name: change.file, size: 14)
            Text(path.lastPathComponent).font(T.ui(12, .medium)).foregroundStyle(T.text).lineLimit(1).layoutPriority(1)
            Text(folder).font(T.ui(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.head)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10.z).frame(height: 26.z)
        .help(change.file)
    }

    func quiet(_ text: String) -> some View {
        Text(text).font(T.ui(11)).foregroundStyle(T.text3).padding(.horizontal, 10.z).frame(maxWidth: .infinity, alignment: .leading)
    }

    func toggle(_ count: Int) -> some View {
        Button { withAnimation(M.snappy) { all.v.toggle() } } label: {
            HStack(spacing: 5.z) {
                Image(systemName: all.v ? "chevron.up" : "chevron.down").font(T.ui(8.5, .bold))
                Text(all.v ? "Show less" : "Show all \(count) lines").font(T.ui(11, .medium))
            }
            .foregroundStyle(T.text3).padding(.horizontal, 10.z).frame(maxWidth: .infinity, alignment: .leading).frame(height: 24.z)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .top) { Hairline() }
    }

    static func render(_ lines: [EditChange.Line]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        let red = RichBlock(.band(NT.red.withAlphaComponent(0.08))), green = RichBlock(.band(NT.green.withAlphaComponent(0.08))), plain = RichBlock(.band(.clear))
        for (i, l) in lines.enumerated() {
            let p = NSMutableParagraphStyle()
            p.lineBreakMode = .byCharWrapping
            var sign = "  ", color = NT.text2, block = plain
            switch l.kind {
            case .removed: (sign, color, block) = ("- ", NT.red, red)
            case .added: (sign, color, block) = ("+ ", NT.green, green)
            case .context: break
            case .hunk:
                (sign, color) = ("", NT.text3)
                if i > 0 { p.paragraphSpacingBefore = 6 }
            case .text: sign = ""
            }
            p.textBlocks = [block]
            out.append(NSAttributedString(string: "\(sign)\(l.text)\(i == lines.count - 1 ? "" : "\n")", attributes: [.font: font, .foregroundColor: color, .paragraphStyle: p]))
        }
        return out
    }
}

/// TodoWrite (Claude) and update_plan (Codex) as a checklist.
struct TodoList: View {
    let raw: JSON
    var body: some View {
        let items = raw["todos"].array.isEmpty ? raw["plan"].array : raw["todos"].array
        VStack(alignment: .leading, spacing: 4.z) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, t in
                let st = t["status"].string
                HStack(spacing: 8.z) {
                    Image(systemName: st == "completed" ? "checkmark.circle.fill" : st == "in_progress" ? "circle.dotted.circle" : "circle")
                        .font(T.ui(11)).foregroundStyle(st == "completed" ? T.accent : st == "in_progress" ? T.yellow : T.text3)
                    Text(t["content"].nonEmpty ?? t["step"].string).font(T.ui(12.5))
                        .foregroundStyle(st == "completed" ? T.text3 : T.text).strikethrough(st == "completed", color: T.text3)
                }
            }
        }
        .padding(10.z)
        .background(RoundedRectangle(cornerRadius: 7.z).fill(T.raised.opacity(0.45)))
    }
}

// MARK: - Slash commands

extension AppModel {
    func loadCommands(for runId: String, refresh: Bool = false) async {
        commands = (try? await API.get("/api/commands?runId=\(API.q(runId))\(refresh ? "&refresh=1" : "")"))?["commands"].array ?? []
    }
}
