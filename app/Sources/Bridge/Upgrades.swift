import SwiftUI

// Settings › Agents' updates and restarts: each agent's version, whether a
// newer one is out, Check, Update and Restart on its row, Check all and
// Update all over the list, and the Update automatically switch. A change
// that an agent's running sessions haven't loaded (MCP servers, plugins,
// skills, its settings file) says so on its row and in a banner where it was
// made. The server (server/upgrades.js) does the work and says every change
// in an `upgrades` event.

@MainActor
final class UpgradeStore: ObservableObject {
    static let shared = UpgradeStore()
    @Published var data: JSON = .null
    /// Asked and not yet answered: "check" or "install", per agent ("" is all of them).
    @Published var asking: Set<String> = []
    @Published var error = ""
    /// The request that failed, for Retry to send again; nil when it was a read.
    private var failed: (what: String, agent: AgentKind?)? = nil

    func row(_ a: AgentKind) -> JSON { data["agents"].array.first { $0["id"].string == a.rawValue } ?? .null }
    var rows: [JSON] { data["agents"].array }
    var anyNewer: Bool { rows.contains { $0["newer"].bool && $0["state"].string.isEmpty } }
    /// The agents whose running sessions predate a change to what they load.
    var stale: [JSON] { rows.filter { !$0["stale"].isNull && $0["state"].string.isEmpty } }
    var checking: Bool { asking.contains("check:") || rows.contains { $0["state"].string == "checking" } }

    /// The rows as they are; a check when none ran in the last 6 hours (a scratch server never checks by itself).
    func load() async {
        await refresh()
        if !data.isNull, Date().timeIntervalSince1970 * 1000 - data["checkedAt"].double > 6 * 3600_000 { await check() }
    }

    func refresh() async {
        failed = nil
        do {
            data = try await API.get("/api/agents/upgrades")
            error = ""
        } catch {
            self.error = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Retry: the request that failed, sent again; else the rows read again.
    func retry() async {
        if let f = failed { await ask(f.what, f.agent) } else { await load() }
    }

    func check(_ a: AgentKind? = nil) async { await ask("check", a) }
    func install(_ a: AgentKind? = nil) async { await ask("install", a) }
    func restart(_ a: AgentKind) async { await ask("restart", a) }

    private func ask(_ what: String, _ a: AgentKind?) async {
        let key = "\(what):\(a?.rawValue ?? "")"
        guard !asking.contains(key) else { return }
        asking.insert(key)
        defer { asking.remove(key) }
        do {
            data = try await API.post("/api/agents/upgrades/\(what)", a.map { ["agent": $0.rawValue] } ?? [:])
            error = ""
            failed = nil
        } catch {
            self.error = (error as? APIError)?.message ?? error.localizedDescription
            failed = (what, a)
        }
    }

    /// The server's news; true when an agent was just updated, so its catalog (versions, models) is read again.
    func changed(_ d: JSON) -> Bool {
        let before = Set(rows.map { $0["updated"]["at"].double })
        data = d
        return rows.contains { $0["updated"]["at"].double > 0 && !before.contains($0["updated"]["at"].double) }
    }
}

/// What a row says under the agent's name: its version and where it stands.
enum UpgradeLine {
    static func text(_ r: JSON, version: String) -> String {
        let label = r["label"].string, target = r["target"].string
        var parts = [version].filter { !$0.isEmpty }
        if !r["via"].string.isEmpty { parts.append(r["via"].string) }
        switch r["state"].string {
        case "checking": parts.append("checking…")
        case "updating": parts.append("updating to \(target), new \(label) turns wait for it")
        case "restarting": parts.append("restarting, new \(label) turns wait for it")
        case "waiting":
            let n = r["live"].int
            parts.append(n > 0 ? "updates to \(target) once \(label)'s \(Fmt.plural(n, "turn")) finish" : "updates to \(target) in a moment")
        default:
            if !r["note"].string.isEmpty { parts.append(r["note"].string) }
            else if r["newer"].bool { parts.append(r["manual"].string.isEmpty ? "\(target) available" : "\(target) available, not installed automatically") }
            else if let u = recent(r) { parts.append(u) }
            else if r["checkedAt"].double > 0 { parts.append("up to date") }
            if let w = follows(r) { parts.append(w) }
            if r["daemon"].string == "keeps" { parts.append("Devin's daemon keeps the old version until it restarts") }
        }
        return parts.joined(separator: " · ")
    }

    /// A newer npm release still under a week old: when it may go in.
    static func follows(_ r: JSON) -> String? {
        let w = r["waits"]
        guard !w.isNull, !w["version"].string.isEmpty else { return nil }
        return "\(w["version"].string) follows \(Fmt.day(w["at"].double / 1000).lowercased() == "today" ? "today" : "on \(Fmt.day(w["at"].double / 1000))")"
    }

    /// An update or restart in the last day, the later of the two, said once in its row.
    static func recent(_ r: JSON) -> String? {
        let u = r["updated"], s = r["restarted"], restarted = s["at"].double > u["at"].double
        let at = (restarted ? s["at"] : u["at"]).double / 1000
        guard at > 0, Date().timeIntervalSince1970 - at < 86400 else { return nil }
        let when = "\(Fmt.day(at).lowercased()) at \(Fmt.time(at))"
        if restarted {
            let n = s["resumed"].int
            return "restarted \(when)" + (n > 0 ? ", \(Fmt.plural(n, "turn")) resumed" : "")
        }
        return u["auto"].bool ? "updated automatically \(when)" : "updated \(when)"
    }

    /// Its running sessions predate a change to what it loads: why a restart is due.
    static func stale(_ r: JSON) -> String? {
        guard let what = changed(r) else { return nil }
        return "Restart to load its changed \(what): \(before(r))"
    }

    /// What changed ("MCP servers and plugins"), while a restart is due.
    static func changed(_ r: JSON) -> String? {
        let st = r["stale"]
        guard !st.isNull, r["state"].string.isEmpty else { return nil }
        return st["what"].array.map(\.string).joined(separator: " and ")
    }

    /// "1 chat runs from before", "3 chats run from before".
    static func before(_ r: JSON) -> String {
        let n = r["stale"]["chats"].int
        return "\(Fmt.plural(n, "chat")) \(n == 1 ? "runs" : "run") from before"
    }

    /// The error, in a sentence, when the last check or update failed.
    static func failure(_ r: JSON) -> String? {
        guard !r["failed"].string.isEmpty, r["state"].string.isEmpty else { return nil }
        return "Couldn't \(r["failed"].string == "check" ? "check" : "update"): \(r["error"].string)."
    }
}

/// A row's one button: Check, Update or Retry, or what it's doing.
struct UpgradeButton: View {
    @ObservedObject var store = UpgradeStore.shared
    let agent: AgentKind

    var body: some View {
        let r = store.row(agent), state = r["state"].string
        if state == "checking" || store.asking.contains("check:\(agent.rawValue)") {
            busy("Checking")
        } else if state == "updating" {
            busy("Updating")
        } else if state == "waiting" {
            Button("Waiting") {}.buttonStyle(LButton(small: true)).disabled(true)
                .help("Updates once \(agent.label) has no turn running")
        } else if !r["failed"].string.isEmpty {
            Button("Retry") { Task { r["failed"].string == "check" ? await store.check(agent) : await store.install(agent) } }
                .buttonStyle(LButton(small: true))
        } else if r["newer"].bool {
            Button("Update") { Task { await store.install(agent) } }
                .buttonStyle(LButton(small: true))
                .disabled(state == "restarting")
                .help("Install \(agent.label) \(r["target"].string); it waits until no \(agent.label) turn is running")
        } else if r["kind"].string != "other", !r.isNull {
            Button("Check") { Task { await store.check(agent) } }
                .buttonStyle(LButton(small: true))
                .disabled(state == "restarting")
                .help("Check for a newer \(agent.label)")
        }
    }

    func busy(_ text: String) -> some View {
        Button {} label: {
            HStack(spacing: 5.z) {
                ProgressView().controlSize(.mini.z)
                Text(text)
            }
        }
        .buttonStyle(LButton(small: true)).disabled(true)
    }
}

/// Restart on an agent's row: its chats load what it reads at start again.
struct AgentRestartButton: View {
    @ObservedObject var store = UpgradeStore.shared
    let agent: AgentKind

    var body: some View {
        let state = store.row(agent)["state"].string
        if state == "restarting" || store.asking.contains("restart:\(agent.rawValue)") {
            Button {} label: {
                HStack(spacing: 5.z) {
                    ProgressView().controlSize(.mini.z)
                    Text("Restarting")
                }
            }
            .buttonStyle(LButton(small: true)).disabled(true)
        } else {
            Button("Restart") { Task { await store.restart(agent) } }
                .buttonStyle(LButton(small: true))
                .disabled(state == "updating")
                .help("Restart \(agent.label) for every chat on it, so each loads its MCP servers, plugins, skills and settings again. A running turn picks up in the same session; other agents' chats carry on.")
        }
    }
}

/// Where an MCP server, plugin, skill or saver was changed: the agents whose
/// running sessions haven't loaded it, each with its Restart.
struct AgentRestartBanner: View {
    @ObservedObject var store = UpgradeStore.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            ForEach(store.stale, id: \.self) { r in
                if let a = AgentKind(rawValue: r["id"].string) { line(a, r) }
            }
        }
        .padding(.bottom, store.stale.isEmpty ? 0 : 24.z)
        .task { await store.refresh() }
    }

    func line(_ a: AgentKind, _ r: JSON) -> some View {
        HStack(spacing: 12.z) {
            AgentMark(agent: a, size: 20)
            VStack(alignment: .leading, spacing: 2.z) {
                Text("\(a.label) needs a restart for its changed \(UpgradeLine.changed(r) ?? "setup")").font(T.ui(13, .medium)).foregroundStyle(T.text)
                Text("\(UpgradeLine.before(r).prefix(1).uppercased())\(UpgradeLine.before(r).dropFirst()). A restart picks up its turns in the same session; other agents' chats carry on.").font(T.ui(12)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            Button("Restart \(a.label)") { Task { await store.restart(a) } }.buttonStyle(LButton(.primary))
        }
        .padding(14.z)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.orange.opacity(0.07)))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.orange.opacity(0.3), lineWidth: 1))
    }
}

/// Check all and Update all, beside the section's title.
struct UpgradeAllButtons: View {
    @ObservedObject var store = UpgradeStore.shared

    var body: some View {
        HStack(spacing: 8.z) {
            Button("Check all") { Task { await store.check() } }
                .buttonStyle(LButton(small: true))
                .disabled(store.checking)
                .help("Check every agent for a newer version")
            Button("Update all") { Task { await store.install() } }
                .buttonStyle(LButton(small: true))
                .disabled(!store.anyNewer)
                .help("Update every agent that has an update, each once none of its turns runs")
        }
    }
}

/// The section's last row: updates without asking (harness `agentUpdates`).
struct AutoUpdateRow: View {
    @Environment(AppModel.self) var model

    var body: some View {
        SRow(title: "Update automatically", detail: "Puts updates in once the agent has no turn running. npm releases wait a week.") {
            SToggle(on: Binding(get: { model.config["harness"]["agentUpdates"].isNull || model.config["harness"]["agentUpdates"].bool }, set: { v in Task { await model.saveConfig(["harness": ["agentUpdates": v]]) } }))
        }
    }
}
