import SwiftUI

/// A suggested next prompt (server/suggest.js): Claude Code's own after a
/// Claude turn, a small model's after the other agents'. It follows one reply.
struct Suggestion: Equatable {
    let msgId: String
    let text: String
}

extension AppModel {
    /// The chat's latest message when it's a finished reply.
    private func finishedReply(_ runId: String) -> JSON? {
        guard let last = runData(runId)["messages"].array.last(where: { ["user", "assistant"].contains($0["role"].string) }),
              last["role"].string == "assistant", last["state"].string == "done", !running.contains(runId) else { return nil }
        return last
    }

    /// What `runId`'s empty composer shows faded: its latest reply's suggestion, unless taken, waved off or the setting is off.
    func suggestion(_ runId: String) -> String {
        guard config["harness"]["suggest"].bool, let reply = finishedReply(runId) else { return "" }
        let id = reply["id"].string
        guard !waved.contains(id) else { return "" }
        if let s = suggestions[runId], s.msgId == id { return s.text }
        return reply["suggestion"]["text"].string
    }

    /// Taken or waved off: it doesn't come back for this reply.
    func dismissSuggestion(_ runId: String) {
        guard let reply = finishedReply(runId), !suggestion(runId).isEmpty else { return }
        waved.insert(reply["id"].string)
    }

    /// A composer on screen whose box is empty (or no longer): the server makes suggestions only for these.
    func suggestFocus(_ runId: String, _ empty: Bool) {
        let was = suggestShown.contains(runId)
        guard was != empty else { return }
        if empty { suggestShown.insert(runId) } else { suggestShown.remove(runId) }
        suggestPost?.cancel()
        suggestPost = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            self?.postSuggestFocus()
        }
    }

    /// Tell the server, again after it restarts (its `state` on connecting).
    func postSuggestFocus() {
        let runs = Array(suggestShown)
        Task { _ = try? await API.post("/api/suggest/focus", ["runs": runs]) }
    }
}
