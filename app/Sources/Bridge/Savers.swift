import SwiftUI
import AppKit

// Settings › Token savers: the token savers (RTK, Caveman, Ponytail) that can be
// switched on for the agents on this Mac, then one saver's own options (a
// search shows every saver's), read from and written to where the saver
// keeps them. Every change says what it writes and runs before it does.
// Server: server/tokens.js.

@MainActor
final class SaversStore: ObservableObject {
    @Published var list: [JSON] = []
    /// The saver id a switch or option is being applied to.
    @Published var busy = ""

    func load() async {
        if let j = try? await API.get("/api/tokens/savers") { list = j["savers"].array }
    }
}

struct SaversSettings: View {
    let q: String
    @StateObject private var store = SaversStore()
    /// The saver whose options show ("" is the first).
    @StateObject private var picked = Box("")

    /// Savers with options to set: one the server can't read yet (not installed) has none.
    var configurable: [JSON] { store.list.filter { !$0["options"].array.isEmpty } }

    var body: some View {
        // SSection hides itself with no rows, so the load hangs off a wrapper that is always there.
        VStack(alignment: .leading, spacing: 0) {
            SaversSection(q: q, store: store)
            if !q.isEmpty {
                ForEach(store.list, id: \.self["id"].string) { s in SaverOptions(q: q, saver: s, store: store) }
            } else if let s = configurable.first(where: { $0["id"].string == picked.v }) ?? configurable.first {
                SaverOptions(q: q, saver: s, store: store, title: "Options") {
                    SlidingTabs(tabs: configurable.map { .init(id: $0["id"].string, label: $0["name"].string) }, selection: Binding(get: { s["id"].string }, set: { picked.v = $0 }))
                }
            }
        }
        .task { await store.load() }
        .onReload { _ in await store.load() }
    }
}

// MARK: Token savers

struct SaversSection: View {
    let q: String
    @ObservedObject var store: SaversStore
    @Environment(AppModel.self) var model

    var body: some View {
        SSection(title: "Token savers", detail: "Each switch shows the commands it runs first; new sessions pick up the change") {
            ForEach(store.list, id: \.self["id"].string) { s in
                if Prefs.hit(q, "token savers reduce", s["name"].string, s["blurb"].string) { row(s) }
            }
        }
    }

    func row(_ s: JSON) -> some View {
        let id = s["id"].string
        var detail = s["blurb"].string
        if let stats = s["stats"].nonEmpty { detail += "\n\(stats)" }
        return SRow(title: s["name"].string, detail: detail) {
            HStack(spacing: 10.z) {
                ForEach(s["agents"].array, id: \.self["agent"].string) { a in
                    Chip(text: a["agent"].string, dot: a["on"].bool ? T.green : T.text3.opacity(0.4))
                }
                if let u = URL(string: s["url"].string) {
                    IconButton(icon: "arrow.up.right.square", help: s["url"].string, size: B.small) { NSWorkspace.shared.open(u) }
                }
                if store.busy == id { ProgressView().controlSize(.small.z) }
                SToggle(on: Binding(get: { s["enabled"].bool }, set: { on in flip(s, on) }))
                    .disabled(!store.busy.isEmpty)
            }
        }
    }

    /// Shows the exact commands and what they touch, then runs them.
    func flip(_ s: JSON, _ on: Bool) {
        let cmds = s[on ? "enable" : "disable"].array.map { $0.array.map(\.string).joined(separator: " ") }
        let a = NSAlert()
        a.messageText = "\(on ? "Turn on" : "Turn off") \(s["name"].string)?"
        a.informativeText = "Bridge will run:\n\n" + cmds.joined(separator: "\n") + "\n\n" + s["changes"].string
        a.addButton(withTitle: on ? "Turn on" : "Turn off")
        a.addButton(withTitle: "Cancel")
        guard a.runModal() == .alertFirstButtonReturn else { return }
        let id = s["id"].string
        store.busy = id
        Task {
            await model.act {
                _ = try await API.request("POST", "/api/tokens/savers", ["id": id, "on": on], timeout: 900)
                model.say("\(s["name"].string) \(on ? "on" : "off") for new sessions")
            }
            await store.load()
            store.busy = ""
        }
    }
}

// MARK: A saver's options

/// One saver's options; on the page, `picker` in the header switches saver.
struct SaverOptions<Picker: View>: View {
    let q: String
    let saver: JSON
    @ObservedObject var store: SaversStore
    var title = ""
    @ViewBuilder var picker: () -> Picker

    var name: String { saver["name"].string }
    var detail: String {
        let file = saver["config"].string
        return file.isEmpty ? "" : "Kept in \(file)"
    }

    var body: some View {
        SSection(title: title.isEmpty ? "\(name) options" : title, detail: detail) {
            ForEach(saver["options"].array, id: \.self["key"].string) { o in
                if Prefs.hit(q, "token savers options", name, o["title"].string, o["detail"].string, o["key"].string) {
                    SaverOptionRow(saver: saver, o: o, store: store)
                }
            }
        } trailing: { picker() }
    }
}

extension SaverOptions where Picker == EmptyView {
    init(q: String, saver: JSON, store: SaversStore) {
        self.init(q: q, saver: saver, store: store) { EmptyView() }
    }
}

/// One option: a switch, a menu, or a field saved with Return.
struct SaverOptionRow: View {
    let saver: JSON
    let o: JSON
    @ObservedObject var store: SaversStore
    @Environment(AppModel.self) var model
    @StateObject private var draft = Box("")

    var type: String { o["type"].string }
    var shown: String { type == "list" ? o["value"].array.map(\.string).joined(separator: ", ") : o["value"].string }

    var body: some View {
        SRow(title: o["title"].string, detail: o["detail"].string, key: o["key"].string) { control }
            .disabled(!store.busy.isEmpty)
    }

    @ViewBuilder var control: some View {
        switch type {
        case "bool": SToggle(on: Binding(get: { o["value"].bool }, set: { save($0, $0 ? "on" : "off") }))
        case "choice": choice
        case "secret": secret
        default: field
        }
    }

    var choice: some View {
        let pairs = o["choices"].array.map { ($0["value"].string, $0["label"].string) }
        return SSelect(value: o["value"].string, choices: pairs) { v in
            if v != o["value"].string { save(v, pairs.first { $0.0 == v }?.1 ?? v) }
        }
    }

    var field: some View {
        SInput(placeholder: type == "number" ? o["default"].string : "", text: $draft.v, width: type == "number" ? 90 : 240, mono: type != "text")
            .onSubmit { if draft.v != shown { save(draft.v, draft.v.isEmpty ? "empty" : draft.v) } }
            .onAppear { draft.v = shown }
            .onChange(of: shown) { _, v in draft.v = v }
    }

    var secret: some View {
        HStack(spacing: 10.z) {
            Chip(text: o["value"].bool ? "Set" : "Not set")
            SInput(placeholder: o["value"].bool ? "Replace" : "Set", text: $draft.v, secure: true, width: 180)
                .onSubmit { if !draft.v.isEmpty { save(draft.v, "a new value") } }
        }
    }

    /// Says what the change writes and runs, then applies it.
    func save(_ value: Any, _ label: String) {
        let a = NSAlert()
        a.messageText = "Set \(saver["name"].string) \(o["title"].string.lowercased()) to \(label)?"
        a.informativeText = "Bridge \(o["how"].string)."
        a.addButton(withTitle: "Set")
        a.addButton(withTitle: "Cancel")
        guard a.runModal() == .alertFirstButtonReturn else {
            draft.v = type == "secret" ? "" : shown
            return
        }
        let id = saver["id"].string
        store.busy = id
        Task {
            await model.act {
                _ = try await API.request("POST", "/api/tokens/savers/option", ["id": id, "key": o["key"].string, "value": value], timeout: 300)
                model.say("\(saver["name"].string): \(o["title"].string.lowercased()) saved")
            }
            if type == "secret" { draft.v = "" }
            await store.load()
            store.busy = ""
        }
    }
}
