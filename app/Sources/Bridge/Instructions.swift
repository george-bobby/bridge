import SwiftUI

/// One of the Markdown files the server ships a default for (`GET`/`POST
/// path` with `{text}` or `{reset}`): the common rules (server/rules.js,
/// prompts/rules.md until edited, then data/rules.md) and the pipeline
/// (server/pipeline.js, prompts/pipeline.md, then data/pipeline.md).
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

/// Settings › Instructions: what every session is told. The common rules and
/// the pipeline side by side, each half the page and its full height, edited
/// in place: Revert while dirty, Reset to default once it's your own, ⌘S saves.
struct InstructionsSettings: View {
    @Environment(AppModel.self) var model
    let q: String
    @StateObject private var rules = MarkdownFile("Common rules", "/api/rules",
        detail: "Every session's house rules, on top of each repo's CLAUDE.md or AGENTS.md",
        help: "Added to every worker's and orchestrator's instructions, in every repo. {{USER}} becomes your name. Clear it to turn the rules off",
        words: "common rules house rules instructions prompt worktree rebase branch pr markdown edit")
    @StateObject private var pipeline = MarkdownFile("Pipeline", "/api/pipeline",
        detail: "How a new session works its task, sent with it in its first message",
        help: "Sent after the task in a new session's first message (Linear, Slack, New task, bridge spawn, relaunch), for every agent. {{URL}} is the task's Linear or Slack link, {{BRIEF}} the brief's path, {{USER}} your name, {{BRIDGE}} the bridge tool. Clear it to turn it off",
        words: "pipeline opening fetch new session first message linear slack plan build pr review markdown edit")

    var body: some View {
        let shown = [rules, pipeline].filter { Prefs.hit(q, $0.words) }
        Group {
            if !shown.isEmpty {
                GeometryReader { g in
                    let w = max((g.size.width - 20 * CGFloat(shown.count - 1)) / CGFloat(shown.count), 0)
                    Grid(alignment: .topLeading, horizontalSpacing: 20, verticalSpacing: 10) {
                        GridRow {
                            ForEach(shown) { MarkdownFileHeader(file: $0).frame(width: w, alignment: .leading) }
                        }
                        GridRow {
                            ForEach(shown) { MarkdownFileEditor(file: $0).frame(width: w).frame(maxHeight: .infinity) }
                        }
                    }
                }
                // In a search's results the page scrolls: the editors get a height of their own.
                .frame(height: q.isEmpty ? nil : 460)
                .padding(.bottom, q.isEmpty ? 0 : 28)
            }
        }
        .background(Button("") { for f in [rules, pipeline] where f.dirty { f.post(["text": f.text], done: "\(f.title) saved", model) } }.keyboardShortcut("s").opacity(0).allowsHitTesting(false))
        .task { await rules.load() }
        .task { await pipeline.load() }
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
