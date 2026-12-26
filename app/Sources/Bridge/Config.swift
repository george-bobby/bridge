import AppKit
import SwiftUI

// Settings › Agents › Config: an installed agent's own settings file
// (~/.claude/settings.json, ~/.codex/config.toml, ~/.cursor/cli-config.json,
// ~/.config/devin/config.json) as plain text. The server saves only what
// parses, in one rename, keeping the copy it replaces as <name>.bridge.bak,
// and won't overwrite a change made on disk since the editor read it; the
// editor looks for one every few seconds while it's open. Server:
// customize.js readConfig/writeConfig.

/// The open config, kept across pane switches so a draft isn't lost.
@MainActor
final class AgentConfigStore: ObservableObject {
    static let shared = AgentConfigStore()
    @Published var open: AgentKind?
    @Published var text = ""
    @Published var saved = ""
    /// The hash of the file the text is based on ("" when there's none yet).
    @Published var version = ""
    @Published var path = ""
    @Published var shown = ""
    @Published var format = ""
    @Published var exists = false
    @Published var loading = false
    @Published var saving = false
    /// Why the last save was refused: the server names the line.
    @Published var error = ""
    /// The file as it is now, after it changed on disk under unsaved edits.
    @Published var changed: JSON?
    /// It changed on disk with nothing unsaved here, and is shown as it is now.
    @Published var reloaded = false

    var dirty: Bool { text != saved }
    var name: String { (path as NSString).lastPathComponent }
    func route(_ a: AgentKind) -> String { "/api/customize/config/\(a.rawValue)" }

    func show(_ a: AgentKind) async {
        if dirty, let cur = open {
            guard cur != a, confirmDiscard("\(cur.label)'s config") else { return }
        }
        // Another agent's file: nothing of the last one's is kept, so a failed read can be tried again.
        if open != a {
            text = ""
            saved = ""
            version = ""
            path = ""
            changed = nil
        }
        open = a
        loading = true
        error = ""
        reloaded = false
        do { take(try await API.get(route(a))) } catch { self.error = (error as? APIError)?.message ?? error.localizedDescription }
        loading = false
    }

    /// The file as read becomes the editor's text and what it's based on.
    func take(_ j: JSON) {
        text = j["text"].string
        saved = text
        version = j["version"].string
        path = j["path"].string
        shown = j["shown"].string
        format = j["format"].string
        exists = j["exists"].bool
        changed = nil
    }

    /// Reads the file again: a change under unsaved edits waits for a choice, otherwise it's shown.
    func check() async {
        guard let a = open, !loading, !saving, let j = try? await API.get(route(a)), open == a, j["version"].string != version else { return }
        if dirty { changed = j } else {
            take(j)
            reloaded = true
        }
    }

    func save(_ model: AppModel) async {
        guard let a = open else { return }
        let sent = text
        saving = true
        error = ""
        do {
            let out = try await API.post(route(a), ["text": sent, "version": version])
            if out["conflict"].bool {
                changed = try? await API.get(route(a))
            } else {
                saved = sent
                version = out["version"].string
                exists = true
                reloaded = false
                model.say("Saved \(name)")
            }
        } catch {
            self.error = (error as? APIError)?.message ?? error.localizedDescription
        }
        saving = false
    }

    /// Theirs: the file as it is now replaces the draft.
    func reload() {
        if let j = changed { take(j) }
        reloaded = false
    }

    /// Yours: the next save goes over what's on disk now.
    func keepMine() {
        if let j = changed {
            version = j["version"].string
            exists = j["exists"].bool
        }
        changed = nil
    }

    func close() {
        open = nil
        text = ""
        saved = ""
        error = ""
        changed = nil
        reloaded = false
    }
}

extension AgentConfigStore {
    /// Snapshot pages (App.swift), on the demo's Claude file: `agent-config` the editor;
    /// `agent-config-changed` an unsaved edit the file then changes under, found by the
    /// editor's own check; `agent-config-error` a save the server refuses.
    func snapshot(_ page: String, _ model: AppModel) async {
        await show(.claude)
        if page == "agent-config" { return }
        let modelLine = #""model": "[^"]*""#
        let other = saved.contains(#""model": "haiku""#) ? "opus" : "haiku"
        text = text.replacingOccurrences(of: modelLine, with: #""model": "sonnet""#, options: .regularExpression)
        if page == "agent-config-changed" {
            _ = try? await API.post(route(.claude), ["text": saved.replacingOccurrences(of: modelLine, with: "\"model\": \"\(other)\"", options: .regularExpression), "version": version])
            await check()
        } else {
            text = text.replacingOccurrences(of: modelLine, with: #""model": sonnet"#, options: .regularExpression)
            await save(model)
        }
    }
}

/// The config at the page's full height: Back, Reveal in Finder, Revert while dirty, Save (⌘S).
struct AgentConfigEditor: View {
    @Environment(AppModel.self) var model
    @ObservedObject var store = AgentConfigStore.shared
    let agent: AgentKind

    var body: some View {
        VStack(alignment: .leading, spacing: 12.z) {
            header
            if let j = store.changed { changedBanner(j) }
            CodeEditor(text: $store.text, enabled: !store.loading)
                .background(T.codeBg, in: RoundedRectangle(cornerRadius: 12.z, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(T.line, lineWidth: 1))
                .opacity(store.loading ? 0.5 : 1)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            footer
        }
        .animation(M.snappy, value: store.changed != nil)
        .onChange(of: store.text) { if store.dirty { store.reloaded = false } }
        .task(id: agent) {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                await store.check()
            }
        }
    }

    var header: some View {
        HStack(spacing: 10.z) {
            IconButton(icon: "chevron.left", help: "Back to agents") { leave() }
            AgentMark(agent: agent, size: 22)
            VStack(alignment: .leading, spacing: 2.z) {
                HStack(spacing: 6.z) {
                    Text("\(agent.label) config").font(T.ui(14, .semibold)).foregroundStyle(T.text)
                    if store.dirty { Circle().fill(T.accent).frame(width: 6.z, height: 6.z).help("Unsaved") }
                }
                Text(store.shown).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            }
            Spacer()
            IconButton(icon: "folder", help: "Reveal in Finder") { revealInFinder(store.path) }
                .disabled(!store.exists)
            if store.dirty { Button("Revert") { store.text = store.saved }.buttonStyle(LButton()) }
            Button("Save") { Task { await store.save(model) } }
                .buttonStyle(LButton(.primary))
                .keyboardShortcut("s")
                .disabled(!store.dirty || store.loading || store.saving)
        }
    }

    func changedBanner(_ j: JSON) -> some View {
        HStack(spacing: 12.z) {
            Image(systemName: "exclamationmark.triangle.fill").font(T.ui(12)).foregroundStyle(T.orange)
            VStack(alignment: .leading, spacing: 2.z) {
                Text("\(store.name) changed on disk while it was open").font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                Text("Reload shows it as it is now; Keep mine saves yours over it").font(T.ui(11.5)).foregroundStyle(T.text3)
            }
            Spacer()
            Button("Keep mine") { store.keepMine() }.buttonStyle(LButton(small: true))
            Button("Reload") { store.reload() }.buttonStyle(LButton(.primary, small: true))
        }
        .padding(12.z)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.orange.opacity(0.07)))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.orange.opacity(0.3), lineWidth: 1))
        .transition(.opacity)
    }

    @ViewBuilder var footer: some View {
        if !store.error.isEmpty {
            Label(store.error, systemImage: "exclamationmark.circle.fill").font(T.ui(11.5)).foregroundStyle(T.red)
        } else if store.reloaded {
            Text("\(store.name) changed on disk; this is it as it is now").font(T.ui(11.5)).foregroundStyle(T.text3)
        } else {
            Text(note).font(T.ui(11.5)).foregroundStyle(T.text3)
        }
    }

    var note: String {
        let kind = store.format == "toml" ? "TOML" : store.format == "jsonc" ? "JSON (comments allowed)" : "JSON"
        return store.exists ? "Saves only valid \(kind); the copy it replaces stays as \(store.name).bridge.bak" : "Not created yet: Save creates it, as valid \(kind)"
    }

    func leave() {
        if store.dirty && !confirmDiscard("\(agent.label)'s config") { return }
        store.close()
    }
}

/// Plain monospaced text: no smart quotes, dashes or replacements (a curly
/// quote breaks JSON), no spell check; typing is undoable, a load isn't.
struct CodeEditor: NSViewRepresentable {
    @Binding var text: String
    var enabled = true
    /// Read here, so a zoom step redraws it with its font at the new size.
    var font: NSFont { .monospacedSystemFont(ofSize: 12.5 * Zoom.shared.factor, weight: .regular) }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.autohidesScrollers = true
        guard let tv = scroll.documentView as? NSTextView else { return scroll }
        tv.delegate = context.coordinator
        tv.isRichText = false
        tv.allowsUndo = true
        tv.drawsBackground = false
        tv.font = font
        tv.textColor = NT.text
        tv.insertionPointColor = NT.text
        tv.textContainerInset = NSSize(width: 10.z, height: 12.z)
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticTextReplacementEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.isContinuousSpellCheckingEnabled = false
        tv.isGrammarCheckingEnabled = false
        tv.isAutomaticLinkDetectionEnabled = false
        tv.isAutomaticDataDetectionEnabled = false
        tv.smartInsertDeleteEnabled = false
        context.coordinator.set(text, in: tv)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? NSTextView else { return }
        tv.isEditable = enabled
        if tv.font != font { tv.font = font; tv.textContainerInset = NSSize(width: 10.z, height: 12.z) }
        if tv.string != text { context.coordinator.set(text, in: tv) }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: CodeEditor
        init(_ parent: CodeEditor) { self.parent = parent }

        /// A load, reload or revert: kept off the undo stack, the caret kept where it fits.
        func set(_ s: String, in tv: NSTextView) {
            let caret = min(tv.selectedRange().location, (s as NSString).length)
            tv.undoManager?.disableUndoRegistration()
            tv.string = s
            tv.undoManager?.enableUndoRegistration()
            tv.setSelectedRange(NSRange(location: caret, length: 0))
        }

        func textDidChange(_ note: Notification) {
            if let tv = note.object as? NSTextView { parent.text = tv.string }
        }
    }
}
