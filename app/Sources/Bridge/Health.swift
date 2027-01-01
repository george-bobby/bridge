import AppKit
import SwiftUI

/// Settings › Health: what went wrong on this Mac (`GET /api/health`,
/// server/health.js): the server's error log, Bridge's crash reports and each
/// agent's last 7 days. Read while the pane is open (`AppModel.pollEvery`).
/// In a Settings search, one row that opens it.
struct HealthSettings: View {
    @Environment(AppModel.self) var model
    let q: String
    /// The rows unfolded: an error's id, or a crash report's file name.
    @StateObject private var unfolded = Box(Set<String>())
    /// The `health-open` snapshot page (App.swift): the first error and crash report unfolded.
    @MainActor static var snapshotOpen = false

    var data: JSON { model.health }

    var body: some View {
        if q.isEmpty { page } else { results }
    }

    @ViewBuilder var results: some View {
        SSection(title: "Errors and crashes") {
            if Prefs.hit(q, SettingsPane.health.words) {
                SRow(title: "Health", detail: "The server's errors, Bridge's crash reports and each agent's week") {
                    Button("Open") { model.openSettings(.health) }.buttonStyle(LButton(small: true))
                }
            }
        }
    }

    var page: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("What went wrong on this Mac, kept only here. A new kind of error or a new crash also puts one to-do in your Inbox.")
                .font(T.ui(13)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true).padding(.bottom, 20.z)
            if data.isNull { loading } else { sections }
        }
        .task { await model.loadHealth() }
        .onReload { _ in await model.loadHealth() }
        .onChange(of: data, initial: true) {
            guard Self.snapshotOpen, unfolded.v.isEmpty else { return }
            unfolded.v = Set([errors.first?["id"].string, crashes.first?["file"].string].compactMap { $0 })
        }
    }

    @ViewBuilder var loading: some View {
        if let e = model.errors["health"] {
            LoadError(title: "Couldn't read Bridge's health", message: e) { Task { await model.loadHealth() } }
        } else {
            ProgressView().controlSize(.small.z).frame(maxWidth: .infinity).padding(30.z)
        }
    }

    @ViewBuilder var sections: some View {
        if let e = model.errors["health"] {
            LoadError(title: "Couldn't read Bridge's health: this is the last read", message: e, compact: true) { Task { await model.loadHealth() } }
                .padding(.bottom, 20.z)
        }
        errorsSection
        crashesSection
        agentsSection
    }

    func toggle(_ key: String) {
        withAnimation(M.snappy) { if unfolded.v.contains(key) { unfolded.v.remove(key) } else { unfolded.v.insert(key) } }
    }
}

// MARK: - Server errors

extension HealthSettings {
    var errors: [JSON] { data["errors"].array }

    var errorsSection: some View {
        SSection(title: "Server errors", detail: errorsDetail) {
            if errors.isEmpty {
                HealthEmpty(text: "No errors logged. A request that fails, an agent that won't start or a background job that throws shows up here.")
            } else {
                ForEach(errors, id: \.self) { e in errorRow(e) }
            }
        }
    }

    var errorsDetail: String {
        let times = errors.reduce(0) { $0 + $1["count"].int }
        return errors.isEmpty ? "" : "\(Fmt.plural(errors.count, "kind")), \(Fmt.plural(times, "time")) in all; identical ones are counted as one"
    }

    func errorRow(_ e: JSON) -> some View {
        let open = unfolded.v.contains(e["id"].string)
        return VStack(alignment: .leading, spacing: 0) {
            HoverRow(height: 52, divider: false) { errorHead(e, open: open) }
                .onTapGesture { toggle(e["id"].string) }
            if open { errorDetail(e).transition(.opacity) }
        }
    }

    func errorHead(_ e: JSON, open: Bool) -> some View {
        HStack(spacing: 10.z) {
            Fold(open: open)
            VStack(alignment: .leading, spacing: 3.z) {
                Text(e["message"].string).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                Text(Self.kinds[e["kind"].string].map { "\($0) · \(e["source"].string)" } ?? e["source"].string)
                    .font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer(minLength: 8.z)
            if e["count"].int > 1 { Chip(text: "×\(e["count"].int)", mono: true) }
            Text(Fmt.since(e["last"].double)).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize()
        }
    }

    /// What each `kind` the server logs is, for a person.
    static let kinds = ["route": "Request", "spawn": "Agent didn't start", "harness": "Background job", "exception": "Uncaught exception", "rejection": "Unhandled rejection"]

    func errorDetail(_ e: JSON) -> some View {
        VStack(alignment: .leading, spacing: 10.z) {
            if e["message"].string.count > 80 { Text(e["message"].string).font(T.ui(12)).foregroundStyle(T.text2).textSelection(.enabled) }
            Text(errorWhen(e)).font(T.ui(11.5)).foregroundStyle(T.text3)
            if !e["stack"].array.isEmpty { HealthFrames(lines: e["stack"].array.map(\.string)) }
            if let id = e["taskId"].nonEmpty, model.sessions.contains(where: { $0.id == id }) {
                LinkButton("Open Session") { model.open(id) }
            }
        }
        .padding(.leading, 44.z).padding(.trailing, 20.z).padding(.top, 2.z).padding(.bottom, 14.z)
    }

    func errorWhen(_ e: JSON) -> String {
        let last = "Last seen \(Fmt.clock(e["last"].double))"
        return e["count"].int > 1 ? "First seen \(Fmt.clock(e["first"].double)) · \(last)" : last
    }
}

// MARK: - Crash reports

extension HealthSettings {
    var crashes: [JSON] { data["crashes"].array }

    var crashesSection: some View {
        SSection(title: "App crashes", detail: crashesDetail) {
            if crashes.isEmpty {
                HealthEmpty(text: "No crash reports for Bridge in \(data["crashDir"].string).")
            } else {
                ForEach(crashes, id: \.self) { c in crashRow(c) }
            }
        }
    }

    var crashesDetail: String {
        let total = data["crashTotal"].int
        return total > crashes.count ? "The newest \(crashes.count) of \(total) reports macOS kept" : crashes.isEmpty ? "" : "The reports macOS kept, newest first"
    }

    func crashRow(_ c: JSON) -> some View {
        let open = unfolded.v.contains(c["file"].string)
        return VStack(alignment: .leading, spacing: 0) {
            HoverRow(height: 52, divider: false) { crashHead(c, open: open) }
                .onTapGesture { toggle(c["file"].string) }
            if open { crashDetail(c).transition(.opacity) }
        }
    }

    func crashHead(_ c: JSON, open: Bool) -> some View {
        HStack(spacing: 10.z) {
            Fold(open: open)
            VStack(alignment: .leading, spacing: 3.z) {
                Text(c["reason"].nonEmpty ?? c["type"].nonEmpty ?? "Crashed").font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                Text([c["app"].string, c["version"].string, c["reason"].string.isEmpty ? "" : c["type"].string].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer(minLength: 8.z)
            Text(Fmt.clock(c["at"].double)).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize()
        }
    }

    func crashDetail(_ c: JSON) -> some View {
        VStack(alignment: .leading, spacing: 10.z) {
            if !c["frames"].array.isEmpty { HealthFrames(lines: c["frames"].array.map(\.string)) }
            LinkButton("Reveal in Finder") { revealInFinder(crashPath(c)) }
        }
        .padding(.leading, 44.z).padding(.trailing, 20.z).padding(.top, 2.z).padding(.bottom, 14.z)
    }

    func crashPath(_ c: JSON) -> String {
        ((data["crashDir"].string as NSString).expandingTildeInPath as NSString).appendingPathComponent(c["file"].string)
    }
}

// MARK: - Agents

extension HealthSettings {
    static let columns: [(key: String, label: String)] = [("errors", "Failed turns"), ("stuck", "Stuck"), ("limits", "Usage limits"), ("retries", "Retries"), ("failovers", "Failovers")]

    var agentsSection: some View {
        SSection(title: "Agents, last \(data["days"].int) days", detail: "Turns that failed, turns that stopped moving, usage-limit stops, Bridge's automatic retries and the chats it moved to another agent") {
            agentHeader
            ForEach(data["agents"].array, id: \.self) { a in agentRow(a) }
        }
    }

    var agentHeader: some View {
        HStack(spacing: 0) {
            Text("Agent").frame(maxWidth: .infinity, alignment: .leading)
            ForEach(Self.columns, id: \.key) { col in Text(col.label).frame(width: 96.z, alignment: .trailing) }
        }
        .font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
        .padding(.horizontal, 20.z).frame(height: 34.z)
    }

    func agentRow(_ a: JSON) -> some View {
        HStack(spacing: 0) {
            Text(a["label"].string).font(T.ui(13, .medium)).foregroundStyle(T.text).frame(maxWidth: .infinity, alignment: .leading)
            ForEach(Self.columns, id: \.key) { col in count(a[col.key].int) }
        }
        .padding(.horizontal, 20.z).frame(height: 40.z)
    }

    func count(_ n: Int) -> some View {
        Text(verbatim: n == 0 ? "–" : "\(n)").font(T.mono(12.5)).foregroundStyle(n == 0 ? T.text3 : T.text)
            .frame(width: 96.z, alignment: .trailing)
    }
}

// MARK: - Pieces

/// A row's disclosure chevron.
private struct Fold: View {
    let open: Bool
    var body: some View {
        Image(systemName: "chevron.right").font(T.ui(10, .semibold)).foregroundStyle(T.text3)
            .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 14.z)
    }
}

/// A stack's or a crashed thread's top frames, selectable.
private struct HealthFrames: View {
    let lines: [String]
    var body: some View {
        Text(lines.joined(separator: "\n")).font(T.mono(11)).foregroundStyle(T.text2)
            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            .padding(10.z).frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.bg.opacity(0.5)))
    }
}

/// A section with nothing in it: one quiet line.
private struct HealthEmpty: View {
    let text: String
    var body: some View {
        Text(text).font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 20.z).padding(.vertical, 14.z).frame(maxWidth: .infinity, alignment: .leading)
    }
}
