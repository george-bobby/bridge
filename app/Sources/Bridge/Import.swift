import SwiftUI

// MARK: - Import a chat
//
// Every chat Claude Code, Codex, Cursor and Devin keep on this Mac, newest
// first, with a preview; importing one makes it a worker in the folder it ran
// in, filed under the project you import it into (`model.importProject`, from
// the New task page), and your next message carries on in the same agent
// session (server/history.js, harness.importChat). Every folder by default;
// the project chip narrows it to that project's folders. A chat Bridge already has opens.

struct HistoryChat: Identifiable, Hashable {
    let j: JSON
    var id: String { "\(agent.rawValue):\(chatId)" }
    var chatId: String { j["id"].string }
    var agent: AgentKind { AgentKind.of(j["agent"].string) }
    var title: String { j["title"].string }
    var prompt: String { j["prompt"].string }
    var cwd: String { j["cwd"].string }
    var updatedAt: Double { j["updatedAt"].double }
    var runId: String { j["runId"].string }
    /// The folder it ran in no longer exists: its session can't carry on.
    var gone: Bool { j["gone"].bool }
    var folder: String {
        let parts = cwd.split(separator: "/")
        return parts.suffix(2).joined(separator: "/")
    }
}

extension AgentKind {
    /// The product name, for a chat that came from the agent's own app or CLI.
    var product: String { self == .claude ? "Claude Code" : label }
}

struct ImportSheet: View {
    @Environment(AppModel.self) var model
    @StateObject private var query = Box("")
    @StateObject private var agent = Box("")
    @StateObject private var chats = Box([HistoryChat]())
    @StateObject private var counts = Box(JSON.null)
    @StateObject private var loading = Box(true)
    @StateObject private var sel = Box<String?>(nil)
    @StateObject private var preview = Box(JSON.null)
    /// Only chats that ran in the target project's checkout or its worktrees (opt-in).
    @StateObject private var scoped = Box(false)
    @FocusState private var focused: Bool

    var target: Project? { model.project(model.importProject) }
    /// Scoping applies to a real project; Default (the root folder) lists everything.
    var scoping: Bool { scoped.v && !(target?.root ?? true) }

    func inTarget(_ c: HistoryChat) -> Bool {
        guard let p = target, !p.root, !c.cwd.isEmpty else { return true }
        let under = { (dir: String) in !dir.isEmpty && (c.cwd == dir || c.cwd.hasPrefix(dir + "/")) }
        // The worktrees folder sits inside Bridge's checkout: another project's worktree is that project's.
        if model.projects.contains(where: { $0.id != p.id && under($0.worktrees) }) { return false }
        return under(p.path) || under(p.worktrees)
    }

    var shown: [HistoryChat] {
        let words = query.v.lowercased().split(separator: " ").map(String.init)
        return chats.v.filter { c in
            (agent.v.isEmpty || c.agent.rawValue == agent.v) && (!scoping || inTarget(c)) && words.allSatisfy { "\(c.title) \(c.prompt) \(c.cwd)".lowercased().contains($0) }
        }
    }
    var selected: HistoryChat? { shown.first { $0.id == sel.v } ?? shown.first }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                header
                Hairline()
                HStack(spacing: 0) {
                    list.frame(width: 380.z)
                    Rectangle().fill(T.line).frame(width: 1)
                    detail.frame(maxWidth: .infinity)
                }
                .frame(height: 470.z)
                Hairline()
                footer
            }
            .frame(width: 900.z)
            .floatingPanel(radius: 16)
            .padding(.top, 80.z)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onAppear { focused = true }
        .task { await load() }
        .onReload { _ in await load() }
        .onKeyPress(.escape) { model.importOpen = false; return .handled }
        .onKeyPress(.downArrow) { move(1); return .handled }
        .onKeyPress(.upArrow) { move(-1); return .handled }
        .onChange(of: selected?.id) { Task { await loadPreview() } }
    }

    var header: some View {
        VStack(alignment: .leading, spacing: 12.z) {
            HStack(spacing: 10.z) {
                Image(systemName: "square.and.arrow.down.on.square").font(T.ui(14, .medium)).foregroundStyle(T.accent)
                Text("Import a chat").font(T.ui(15, .semibold))
                Spacer()
                Text("Into").font(T.ui(12)).foregroundStyle(T.text3)
                ProjectPicker(current: model.importProject, name: target?.name ?? "Default") { model.importProject = $0 }
                    .help("The project to file it under")
                IconButton(icon: "xmark", help: "Close (Esc)") { model.importOpen = false }
            }
            HStack(spacing: 10.z) {
                HStack(spacing: 8.z) {
                    Image(systemName: "magnifyingglass").font(T.ui(12, .medium)).foregroundStyle(query.v.isEmpty ? T.text3 : T.text2)
                    TextField("", text: $query.v, prompt: Text("Search titles, prompts and folders").foregroundStyle(T.text3))
                        .textFieldStyle(.plain).font(T.ui(13)).focused($focused)
                        .onSubmit { importSelected() }
                }
                .padding(.horizontal, 10.z).frame(height: 32.z)
                .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.bg.opacity(0.6)))
                .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(focused ? T.focus : T.line, lineWidth: 1))
                .frame(minWidth: 220.z)
                if let t = target, !t.root {
                    Button { withAnimation(M.snappy) { scoped.v.toggle() } } label: {
                        HStack(spacing: 5.z) {
                            Image(systemName: scoped.v ? "folder.fill" : "folder").font(T.ui(11))
                            Text("Only \(t.name)").font(T.ui(12, .medium))
                        }
                        .foregroundStyle(scoped.v ? T.accent : T.text2)
                        .padding(.horizontal, 8.z).frame(height: 28.z)
                        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(scoped.v ? T.accentSoft : .clear))
                        .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).fixedSize()
                    .help("Only chats from \(t.name) and its worktrees")
                }
                filters.fixedSize()
            }
        }
        .padding(.horizontal, 18.z).padding(.vertical, 14.z)
    }

    var filters: some View {
        HStack(spacing: 4.z) {
            filter("", "All", count: AgentKind.allCases.reduce(0) { $0 + counts.v[$1.rawValue].int }, mark: nil)
            ForEach(AgentKind.allCases) { a in filter(a.rawValue, a.product, count: counts.v[a.rawValue].int, mark: a) }
        }
    }

    func filter(_ id: String, _ label: String, count: Int, mark: AgentKind?) -> some View {
        let on = agent.v == id
        return Button { withAnimation(M.snappy) { agent.v = id } } label: {
            HStack(spacing: 5.z) {
                if let mark { AgentMark(agent: mark, size: 14) }
                Text(label).font(T.ui(12, .medium))
                Text(verbatim: "\(count)").font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit()
            }
            .foregroundStyle(on ? T.text : T.text2)
            .padding(.horizontal, 8.z).frame(height: 28.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.selected : .clear))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(on ? T.line : .clear, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(count == 0 && !id.isEmpty ? 0.45 : 1)
    }

    var list: some View {
        let items = shown
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 1) {
                    if loading.v && chats.v.isEmpty {
                        ForEach(0..<6, id: \.self) { _ in RoundedRectangle(cornerRadius: 8.z).fill(T.raised.opacity(0.6)).frame(height: 54.z) }
                    } else if items.isEmpty {
                        VStack(spacing: 8.z) {
                            Image(systemName: "tray").font(T.ui(22, .light)).foregroundStyle(T.text3)
                            Text(chats.v.isEmpty ? "No chats found on this Mac" : scoping ? "No chats in \(target?.name ?? "this project") match" : "No chats match").font(T.ui(13, .medium)).foregroundStyle(T.text2)
                            if scoping && !chats.v.isEmpty {
                                Button("Show every folder") { withAnimation(M.snappy) { scoped.v = false } }.buttonStyle(LButton())
                            }
                        }
                        .padding(.top, 60.z)
                    }
                    ForEach(items) { c in
                        ImportRow(chat: c, selected: c.id == selected?.id)
                            .id(c.id)
                            .onTapGesture(count: 2) { sel.v = c.id; importSelected() }
                            .onTapGesture { sel.v = c.id }
                    }
                }
                .padding(8.z)
            }
            .scrollIndicators(.never)
            .onChange(of: sel.v) { if let s = sel.v { proxy.scrollTo(s) } }
        }
    }

    @ViewBuilder var detail: some View {
        if let c = selected {
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: 6.z) {
                    HStack(spacing: 8.z) {
                        AgentMark(agent: c.agent, size: 18)
                        Text(c.agent.product).font(T.ui(12, .medium)).foregroundStyle(T.text2)
                        Text(Fmt.ago(c.updatedAt)).font(T.ui(12)).foregroundStyle(T.text3)
                        if !c.runId.isEmpty { Chip(text: "In Bridge", icon: "checkmark") }
                        Spacer()
                    }
                    Text(c.title).font(T.ui(15, .semibold)).foregroundStyle(T.text).lineLimit(2)
                    if !c.cwd.isEmpty {
                        Label(c.cwd, systemImage: "folder").font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                    }
                }
                .padding(16.z)
                Hairline()
                ScrollView {
                    VStack(alignment: .leading, spacing: 14.z) {
                        if preview.v.isNull {
                            ProgressView().controlSize(.small.z).frame(maxWidth: .infinity).padding(30.z)
                        } else if !preview.v["error"].string.isEmpty {
                            Text(preview.v["error"].string).font(T.ui(12)).foregroundStyle(T.orange)
                        } else {
                            if preview.v["total"].int > preview.v["messages"].array.count {
                                Text(verbatim: "Last \(preview.v["messages"].array.count) of \(preview.v["total"].int) messages").font(T.ui(11.5)).foregroundStyle(T.text3)
                            }
                            ForEach(Array(preview.v["messages"].array.enumerated()), id: \.offset) { _, m in PreviewMessage(m: m) }
                        }
                    }
                    .padding(16.z)
                }
                .scrollIndicators(.never)
                .defaultScrollAnchor(.bottom)
            }
        } else {
            EmptyState(icon: "bubble.left.and.bubble.right", title: "Pick a chat")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    var footer: some View {
        HStack(spacing: 14.z) {
            HStack(spacing: 6.z) { Kbd(keys: "↑↓"); Text("Choose").font(T.ui(11.5)).foregroundStyle(T.text3) }
            HStack(spacing: 6.z) { Kbd(keys: "↩"); Text("Import").font(T.ui(11.5)).foregroundStyle(T.text3) }
            Spacer()
            if let c = selected {
                Text(!c.runId.isEmpty ? "Already imported" : c.gone ? "Its folder is gone, so it can't carry on" : "Into \(target?.name ?? "Default") · runs in \(c.folder.isEmpty ? "its folder" : c.folder)")
                    .font(T.ui(11.5)).foregroundStyle(c.gone && c.runId.isEmpty ? T.orange : T.text3).lineLimit(1)
                Button { importSelected() } label: {
                    HStack(spacing: 6.z) {
                        Text(c.runId.isEmpty ? "Import" : "Open session").font(T.ui(12.5, .semibold))
                        Image(systemName: c.runId.isEmpty ? "arrow.down.circle" : "arrow.up.forward").font(T.ui(11, .semibold))
                    }
                }
                .buttonStyle(LButton(.primary))
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(c.gone && c.runId.isEmpty)
            }
        }
        .padding(.horizontal, 16.z).frame(height: 48.z)
    }

    func move(_ d: Int) {
        let items = shown
        guard !items.isEmpty else { return }
        let i = items.firstIndex { $0.id == selected?.id } ?? 0
        sel.v = items[max(0, min(items.count - 1, i + d))].id
    }

    func load() async {
        loading.v = true
        let out = (try? await API.get("/api/history")) ?? .null
        chats.v = out["chats"].array.map(HistoryChat.init)
        counts.v = out["counts"]
        loading.v = false
        await loadPreview()
    }

    func loadPreview() async {
        guard let c = selected else { return }
        preview.v = .null
        let out: JSON
        do { out = try await API.get("/api/history/\(c.agent.rawValue)/\(API.q(c.chatId))") } catch { out = .obj(["error": .str(error.localizedDescription)]) }
        if selected?.id == c.id { preview.v = out }
    }

    func importSelected() {
        guard let c = selected, !(c.gone && c.runId.isEmpty) else { return }
        let model = model
        model.importOpen = false
        if !c.runId.isEmpty { return model.open(c.runId) }
        Task { await model.importChat(c) }
    }
}

extension AppModel {
    func importChat(_ c: HistoryChat) async {
        let (from, project) = (route, importProject)
        say("Importing from \(c.agent.product)…")
        await act {
            let out = try await API.post("/api/history/import", ["agent": c.agent.rawValue, "id": c.chatId, "project": project])
            if let r = try? await API.get("/api/runs") { self.sessions = r["runs"].array.map(Session.init) }
            let stay = self.route == from
            if stay { self.open(out["taskId"].string) }
            if !out["existing"].bool { self.say("Imported from \(c.agent.product)") } else if stay { self.say("Opened the chat you imported before") }
        }
    }
}

struct ImportRow: View {
    let chat: HistoryChat
    let selected: Bool
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(alignment: .top, spacing: 10.z) {
            AgentMark(agent: chat.agent, size: 22).padding(.top, 1)
            VStack(alignment: .leading, spacing: 3.z) {
                HStack(spacing: 6.z) {
                    Text(chat.title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                    Spacer(minLength: 4.z)
                    if !chat.runId.isEmpty { Image(systemName: "checkmark.circle.fill").font(T.ui(10.5)).foregroundStyle(T.green).help("Already in Bridge") }
                    Text(Fmt.ago(chat.updatedAt)).font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit()
                }
                if chat.prompt != chat.title { Text(chat.prompt).font(T.ui(12)).foregroundStyle(T.text2).lineLimit(1) }
                if !chat.folder.isEmpty {
                    HStack(spacing: 4.z) {
                        if chat.gone { Image(systemName: "folder.badge.minus").font(T.ui(9.5)).foregroundStyle(T.orange).help("This folder no longer exists") }
                        Text(chat.folder).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.head).strikethrough(chat.gone, color: T.text3)
                    }
                }
            }
        }
        .padding(.horizontal, 10.z).padding(.vertical, 9.z)
        .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(selected ? T.selected : hover.v ? T.hover : .clear))
        .overlay(alignment: .leading) { if selected { Capsule().fill(T.accent).frame(width: 3.z, height: 22.z).padding(.leading, 1) } }
        .contentShape(Rectangle())
        .hoverBox(hover)
    }
}

/// One message of the preview: who, and the words (tools as a quiet count);
/// a compaction is a quiet line.
struct PreviewMessage: View {
    let m: JSON
    var body: some View {
        if m["role"].string == "event" {
            Text(inline(m["text"].string)).font(T.ui(11.5)).foregroundStyle(T.text3).padding(.leading, 30.z)
        } else {
            message
        }
    }

    @ViewBuilder var message: some View {
        let user = m["role"].string == "user"
        let steps = m["steps"].array
        let tools = steps.filter { $0["kind"].string == "tool" }.count
        let text = user ? m["text"].string : steps.filter { $0["kind"].string == "text" }.map { $0["text"].string }.joined(separator: "\n\n")
        HStack(alignment: .top, spacing: 10.z) {
            if user { Avatar(name: "You", size: 20) } else { AgentMark(agent: AgentKind.of(m["agent"].string), size: 20) }
            VStack(alignment: .leading, spacing: 5.z) {
                if !text.isEmpty { RichText(markdown: String(text.prefix(3000)), size: 12.5, color: user ? NT.text : NT.text2) }
                if tools > 0 {
                    Label(tools == 1 ? "1 tool call" : "\(tools) tool calls", systemImage: "wrench.and.screwdriver").font(T.ui(11)).foregroundStyle(T.text3)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// A background task ending, in an imported agent's turn (server/history.js
/// `taskNote`): the agent's app sent it as a prompt of yours, and it reads as
/// one quiet line where the turn carried on.
struct NoteStep: View {
    let step: JSON
    var body: some View {
        let text = step["text"].string
        HStack(spacing: 6.z) {
            Image(systemName: text.hasPrefix("Agent ") ? "person.crop.rectangle.stack" : "terminal").font(T.ui(11))
            Text(text).font(T.ui(12)).lineLimit(1).truncationMode(.tail)
            if step["ts"].double > 0 { Text(Fmt.clock(step["ts"].double)).font(T.ui(11.5)).foregroundStyle(T.text3.opacity(0.7)) }
        }
        .foregroundStyle(T.text3)
        .help(text)
    }
}

/// The agent changed its own permission mode mid-turn (stream.js): kept in
/// sight, and a warning when it left plan mode without an approved plan.
struct ModeStep: View {
    let step: JSON
    var body: some View {
        let warn = step["warn"].bool
        HStack(alignment: .firstTextBaseline, spacing: 6.z) {
            Image(systemName: warn ? "exclamationmark.triangle" : "arrow.triangle.swap").font(T.ui(11))
            Text(step["text"].string).font(T.ui(12)).fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(warn ? T.orange : T.text3)
    }
}
