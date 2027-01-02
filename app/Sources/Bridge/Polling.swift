import Foundation
import Observation
import SwiftUI

// AppModel's connection to the server and its feeds: boot, starting the
// server when it's down, the state and SSE events, and each feed's read on
// its own interval (`pollEvery`).

extension AppModel {
    // MARK: lifecycle

    func boot() {
        requestNotifications()
        Awake.set(keepAwake)
        events.start({ [weak self] name, data in self?.handle(name, data) }, onConnect: { [weak self] up in
            guard let self else { return }
            self.connected = up
            // A lost server leaves `running` as it was, so let the display
            // sleep again until the next state says a turn is really running.
            if !up { Awake.working(false) }
            if up {
                self.everConnected = true
                self.startedServer = false
                self.serverError = ""
                Task { await self.loadAll() }
                // A restart sends no `mobile` event: Settings › Remote reads the browser Inbox again.
                Task { await ConnectStore.shared.load(self) }
            } else if !self.startedServer && Date().timeIntervalSince(self.lastStartAttempt) > 15 {
                self.startedServer = true
                self.lastStartAttempt = Date()
                self.startServer()
            }
        })
        Task {
            while true {
                try? await Task.sleep(for: .seconds(Power.beat))
                pollDue()
            }
        }
        // Coming back catches up without waiting for the next beat: the app
        // came to the front, a window came back on screen, or the Mac left
        // Low Power Mode, cooled down or went back on mains.
        for name in [NSApplication.didBecomeActiveNotification, NSApplication.didChangeOcclusionStateNotification, .NSProcessInfoPowerStateDidChange, ProcessInfo.thermalStateDidChangeNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.pollDue() }
            }
        }
        watchMemory()
    }

    // MARK: polling

    /// Seconds between reads of each feed while Bridge is on screen: about each
    /// one's server cache, longer for what changes slowly or costs CLI runs.
    static let pollEvery: [String: Double] = ["ports": 15, "pulls": 60, "linear": 120, "vercel": 60, "incidents": 60, "datadog": 120, "granola": 300, "modal": 180, "aws": 300, "slack": 120, "usage": 240, "health": 30, "paseo": 5]

    /// Feeds with a loader of their own, not `/api/sources/<feed>`.
    static let ownLoaders: Set<String> = ["slack", "usage", "health", "paseo"]

    /// GitHub and Linear always (every session's column reads them), Settings › Health while it's open, Bridge's Paseo host while it's being set up, the other sources while they're in the sidebar.
    private func polled(_ feed: String) -> Bool {
        switch feed {
        case "ports", "pulls", "linear", "usage": return true
        case "health": return route == .settings && settingsPane == SettingsPane.health.rawValue
        case "paseo": return ConnectStore.shared.working
        default: return SourceKind(rawValue: feed).map(sourceShown) ?? false
        }
    }

    /// Reads every feed that's due, never while no Bridge window is on screen.
    /// A failing feed waits twice as long per failure (up to 16×), and a Mac
    /// on battery, hot or left alone waits longer still (`Power.factor`).
    /// Runs every few seconds and when Bridge comes to the front, a window
    /// comes back or the Mac's power changes, so coming back catches up on
    /// whatever went stale.
    func pollDue() {
        guard Power.onScreen else {
            // Hidden for five minutes: the chats held for switching back to
            // are worth nothing until a window returns, and a long transcript
            // is tens of megabytes. Opening one reads it again.
            if hiddenSince == nil { hiddenSince = Date() }
            if Date().timeIntervalSince(hiddenSince ?? Date()) > 300 { dropCachedRuns() }
            return
        }
        hiddenSince = nil
        let now = Date(), slower = Power.factor
        for (feed, every) in Self.pollEvery where polled(feed) {
            let wait = every * slower * Double(1 << min(failures[feed] ?? 0, 4))
            guard now.timeIntervalSince(readAt[feed] ?? .distantPast) >= wait else { continue }
            readAt[feed] = now
            Task {
                switch feed {
                case "slack": await loadSlack(quiet: true)
                case "usage": await loadUsage()
                case "health": await loadHealth()
                case "paseo": await ConnectStore.shared.loadPaseo(self)
                default: await load(feed)
                }
            }
        }
    }

    /// When `feed` is next due: a read resets its clock, a failure backs it off.
    func feedRead(_ feed: String, ok: Bool) {
        readAt[feed] = Date()
        failures[feed] = ok ? 0 : (failures[feed] ?? 0) + 1
        reopenErrors(feed)
    }

    /// Point a downloaded app at the Bridge clone it runs the server from,
    /// then start it there (a fresh clone gets .env from .env.example).
    func chooseRoot() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.message = "Choose the folder you cloned Bridge into"
        panel.prompt = "Choose"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let fm = FileManager.default
        guard fm.isExecutableFile(atPath: url.appendingPathComponent("scripts/install.sh").path) else {
            serverError = "\(url.path) isn't a Bridge clone (no scripts/install.sh)."
            return
        }
        let env = url.appendingPathComponent(".env")
        if !fm.fileExists(atPath: env.path) {
            try? fm.copyItem(at: url.appendingPathComponent(".env.example"), to: env)
        }
        UserDefaults.standard.set(url.path, forKey: "bridge.root")
        needsRoot = false
        serverError = ""
        startedServer = true
        lastStartAttempt = Date()
        startServer()
    }

    /// Same path as `npm start`: launchd owns the server, so it outlives the app.
    /// It runs under this app's BridgeServer, so macOS asks for its privacy access as Bridge.
    private func startServer() {
        guard !API.root.isEmpty else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "cd \"$BRIDGE_ROOT\" && ./scripts/install.sh start"]
        p.environment = ProcessInfo.processInfo.environment.merging(["BRIDGE_ROOT": API.root, "BRIDGE_APP": API.appPath]) { $1 }
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        // A failed start allows another attempt (after a pause) instead of
        // leaving the app on "Starting Bridge…" for good.
        p.terminationHandler = { proc in
            let status = proc.terminationStatus
            Task { @MainActor in
                if status != 0 {
                    self.startedServer = false
                    self.serverError = "npm start failed (exit \(status)). See \(API.root)/logs/dashboard.err.log"
                }
            }
        }
        do { try p.run() } catch {
            startedServer = false
            serverError = "Couldn't run npm start: \(error.localizedDescription)"
        }
    }

    /// On connecting: what the live stream doesn't carry (it opens with the
    /// state, the sessions and the Inbox). ⌘R and ⇧⌘R are `reload` (Reload.swift).
    func loadAll() async {
        Task { await loadSlack() }
        Task { await loadUsage() }
        Task { await loadAgents() }
        await loadSources(refresh: false)
        if !openId.isEmpty { await refreshOpen() }
        await refreshPanes(all: true)
        updateBadge()
    }

    func loadAgents(refresh: Bool = false) async {
        do {
            agentCatalog = try await API.get(refresh ? "/api/agents?refresh=1" : "/api/agents")
            agentCatalogError = ""
        } catch {
            agentCatalogError = error.localizedDescription
        }
    }

    func loadSources(refresh: Bool) async {
        await withTaskGroup(of: Void.self) { g in
            for feed in Self.pollEvery.keys where polled(feed) && !Self.ownLoaders.contains(feed) {
                g.addTask { await self.load(feed, refresh: refresh) }
            }
        }
    }

    func load(_ name: String, refresh: Bool = false) async {
        if loading.contains(name) { return }
        loading.insert(name)
        defer { loading.remove(name) }
        let account = name == "pulls" ? pullsAccount : "", gen = pullsGen
        let have = feedStamps[name] ?? ""
        let query = ["have=\(API.q(have))", refresh ? "refresh=1" : "", account.isEmpty ? "" : "account=\(API.q(account))"].filter { !$0.isEmpty }.joined(separator: "&")
        // The account changed while this feed was on its way: read the new one instead.
        let switched = { name == "pulls" && gen != self.pullsGen }
        do {
            // A CLI-login source runs its CLI a dozen times a load: a big Modal workspace takes over 30 seconds.
            let out = try await API.request("GET", "/api/sources/\(name)?\(query)", timeout: SourceKind(rawValue: name)?.cli == nil ? 30 : 120)
            if switched() { Task { await self.load(name) }; return }
            if out["same"].bool {
                // Mutating even a missing key invalidates every page observing errors.
                if errors[name] != nil { errors[name] = nil }
                feedRead(name, ok: true)
                return
            }
            // A stale answer must keep reporting the error until a good read.
            feedStamps[name] = out["stale"].nonEmpty == nil ? out["stamp"].nonEmpty : nil
            switch name {
            case "pulls": pulls = out
            case "linear": linear = out
            case "vercel": vercel = out
            case "incidents": incidents = out
            case "granola": granola = out
            case "datadog": datadog = out
            case "modal": modal = out
            case "aws": aws = out
            default: ports = out
            }
            errors[name] = out["stale"].nonEmpty
            feedRead(name, ok: errors[name] == nil)
        } catch {
            if switched() { Task { await self.load(name) }; return }
            errors[name] = error.localizedDescription
            feedRead(name, ok: false)
        }
    }

    func loadHealth() async {
        do {
            let out = try await API.get("/api/health")
            if out != health { health = out }
            errors["health"] = nil
        } catch {
            errors["health"] = error.localizedDescription
        }
        feedRead("health", ok: errors["health"] == nil)
    }

    func loadGithubAccounts(refresh: Bool = false) async {
        guard let out = try? await API.get("/api/github/accounts\(refresh ? "?refresh=1" : "")") else { return }
        let logins = out["accounts"].array.filter { $0["host"].string == "github.com" }.map { $0["login"].string }
        if logins != githubAccounts { githubAccounts = logins }
    }

    /// The GitHub page (and the PRs every chat links to) as one of gh's accounts, or `*` all of them, for this app session.
    func readPulls(as login: String) {
        guard login != pullsAccount else { return }
        pullsAccount = login
        pullsGen += 1
        Task { await load("pulls") }
    }

    /// Settings › Feeds › GitHub's default account ("" is every account); once
    /// saved, the GitHub page goes back to it (a refused pick leaves the page as it was).
    func setDefaultGithubAccount(_ login: String) async {
        guard await saveConfig(["harness": ["githubAccount": login]]) else { return }
        pullsAccount = ""
        pullsGen += 1
        await load("pulls")
    }

    /// Each open ask as "<chat> <id> <who has it>", to see which chats' asks moved.
    private static func askKeys(_ inbox: JSON) -> Set<String> {
        Set(inbox["decisions"].array.map { "\($0["taskId"].string) \($0["id"].string) you" } + inbox["relaying"].array.map { "\($0["taskId"].string) \($0["id"].string) relay" })
    }

    func applyState(_ s: JSON) {
        config = s["config"]
        running = Set(s["jobs"]["running"].array.map(\.string))
        awaiting = Set(s["jobs"]["awaiting"].array.map(\.string))
        if s["watches"] != watchFeed { watchFeed = s["watches"] }
        defaultWorkdir = s["meta"]["workdir"].string
        bridgeRoot = s["meta"]["root"].string
        demoServer = s["meta"]["demo"].bool
        let table = s["meta"]["modes"].object.mapValues { $0.array.map(AccessMode.init) }
        if table != modes { modes = table }
        if !bridgeRoot.isEmpty {
            UserDefaults.standard.set(bridgeRoot, forKey: "bridge.root")
            needsRoot = false
        }
        projects = s["meta"]["projects"].array.map(Project.init)
        restart = s["restart"]
        // The demo keeps its chat layouts apart from yours (Layouts.swift),
        // and only this first state says which server this is.
        if !layoutsAdopted { layoutsAdopted = true; adoptDemoLayouts(); sayUpdated() }
    }

    func handle(_ name: String, _ d: JSON) {
        switch name {
        case "state":
            applyState(d)
            turns = d["jobs"]["turns"].object
            postSuggestFocus()
        case "restart": restart = d
        case "runs":
            // Animate only when a row arrives, so the list makes room for it;
            // updates, moves and removals land at once, never sliding rows around.
            let next = d["runs"].array.map(Session.init)
            guard next != sessions else { break }
            let known = Set(sessions.map(\.id))
            if next.allSatisfy({ known.contains($0.id) }) { sessions = next } else { withAnimation(M.snappy) { sessions = next } }
            followRoute()
        case "jobs":
            let r = Set(d["running"].array.map(\.string)), a = Set(d["awaiting"].array.map(\.string))
            if r != running || a != awaiting { running = r; awaiting = a }
        case "watches": if d != watchFeed { watchFeed = d }
        case "inbox":
            let was = Self.askKeys(inbox)
            withAnimation(M.snappy) { inbox = d }
            // A chat on screen whose report asks moved (settled, released, dismissed) reads its cards again.
            for id in Set(was.symmetricDifference(Self.askKeys(d)).map { String($0.split(separator: " ")[0]) }) {
                if id == openId { scheduleRefresh(id, task: true) } else if paneRuns.contains(id) { Task { await loadTask(id) } }
            }
        case "projects": projects = d["projects"].array.map(Project.init)
        // A feed the server read again after its own write (a PR it opened, pushed to or merged).
        case "feed":
            let f = d["name"].string
            if Self.pollEvery[f] != nil, !Self.ownLoaders.contains(f) { Task { await load(f) } }
        case "mcp": MCPStore.shared.changed(d["agent"].string, live: paneRuns.union([openId]))
        case "upgrades": if UpgradeStore.shared.changed(d) { Task { await loadAgents(refresh: true) } }
        case "identity": identity = d
        case "mobile": ConnectStore.shared.changed(d)
        case "schedules": ScheduleStore.shared.changed(d)
        case "queue":
            // A row coming or going makes room; a reorder changes at once.
            let next = d["queue"].array
            if next.count == queues[d["runId"].string]?.count ?? 0 { queues[d["runId"].string] = next } else { withAnimation(M.snappy) { queues[d["runId"].string] = next } }
        case "suggestion": suggestions[d["runId"].string] = Suggestion(msgId: d["msgId"].string, text: d["text"].string)
        case "delta":
            // Tokens stream at dozens a second: patched into the chat held
            // here, never a re-fetch, and no badge recount.
            onDelta(d)
            return
        case "message":
            let id = d["runId"].string, msg = d["message"]
            if msg["role"].string == "assistant", msg["state"].string == "running" {
                turns[id] = .obj(["id": msg["id"], "agent": msg["agent"]])
            }
            if id == openId || paneRuns.contains(id) {
                appendLocally(id, msg)
                scheduleRefresh(id, task: true)
            }
        case "run-updated":
            let id = d["runId"].string
            if id == openId || paneRuns.contains(id) { scheduleRefresh(id, task: true) }
        // Relay marks what its orchestrator handles `notify: false`.
        case "ask" where notifyAsks && (d["notify"].isNull || d["notify"].bool):
            notify(title: "\(d["who"].nonEmpty ?? "A session") needs you", body: d["summary"].nonEmpty ?? "Waiting on your answer", runId: d["runId"].string, ask: d["ask"]["id"].string)
        case "outcome":
            let st = d["status"].string, todos = d["todos"].array.map(\.string)
            // A report's new to-dos ride on its notification, or go alone when it sends none (relay on): relay can't do them.
            if notifyOutcomes, d["notify"].isNull || d["notify"].bool, ["needs-input", "blocked", "ready-for-review", "worker-gone", "usage-limit"].contains(st) || d["name"].string != "report" {
                let label = statusLabels[st] ?? d["name"].string.replacingOccurrences(of: "-", with: " ")
                notify(title: d["title"].nonEmpty ?? d["taskId"].string, body: todos.isEmpty ? label : "\(label) · \(Fmt.plural(todos.count, "to-do")) for you: \(todos.joined(separator: "; "))", runId: d["taskId"].string)
            } else if notifyAsks, !todos.isEmpty {
                notifyItem(kind: "todo", taskId: d["taskId"].string, title: d["title"].string, texts: todos)
            }
            if d["taskId"].string == openId { Task { await refreshOpen() } }
        // A turn that stopped moving, once; relay's goes to its orchestrator instead.
        case "stuck" where notifyAsks && (d["notify"].isNull || d["notify"].bool):
            notify(title: "\(d["title"].nonEmpty ?? "A session") is stuck", body: d["text"].string, runId: d["taskId"].string, id: "stuck-\(d["taskId"].string)")
        // A new Inbox item no outcome announced: the orchestrator's ask or to-do, a chat's question.
        case "item" where notifyAsks:
            notifyItem(kind: d["kind"].string, taskId: d["taskId"].string, title: d["title"].string, texts: d["texts"].array.map(\.string))
        case "memory" where notifyMemory:
            notify(title: "Memory to review in \(d["projectName"].nonEmpty ?? d["project"].string)", body: d["desc"].nonEmpty ?? d["title"].string, runId: "", page: "memory", id: "memory-\(d["project"].string)/\(d["name"].string)")
        default: break
        }
        // Only these change what the badge counts.
        if ["state", "runs", "jobs", "inbox"].contains(name) { updateBadge() }
    }
}
