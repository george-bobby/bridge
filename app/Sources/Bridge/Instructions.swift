import SwiftUI

/// A Markdown file the server ships a default for (`GET`/`POST path` with
/// `{text}` or `{reset}`): the common rules (server/rules.js,
/// prompts/rules.md until edited, then data/rules.md).
@MainActor
final class MarkdownFile: ObservableObject, Identifiable {
    let title: String
    let path: String
    /// Under the title; `help` is the rest, on its info button; `words` find it in a search.
    let detail: String
    let help: String
    let words: String
    @Published var text = ""
    @Published var saved = ""
    @Published var custom = false
    @Published var loaded = false

    init(_ title: String, _ path: String, detail: String, help: String, words: String) {
        (self.title, self.path, self.detail, self.help, self.words) = (title, path, detail, help, words)
    }

    nonisolated var id: String { path }

    var dirty: Bool { text != saved }

    func apply(_ j: JSON?) {
        guard let j else { return }
        text = j["text"].string
        saved = text
        custom = j["custom"].bool
        loaded = true
    }

    func load() async { apply(try? await API.get(path)) }

    func post(_ body: [String: Any], done: String, _ model: AppModel) {
        Task {
            await model.act {
                self.apply(try await API.post(self.path, body))
                model.say(done)
            }
        }
    }
}

/// Settings › Instructions: what every session is told. The common rules,
/// the page's full height, edited in place: Revert while dirty, Reset to
/// default once it's your own, ⌘S saves.
struct InstructionsSettings: View {
    @Environment(AppModel.self) var model
    let q: String
    @StateObject private var rules = MarkdownFile("Common rules", "/api/rules",
        detail: "Every session's house rules, on top of each repo's CLAUDE.md or AGENTS.md",
        help: "Added to every worker's and orchestrator's instructions, in every repo. {{USER}} becomes your name. Clear it to turn the rules off",
        words: "common rules house rules instructions prompt worktree rebase branch pr ticket linear capture markdown edit")

    var body: some View {
        Group {
            if Prefs.hit(q, rules.words) {
                VStack(alignment: .leading, spacing: 10) {
                    MarkdownFileHeader(file: rules)
                    MarkdownFileEditor(file: rules).frame(maxHeight: .infinity)
                }
                // In a search's results the page scrolls: the editor gets a height of its own.
                .frame(height: q.isEmpty ? nil : 460)
                .padding(.bottom, q.isEmpty ? 0 : 28)
            }
        }
        .background(Button("") { if rules.dirty { rules.post(["text": rules.text], done: "\(rules.title) saved", model) } }.keyboardShortcut("s").opacity(0).allowsHitTesting(false))
        .task { await rules.load() }
    }
}

struct MarkdownFileHeader: View {
    @Environment(AppModel.self) var model
    @Environment(\.settingsPrefix) private var prefix
    @ObservedObject var file: MarkdownFile

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(prefix.isEmpty ? file.title : "\(prefix) · \(file.title)").font(T.ui(13, .semibold)).foregroundStyle(T.text)
                Image(systemName: "info.circle").font(.system(size: 11)).foregroundStyle(T.text3).help(file.help)
                Spacer(minLength: 8)
                if file.dirty { Button("Revert") { file.text = file.saved }.buttonStyle(LButton(small: true)) }
                else if file.custom { Button("Reset to default") { file.post(["reset": true], done: "\(file.title) reset", model) }.buttonStyle(LButton(small: true)) }
                Button("Save") { file.post(["text": file.text], done: "\(file.title) saved", model) }
                    .buttonStyle(LButton(.primary, small: true)).disabled(!file.dirty).help("Save (⌘S)")
            }
            .frame(height: B.small)
            Text(file.detail).font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 2)
    }
}

/// Markdown, styled as you type (`MarkdownEditor`), in the settings card.
struct MarkdownFileEditor: View {
    @ObservedObject var file: MarkdownFile

    var body: some View {
        MarkdownEditor(text: $file.text, enabled: file.loaded)
            .padding(8)
            .opacity(file.loaded ? 1 : 0.5)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .card(radius: 10)
    }
}
