import AppKit
import SwiftTerm
import SwiftUI

// MARK: - Terminal panel
//
// VS Code's integrated terminal: a panel along the bottom of the window with
// any number of plain login shells, toggled with ⌃` (⌘J hides or shows the
// panel, ⌃⇧` adds a shell). A new shell starts in the folder of what's on
// screen: the open session's worktree, else the filtered project, else the
// Default project's folder. Unlike a chat's Terminal tab it never resumes an agent.
// A shell can also run one command (`run`: a source's CLI login, Logins.swift):
// its tab closes when the command succeeds and stays, with a shell, when it fails.

@MainActor
final class Shell: ObservableObject, Identifiable, @preconcurrency LocalProcessTerminalViewDelegate {
    let id = UUID().uuidString
    let view = BridgeTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 260))
    @Published var title = ""
    @Published var dir: String
    /// The command it runs, if any, shown as its tab's name until the shell names it.
    let command: String
    let name: String
    weak var store: ConsoleStore?

    init(dir: String, store: ConsoleStore, command: String = "", name: String = "") {
        self.dir = dir
        self.store = store
        self.command = command
        self.name = name
        view.processDelegate = self
        let shell = TermSession.shell
        view.run(shell, command.isEmpty ? ["-l", "-i"] : ["-l", "-i", "-c", "\(command) || exec \(shell) -l"], environment: TermSession.environment(), in: dir)
    }

    var label: String {
        if !title.isEmpty { return title }
        if !name.isEmpty { return name }
        let shell = URL(fileURLWithPath: TermSession.shell).lastPathComponent
        return dir == NSHomeDirectory() ? shell : "\(shell) · \(URL(fileURLWithPath: dir).lastPathComponent)"
    }

    func kill() { view.stop() }

    /// VS Code's Clear: wipe the buffer and scrollback, and let the shell redraw its prompt.
    func clear() {
        view.getTerminal().resetToInitialState()
        view.send(txt: "\u{0C}")
    }

    func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}
    func setTerminalTitle(source: LocalProcessTerminalView, title: String) { self.title = title }
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {
        guard let d = directory, !d.isEmpty else { return }
        dir = d.hasPrefix("file://") ? (URL(string: d)?.path ?? d) : d
    }
    /// A shell that exits (`exit`, ⌃D) closes its tab, as in VS Code.
    func processTerminated(source: TerminalView, exitCode: Int32?) {
        Task { @MainActor in self.store?.remove(self.id) }
    }
}

@MainActor
final class ConsoleStore: ObservableObject {
    static let shared = ConsoleStore()
    /// The app, for the folder a new shell starts in and the composer the
    /// keyboard goes back to when the panel goes (set by RootView).
    weak var model: AppModel?

    @Published var open = false
    @Published var maximized = false
    @Published var shells: [Shell] = []
    @Published var current: String? = nil
    @Published var height: CGFloat = {
        let h = UserDefaults.standard.double(forKey: "console.height")
        return h > 0 ? h : 280
    }() {
        didSet { UserDefaults.standard.set(Double(height), forKey: "console.height") }
    }

    var active: Shell? { shells.first { $0.id == current } ?? shells.last }

    /// The panel's terminal holds the keyboard.
    var focused: Bool {
        guard open, let r = NSApp.keyWindow?.firstResponder as? NSView else { return false }
        return shells.contains { r === $0.view || r.isDescendant(of: $0.view) }
    }

    /// Where a new shell starts: what's on screen (`AppModel.contextFolder`).
    var folder: String { model?.contextFolder ?? NSHomeDirectory() }

    /// ⌃`: open the panel and focus its terminal; from inside the terminal, hide it.
    func toggle() {
        if focused { return hide() }
        if shells.isEmpty { return add(folder) }
        show()
    }

    /// ⌘J: the panel itself, focus aside.
    func togglePanel() {
        if open { hide() } else if shells.isEmpty { add(folder) } else { show() }
    }

    func show() {
        withAnimation(M.snappy) { open = true }
        focus()
    }

    func hide() {
        let had = focused
        withAnimation(M.snappy) { open = false; maximized = false }
        if had { handBack() }
    }

    /// The keyboard leaves the panel for the chat's composer, if one is open.
    private func handBack() {
        NSApp.keyWindow?.makeFirstResponder(nil)
        if let model, model.isChatRoute { model.focusComposer += 1 }
    }

    /// A new shell in `dir`, shown and focused.
    func add(_ dir: String) {
        let path = FileManager.default.fileExists(atPath: dir) ? dir : NSHomeDirectory()
        let s = Shell(dir: path, store: self)
        withAnimation(M.snappy) {
            shells.append(s)
            current = s.id
        }
        show()
    }

    /// `command` in a new shell in your home folder, shown and focused; the
    /// same command already running is brought back instead of started twice.
    func run(_ command: String, name: String) {
        if let s = shells.first(where: { $0.command == command }) { return select(s.id, showing: true) }
        let s = Shell(dir: NSHomeDirectory(), store: self, command: command, name: name)
        withAnimation(M.snappy) {
            shells.append(s)
            current = s.id
        }
        show()
    }

    func select(_ id: String, showing: Bool = false) {
        if showing { withAnimation(M.snappy) { open = true } }
        current = id
        focus()
    }

    func kill(_ id: String? = nil) {
        guard let s = id.flatMap({ i in shells.first { $0.id == i } }) ?? active else { return }
        s.kill()
        remove(s.id)
    }

    /// A shell gone (killed, or it exited): its tab closes, and the panel
    /// with the last one. The keyboard stays in the panel if it was there,
    /// else goes back to the composer.
    func remove(_ id: String) {
        guard let i = shells.firstIndex(where: { $0.id == id }) else { return }
        let had = focused
        withAnimation(M.snappy) {
            shells.remove(at: i)
            if current == id { current = shells.indices.contains(i) ? shells[i].id : shells.last?.id }
            if shells.isEmpty { open = false; maximized = false }
        }
        if had { if open { focus() } else { handBack() } }
    }

    func step(_ d: Int) {
        guard let s = active, let i = shells.firstIndex(where: { $0.id == s.id }), shells.count > 1 else { return }
        select(shells[(i + d + shells.count) % shells.count].id)
    }

    func toggleMaximized() { withAnimation(M.snappy) { maximized.toggle() } }

    /// The view lands in the window a beat after the panel appears.
    func focus(_ tries: Int = 6) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            guard let self, self.open, let s = self.active else { return }
            if let w = s.view.window { w.makeFirstResponder(s.view) } else if tries > 0 { self.focus(tries - 1) }
        }
    }
}

extension AppModel {
    /// Where a new shell starts: the open chat's worktree, else the chat
    /// page's or the filtered project's folder, else Default's, else home.
    var contextFolder: String {
        let fm = FileManager.default
        if case .session(let id) = route, let dir = sessions.first(where: { $0.id == id })?.worktree, !dir.isEmpty, fm.fileExists(atPath: dir) { return dir }
        if let p = contextProject.flatMap(project), fm.fileExists(atPath: p.path) { return p.path }
        if let root = project(AppModel.rootId)?.path, fm.fileExists(atPath: root) { return root }
        return NSHomeDirectory()
    }
}

// MARK: - Layout

/// The page with the terminal panel under it.
struct Workbench<Content: View>: View {
    @ObservedObject var console = ConsoleStore.shared
    @ViewBuilder let content: () -> Content

    var body: some View {
        GeometryReader { geo in
            let room = max(0, geo.size.height - 140)
            VStack(spacing: 0) {
                content()
                    .frame(minHeight: 0, maxHeight: .infinity)
                    .clipped()
                    .opacity(console.open && console.maximized ? 0 : 1)
                if console.open {
                    ConsolePanel(console: console, room: room)
                        .frame(height: console.maximized ? geo.size.height : min(max(console.height, 120), room))
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
        }
        .animation(M.snappy, value: console.open)
        .animation(M.snappy, value: console.maximized)
    }
}

struct ConsolePanel: View {
    @ObservedObject var console: ConsoleStore
    let room: CGFloat
    @StateObject private var dragStart = Box<CGFloat?>(nil)

    var body: some View {
        VStack(spacing: 0) {
            header
            Hairline()
            ZStack {
                T.panel
                if let s = console.active {
                    TerminalHost(view: s.view)
                        .padding(.leading, 12).padding(.top, 6).padding(.bottom, 4)
                }
            }
        }
        .background(T.panel)
        .overlay(alignment: .top) { Rectangle().fill(T.line).frame(height: 1) }
        .overlay(alignment: .top) { grip }
    }

    /// The top edge: drag to resize, double-click to maximize.
    var grip: some View {
        Color.clear
            .frame(height: 6)
            .contentShape(Rectangle())
            .onHover { inside in if inside { NSCursor.resizeUpDown.push() } else { NSCursor.pop() } }
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { g in
                        if dragStart.v == nil { dragStart.v = console.maximized ? room : min(console.height, room) }
                        if console.maximized { console.maximized = false }
                        console.height = min(max((dragStart.v ?? 0) - g.translation.height, 120), room)
                    }
                    .onEnded { _ in dragStart.v = nil }
            )
            .onTapGesture(count: 2) { console.toggleMaximized() }
    }

    var header: some View {
        HStack(spacing: 6) {
            Text("TERMINAL").font(T.ui(10.5, .semibold)).tracking(0.6).foregroundStyle(T.text2)
                .padding(.trailing, 6)
            ScrollView(.horizontal) {
                HStack(spacing: 2) {
                    ForEach(console.shells) { s in
                        ConsoleTab(shell: s, on: s.id == console.active?.id,
                                   select: { console.select(s.id) }, close: { console.kill(s.id) })
                            .transition(.opacity.combined(with: .scale(scale: 0.9, anchor: .leading)))
                    }
                }
            }
            .scrollIndicators(.never)
            Spacer(minLength: 8)
            IconButton(icon: "plus", help: "New terminal (\(KeyMap.shared.label("new-terminal")))", size: B.small) { console.add(console.folder) }
            IconButton(icon: "trash", help: "Kill terminal", size: B.small) { console.kill() }
            IconButton(icon: console.maximized ? "chevron.down" : "chevron.up", help: console.maximized ? "Restore panel size" : "Maximize panel size", size: B.small) {
                console.toggleMaximized()
            }
            IconButton(icon: "xmark", help: "Hide panel (\(KeyMap.shared.label("terminal-panel")))", size: B.small) { console.hide() }
        }
        .padding(.leading, 14).padding(.trailing, 8)
        .frame(height: 34)
    }
}

struct ConsoleTab: View {
    @ObservedObject var shell: Shell
    let on: Bool
    let select: () -> Void
    let close: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "terminal").font(.system(size: 10.5, weight: .medium)).foregroundStyle(on ? T.text : T.text3)
            Text(shell.label).font(T.ui(11.5, on ? .medium : .regular)).foregroundStyle(on ? T.text : T.text2).lineLimit(1)
            Button(action: close) {
                Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(T.text3)
                    .frame(width: 14, height: 14).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(hover.v || on ? 1 : 0)
            .help("Kill terminal")
        }
        .padding(.leading, 9).padding(.trailing, 5)
        .frame(height: 24)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(on ? T.selected : hover.v ? T.hover : .clear))
        .contentShape(Rectangle())
        .onTapGesture(perform: select)
        .hoverBox(hover)
        .help(shell.dir)
    }
}
