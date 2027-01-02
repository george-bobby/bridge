import AppKit
import SwiftUI

/// Settings › Health (`GET /api/health`, server/health.js): how loaded this
/// Mac is and who's loading it (`mac`, server/load.js: each chat with Stop,
/// Pause Turns and Stop Leftovers, and what's outside Bridge), then what went
/// wrong: the server's error log, Bridge's crash reports and each agent's
/// last 7 days. Read while the pane is open (`AppModel.pollEvery`). In a
/// Settings search, one row that opens it.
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
        SSection(title: "Load, errors and crashes") {
            if Prefs.hit(q, SettingsPane.health.words) {
                SRow(title: "Health", detail: "How loaded this Mac is and which chats load it, the server's errors, Bridge's crash reports and each agent's week") {
                    Button("Open") { model.openSettings(.health) }.buttonStyle(LButton(small: true))
                }
            }
        }
    }

    var page: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("How loaded this Mac is, which chats load it, and what went wrong, kept only here. A strain that lasts, a new kind of error or a new crash also puts one to-do in your Inbox.")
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
        if !mac.isNull { macSections }
        errorsSection
        crashesSection
        agentsSection
    }

    func toggle(_ key: String) {
        withAnimation(M.snappy) { if unfolded.v.contains(key) { unfolded.v.remove(key) } else { unfolded.v.insert(key) } }
    }
}

// MARK: - This Mac

extension HealthSettings {
    var mac: JSON { data["mac"] }
    var chats: [JSON] { mac["chats"].array }

    @ViewBuilder var macSections: some View {
        SSection(title: "This Mac", detail: "Looked at again every 30 seconds while this page is open") {
            MacSummary(mac: mac)
            if !mac["suggest"].isNull { MacSuggest(mac: mac, done: reload) }
            holdRow
        }
        SSection(title: "By chat", detail: "Each chat's agent and everything it started, heaviest first. Click one to open it.") {
            if chats.isEmpty { HealthEmpty(text: "No chat is running, and none left anything running.") }
            ForEach(chats, id: \.["runId"].string) { c in MacChatRow(c: c, cores: mac["cores"].int, done: reload) }
        }
        if !mac["other"].array.isEmpty {
            SSection(title: "Outside Bridge", detail: "The rest of the Mac's CPU, by name. Bridge never changes these: a hint is a suggestion.") {
                ForEach(mac["other"].array, id: \.self) { MacOtherRow(p: $0) }
            }
        }
    }

    var holdRow: some View {
        SRow(title: "Hold workers while the Mac is strained", detail: holdDetail) {
            SToggle(on: model.harnessFlag("strainHold"))
        }
    }

    var holdDetail: String {
        let base = "While Bridge's workers are what strains it, an orchestrator's workers start no new turn for up to 20 minutes each. Your own messages always go."
        let n = mac["held"].int
        return n > 0 ? "\(base) \(Fmt.plural(n, "chat")) waiting now." : base
    }

    func reload() { Task { await model.loadHealth() } }
}

/// This Mac's numbers: its status against the cores, the load averages,
/// memory pressure and swap, and the CPU split between Bridge and the rest.
private struct MacSummary: View {
    let mac: JSON

    static let words = ["ok": "OK", "busy": "Busy", "strained": "Strained"]
    var status: String { mac["status"].string }
    var tint: Color { status == "strained" ? T.red : status == "busy" ? T.yellow : T.green }

    var body: some View {
        HStack(alignment: .top, spacing: 24.z) {
            badge.frame(width: 110.z, alignment: .leading)
            MacStat(title: "Load", value: loadText, sub: "On \(mac["cores"].int) cores: busy from \(num(mac["busyAt"].double)), strained from \(num(mac["strainedAt"].double))")
            MacStat(title: "Memory", value: "Pressure \(mac["pressure"].string)", sub: swapText)
            cpu
        }
        .padding(.horizontal, 20.z).padding(.vertical, 16.z)
    }

    var badge: some View {
        VStack(alignment: .leading, spacing: 4.z) {
            HStack(spacing: 7.z) {
                Circle().fill(tint).frame(width: 8.z, height: 8.z)
                Text(Self.words[status] ?? status).font(T.ui(16, .semibold)).foregroundStyle(T.text)
            }
            if mac["since"].double > 0 { Text("Since \(Fmt.time(mac["since"].double))").font(T.ui(11.5)).foregroundStyle(T.text3) }
        }
    }

    var loadText: String { mac["load"].array.map { num($0.double) }.joined(separator: " · ") }

    var swapText: String {
        let total = mac["swap"]["total"].double
        return total > 0 ? "Swap \(String(format: "%.1f", mac["swap"]["used"].double)) of \(Fmt.gb(total))" : "No swap in use"
    }

    var cpu: some View {
        let bridge = mac["cpu"]["bridge"].int, other = mac["cpu"]["other"].int
        return VStack(alignment: .leading, spacing: 5.z) {
            Text("CPU").font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
            Text(verbatim: "Bridge \(bridge)% · other \(other)%").font(T.ui(13, .medium)).foregroundStyle(T.text).monospacedDigit()
            ShareBar(parts: [(Double(bridge), T.accent), (Double(other), T.text3)])
            Text("Bridge's chats use \(Fmt.gb(mac["bridgeMemory"].double)) of \(Fmt.gb(mac["memory"].double))").font(T.ui(11.5)).foregroundStyle(T.text3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    func num(_ n: Double) -> String { n == n.rounded() ? "\(Int(n))" : String(format: "%.1f", n) }
}

/// One of This Mac's numbers: what it is, its value, and a line under it.
private struct MacStat: View {
    let title: String
    let value: String
    let sub: String
    var body: some View {
        VStack(alignment: .leading, spacing: 5.z) {
            Text(title).font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
            Text(verbatim: value).font(T.ui(13, .medium)).foregroundStyle(T.text).monospacedDigit()
            Text(sub).font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A thin bar of shares out of 100, each in its colour, the rest the track.
private struct ShareBar: View {
    let parts: [(Double, Color)]
    var body: some View {
        GeometryReader { g in
            HStack(spacing: 0) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, p in
                    Rectangle().fill(p.1).frame(width: g.size.width * min(max(p.0, 0), 100) / 100)
                }
                Spacer(minLength: 0)
            }
        }
        .frame(height: 4.z)
        .background(T.line)
        .clipShape(Capsule())
    }
}

/// While strained: the worker to stop, and the button that does it (Bridge never does it for you).
private struct MacSuggest: View {
    @Environment(AppModel.self) var model
    let mac: JSON
    let done: () -> Void

    var s: JSON { mac["suggest"] }
    var leftovers: Bool { s["action"].string == "leftovers" }

    var body: some View {
        HStack(spacing: 10.z) {
            Image(systemName: "lightbulb").font(T.ui(12)).foregroundStyle(T.yellow).frame(width: 14.z)
            Text(text).font(T.ui(12.5)).foregroundStyle(T.text2).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            Button(leftovers ? "Stop leftovers" : "Stop turn") { act() }.buttonStyle(LButton(small: true))
        }
        .padding(.horizontal, 20.z).padding(.vertical, 12.z)
    }

    var text: String {
        let what = "\(s["share"].int)% of the Mac with \(processes(s["procs"].int))"
        return leftovers ? "Stop what \(model.sessionTitle(s["runId"].string)) left running: it's using \(what)." : "Stop \(model.sessionTitle(s["runId"].string)): it's using \(what)."
    }

    func act() {
        let id = s["runId"].string
        Task {
            await model.act { if leftovers { try await API.post("/api/health/leftovers", ["runId": id]) } else { try await API.post("/api/runs/\(API.q(id))/stop") } }
            done()
        }
    }
}

/// A chat on This Mac: what it runs and uses, opened by a click, with Stop,
/// Resume or Stop Leftovers at hand and the rest in its ⋯ menu.
private struct MacChatRow: View {
    @Environment(AppModel.self) var model
    let c: JSON
    let cores: Int
    let done: () -> Void

    var id: String { c["runId"].string }
    var state: String { c["state"].string }
    var live: Bool { state == "running" || state == "background" }

    var body: some View {
        HoverRow(height: 52, divider: false) {
            HStack(spacing: 10.z) {
                icon
                VStack(alignment: .leading, spacing: 3.z) {
                    Text(model.sessionTitle(id)).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                    Text(what).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
                }
                Spacer(minLength: 8.z)
                flags
                usage
                actions
            }
        }
        .onTapGesture { model.open(id) }
        .help("Open the session")
    }

    @ViewBuilder var icon: some View {
        if live { LiveIcon(size: 13).frame(width: 14.z) } else {
            Image(systemName: c["paused"].bool ? "pause.circle" : c["held"].bool ? "hourglass" : "exclamationmark.triangle")
                .font(T.ui(12)).foregroundStyle(c["leftovers"].int > 0 ? T.orange : T.text3).frame(width: 14.z)
        }
    }

    var what: String {
        let zombies = c["zombies"].int > 0 ? " · \(c["zombies"].int) unreaped" : ""
        switch state {
        case "running":
            let doing = [c["tool"].string, c["top"].string].filter { !$0.isEmpty }.joined(separator: " · ")
            return (doing.isEmpty ? "Thinking" : doing) + zombies
        case "background": return "Waiting on its background work" + (c["top"].string.isEmpty ? "" : " · \(c["top"].string)") + zombies
        case "ended": return "Its turn ended and left running: \(c["leftoverTop"].string)"
        default: return c["paused"].bool ? "Paused: new turns wait until you resume it" : "Waiting for the Mac: its next turn starts once the strain passes"
        }
    }

    @ViewBuilder var flags: some View {
        if c["paused"].bool && live { Chip(text: "Paused", icon: "pause") }
        if c["leftovers"].int > 0 && live { Chip(text: Fmt.plural(c["leftovers"].int, "leftover"), tint: T.orange) }
    }

    @ViewBuilder var usage: some View {
        if state != "idle" {
            VStack(alignment: .trailing, spacing: 3.z) {
                Text(verbatim: "\(c["share"].int)%").font(T.mono(12.5, .medium)).foregroundStyle(c["share"].int >= 25 ? T.orange : T.text)
                Text(verbatim: "\(Fmt.cores(c["cores"].double)) · \(Fmt.gb(c["memory"].double)) · \(processes(c["procs"].int))").font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit()
            }
            .fixedSize()
        }
    }

    @ViewBuilder var actions: some View {
        if live {
            Button("Stop") { run { try await API.post("/api/runs/\(API.q(id))/stop") } }.buttonStyle(LButton(small: true)).help("Stop its turn and drop what's queued")
        } else if c["paused"].bool {
            Button("Resume") { pause(false) }.buttonStyle(LButton(small: true)).help("Let its turns start again")
        } else if c["leftovers"].int > 0 {
            Button("Stop leftovers") { stopLeftovers() }.buttonStyle(LButton(small: true)).help("Stop the processes its finished turn left running, by their exact IDs")
        }
        MoreMenu(help: "More", size: B.small) { menu }
    }

    @ViewBuilder var menu: some View {
        Button("Open Session") { model.open(id) }
        if c["role"].string != "orchestrator" || c["paused"].bool {
            if c["paused"].bool { Button("Resume Turns") { pause(false) } } else { Button("Pause Turns") { pause(true) } }
        }
        if c["leftovers"].int > 0 { Button("Stop Leftovers") { stopLeftovers() } }
    }

    func pause(_ on: Bool) { run { try await API.post("/api/health/pause", ["runId": id, "paused": on]) } }
    func stopLeftovers() { run { try await API.post("/api/health/leftovers", ["runId": id]) } }

    func run(_ work: @escaping () async throws -> Void) {
        Task {
            await model.act(work)
            done()
        }
    }
}

/// Something outside Bridge using the CPU: its name and count, the hint for the known ones, what it uses.
private struct MacOtherRow: View {
    let p: JSON
    var body: some View {
        HStack(spacing: 10.z) {
            Image(systemName: "macwindow").font(T.ui(12)).foregroundStyle(T.text3).frame(width: 14.z)
            VStack(alignment: .leading, spacing: 3.z) {
                Text(p["count"].int > 1 ? "\(p["name"].string) ×\(p["count"].int)" : p["name"].string).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                if let hint = p["hint"].nonEmpty { Text(hint).font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1) }
            }
            Spacer(minLength: 8.z)
            VStack(alignment: .trailing, spacing: 3.z) {
                Text(verbatim: "\(p["share"].int)%").font(T.mono(12.5, .medium)).foregroundStyle(T.text)
                Text(verbatim: "\(Fmt.cores(p["cores"].double)) · \(Fmt.gb(p["memory"].double))").font(T.ui(11)).foregroundStyle(T.text3).monospacedDigit()
            }
            .fixedSize()
        }
        .padding(.horizontal, 20.z).frame(height: 52.z)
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

/// "1 process", "12 processes".
private func processes(_ n: Int) -> String { n == 1 ? "1 process" : "\(n) processes" }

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
