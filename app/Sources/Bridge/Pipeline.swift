import SwiftUI

/// Settings › Pipeline: what every new session opens with, after its task
/// (server/pipeline.js). prompts/pipeline.md until edited here, then
/// data/pipeline.md; blank turns it off.
struct PipelineSettings: View {
    let q: String
    var body: some View {
        MarkdownFileSettings(q: q, title: "Pipeline", path: "/api/pipeline",
                             detail: "Markdown, styled as you type. Sent after the task in a new session's first message (Linear, Slack, New task, bridge spawn, relaunch), for every agent. {{URL}} is the task's Linear or Slack link, {{BRIEF}} the brief's path, {{USER}} your name, {{BRIDGE}} the bridge tool. Clear it to turn it off",
                             words: "pipeline opening fetch new session first message linear slack plan build pr review")
    }
}

/// Settings › Rules: house rules added to every session's instructions
/// (server/rules.js). prompts/rules.md until edited here, then data/rules.md.
struct CommonRulesSettings: View {
    let q: String
    var body: some View {
        MarkdownFileSettings(q: q, title: "Common rules", path: "/api/rules",
                             detail: "Markdown. {{USER}} becomes your name; a repo's own CLAUDE.md or AGENTS.md still applies on top. Clear it to turn the rules off",
                             words: "common rules house rules instructions prompt worktree rebase branch pr")
    }
}

/// A Markdown file the server ships a default for (`GET`/`POST path` with
/// `{text}` or `{reset}`): edited in place, Revert while it's dirty, Reset
/// to default once it's your own.
struct MarkdownFileSettings: View {
    let q: String
    let title: String
    let path: String
    let detail: String
    let words: String
    @StateObject private var text = Box("")
    @StateObject private var saved = Box("")
    @StateObject private var custom = Box(false)
    @StateObject private var loaded = Box(false)
    @Environment(AppModel.self) var model

    var dirty: Bool { text.v != saved.v }

    var body: some View {
        SSection(title: title, detail: detail) {
            if Prefs.hit(q, words) { editor }
        } trailing: {
            actions
        }
        .task { apply(try? await API.get(path)) }
    }

    var editor: some View {
        MarkdownEditor(text: $text.v, enabled: loaded.v)
            .frame(minHeight: 560)
            .padding(8)
            .opacity(loaded.v ? 1 : 0.5)
    }

    var actions: some View {
        HStack(spacing: 8) {
            if dirty { Button("Revert") { text.v = saved.v }.buttonStyle(LButton(small: true)) }
            else if custom.v { Button("Reset to default") { post(["reset": true], done: "\(title) reset") }.buttonStyle(LButton(small: true)) }
            Button("Save") { post(["text": text.v], done: "\(title) saved") }
                .buttonStyle(LButton(.primary, small: true)).keyboardShortcut("s").disabled(!dirty)
        }
    }

    func apply(_ j: JSON?) {
        guard let j else { return }
        text.v = j["text"].string
        saved.v = text.v
        custom.v = j["custom"].bool
        loaded.v = true
    }

    func post(_ body: [String: Any], done: String) {
        Task {
            await model.act {
                self.apply(try await API.post(self.path, body))
                self.model.say(done)
            }
        }
    }
}
