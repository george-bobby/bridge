import AppKit
import SwiftUI

// MARK: - Memory

/// The shared memory every agent reads, in two tabs in the header
/// (`model.memoryTab`): Requests, every project's proposals waiting on you,
/// and Memories, one project's (`model.memoryProject`) MEMORY.md index and
/// topic files plus its proposals, which become memories only when approved.
/// Pick that project in the header.
struct MemoryView: View {
    @Environment(AppModel.self) var model
    @StateObject private var projectOpen = Box(false)
    @StateObject private var list = Box(JSON.null)
    /// "m:<file>" for a memory, "p:<file>" for a proposal.
    @StateObject private var selected = Box("")
    @StateObject private var text = Box("")
    @StateObject private var saved = Box("")
    @StateObject private var loading = Box(false)
    @StateObject private var failed = Box("")
    /// The project whose memories are loaded: `model.memoryProject` once any unsaved edits are settled.
    @StateObject private var shown = Box("")

    var name: String { String(selected.v.dropFirst(2)) }
    var isProposal: Bool { selected.v.hasPrefix("p:") }
    var dirty: Bool { text.v != saved.v && !selected.v.isEmpty }
    var loaded: Bool { !shown.v.isEmpty && list.v["project"].string == shown.v }

    var body: some View {
        VStack(spacing: 0) {
            header
            if model.memoryTab == "requests" { requests } else { memories }
        }
        .onAppear { if model.project(model.memoryProject) == nil { model.memoryProject = model.projectFilter ?? AppModel.rootId } }
        .onChange(of: model.memoryProject, initial: true) { follow(model.memoryProject) }
        .task(id: shown.v) {
            guard !shown.v.isEmpty else { return }
            await reload()
            pick()
        }
        .onChange(of: model.memorySelect) { if loaded { pick() } }
        .onChange(of: model.memoryProposals) { Task { await reload() } }
        .onReload { _ in await reload() }
    }

    var header: some View {
        PageHeader(title: "Memory", icon: "book.closed") {
            LinkButton("Rules for every project") { model.openSettings(.rules) }
                .help("Settings › Rules")
            if model.memoryTab == "memories" {
                projectPicker
                actions
                IconButton(icon: "folder", help: "Reveal in Finder") { if let d = list.v["dir"].nonEmpty { showFolder(d) } }
            }
            SlidingTabs(tabs: [
                .init(id: "requests", label: "Requests", count: model.memoryProposals.count),
                .init(id: "memories", label: "Memories"),
            ], selection: Binding(get: { model.memoryTab }, set: switchTab))
        }
    }

    @ViewBuilder var requests: some View {
        if model.memoryProposals.isEmpty {
            EmptyState(icon: "book.closed", title: "No memory requests") {
                Button { projectOpen.v.toggle() } label: { Label("View project", systemImage: "folder") }
                    .buttonStyle(LButton())
                    .popover(isPresented: $projectOpen.v, arrowEdge: .bottom) { projectPanel }
            }
        } else {
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(model.memoryProposals, id: \.self) { MemoryProposalRow(p: $0).transition(.opacity) }
                }
                .padding(.bottom, 14)
            }
        }
    }

    var memories: some View {
        HStack(spacing: 0) {
            sidebar.frame(width: 300)
            Rectangle().fill(T.line).frame(width: 1)
            editor
        }
    }

    var projectPicker: some View {
        Button { projectOpen.v.toggle() } label: {
            PickerChip(text: model.project(model.memoryProject)?.name ?? "Project", open: projectOpen.v) {
                if let p = model.project(model.memoryProject) { ProjectBadge(project: p, size: 14) }
            }
        }
        .buttonStyle(Pressable())
        .popover(isPresented: $projectOpen.v, arrowEdge: .bottom) { projectPanel }
    }

    /// Picking a project shows its memories.
    var projectPanel: some View {
        ProjectPanel(current: model.memoryProject) { id in projectOpen.v = false; switchProject(id); model.memoryTab = "memories" } add: { projectOpen.v = false; model.addProject() }
            .environment(model)
    }

    @ViewBuilder var actions: some View {
        if !selected.v.isEmpty && !loading.v {
            if isProposal {
                Button("Discard") { discard() }.buttonStyle(LButton(.danger))
                Button("Approve") { approve() }.buttonStyle(LButton(.primary)).keyboardShortcut("s")
            } else {
                if dirty {
                    Button("Revert") { text.v = saved.v }.buttonStyle(LButton())
                    Button("Save") { save() }.buttonStyle(LButton(.primary)).keyboardShortcut("s")
                }
                if name != "MEMORY.md" { IconButton(icon: "trash", help: "Delete this memory") { delete() } }
            }
        }
    }

    var sidebar: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                let proposals = list.v["proposals"].array
                if !proposals.isEmpty {
                    SectionLabel(text: "Proposed", count: proposals.count)
                    ForEach(proposals, id: \.self) { row($0, key: "p:") }
                    SectionLabel(text: "Memories")
                }
                if !list.v.isNull && list.v["files"].array.isEmpty {
                    Text("No memories yet").font(T.ui(12)).foregroundStyle(T.text3).padding(16)
                }
                ForEach(list.v["files"].array, id: \.self) { row($0, key: "m:") }
            }
        }
    }

    func row(_ f: JSON, key: String) -> some View {
        let file = f["name"].string
        return HoverRow(selected: selected.v == key + file, height: 46) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(f["title"].nonEmpty ?? file).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
                    if key == "p:" { Chip(text: f["updates"].bool ? "update" : "new") }
                    if !f["type"].string.isEmpty { Chip(text: f["type"].string) }
                }
                Text(f["desc"].nonEmpty ?? file).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onTapGesture { open(key + file) }
    }

    @ViewBuilder var editor: some View {
        if selected.v.isEmpty {
            EmptyState(icon: "book.closed", title: "Pick a memory")
        } else if !failed.v.isEmpty {
            LoadError(title: "Couldn't open \(name)", message: failed.v) { read(selected.v) }
                .padding(18).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        } else {
            TextEditor(text: $text.v)
                .font(T.mono(12.5))
                .scrollContentBackground(.hidden)
                .padding(18)
                .disabled(loading.v)
                .opacity(loading.v ? 0.5 : 1)
        }
    }

    var q: String { "project=\(API.q(shown.v))" }

    func reload() async {
        let project = shown.v
        let out = (try? await API.get("/api/memory?\(q)")) ?? .null
        guard project == shown.v else { return }
        list.v = out.isNull ? .obj(["project": .str(project), "files": .arr([]), "proposals": .arr([])]) : out
    }

    /// Another project picked from outside the page (its menu, Edit on a
    /// request): unsaved edits ask first, and Keep editing stays where it was.
    func follow(_ id: String) {
        guard !id.isEmpty, id != shown.v else { return }
        if dirty && !confirmDiscard(name) {
            model.memoryProject = shown.v
            model.memorySelect = ""
            return
        }
        clear()
        list.v = .null
        shown.v = id
    }

    /// Edit on a request: open that proposal once, after its project's list.
    func pick() {
        guard !model.memorySelect.isEmpty else { return }
        let key = model.memorySelect
        model.memorySelect = ""
        open(key)
    }

    /// Asks before throwing away unsaved edits; true when it's fine to move on.
    func leave() -> Bool { !dirty || confirmDiscard(name) }

    func clear() { selected.v = ""; text.v = ""; saved.v = "" }

    /// Leaving Memories with unsaved edits asks first, then reverts them.
    func switchTab(_ tab: String) {
        guard tab != model.memoryTab else { return }
        if model.memoryTab == "memories" {
            guard leave() else { return }
            text.v = saved.v
        }
        model.memoryTab = tab
    }

    func switchProject(_ id: String) {
        guard id != model.memoryProject, leave() else { return }
        clear()
        model.memoryProject = id
    }

    /// The buffer always belongs to the file it was read from: a read is
    /// applied only if that file is still selected, and editing waits for it.
    func open(_ key: String) {
        guard key != selected.v, leave() else { return }
        selected.v = key
        read(key)
    }

    func read(_ key: String) {
        loading.v = true
        failed.v = ""
        let proposed = key.hasPrefix("p:") ? "&proposed=1" : ""
        Task {
            do {
                let f = try await API.get("/api/memory/file?name=\(API.q(String(key.dropFirst(2))))\(proposed)&\(q)")
                guard selected.v == key else { return }
                text.v = f["text"].string
                saved.v = text.v
                loading.v = false
            } catch {
                if selected.v == key { failed.v = error.localizedDescription }
            }
        }
    }

    func post(_ verb: String, _ extra: [String: String] = [:], done: String, keep: Bool = false) {
        let file = name
        var body = ["name": file, "project": shown.v]
        body.merge(extra) { $1 }
        Task {
            await model.act {
                try await API.post("/api/memory/\(verb)", body)
                if keep { if self.name == file { self.saved.v = body["text"] ?? "" } } else { self.clear() }
                await self.reload()
                self.model.say("\(done) \(file)")
            }
        }
    }

    func save() { guard !loading.v, !name.isEmpty else { return }; post("file", ["text": text.v], done: "Saved", keep: true) }
    func approve() { post("approve", ["text": text.v], done: "Approved") }
    func discard() { post("discard", done: "Discarded") }

    func delete() {
        let a = NSAlert()
        a.messageText = "Delete \(name)?"
        a.informativeText = "Every agent stops seeing it. This can't be undone."
        a.addButton(withTitle: "Delete")
        a.addButton(withTitle: "Cancel")
        if a.runModal() == .alertFirstButtonReturn { post("delete", done: "Deleted") }
    }
}

/// A memory an agent proposed: what it says, its project, and anything that
/// makes it not worth approving as is. Approve keeps it as written; Edit opens
/// it in its project's Memories.
struct MemoryProposalRow: View {
    @Environment(AppModel.self) var model
    let p: JSON
    @StateObject private var busy = Box(false)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            summary
            controls
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(T.raised.opacity(0.45)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(T.line, lineWidth: 1))
        .padding(.horizontal, 20).padding(.top, 14)
        .disabled(busy.v)
    }

    var summary: some View {
        VStack(alignment: .leading, spacing: 8) {
            chips
            Text(inline(p["desc"].nonEmpty ?? p["title"].string)).font(T.ui(14, .semibold)).foregroundStyle(T.text)
                .fixedSize(horizontal: false, vertical: true)
            if let body = p["body"].nonEmpty {
                Text(body).font(T.mono(11.5)).foregroundStyle(T.text2).lineLimit(6)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 6).fill(T.panel))
            }
            if let issue = p["problem"].nonEmpty { Label(issue, systemImage: "exclamationmark.triangle.fill").font(T.ui(12)).foregroundStyle(T.orange) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { edit() }
        .help("Open it in its project's memories")
    }

    var chips: some View {
        HStack(spacing: 8) {
            Chip(text: p["updates"].bool ? "Update" : "New", icon: "book.closed.fill", tint: T.accent)
            if let type = p["type"].nonEmpty { Chip(text: type) }
            Text(verbatim: "\(p["projectName"].nonEmpty ?? p["project"].string) · \(p["name"].string)").font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
            Spacer()
            Text(Fmt.ago(p["mtime"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
        }
    }

    var controls: some View {
        HStack(spacing: 8) {
            Button("Discard") { decide(false) }.buttonStyle(LButton(.danger))
            Button("Approve") { decide(true) }.buttonStyle(LButton(p["problem"].nonEmpty == nil ? .primary : .secondary))
            Spacer()
            Button { edit() } label: { Label("Edit", systemImage: "pencil") }.buttonStyle(LButton()).help("Edit it first, then approve")
        }
    }

    func edit() { model.openMemory(p["project"].string, proposal: p["name"].string) }

    func decide(_ approve: Bool) {
        busy.v = true
        Task { await model.decideMemory(p, approve: approve); busy.v = false }
    }
}

// MARK: - Command menu (⌘K)

struct PaletteItem: Identifiable {
    let id: String
    let icon: AnyView
    let title: String
    /// Side text, only where it tells results apart: a session's key and
    /// snippet, a PR's repo, an issue's key, a transcript hit.
    var detail: String = ""
    var hint: String = ""
    var group: String = "Actions"
    /// More words it's found by, not shown (a setting's search words, what a command is about).
    var words: String = ""
    let run: () -> Void
}

/// ⌘K: one field for commands, sessions, PRs, issues and transcript search,
/// grouped like Linear's and Raycast's, keyboard first.
struct CommandPalette: View {
    @Environment(AppModel.self) var model
    @StateObject private var query = Box("")
    @StateObject private var sel = Box(0)
    @StateObject private var hits = Box([JSON]())
    @StateObject private var searching = Box(false)
    @FocusState private var focused: Bool

    static let groups = ["Suggestions", "Actions", "Go to", "Settings", "Sessions", "Schedules", "Pull requests", "Issues", "Transcripts"]

    var body: some View {
        let items = results
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                field
                Hairline()
                list(items)
                Hairline()
                footer(items.count)
            }
            .frame(width: 680)
            .floatingPanel(radius: 16)
            .padding(.top, 96)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onAppear {
            focused = true
            // Dev aid: BRIDGE_SNAPSHOT_PALETTE_QUERY=theme snapshots a search.
            if let q = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_PALETTE_QUERY"], ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_DIR"] != nil { query.v = q }
        }
        .onKeyPress(.downArrow) { move(1, items.count); return .handled }
        .onKeyPress(.upArrow) { move(-1, items.count); return .handled }
        .onKeyPress(.escape) { if query.v.isEmpty { close() } else { query.v = "" }; return .handled }
        .onKeyPress(keys: ["n", "p"], phases: .down) { k in
            guard k.modifiers == .control else { return .ignored }
            move(k.characters == "n" ? 1 : -1, items.count); return .handled
        }
        .onChange(of: query.v) { sel.v = 0; search() }
    }

    var field: some View {
        HStack(spacing: 12) {
            Image(systemName: "magnifyingglass").font(.system(size: 15, weight: .medium))
                .foregroundStyle(query.v.isEmpty ? T.text3 : T.text2)
            TextField("", text: $query.v, prompt: Text("Search or type a command…").foregroundStyle(T.text3))
                .textFieldStyle(.plain).font(T.ui(16)).focused($focused)
                .onSubmit { pick(results) }
            if searching.v { ProgressView().controlSize(.small) }
            if !query.v.isEmpty {
                Button { query.v = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(.system(size: 13)).foregroundStyle(T.text3)
                }
                .buttonStyle(.plain).help("Clear")
            }
            Kbd(keys: "esc")
        }
        .padding(.horizontal, 18).frame(height: 56)
    }

    func list(_ items: [PaletteItem]) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { i, it in
                        if i == 0 || items[i - 1].group != it.group {
                            Text(it.group).font(T.ui(11, .semibold)).foregroundStyle(T.text3)
                                .padding(.horizontal, 12).padding(.top, i == 0 ? 6 : 14).padding(.bottom, 5)
                        }
                        PaletteRow(item: it, query: query.v, selected: i == sel.v)
                            .onTapGesture { sel.v = i; pick(items) }
                            .onHover { if $0 { sel.v = i } }
                            .id(it.id)
                    }
                    if items.isEmpty { empty }
                }
                .padding(.horizontal, 8).padding(.vertical, 6)
            }
            .scrollIndicators(.never)
            .frame(maxHeight: 420)
            .fixedSize(horizontal: false, vertical: true)
            .onChange(of: sel.v) { if items.indices.contains(sel.v) { proxy.scrollTo(items[sel.v].id) } }
        }
    }

    var empty: some View {
        VStack(spacing: 8) {
            Image(systemName: "text.magnifyingglass").font(.system(size: 22, weight: .light)).foregroundStyle(T.text3)
            Text(query.v.count < 3 ? "Keep typing to search transcripts" : searching.v ? "Searching transcripts…" : "No results for \u{201C}\(query.v)\u{201D}")
                .font(T.ui(13, .medium)).foregroundStyle(T.text2)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 34)
    }

    func footer(_ count: Int) -> some View {
        HStack(spacing: 14) {
            hintKey("↑↓", "Navigate")
            hintKey("↩", "Open")
            hintKey("esc", query.v.isEmpty ? "Close" : "Clear")
            Spacer()
            Text(verbatim: count == 1 ? "1 result" : "\(count) results").font(T.ui(11.5)).foregroundStyle(T.text3).monospacedDigit()
        }
        .padding(.horizontal, 16).frame(height: 36)
        .background(T.bg.opacity(0.35))
    }

    func hintKey(_ k: String, _ label: String) -> some View {
        HStack(spacing: 6) { Kbd(keys: k); Text(label).font(T.ui(11.5)).foregroundStyle(T.text3) }
    }

    func move(_ d: Int, _ n: Int) {
        guard n > 0 else { return }
        sel.v = (sel.v + d + n) % n
    }

    func close() { model.paletteOpen = false }

    func pick(_ items: [PaletteItem]) {
        guard items.indices.contains(sel.v) else { return }
        let it = items[sel.v]
        close()
        it.run()
    }

    func search() {
        let q = query.v.trimmingCharacters(in: .whitespaces)
        guard q.count >= 3 else { hits.v = []; searching.v = false; return }
        searching.v = true
        Task {
            try? await Task.sleep(nanoseconds: 160_000_000)
            guard q == query.v.trimmingCharacters(in: .whitespaces) else { return }
            let out = (try? await API.get("/api/search?q=\(API.q(q))"))?["hits"].array ?? []
            // A slower answer to an older query never replaces a newer one.
            guard q == query.v.trimmingCharacters(in: .whitespaces) else { return }
            hits.v = out
            searching.v = false
        }
    }

    var results: [PaletteItem] {
        let q = query.v.lowercased().trimmingCharacters(in: .whitespaces)
        func sym(_ s: String, _ c: Color = T.text2) -> AnyView { AnyView(Image(systemName: s).font(.system(size: 12, weight: .medium)).foregroundStyle(c)) }
        func k(_ id: String) -> String { KeyMap.shared.label(id) }
        var all: [PaletteItem] = [
            PaletteItem(id: "new", icon: sym("square.and.pencil"), title: "New task", hint: k("new-task"), group: "Suggestions") { model.compose(in: model.contextProject) },
            PaletteItem(id: "import", icon: sym("square.and.arrow.down.on.square"), title: "Import chat", hint: k("import"), group: "Suggestions", words: "claude code codex cursor devin history") { model.openImport() },
            PaletteItem(id: "project", icon: sym("folder.badge.plus"), title: "Add a project…") { model.addProject() },
            PaletteItem(id: "reload", icon: sym("arrow.clockwise"), title: "Reload page", hint: k("reload"), words: "refresh") { Task { await model.reload(fresh: false) } },
            PaletteItem(id: "reload-fresh", icon: sym("arrow.triangle.2.circlepath"), title: "Reload page without cache", hint: k("reload-fresh"), words: "refresh hard force cache") { Task { await model.reload(fresh: true) } },
            PaletteItem(id: "orchestrator", icon: sym("point.3.connected.trianglepath.dotted", T.purple), title: "Ask the orchestrator", hint: k("orchestrator"), group: "Suggestions", words: "panel composer") { model.showOrchestrator() },
            PaletteItem(id: "brief", icon: sym(ChatAsks.summaryIcon), title: "Ask for a summary", hint: k("brief"), group: "Suggestions", words: "orchestrator summary brief digest status where it stands now catch up last 8 hours") { model.quickAsk() },
        ]
        if model.explainTarget != nil {
            all.append(PaletteItem(id: "explain", icon: sym("text.magnifyingglass"), title: "Explain this chat", hint: k("explain"), words: "orchestrator explain plain words what is it pr fix") { model.quickAsk(explain: true) })
        }
        all.append(PaletteItem(id: "term-toggle", icon: sym("terminal"), title: "Toggle terminal", hint: k("terminal"), group: "Suggestions") { ConsoleStore.shared.toggle() })
        all.append(PaletteItem(id: "term-new", icon: sym("plus.rectangle"), title: "New terminal", hint: k("new-terminal")) { ConsoleStore.shared.add(model.contextFolder) })
        all.append(PaletteItem(id: "panel", icon: sym("rectangle.bottomthird.inset.filled"), title: "Toggle panel", hint: k("terminal-panel")) { ConsoleStore.shared.togglePanel() })
        if !ConsoleStore.shared.shells.isEmpty {
            all.append(PaletteItem(id: "term-kill", icon: sym("trash"), title: "Kill the active terminal") { ConsoleStore.shared.kill() })
            all.append(PaletteItem(id: "term-max", icon: sym("arrow.up.left.and.arrow.down.right"), title: "Maximize panel size") { ConsoleStore.shared.show(); ConsoleStore.shared.toggleMaximized() })
        }
        all.append(PaletteItem(id: "sidebar", icon: sym("sidebar.left"), title: "Toggle sidebar", hint: k("sidebar")) { model.toggleSidebar() })
        for n in navOrder where model.routeLive(n.route) {
            all.append(PaletteItem(id: "go-\(n.label)", icon: AnyView(NavIcon(icon: n.icon, size: 12).foregroundStyle(T.text2)), title: n.label, hint: k(Hotkey.navId(n.label)), group: "Go to") { model.navigate(n.route) })
        }
        all.append(PaletteItem(id: "go-settings", icon: sym("gearshape"), title: "Settings", hint: k("settings"), group: "Go to") { model.navigate(.settings) })
        all.append(PaletteItem(id: "go-docs", icon: sym("book"), title: "User guide", group: "Go to", words: "docs documentation help changelog") { model.openDocs() })
        all.append(PaletteItem(id: "update", icon: sym("arrow.down.circle"), title: "Check for updates", words: "update version release relaunch") { model.checkForUpdates() })
        all.append(PaletteItem(id: "board-view", icon: sym("rectangle.split.3x1"), title: "Sessions as a board", group: "Go to") { model.route = .board })
        all.append(PaletteItem(id: "list-view", icon: sym("list.bullet"), title: "Sessions as a list", group: "Go to") { model.showArchived = false; model.route = .sessions })
        all.append(PaletteItem(id: "archived-view", icon: sym("archivebox"), title: "Archived sessions", group: "Go to") { model.showArchived = true; model.route = .sessions })
        for a in ["light", "dark", "system"] where a != model.appearance {
            all.append(PaletteItem(id: "theme-\(a)", icon: sym(a == "light" ? "sun.max" : a == "dark" ? "moon" : "circle.lefthalf.filled"), title: "Theme: \(a.capitalized)", words: "appearance mode") { model.appearance = a })
        }
        if case .session(let id) = model.route {
            all.append(PaletteItem(id: "split", icon: sym("rectangle.split.2x1"), title: "Split right", hint: k("split")) { model.splitRight() })
            all.append(PaletteItem(id: "details", icon: sym("sidebar.right"), title: "Toggle details", hint: k("details")) { model.toggleDetails() })
            if let s = model.sessions.first(where: { $0.id == id }) {
                all.append(PaletteItem(id: "pin", icon: sym(s.pinned ? "star.slash" : "star"), title: s.pinned ? "Unpin from sidebar" : "Pin to sidebar") { Task { await model.setPinned(id, !s.pinned) } })
                if model.isLive(s) {
                    all.insert(PaletteItem(id: "stop", icon: sym("stop.circle", T.red), title: "Stop the running turn", hint: k("stop"), group: "Suggestions") { Task { await model.stop(id) } }, at: 0)
                }
            }
            all.append(PaletteItem(id: "web", icon: sym("globe"), title: "New browser tab", hint: k("browser-tab")) { model.openBrowser(id, url: "") })
            all.append(PaletteItem(id: "prev", icon: sym("chevron.up"), title: "Previous chat", hint: k("prev-chat")) { model.stepChat(-1) })
            all.append(PaletteItem(id: "next", icon: sym("chevron.down"), title: "Next chat", hint: k("next-chat")) { model.stepChat(1) })
            all.append(PaletteItem(id: "next-tab", icon: sym("arrow.right.square"), title: "Next tab", hint: k("next-tab")) { model.stepTab(1) })
            all.append(PaletteItem(id: "prev-tab", icon: sym("arrow.left.square"), title: "Previous tab", hint: k("prev-tab")) { model.stepTab(-1) })
            all.append(PaletteItem(id: "changes", icon: sym("plusminus"), title: "Show changes", hint: k("changes")) { model.showTab("changes", of: id) })
            all.append(PaletteItem(id: "session-term", icon: sym("terminal"), title: "Show Terminal tab", words: "resume this session") { model.openTerminalTab(id) })
            if let nav = model.messageNavs[id] {
                all.append(PaletteItem(id: "prev-msg", icon: sym("arrow.up.to.line"), title: "Previous prompt", hint: k("prev-prompt")) { nav.step(-1) })
                all.append(PaletteItem(id: "next-msg", icon: sym("arrow.down.to.line"), title: "Next prompt", hint: k("next-prompt")) { nav.step(1) })
            }
        }
        // The panel's orchestrator and its project.
        if model.onChatPage, let p = model.project(model.panelProject) {
            all.append(PaletteItem(id: "panel-toggle", icon: sym("sidebar.right"), title: model.panelCollapsed ? "Show the orchestrator" : "Hide the orchestrator", hint: k("panel")) { model.togglePanel() })
            all.append(PaletteItem(id: "git", icon: sym("arrow.triangle.branch"), title: model.route == .git(p.id) ? "Back to the chat" : "Source control · \(p.name)", words: "git branch commit push pull") { model.toggleGit(p.id) })
            all.append(PaletteItem(id: "relay", icon: sym("arrow.triangle.swap"), title: "Turn relay \(p.relay ? "off" : "on") · \(p.name)", words: "orchestrator approvals") { Task { await model.setRelay(p.id, !p.relay) } })
            if let o = model.panelSession, !model.isLive(o) {
                all.append(PaletteItem(id: "clear", icon: sym("eraser"), title: "Clear the orchestrator's chat · \(p.name)") { Task { await model.clearChat(o.id) } })
            }
        }
        for p in model.projects {
            all.append(PaletteItem(id: "o-\(p.id)", icon: sym("point.3.connected.trianglepath.dotted", T.purple), title: "Orchestrator · \(p.name)", group: "Go to", words: "project") { model.showOrchestrator(p.id) })
            all.append(PaletteItem(id: "n-\(p.id)", icon: sym("square.and.pencil"), title: "New task in \(p.name)") { model.compose(in: p.id) })
        }
        all.append(PaletteItem(id: "schedule-new", icon: sym("clock"), title: "New schedule", words: "repeat cron timer daily weekly every hours recurring") { ScheduleStore.shared.new(project: model.contextProject ?? AppModel.rootId) })
        if case .session(let id) = model.route, !model.isOrchestratorRun(id) {
            all.append(PaletteItem(id: "schedule-chat", icon: sym("clock"), title: "Schedule this chat", words: "repeat follow up timer") { ScheduleStore.shared.new(chat: id) })
        }
        for s in ScheduleStore.shared.list {
            all.append(PaletteItem(id: "sched-\(s.id)", icon: sym("clock"), title: s.name, detail: When.text(s.when), group: "Schedules", words: s.prompt) { ScheduleStore.shared.edit(s) })
        }
        for s in model.boardSessions {
            all.append(PaletteItem(id: "s-\(s.id)", icon: AnyView(SessionIcon(session: s, size: 13)), title: s.title, detail: [s.issueKey, s.snippet].filter { !$0.isEmpty }.joined(separator: " · "), group: "Sessions") { model.open(s.id) })
        }
        for pr in model.openPulls + model.reviewPulls where model.sourceLive(.github) {
            all.append(PaletteItem(id: "p-\(pr.url)", icon: AnyView(PRStateIcon(pr: pr)), title: pr.title, detail: "\(pr.repoName)#\(pr.number)", group: "Pull requests") { openURL(pr.url) })
        }
        for e in SettingEntry.all {
            all.append(PaletteItem(id: "set-\(e.pane.rawValue)-\(e.title)", icon: sym(e.pane.icon), title: e.title, group: "Settings", words: "\(e.words) \(e.pane.label.lowercased())") { model.openSettings(e.pane, query: e.query) })
        }
        for p in SettingsPane.allCases {
            all.append(PaletteItem(id: "set-\(p.rawValue)", icon: sym(p.icon), title: "\(p.label) settings", group: "Settings", words: p.words) { model.openSettings(p) })
        }
        for i in model.issues where model.sourceLive(.linear) && i.active {
            all.append(PaletteItem(id: "i-\(i.key)", icon: AnyView(StatusIcon(kind: i.status, color: hexColor(i.stateColor), size: 13)), title: i.title, detail: i.key, group: "Issues") { openURL(i.url) })
        }
        let order = Dictionary(uniqueKeysWithValues: Self.groups.enumerated().map { ($1, $0) })
        func sorted(_ xs: [PaletteItem]) -> [PaletteItem] {
            xs.enumerated().sorted { (order[$0.element.group] ?? 9, $0.offset) < (order[$1.element.group] ?? 9, $1.offset) }.map(\.element)
        }
        if q.isEmpty {
            // Nothing typed: what you'd reach for, the pages, the latest sessions.
            let pick = all.filter { $0.group == "Suggestions" } + all.filter { $0.group == "Go to" } + Array(all.filter { $0.group == "Sessions" }.prefix(5))
            return sorted(pick)
        }
        let words = q.split(separator: " ").map(String.init)
        let matched = all.filter { it in
            let hay = "\(it.title) \(it.detail) \(it.group) \(it.words)".lowercased()
            return words.allSatisfy { hay.contains($0) }
        }
        let seen = Set(matched.map(\.id))
        let found = hits.v.filter { !seen.contains("s-\($0["runId"].string)") }.map { h in
            PaletteItem(id: "h-\(h["runId"].string)", icon: sym("text.magnifyingglass"), title: h["who"].string, detail: h["snippet"].string, group: "Transcripts") { model.open(h["runId"].string) }
        }
        return Array(sorted(matched + found).prefix(60))
    }
}

/// A palette row: an icon tile, the title with the query's words lit, detail, hint.
struct PaletteRow: View {
    let item: PaletteItem
    let query: String
    let selected: Bool

    var body: some View {
        HStack(spacing: 11) {
            item.icon
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(selected ? T.accent.opacity(0.18) : T.raised))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(T.line, lineWidth: selected ? 0 : 1))
            Text(lit(item.title)).font(T.ui(13.5)).foregroundStyle(T.text).lineLimit(1)
            if !item.detail.isEmpty { Text(item.detail).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail) }
            Spacer(minLength: 8)
            if !item.hint.isEmpty { Kbd(keys: item.hint) }
            if selected {
                Image(systemName: "return").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(T.text2)
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, 10).frame(height: 42)
        .background {
            if selected {
                RoundedRectangle(cornerRadius: 9, style: .continuous).fill(T.selected)
                    .overlay(alignment: .leading) { Capsule().fill(T.accent).frame(width: 3, height: 18).padding(.leading, 1) }
            }
        }
        .contentShape(Rectangle())
    }

    /// The title with every query word bold.
    func lit(_ s: String) -> AttributedString {
        var out = AttributedString(s)
        for w in query.split(separator: " ") where !w.isEmpty {
            var from = s.startIndex
            while let r = s.range(of: w, options: .caseInsensitive, range: from..<s.endIndex) {
                if let lo = AttributedString.Index(r.lowerBound, within: out), let hi = AttributedString.Index(r.upperBound, within: out) {
                    out[lo..<hi].font = T.ui(13.5, .bold)
                }
                from = r.upperBound
            }
        }
        return out
    }
}
