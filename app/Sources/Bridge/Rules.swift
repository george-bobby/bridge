import SwiftUI

/// The common rules (server/rules.js: prompts/rules.md until edited, then
/// data/rules.md), through `GET`/`POST /api/rules` with `{text}` or `{reset}`;
/// `home` lists the agents' own files that carry them, if any.
@MainActor
final class RulesFile: ObservableObject {
    static let words = "common rules house rules instructions prompt worktree rebase branch pr ticket linear capture markdown edit"
    @Published var text = ""
    @Published var saved = ""
    @Published var custom = false
    @Published var home: [String] = []
    @Published var failed: [String] = []
    @Published var loaded = false
    @Published var loadError = ""

    var dirty: Bool { text != saved }
    /// Who reads the rules: every agent from its own files, else Bridge's sessions (and why).
    var reach: String {
        if !failed.isEmpty { return "Couldn't update \(failed.joined(separator: ", ")), so Bridge adds these to every session it starts." }
        if home.isEmpty { return "Bridge adds these to every session it starts." }
        return "Every agent reads these, in Bridge or not: \(home.joined(separator: ", "))."
    }

    func apply(_ j: JSON?) {
        guard let j else { return }
        text = j["text"].string
        saved = text
        custom = j["custom"].bool
        home = j["home"].array.map { "\($0["path"].string) (\($0["agents"].string))" }
        failed = j["failed"].array.map(\.string)
        loaded = true
    }

    func load() async {
        loadError = ""
        do { apply(try await API.get("/api/rules")) } catch { loadError = error.localizedDescription }
    }

    func post(_ body: [String: Any], done: String, _ model: AppModel) {
        let sent = text
        Task {
            await model.act {
                let typed = self.text
                self.apply(try await API.post("/api/rules", body))
                // Typing went on while a save was out: keep it, unsaved.
                if body["text"] != nil, typed != sent { self.text = typed }
                model.say(done)
            }
        }
    }
}

/// Settings › Rules: the common rules at the page's full height, edited in
/// place: Revert while dirty, Reset to default once it's your own, ⌘S saves.
struct RulesSettings: View {
    @Environment(AppModel.self) var model
    @Environment(\.settingsPrefix) private var prefix
    let q: String
    @StateObject private var rules = RulesFile()

    var body: some View {
        Group {
            if Prefs.hit(q, RulesFile.words) {
                VStack(alignment: .leading, spacing: 10.z) {
                    header
                    if !rules.loaded && !rules.loadError.isEmpty {
                        LoadError(title: "Couldn't load the common rules", message: rules.loadError) { Task { await rules.load() } }
                            .frame(maxHeight: .infinity, alignment: .top)
                    } else {
                        MarkdownEditor(text: $rules.text, enabled: rules.loaded)
                            .padding(8.z)
                            .opacity(rules.loaded ? 1 : 0.5)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .card(radius: 10)
                    }
                }
                // In a search's results the page scrolls: the editor gets a height of its own.
                .frame(height: q.isEmpty ? nil : 460.z)
                .padding(.bottom, q.isEmpty ? 0 : 28.z)
            }
        }
        .background(Button("") { save() }.keyboardShortcut("s").opacity(0).allowsHitTesting(false))
        .task { await rules.load() }
        .onReload { _ in if !rules.dirty { await rules.load() } }
    }

    var header: some View {
        VStack(alignment: .leading, spacing: 3.z) {
            HStack(spacing: 8.z) {
                Text(prefix.isEmpty ? "Common rules" : "\(prefix) · Common rules").font(T.ui(13, .semibold)).foregroundStyle(T.text)
                Image(systemName: "info.circle").font(T.ui(11)).foregroundStyle(T.text3)
                    .help("House rules for every repo, on top of its own CLAUDE.md or AGENTS.md. {{USER}} becomes your name. Clear it to turn the rules off")
                Spacer(minLength: 8.z)
                if rules.dirty { Button("Revert") { rules.text = rules.saved }.buttonStyle(LButton(small: true)) }
                else if rules.custom { Button("Reset to default") { rules.post(["reset": true], done: "Common rules reset", model) }.buttonStyle(LButton(small: true)) }
                Button("Save") { save() }
                    .buttonStyle(LButton(.primary, small: true)).disabled(!rules.dirty).help("Save (⌘S)")
            }
            .frame(height: B.small.z)
            Text(rules.reach)
                .font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true).opacity(rules.loaded ? 1 : 0)
        }
        .padding(.horizontal, 2.z)
    }

    func save() { if rules.dirty { rules.post(["text": rules.text], done: "Common rules saved", model) } }
}
