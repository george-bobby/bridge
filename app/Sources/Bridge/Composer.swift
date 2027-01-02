import AppKit
import SwiftUI

// The composer's pieces, shared by the chat composer and the New task page:
// what they look up, the picker rows and chips, and the New task page itself.
// The agent + model picker is in Tuning.swift, the access-mode picker in
// Access.swift, the context meter with its compact action in Context.swift,
// and the prompt editor whose `@` / `#` / `/` menus list files, sessions and
// skills in Prompt.swift.

// MARK: - Data

/// Files and commands the composers look up, kept across composers so a
/// second `@` in the same folder is instant.
@MainActor
final class ComposerData: ObservableObject {
    static let shared = ComposerData()

    struct FileIndex {
        let root: String
        let entries: [Entry]
        let at: Date
        struct Entry {
            let path: String
            let dir: Bool
            let bytes: [UInt8]
            let base: [UInt8]
        }
    }

    @Published var files: [String: FileIndex] = [:]
    @Published var loadingFiles: Set<String> = []
    @Published var fileErrors: [String: String] = [:]
    @Published var commands: [String: [JSON]] = [:]
    /// Snapshot hook: which picker to open ("model", "access", "context").
    @Published var snapshotOpen = ""

    func loadFiles(_ key: String, path: String) async {
        if let f = files[key], Date().timeIntervalSince(f.at) < 30 { return }
        guard !loadingFiles.contains(key) else { return }
        loadingFiles.insert(key)
        defer { loadingFiles.remove(key) }
        let j: JSON
        do { j = try await API.get(path) } catch {
            fileErrors[key] = error.localizedDescription
            return
        }
        fileErrors[key] = nil
        let dirs = j["dirs"].array.map { FileIndex.Entry(path: $0.string + "/", dir: true, bytes: Array($0.string.lowercased().utf8), base: Array(URL(fileURLWithPath: $0.string).lastPathComponent.lowercased().utf8)) }
        let fs = j["files"].array.map { f -> FileIndex.Entry in
            let s = f.string
            return FileIndex.Entry(path: s, dir: false, bytes: Array(s.lowercased().utf8), base: Array((s.split(separator: "/").last.map(String.init) ?? s).lowercased().utf8))
        }
        if files[key] == nil, files.count >= 8, let oldest = files.min(by: { $0.value.at < $1.value.at })?.key { files[oldest] = nil }
        files[key] = FileIndex(root: j["root"].string, entries: fs + dirs, at: Date())
    }

    /// Like the file index: read again once it's 30 seconds old, so a skill
    /// added or removed meanwhile shows on the next `/`.
    func loadCommands(project: String) async {
        if let at = commandsAt[project], Date().timeIntervalSince(at) < 30 { return }
        commandsAt[project] = Date()
        commands[project] = (try? await API.get("/api/commands?project=\(API.q(project))"))?["commands"].array ?? []
    }
    private var commandsAt: [String: Date] = [:]

    /// ⇧⌘R: the next `@` or `/` reads its folder's files and commands again.
    func forget() {
        files = [:]
        commands = [:]
        commandsAt = [:]
    }
}

/// Subsequence matching with bonuses for runs and word starts, the way
/// editors' quick-open ranks: `expjs` finds `src/api/export.js`.
enum Fuzzy {
    static func score(_ q: [UInt8], _ s: [UInt8]) -> Int? {
        if q.isEmpty { return 0 }
        var qi = 0, score = 0, last = -2, first = -1
        var i = 0
        while i < s.count && qi < q.count {
            if s[i] == q[qi] {
                if first < 0 { first = i }
                var b = 1
                if i == last + 1 { b += 6 }
                if i == 0 || [47, 95, 45, 46, 32].contains(s[i - 1]) { b += 5 }
                score += b
                last = i
                qi += 1
            }
            i += 1
        }
        guard qi == q.count else { return nil }
        return score * 8 - s.count / 4 - first
    }

    static func score(_ q: String, _ s: String) -> Int? { score(Array(q.lowercased().utf8), Array(s.lowercased().utf8)) }
}

// MARK: - Search field with list keys

/// A borderless text field that hands ↑ ↓ ↩ ⇥ and esc to its list, and
/// ← → (`onSide`) once the caret can't move further that way.
struct PickerField: NSViewRepresentable {
    var placeholder: String
    @Binding var text: String
    var onMove: (Int) -> Void = { _ in }
    var onSubmit: () -> Void = {}
    var onCancel: () -> Void = {}
    var onTab: (Bool) -> Void = { _ in }
    var onSide: ((Bool) -> Void)? = nil

    func makeNSView(context: Context) -> NSTextField {
        let f = NSTextField()
        f.isBordered = false
        f.drawsBackground = false
        f.focusRingType = .none
        f.font = .systemFont(ofSize: 13.z)
        f.placeholderString = placeholder
        f.usesSingleLineMode = true
        f.cell?.lineBreakMode = .byTruncatingTail
        f.delegate = context.coordinator
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { f.window?.makeFirstResponder(f) }
        return f
    }

    func updateNSView(_ f: NSTextField, context: Context) {
        context.coordinator.parent = self
        if f.stringValue != text { f.stringValue = text }
        if f.font?.pointSize != 13.z { f.font = .systemFont(ofSize: 13.z) }
        f.placeholderString = placeholder
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: PickerField
        init(_ p: PickerField) { parent = p }
        func controlTextDidChange(_ n: Notification) {
            if let f = n.object as? NSTextField { parent.text = f.stringValue }
        }
        func control(_ control: NSControl, textView: NSTextView, doCommandBy sel: Selector) -> Bool {
            let caret = textView.selectedRange()
            switch sel {
            case #selector(NSResponder.moveLeft(_:)) where parent.onSide != nil && caret == NSRange(location: 0, length: 0): parent.onSide?(false)
            case #selector(NSResponder.moveRight(_:)) where parent.onSide != nil && caret == NSRange(location: (textView.string as NSString).length, length: 0): parent.onSide?(true)
            case #selector(NSResponder.moveUp(_:)): parent.onMove(-1)
            case #selector(NSResponder.moveDown(_:)): parent.onMove(1)
            case #selector(NSResponder.insertNewline(_:)): parent.onSubmit()
            case #selector(NSResponder.cancelOperation(_:)): parent.onCancel()
            case #selector(NSResponder.insertTab(_:)): parent.onTab(true)
            case #selector(NSResponder.insertBacktab(_:)): parent.onTab(false)
            default: return false
            }
            return true
        }
    }
}

// MARK: - Shared rows

/// One row of a picker: leading mark, title over a hint, trailing detail,
/// a checkmark on the current choice, and a highlight that follows keys and hover.
struct PickRow<Lead: View, Trail: View>: View {
    let title: String
    var subtitle = ""
    var mono = false
    var checked = false
    var highlighted = false
    var dim = false
    var height: CGFloat = 40
    @ViewBuilder var lead: () -> Lead
    @ViewBuilder var trail: () -> Trail

    var body: some View {
        HStack(spacing: 10.z) {
            lead().frame(width: 20.z)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(mono ? T.mono(12.5, .medium) : T.ui(13, .medium)).foregroundStyle(dim ? T.text3 : T.text).lineLimit(1)
                if !subtitle.isEmpty { Text(subtitle).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail) }
            }
            Spacer(minLength: 8.z)
            trail()
            Image(systemName: "checkmark").font(T.ui(11, .bold)).foregroundStyle(T.accent)
                .opacity(checked ? 1 : 0).frame(width: 14.z)
        }
        .padding(.horizontal, 10.z)
        .frame(height: height.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(highlighted ? T.selected : .clear))
        .contentShape(Rectangle())
    }
}

struct SectionLabel: View {
    let text: String
    var agent: AgentKind? = nil
    var count: Int? = nil
    var body: some View {
        HStack(spacing: 6.z) {
            if let agent { AgentMark(agent: agent, size: 12) }
            Text(text.uppercased()).font(T.ui(10.5, .semibold)).tracking(0.4).foregroundStyle(T.text3)
            if let count { Text(verbatim: "\(count)").font(T.ui(10.5)).foregroundStyle(T.text3.opacity(0.8)).monospacedDigit() }
            Spacer()
        }
        .padding(.horizontal, 10.z).padding(.top, 10.z).padding(.bottom, 4.z)
    }
}

/// A key as a keycap: the pickers' hints, the send modes' keys.
struct KeyCap: View {
    let key: String
    var body: some View {
        Text(key).font(T.ui(10.5, .semibold)).foregroundStyle(T.text2)
            .padding(.horizontal, 4.z).frame(minWidth: 16.z, minHeight: 16.z)
            .background(RoundedRectangle(cornerRadius: 4.z).fill(T.hover))
    }
}

struct KeyHints: View {
    let hints: [(String, String)]
    var body: some View {
        HStack(spacing: 12.z) {
            ForEach(hints, id: \.0) { k, v in
                HStack(spacing: 4.z) {
                    KeyCap(key: k)
                    Text(v).font(T.ui(11)).foregroundStyle(T.text3)
                }
            }
            Spacer()
        }
    }
}

/// The trigger chip the pickers open from.
struct PickerChip<Lead: View>: View {
    let text: String
    var detail = ""
    var warn = false
    var open = false
    @ViewBuilder var lead: () -> Lead
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(spacing: 6.z) {
            lead()
            if !text.isEmpty { Text(text).font(T.ui(12, .medium)).lineLimit(1) }
            if !detail.isEmpty { Text(detail).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1) }
            Image(systemName: "chevron.down").font(T.ui(8, .bold)).foregroundStyle(T.text3)
                .rotationEffect(.degrees(open ? 180 : 0))
        }
        .foregroundStyle(warn ? T.orange : T.text2)
        .padding(.horizontal, 8.z).frame(height: B.regular.z)
        .background(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).fill(open ? T.selected : hover.v ? T.hover : .clear))
        .overlay(RoundedRectangle(cornerRadius: B.radius(B.regular).z, style: .continuous).stroke(warn ? T.orange.opacity(0.35) : .clear, lineWidth: 1))
        .contentShape(Rectangle())
        .hoverBox(hover)
        .animation(M.snappy, value: open)
    }
}

// MARK: - New task page

extension AppModel {
    /// The New task page's create: a Slack thread or Linear issue link (with
    /// whatever you wrote beside it) starts a worker on it; anything else is
    /// written up by the orchestrator or handed straight to a worker with its
    /// job options and workspace.
    func createTask(_ text: String, direct: Bool, project: String?, opts: [String: Any], workspace: [String: Any] = [:]) async -> Bool {
        let repo = project.flatMap { self.project($0)?.path } ?? ""
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        if TaskLink.find(in: t) != nil { return await startLink(t, project: project, opts: opts) }
        var ok = false
        await act {
            if direct {
                // Answered before its new worktree is made: the chat says when it's ready.
                var body: [String: Any] = ["brief": t, "opts": opts, "wait": false]
                if !repo.isEmpty { body["repo"] = repo }
                body.merge(workspace) { $1 }
                let out = try await API.post("/api/tasks", body)
                if !out["branch"].string.isEmpty { self.say("Worker started on \(out["branch"].string)") }
                self.open(out["taskId"].string)
            } else {
                var orch = self.orchestratorId(project)
                if !self.sessions.contains(where: { $0.id == orch }), let pid = project {
                    orch = try await API.post("/api/projects/\(API.q(pid))/orchestrator")["runId"].string
                }
                try await API.post("/api/runs/\(API.q(orch))/followup", ["text": t, "mode": "queue"])
                self.open(orch)
            }
            ok = true
        }
        return ok
    }
}

/// ⌘N: the New task page, opened like a fresh chat. Project in the header, the brief in
/// a roomy editor with `@` `#` `/`, who writes the brief as two cards, and
/// the worker's agent, model and access in the footer.
struct ComposePage: View {
    @Environment(AppModel.self) var model
    @StateObject private var text = Box("")
    @StateObject private var direct = Box(false)
    @StateObject private var project = Box("")
    @StateObject private var busy = Box(false)
    @StateObject private var items = Box<[Attachment]>([])
    @StateObject private var agent = Box("claude")
    /// You picked the agent yourself: a project change no longer resets it.
    @StateObject private var agentPicked = Box(false)
    @StateObject private var modelId = Box("")
    @StateObject private var adaptiveMode = Box("")
    @StateObject private var effort = Box("")
    /// You picked the thinking yourself; else Bridge picks it from the task.
    @StateObject private var effortPicked = Box(false)
    @StateObject private var fast = Box(false)
    @StateObject private var window = Box("")
    @StateObject private var mode = Box("")
    @StateObject private var git = Box<JSON>(.null)
    @StateObject private var workspace = Box("worktree")
    @StateObject private var base = Box("")
    @StateObject private var branchName = Box("")
    @ObservedObject private var data = ComposerData.shared
    @FocusState private var focused: Bool

    var popoverShown: Bool { NSApp.windows.contains { $0.isVisible && String(describing: type(of: $0)).contains("Popover") } }
    var gitQuery: String { project.v.isEmpty ? "" : "?project=\(API.q(project.v))" }

    /// A Slack thread or Linear issue link in the text: one card starts a worker on it.
    var link: TaskLink? { TaskLink.find(in: text.v) }
    /// The page starts a worker now (a link, or Start it now) rather than asking the orchestrator.
    var starts: Bool { direct.v || link != nil }

    /// The project's workers' agent and model (`AppModel.projectPick`).
    func projectAgent() {
        let p = model.projectPick(project.v)
        agent.v = p.agent.rawValue
        modelId.v = p.model
        adaptiveMode.v = p.mode
    }
    var empty: Bool { text.v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && items.v.isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "New task", icon: "square.and.pencil") {
                IconButton(icon: "xmark", help: "Close (Esc)") { model.composeOpen = false }
            }
            ScrollView {
                VStack(spacing: 18.z) {
                    VStack(spacing: 8.z) {
                        Logo(size: 40)
                        Text("What should we build?").font(T.ui(22, .semibold)).foregroundStyle(T.text)
                    }
                    card
                }
                .frame(maxWidth: 760.z)
                .padding(.horizontal, 28.z)
                .frame(maxWidth: .infinity)
                .padding(.top, 72.z).padding(.bottom, 40.z)
            }
            .scrollIndicators(.never)
        }
        .animation(M.snappy, value: direct.v)
        .animation(M.snappy, value: link?.key)
        .modifier(TourFill(text: $text.v, focused: $focused))
        .onAppear {
            focused = true
            text.v = model.composeText
            direct.v = model.composeAsk.direct ?? model.composeDirect
            model.composeText = ""
            project.v = model.composeProject ?? model.projectFilter ?? AppModel.rootId
            let d = model.config["followup"]
            agentPicked.v = false
            projectAgent()
            effort.v = ""
            effortPicked.v = false
            fast.v = d["fast"].bool
            window.v = d["window"].string
            mode.v = ""
        }
        .onChange(of: project.v) { if !agentPicked.v { projectAgent() } }
        // A picker's popover takes Esc for itself; the page only closes on the next one.
        .onKeyPress(.escape) { if popoverShown { return .ignored }; model.composeOpen = false; return .handled }
        // Closing keeps what you typed for next time; sending clears it.
        .onDisappear { model.composeText = text.v; model.composeDirect = direct.v }
        .onChange(of: model.composeAsk.n) {
            project.v = model.composeProject ?? model.projectFilter ?? AppModel.rootId
            if let d = model.composeAsk.direct { direct.v = d }
        }
        .onChange(of: data.snapshotOpen) {
            if data.snapshotOpen.hasPrefix("compose-") { direct.v = true }
            if data.snapshotOpen == "compose-slack" { text.v = "https://acme.slack.com/archives/C02/p1732530002000200\n\nOnly the API: leave the search page as it is." }
            if data.snapshotOpen == "compose-linear" { text.v = "https://linear.app/acme/issue/WEB-131" }
        }
        .task(id: project.v) {
            // A new project: back to a fresh worktree right away, then its own branches.
            withAnimation(M.snappy) {
                git.v = .null
                workspace.v = "worktree"
                base.v = ""
                branchName.v = ""
            }
            let out = (try? await API.get("/api/git\(gitQuery)")) ?? .null
            guard !Task.isCancelled else { return }
            withAnimation(M.snappy) { git.v = out }
        }
        // The branches again, keeping what you picked.
        .onReload { _ in if let out = try? await API.get("/api/git\(gitQuery)") { git.v = out } }
    }

    var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if direct.v && link == nil && !git.v.isNull {
                WorkspaceBar(git: git.v, workspace: $workspace.v, base: $base.v, branchName: $branchName.v)
                    .padding(.horizontal, 8.z).padding(.top, 2.z).padding(.bottom, 2.z)
                    .transition(.opacity)
            }
            PromptEditor(text: $text.v, placeholder: "Describe what you want built, or paste a Slack or Linear link…  @ files · # sessions · / skills",
                         source: .project(project.v), fontSize: 15, minHeight: 96, maxHeight: 280, menuAbove: false,
                         focused: $focused, onReturn: { _ in submit() }) { a in withAnimation(M.snappy) { items.v.append(a) } }
                .tourAnchor("compose.editor")
                .padding(.horizontal, 14.z).padding(.top, 4.z)
            if !items.v.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10.z) {
                        ForEach(items.v) { a in
                            AttachmentChip(item: a, edit: { inline(a) }) { withAnimation(M.snappy) { items.v.removeAll { $0.id == a.id } } }
                                .transition(.opacity)
                        }
                    }
                    .padding(.horizontal, 18.z).padding(.vertical, 8.z)
                }
            }
            modes.padding(.horizontal, 18.z).padding(.top, 10.z).padding(.bottom, 14.z)
            Hairline()
            footer
        }
        .background(T.raised.opacity(0.6), in: RoundedRectangle(cornerRadius: 14.z, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 14.z, style: .continuous))
    }

    var header: some View {
        HStack(spacing: 8.z) {
            ProjectPicker(current: project.v) { project.v = $0 }
                .help(model.project(project.v)?.path ?? "Project")
                .tourAnchor("compose.project")
            Spacer()
            // Carry on a chat from Claude Code, Codex, Cursor or Devin in this project.
            Button { model.openImport(into: project.v) } label: {
                PickerChip(text: "Import a chat", open: model.importOpen) {
                    Image(systemName: "square.and.arrow.down.on.square").font(T.ui(11)).foregroundStyle(T.text2)
                }
            }
            .buttonStyle(Pressable())
            .help("Import a chat into \(model.project(project.v)?.name ?? "this project") (\(KeyMap.shared.label("import")))")
            .tourAnchor("compose.import")
        }
        .padding(.horizontal, 16.z).padding(.top, 12.z).padding(.bottom, 4.z)
    }

    @ViewBuilder var modes: some View {
        if let l = link {
            let noun = l.slack ? "thread" : "issue"
            ModeCard(icon: l.slack ? "number" : "circle.lefthalf.filled", tint: l.slack ? T.slack : T.accent, title: l.slack ? "Slack thread" : "Linear issue \(l.key)",
                     detail: l.alone && items.v.isEmpty ? "A worker reads the \(noun), does the work and reports back" : "A worker reads the \(noun) and does the work with your instructions", on: true) {}
                .transition(.opacity)
        } else {
            HStack(spacing: 10.z) {
                ModeCard(icon: "point.3.connected.trianglepath.dotted", tint: T.accent, title: "Plan with the orchestrator",
                         detail: "It writes the brief and picks the agent", on: !direct.v) { direct.v = false }
                ModeCard(icon: "hammer", tint: T.green, title: "Start it now",
                         detail: "A session starts on this text right away", on: direct.v) { direct.v = true }
            }
            .tourAnchor("compose.modes")
            .transition(.opacity)
        }
    }

    var footer: some View {
        HStack(spacing: 4.z) {
            Button { withAnimation(M.snappy) { items.v += Attachment.pick() } } label: { ComposerChip(icon: "paperclip", text: "") }
                .buttonStyle(.plain).help("Attach images or files")
            if starts {
                let a = AgentKind.of(agent.v)
                AgentModelPicker(agent: a, modelId: modelId.v, effort: effort.v, fast: fast.v, window: window.v,
                                 pick: { na, m, o in agent.v = na.rawValue; modelId.v = m; adaptiveMode.v = ""; agentPicked.v = true; tune(o) }, tune: tune,
                                 adaptive: !agentPicked.v && adaptiveMode.v == "adaptive-agent" ? "Adaptive agent" : !agentPicked.v && adaptiveMode.v == "adaptive-model" ? "\(a.label) · Adaptive model" : "", autoPicks: true)
                AccessPicker(agent: a, mode: mode.v) { mode.v = $0 }
                    .transition(.opacity)
            } else {
                HStack(spacing: 6.z) {
                    AgentMark(agent: model.defaultAgent(project: project.v, orchestrator: true), size: 14)
                    Text("The orchestrator chooses the agent").font(T.ui(11.5)).foregroundStyle(T.text3)
                }
                .padding(.horizontal, 6.z)
                .transition(.opacity)
            }
            Spacer()
            Text("↩").font(T.ui(11)).foregroundStyle(T.text3).padding(.trailing, 4.z)
            Button { submit() } label: {
                HStack(spacing: 6.z) {
                    if busy.v { ProgressView().controlSize(.mini.z) }
                    Text(busy.v ? (starts ? "Starting…" : "Sending…") : starts ? "Start" : "Send to orchestrator")
                    Image(systemName: "arrow.up").font(T.ui(10, .bold))
                }
            }
            .buttonStyle(LButton(.primary))
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(busy.v || empty)
            .help(empty ? "Describe the task first, or paste a Slack or Linear link" : "")
            .tourAnchor("compose.send")
        }
        .padding(.horizontal, 12.z).padding(.vertical, 10.z)
        .background(T.panel.opacity(0.35))
    }

    /// The picker's effort and fast mode (and the model, when it left a variant's own id).
    func tune(_ o: [String: Any]) {
        if o["effort"] != nil || o["fast"] != nil || o["model"] != nil || o["agentModel"] != nil {
            adaptiveMode.v = ""
            agentPicked.v = true
        }
        // Auto: Bridge picks it from the task again.
        if let e = o["effort"] as? String { effort.v = e; effortPicked.v = !e.isEmpty }
        if let f = o["fast"] as? Bool { fast.v = f }
        if let w = o["window"] as? String { window.v = w }
        if let m = (o["model"] ?? o["agentModel"]) as? String { modelId.v = m }
    }

    func inline(_ a: Attachment) {
        withAnimation(M.snappy) { items.v.removeAll { $0.id == a.id } }
        text.v = Attachment.inline(a, after: text.v)
        focused = true
    }

    func submit() {
        let full = Attachment.compose(text.v, items.v)
        guard !busy.v, !full.isEmpty else { return }
        busy.v = true
        let isClaude = agent.v == "claude"
        var opts: [String: Any] = ["window": window.v]
        // Plan shown as the default is sent too: relay replaces only an unpicked mode, and Plan must still plan.
        let shown = mode.v.isEmpty ? model.defaultAccess(AgentKind.of(agent.v)).id : mode.v
        if !mode.v.isEmpty || shown == "plan" { opts["permissionMode"] = shown }
        if adaptiveMode.v.isEmpty || agentPicked.v {
            opts.merge(["agent": agent.v, "fast": fast.v]) { $1 }
            if effortPicked.v { opts["effort"] = effort.v }
            opts[isClaude ? "model" : "agentModel"] = modelId.v
            if isClaude && modelId.v.isEmpty { opts.removeValue(forKey: "model") }
        }
        var ws: [String: Any] = ["workspace": workspace.v]
        if workspace.v == "worktree" {
            if !base.v.isEmpty { ws["base"] = base.v }
            let b = branchName.v.trimmingCharacters(in: .whitespaces)
            if !b.isEmpty { ws["branch"] = b }
        }
        let sent = text.v
        Task {
            if await model.createTask(full, direct: direct.v, project: project.v.isEmpty ? nil : project.v, opts: opts, workspace: ws) {
                text.v = ""
                items.v = []
                // Closed while it went: the draft it kept is the one just sent.
                if model.composeText == sent { model.composeText = "" }
                model.composeOpen = false
            }
            busy.v = false
        }
    }
}

struct ModeCard: View {
    let icon: String
    let tint: Color
    let title: String
    let detail: String
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 10.z) {
                Image(systemName: icon).font(T.ui(12, .semibold)).foregroundStyle(on ? tint : T.text3)
                    .frame(width: 26.z, height: 26.z)
                    .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill((on ? tint : T.text3).opacity(0.13)))
                VStack(alignment: .leading, spacing: 2.z) {
                    Text(title).font(T.ui(12.5, .medium)).foregroundStyle(on ? T.text : T.text2)
                    Text(detail).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                ZStack {
                    Circle().stroke(on ? T.accent : T.line, lineWidth: 1.5)
                    Circle().fill(T.accent).padding(3.5.z).opacity(on ? 1 : 0)
                }
                .frame(width: 14.z, height: 14.z).padding(.top, 2.z)
            }
            .padding(10.z)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(on ? T.accentSoft.opacity(0.55) : hover.v ? T.hover : T.panel.opacity(0.4)))
            .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(on ? T.accent.opacity(0.55) : T.line, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
    }
}

struct ProjectPanel: View {
    @Environment(AppModel.self) var model
    let current: String
    let pick: (String) -> Void
    let add: () -> Void
    @StateObject private var query = Box("")
    @StateObject private var hi = Box(0)

    var body: some View {
        let hits = model.projects.filter { query.v.isEmpty || Fuzzy.score(query.v, $0.name) != nil || $0.path.lowercased().contains(query.v.lowercased()) }
        VStack(spacing: 0) {
            HStack(spacing: 8.z) {
                Image(systemName: "magnifyingglass").font(T.ui(12, .medium)).foregroundStyle(T.text3)
                PickerField(placeholder: "Search projects…", text: $query.v,
                            onMove: { d in if !hits.isEmpty { hi.v = (hi.v + d + hits.count) % hits.count } },
                            onSubmit: { if hits.indices.contains(hi.v) { pick(hits[hi.v].id) } })
                    .frame(height: 20.z)
            }
            .padding(.horizontal, 12.z).frame(height: 40.z)
            Hairline()
            ScrollView {
                VStack(spacing: 1) {
                    ForEach(Array(hits.enumerated()), id: \.element.id) { i, p in
                        Button { pick(p.id) } label: {
                            PickRow(title: p.name, subtitle: p.root ? "\(p.shortPath) · not in a project" : p.shortPath, checked: p.id == current, highlighted: hi.v == i) {
                                ProjectBadge(project: p, size: 16)
                            } trail: { EmptyView() }
                        }
                        .buttonStyle(.plain)
                        .onHover { if $0 { hi.v = i } }
                    }
                }
                .padding(5.z)
            }
            .frame(height: min(CGFloat(hits.count) * 41 + 10, 280).z)
            Hairline()
            Button(action: add) {
                PickRow(title: "Add project…", dim: true, height: 34) { Image(systemName: "plus").font(T.ui(11, .semibold)).foregroundStyle(T.text3) } trail: { EmptyView() }
            }
            .buttonStyle(.plain).padding(5.z)
        }
        .frame(width: 340.z)
        .background(T.raised)
        .onAppear { hi.v = hits.firstIndex { $0.id == current } ?? 0 }
    }
}

// MARK: - Snapshot hook

/// `BRIDGE_SNAPSHOT_COMPOSER=/tmp/dir`: with a chat open, render the
/// composer's menus and pickers (popovers are their own windows, so the
/// page snapshots can't see them) and the New task page to PNGs.
enum ComposerSnapshots {
    @MainActor static func run(model: AppModel, run: String, setText: @escaping (String) -> Void) {
        guard let dir = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_COMPOSER"] else { return }
        // The suggestion's keys go to the picked chat's own composer (BRIDGE_SNAPSHOT_CHAT), first.
        if !suggesting, run == ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_CHAT"] {
            suggesting = true
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                await suggestion(model: model, run: run, dir: dir, setText: setText)
                suggesting = false
            }
        }
        guard !started else { return }
        started = true
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            while suggesting { try? await Task.sleep(nanoseconds: 300_000_000) }
            let data = ComposerData.shared
            let focus = { (NSApp.windows.first { $0.isVisible && $0.frame.width > 800 })?.makeKey() }
            for (name, text) in [("at", "@"), ("at-query", "@readme"), ("hash", "#"), ("slash", "/")] {
                focus()
                setText(text)
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                shoot(dir, name)
            }
            // Grows with long text, then shrinks back once it's deleted.
            focus()
            setText((1...9).map { "Line \($0) of a long prompt" }.joined(separator: "\n"))
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "grow")
            setText("Short again")
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "shrink")
            // ⌘V: a long dictated paragraph stays text; a 300-line log and a
            // one-line wall of 23,800 characters become chips.
            setText("⌘V")
            try? await Task.sleep(nanoseconds: 600_000_000)
            let editor = editor(showing: "⌘V")
            setText("")
            try? await Task.sleep(nanoseconds: 300_000_000)
            paste(String(repeating: "So when I dictate a long prompt it should stay as text I can read and edit. ", count: 27), into: editor, run: run, model)
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "paste-text")
            setText("")
            paste((1...300).map { "2026-12-24T19:04:\(String(format: "%02d", $0 % 60))Z INFO GET /api/runs/\($0) 200 12ms" }.joined(separator: "\n"), into: editor, run: run, model)
            paste(String(repeating: "A dictated sentence that runs on. ", count: 700), into: editor, run: run, model)
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            shoot(dir, "paste-chips")
            model.attachments[run]?.forEach { try? FileManager.default.removeItem(atPath: $0.path) }
            model.attachments[run] = nil
            data.snapshotOpen = "send"
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            shoot(dir, "send")
            data.snapshotOpen = "none"
            try? await Task.sleep(nanoseconds: 600_000_000)
            setText("")
            for name in ["model", "model-all", "model-claude", "model-codex", "model-cursor", "model-devin", "access", "context", "plan", "tasks"] {
                data.snapshotOpen = name
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                shoot(dir, name)
                if name == "model" {
                    // The picker's keys, as typed into its search field: → ↓ ←.
                    for (key, code, char) in [("right", UInt16(124), 0xF703), ("down", 125, 0xF701), ("left", 123, 0xF702)] {
                        press(code, char)
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                        shoot(dir, "model-\(key)")
                    }
                }
                data.snapshotOpen = "none"
                try? await Task.sleep(nanoseconds: 600_000_000)
            }
            data.snapshotOpen = ""
            model.composeText = "Add a dark mode toggle to settings, see @"
            model.composeOpen = true
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            shoot(dir, "compose")
            for name in ["compose-direct", "compose-workspace", "compose-base", "compose-slack", "compose-linear"] {
                data.snapshotOpen = name
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                shoot(dir, name)
            }
            data.snapshotOpen = ""
            model.composeOpen = false
        }
    }

    @MainActor static var started = false
    @MainActor static var suggesting = false

    /// The faded suggestion and its keys, typed into the focused editor: ⇥ takes it, esc and typing wave it off, ↩ sends nothing.
    @MainActor static func suggestion(model: AppModel, run: String, dir: String, setText: @escaping (String) -> Void) async {
        guard !model.suggestion(run).isEmpty, let w = NSApp.windows.first(where: { $0.isVisible && $0.frame.width > 800 }) else { return }
        let wait = { (s: Double) in try? await Task.sleep(nanoseconds: UInt64(s * 1e9)) }
        let key = { (code: UInt16, c: String) in
            guard let e = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber, context: nil,
                                           characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: code) else { return }
            NSApp.sendEvent(e)
        }
        let fresh = {
            model.waved.removeAll()
            setText("")
            w.makeKey()
            model.focusComposer += 1
        }
        let sent = { model.runData(run)["messages"].array.filter { $0["role"].string == "user" }.count }
        let before = sent()
        fresh(); await wait(1.5); shoot(dir, "suggest")
        key(36, "\r"); await wait(1); shoot(dir, "suggest-return")
        if sent() != before { print("snapshot: ↩ sent a message with only a suggestion showing") }
        key(48, "\t"); await wait(1); shoot(dir, "suggest-tab")
        setText(""); await wait(1); shoot(dir, "suggest-taken")
        fresh(); await wait(1.5)
        key(53, "\u{1b}"); await wait(1); shoot(dir, "suggest-esc")
        fresh(); await wait(1.5)
        setText("w"); await wait(0.6); setText(""); await wait(1); shoot(dir, "suggest-typed")
        model.waved.removeAll()
        setText("")
    }

    /// An arrow key into the open popover, the way the keyboard sends it.
    @MainActor static func press(_ code: UInt16, _ char: Int) {
        guard let w = NSApp.windows.first(where: { $0.isVisible && String(describing: type(of: $0)).contains("Popover") }),
              let s = UnicodeScalar(char).map({ String(Character($0)) }),
              let e = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber, context: nil,
                                       characters: s, charactersIgnoringModifiers: s, isARepeat: false, keyCode: code) else { return }
        w.makeKey()
        w.sendEvent(e)
    }

    /// What ⌘V does, from a pasteboard of its own so yours stays as it is.
    @MainActor static func paste(_ text: String, into editor: NSTextView?, run: String, _ model: AppModel) {
        let pb = NSPasteboard(name: .init("Bridge.snapshot"))
        pb.clearContents()
        pb.setString(text, forType: .string)
        if let items = Attachment.fromPasteboard(pb) { model.attachments[run, default: []] += items } else { editor?.readSelection(from: pb) }
    }

    /// The composer's text view: the editable one showing this text.
    @MainActor static func editor(showing text: String) -> NSTextView? {
        func find(_ v: NSView) -> NSTextView? {
            if let tv = v as? NSTextView, tv.isEditable, tv.string == text { return tv }
            return v.subviews.lazy.compactMap(find).first
        }
        return NSApp.windows.lazy.compactMap { $0.contentView.flatMap(find) }.first
    }

    /// Every visible window: the main one and any popover on top of it.
    @MainActor static func shoot(_ dir: String, _ name: String) {
        for (i, w) in NSApp.windows.filter({ $0.isVisible && $0.contentView != nil }).enumerated() {
            guard let view = w.contentView?.superview ?? w.contentView, view.bounds.width > 200,
                  let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
            view.cacheDisplay(in: view.bounds, to: rep)
            let suffix = w.frame.width > 800 ? "" : "-pop\(i)"
            try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/composer-\(name)\(suffix).png"))
        }
    }
}
