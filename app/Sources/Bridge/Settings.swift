import AppKit
import SwiftUI

// The Settings page: a section sub-nav on the left, grouped cards on the
// right (label and description, control on the trailing edge), a search
// that filters every section at once, and `.env` edits collected into one
// save bar. Secrets are write-only: the server only says whether one is set.

/// In the sub-nav's order (most used first, related ones together), which is
/// also a search's: the settings, then the guide's pages that mention it.
enum SettingsPane: String, CaseIterable, Identifiable {
    case general, agents, projects, rules, skills, servers, plugins, tokens, savers, sources, connect, shortcuts, advanced, docs
    var id: String { rawValue }
    var label: String {
        switch self {
        case .general: return "General"
        case .agents: return "Agents"
        case .projects: return "Projects"
        case .rules: return "Rules"
        case .skills: return "Skills"
        case .servers: return "Servers"
        case .plugins: return "Plugins"
        case .tokens: return "Spend"
        case .savers: return "Tokens"
        case .sources: return "Feeds"
        case .connect: return "Mobile"
        case .shortcuts: return "Shortcuts"
        case .advanced: return "Advanced"
        case .docs: return "Docs"
        }
    }
    var icon: String {
        switch self {
        case .general: return "switch.2"
        case .agents: return "cpu"
        case .projects: return "folder"
        case .rules: return "text.book.closed"
        case .skills: return "graduationcap"
        case .servers: return "server.rack"
        case .plugins: return "puzzlepiece.extension"
        case .tokens: return "chart.bar"
        case .savers: return "leaf"
        case .sources: return "square.stack.3d.up"
        case .connect: return "iphone"
        case .shortcuts: return "keyboard"
        case .advanced: return "slider.horizontal.3"
        case .docs: return "book"
        }
    }
    /// What finds the pane itself in ⌘K, beyond its name.
    var words: String {
        switch self {
        case .general: return "appearance theme zoom size bigger smaller sidebar chats notifications alerts banner sound dock mac"
        case .agents: return "installed agents default model permissions thinking new sessions"
        case .projects: return "repositories orchestrator automation relay"
        case .rules: return "house rules common rules instructions every repo"
        case .skills: return "agent skills skill.md folders"
        case .servers: return "mcp servers tools status config bridge sessions orchestrator workers"
        case .plugins: return "agent plugins marketplace install"
        case .tokens: return "spend tokens cost usage codeburn"
        case .savers: return "token savers rtk caveman ponytail options"
        case .sources: return "feeds sources integrations connections github linear slack vercel incident.io granola datadog modal aws keys sidebar"
        case .connect: return "mobile phone connect paseo pair qr browser inbox wifi"
        case .shortcuts: return "keyboard shortcuts keys hotkeys"
        case .advanced: return ".env environment keys overrides"
        case .docs: return "user guide help changelog"
        }
    }
    /// Fills the page (its own columns and scrolling) rather than a column of cards.
    var fills: Bool { self == .rules || self == .skills || self == .docs }
}

// MARK: - .env state

/// The `.env` schema and the pending edits, shared by every section.
@MainActor
final class EnvStore: ObservableObject {
    @Published var entries: [JSON] = []
    @Published var edits: [String: String] = [:]
    /// Secrets whose "Replace" was clicked: their field is open.
    @Published var replacing: Set<String> = []
    @Published var loaded = false

    func load() async {
        let out = (try? await API.get("/api/env")) ?? .null
        entries = out["entries"].array
        loaded = true
    }

    func entry(_ key: String) -> JSON? { entries.first { $0["key"].string == key } }

    /// The entries for `keys`, in that order, that exist and match the search.
    func rows(_ keys: [String], _ q: String) -> [JSON] {
        keys.compactMap { entry($0) }.filter { Prefs.hit(q, EnvField.title($0["key"].string), $0["hint"].string, $0["key"].string) }
    }

    func discard() {
        edits = [:]
        replacing = []
    }
}

enum Prefs {
    /// Every word of the query appears somewhere in the row's text.
    static func hit(_ q: String, _ parts: String...) -> Bool {
        let words = q.lowercased().split(separator: " ")
        if words.isEmpty { return true }
        let hay = parts.joined(separator: " ").lowercased()
        return words.allSatisfy { hay.contains($0) }
    }
}

extension AppModel {
    /// Settings on `pane` with its search set to `query` ("" clears a search left open).
    func openSettings(_ pane: SettingsPane, query: String = "") {
        settingsPane = pane.rawValue
        settingsQuery = query.isEmpty ? " " : query
        navigate(.settings)
    }
}

/// A setting ⌘K can find: its pane, title, the words it's found by (its
/// row's `Prefs.hit` words), and the Settings search that shows it on a pick.
struct SettingEntry {
    let pane: SettingsPane
    let title: String
    let words: String
    let query: String

    static let all: [SettingEntry] = [
        .init(pane: .general, title: "Theme", words: "appearance theme light dark mode system color", query: "theme"),
        .init(pane: .general, title: "Zoom", words: "appearance zoom in out actual size bigger smaller larger text font scale percent", query: "zoom"),
        .init(pane: .general, title: "Hide Done chats", words: GeneralSettings.hideWords, query: "hide done"),
        .init(pane: .general, title: "Auto-archive Done chats", words: GeneralSettings.archiveWords, query: "auto archive"),
        .init(pane: .general, title: "Remove their worktrees when safe", words: GeneralSettings.cleanupWords, query: "worktrees"),
        .init(pane: .general, title: "Jump to the latest message when I send", words: "jump latest message send scroll end follow chats transcript", query: "jump latest"),
        .init(pane: .general, title: "Show tool calls in full", words: GeneralSettings.toolWords, query: "tool calls"),
        .init(pane: .general, title: "Prompt suggestions", words: GeneralSettings.suggestWords, query: "prompt suggestions"),
        .init(pane: .general, title: "When a session needs you", words: "notifications notify session needs you question ask", query: "notify ask"),
        .init(pane: .general, title: "When a worker reports", words: "notifications notify worker outcome finished blocked review", query: "notify worker"),
        .init(pane: .general, title: "When an agent proposes a memory", words: "notifications notify memory proposal approve", query: "notify memory"),
        .init(pane: .general, title: "Dock badge", words: "notifications dock badge count", query: "dock badge"),
        .init(pane: .general, title: "Keep the Mac awake", words: "keep mac awake sleep idle caffeinate power", query: "awake"),
        .init(pane: .general, title: "Walkthroughs", words: GeneralSettings.walkthroughWords, query: "walkthroughs"),
        .init(pane: .agents, title: "Installed agents", words: "agent installed version claude codex cursor devin", query: "agent installed"),
        .init(pane: .agents, title: "Agent updates", words: "agent update upgrade check latest version automatically claude codex cursor devin", query: "update automatically"),
        .init(pane: .agents, title: "Restart an agent", words: "restart reload agent sessions mcp servers plugins skills claude codex cursor devin", query: "restart"),
        .init(pane: .agents, title: "Agent config files", words: "agent config settings file edit json toml settings.json config.toml claude codex cursor devin", query: "agent config"),
        .init(pane: .agents, title: "Default agent", words: "default agent new sessions", query: "default agent"),
        .init(pane: .agents, title: "Default model", words: "default model new sessions", query: "default model"),
        .init(pane: .agents, title: "Default thinking", words: "default thinking effort reasoning", query: "default thinking"),
        .init(pane: .agents, title: "Default permissions", words: "default permissions permission mode access", query: "default permissions"),
        .init(pane: .projects, title: "Project settings", words: "project settings agent model orchestrator workers github account linear team mcp servers", query: "project"),
        .init(pane: .projects, title: "Relay", words: "relay orchestrator outcomes approvals activity workers automation", query: "relay"),
        .init(pane: .projects, title: "Automation", words: "automation auto merge review resolve rebase decide workers", query: "automation"),
        .init(pane: .rules, title: "Common rules", words: "common rules house rules instructions prompt worktree rebase branch pr ticket linear capture markdown edit", query: "common rules"),
        .init(pane: .servers, title: "MCP servers in Bridge sessions", words: "mcp servers tools tokens bridge sessions orchestrator workers", query: "mcp servers"),
        .init(pane: .savers, title: "Token savers", words: "token savers reduce rtk caveman ponytail", query: "token savers"),
        .init(pane: .savers, title: "RTK options", words: "token savers options rtk awareness recall exclude commands telemetry tracking ignore limits grep", query: "rtk"),
        .init(pane: .savers, title: "Caveman options", words: "token savers options caveman mode ultracave megacave reinforce", query: "caveman"),
        .init(pane: .savers, title: "Ponytail options", words: "token savers options ponytail mode lite ultra status task board webhook", query: "ponytail"),
        .init(pane: .sources, title: "GitHub", words: "github pull requests gh login checks", query: "github"),
        .init(pane: .sources, title: "GitHub default account", words: "github default account accounts gh login", query: "github account"),
        .init(pane: .sources, title: "Linear", words: "linear issues api key team tickets", query: "linear"),
        .init(pane: .sources, title: "Slack", words: "slack token mentions threads", query: "slack"),
        .init(pane: .sources, title: "Vercel", words: "vercel deployments cli login teams", query: "vercel"),
        .init(pane: .sources, title: "Share artifact pages to", words: "share artifact publish vercel team page gist link", query: "share artifact"),
        .init(pane: .sources, title: "incident.io", words: "incident.io incidents api key", query: "incidents"),
        .init(pane: .sources, title: "Granola", words: "granola meeting notes api key", query: "granola"),
        .init(pane: .sources, title: "Datadog", words: "datadog monitors errors error tracking api application key site", query: "datadog"),
        .init(pane: .sources, title: "Modal", words: "modal apps containers gpu inference billing spend cli login", query: "modal"),
        .init(pane: .sources, title: "AWS", words: "aws amazon ec2 ecs lambda rds eks s3 cloudwatch alarms regions cli login", query: "aws"),
        .init(pane: .sources, title: "Only my Granola notes", words: "granola only my notes private shared public hide", query: "granola"),
        .init(pane: .connect, title: "Pair a phone", words: "pair phone connect qr code scan paseo mobile iphone ipad android download app store google play", query: "pair phone"),
        .init(pane: .connect, title: "Bridge plugin for Paseo", words: "bridge plugin paseo install reload chats mirror", query: "bridge plugin"),
        .init(pane: .connect, title: "Bridge's host", words: "bridge host paseo daemon set up start port", query: "bridge host"),
        .init(pane: .connect, title: "Browser Inbox", words: "browser inbox approvals page web wifi network mobile port message", query: "browser inbox"),
        .init(pane: .connect, title: "Pair a browser", words: "browser inbox approvals pair code", query: "pair browser"),
    ]
}

// MARK: - Page

struct SettingsView: View {
    @Environment(AppModel.self) var model
    @StateObject private var env = EnvStore()
    @StateObject private var query = Box("")
    @ObservedObject private var configs = AgentConfigStore.shared

    var pane: SettingsPane { SettingsPane(rawValue: model.settingsPane) ?? .general }
    var searching: Bool { !query.v.trimmingCharacters(in: .whitespaces).isEmpty }
    /// A pane that takes the whole page; Agents does while a config is open in it.
    var fills: Bool { pane.fills || (pane == .agents && configs.open != nil) }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Settings", icon: "gearshape") {
                SearchField(placeholder: "Search settings", text: $query.v).frame(width: 240.z)
            }
            HStack(spacing: 0) {
                nav
                Rectangle().fill(T.line).frame(width: 1)
                ZStack(alignment: .bottom) {
                    if fills && !searching { filled } else { ScrollView { content }.scrollIndicators(.never) }
                    if !env.edits.isEmpty {
                        SaveBar(env: env)
                            .padding(.horizontal, 32.z).padding(.bottom, 16.z)
                            .frame(maxWidth: (fills && !searching ? Self.wide : Self.column).z).frame(maxWidth: .infinity)
                            .transition(.opacity)
                    }
                }
                .animation(M.snappy, value: env.edits.isEmpty)
            }
        }
        .onAppear {
            // Dev aid: BRIDGE_SNAPSHOT_SETTINGS_QUERY=token snapshots the search.
            if let q = ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_SETTINGS_QUERY"], ProcessInfo.processInfo.environment["BRIDGE_SNAPSHOT_DIR"] != nil { query.v = q }
            Task { await env.load() }
            Task { await model.loadIdentity() }
        }
        .onReload { fresh in
            await env.load()
            await model.loadIdentity(refresh: fresh)
        }
        .onChange(of: model.settingsQuery, initial: true) { takeQuery() }
    }

    /// A search handed over by ⌘K: shown here, then cleared so the next one lands too.
    func takeQuery() {
        guard !model.settingsQuery.isEmpty else { return }
        query.v = model.settingsQuery.trimmingCharacters(in: .whitespaces)
        model.settingsQuery = ""
    }

    var nav: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 2.z) {
                ForEach(SettingsPane.allCases) { p in
                    SettingsNavItem(pane: p, on: !searching && p == pane) {
                        query.v = ""
                        model.settingsPane = p.rawValue
                    }
                }
            }
            Spacer(minLength: 12.z)
            UpdateButton().padding(.bottom, 10.z)
            HStack(spacing: 6.z) {
                Circle().fill(model.connected ? T.green : T.red).frame(width: 6.z, height: 6.z)
                Text(API.base.host.map { "\($0):\(API.base.port ?? 80)" } ?? API.base.absoluteString).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1)
                Spacer(minLength: 4.z)
                if !AppModel.version.isEmpty { Text(verbatim: "v\(AppModel.version)").font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1) }
            }
            .padding(.horizontal, 10.z).padding(.bottom, 4.z)
        }
        .padding(10.z)
        .frame(width: 212.z)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(T.bg.opacity(0.25))
    }

    /// Card panes and search results sit in a column as wide as a card, the
    /// full-page panes in a wider one, both centered in a wide window.
    static let column: CGFloat = 760
    static let wide: CGFloat = 1100

    var content: some View {
        VStack(alignment: .leading, spacing: 0) {
            if model.restartOwed { RestartBanner().padding(.bottom, 24.z) }
            if !searching, Self.loads.contains(pane) { AgentRestartBanner() }
            if searching {
                Text("Results for “\(query.v.trimmingCharacters(in: .whitespaces))”").font(T.ui(13)).foregroundStyle(T.text3).padding(.bottom, 20.z)
                ForEach(SettingsPane.allCases) { p in
                    paneBody(p).environment(\.settingsPrefix, p.label)
                }
            } else {
                title
                paneBody(pane)
            }
        }
        .padding(.horizontal, 32.z).padding(.top, 28.z).padding(.bottom, env.edits.isEmpty ? 8.z : 72.z)
        .frame(maxWidth: Self.column.z, alignment: .leading)
        .frame(maxWidth: .infinity)
        .id(searching ? "search" : pane.rawValue)
    }

    var title: some View {
        Text(pane.label).font(T.ui(20, .semibold)).foregroundStyle(T.text).padding(.bottom, 24.z)
    }

    /// Panes that change what an agent loads at start: they say which agents need a restart for it.
    static let loads: Set<SettingsPane> = [.servers, .skills, .plugins, .savers]

    /// Rules, Skills and Docs: the whole page, below the title.
    var filled: some View {
        VStack(alignment: .leading, spacing: 0) {
            if model.restartOwed { RestartBanner().padding(.bottom, 24.z) }
            if Self.loads.contains(pane) { AgentRestartBanner() }
            title
            paneBody(pane).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(.horizontal, 32.z).padding(.top, 28.z).padding(.bottom, env.edits.isEmpty ? 20.z : 72.z)
        .frame(maxWidth: Self.wide.z)
        .frame(maxWidth: .infinity)
        .id(pane.rawValue)
    }

    @ViewBuilder func paneBody(_ p: SettingsPane) -> some View {
        let q = searching ? query.v : ""
        switch p {
        case .general: GeneralSettings(q: q)
        case .agents: AgentSettings(q: q)
        case .projects: ProjectSettings(q: q)
        case .rules: RulesSettings(q: q)
        case .skills: SkillsSettings(q: q)
        case .servers: MCPSettings(q: q)
        case .plugins: PluginsSettings(q: q)
        case .tokens: TokensSettings(q: q)
        case .savers: SaversSettings(q: q)
        case .sources: SourceSettings(env: env, q: q)
        case .connect: ConnectSettings(q: q)
        case .shortcuts: ShortcutsSettings(q: q)
        case .advanced: AdvancedSettings(env: env, q: q)
        case .docs: DocsSettings(q: q)
        }
    }
}

struct SettingsNavItem: View {
    let pane: SettingsPane
    let on: Bool
    let action: () -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9.z) {
                Image(systemName: pane.icon).font(T.ui(12.5, .medium)).frame(width: 18.z)
                    .foregroundStyle(on ? T.text : T.text2)
                Text(pane.label).font(T.ui(13, on ? .medium : .regular)).foregroundStyle(on ? T.text : T.text2)
                Spacer()
            }
            .padding(.horizontal, 10.z).frame(height: 30.z)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(on ? T.sideSelected : hover.v ? T.sideHover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressable())
        .hoverBox(hover)
    }
}

/// Check GitHub for a newer release and install it (`model.checkForUpdates`,
/// the same as Help › Check for Updates…). Shows the running version.
struct UpdateButton: View {
    @Environment(AppModel.self) var model

    var body: some View {
        Button { model.checkForUpdates() } label: {
            HStack(spacing: 6.z) {
                if model.updating || model.updateChecking { ProgressView().controlSize(.mini.z) } else { Image(systemName: "arrow.down.circle") }
                Text(model.updating ? model.updateStep : model.updateChecking ? "Checking…" : "Check for updates")
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(LButton())
        .disabled(model.updating || model.updateChecking || model.bridgeRoot.isEmpty)
        .help(model.bridgeRoot.isEmpty ? "Bridge's source folder is unknown" : "You're on v\(AppModel.version). Checks GitHub as gh's active account for a newer release, then updates \(model.bridgeRoot) and the app to it and reopens")
    }
}

private struct SettingsPrefixKey: EnvironmentKey { static let defaultValue = "" }
extension EnvironmentValues {
    /// While searching, sections are titled "Pane · Section".
    var settingsPrefix: String {
        get { self[SettingsPrefixKey.self] }
        set { self[SettingsPrefixKey.self] = newValue }
    }
}

// MARK: - Building blocks

/// A titled card of rows with hairlines between them. Hides itself when
/// the search leaves it no rows.
struct SSection<Content: View, Trailing: View>: View {
    @Environment(\.settingsPrefix) private var prefix
    let title: String
    var detail = ""
    @ViewBuilder var content: Content
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        Group(subviews: content) { rows in
            if !rows.isEmpty {
                VStack(alignment: .leading, spacing: 10.z) {
                    if !title.isEmpty || !detail.isEmpty {
                        HStack(alignment: .lastTextBaseline, spacing: 8.z) {
                            VStack(alignment: .leading, spacing: 2.z) {
                                Text(prefix.isEmpty ? title : "\(prefix) · \(title)").font(T.ui(13, .semibold)).foregroundStyle(T.text)
                                if !detail.isEmpty { Text(detail).font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true) }
                            }
                            Spacer()
                            trailing()
                        }
                        .padding(.horizontal, 2.z)
                    }
                    VStack(spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                            if i > 0 { Hairline() }
                            row
                        }
                    }
                    .card(radius: 10)
                }
                .padding(.bottom, 28.z)
            }
        }
    }
}

extension SSection where Trailing == EmptyView {
    init(title: String, detail: String = "", @ViewBuilder content: () -> Content) {
        self.init(title: title, detail: detail, content: content) { EmptyView() }
    }
}

/// Label and description on the left, the control on the right.
struct SRow<Control: View>: View {
    let title: String
    var detail = ""
    /// The detail's color when it says something went wrong.
    var tint: Color? = nil
    var key = ""
    var modified = false
    var icon: AnyView? = nil
    @ViewBuilder var control: () -> Control

    var body: some View {
        HStack(alignment: .center, spacing: 16.z) {
            if let icon { icon }
            VStack(alignment: .leading, spacing: 3.z) {
                HStack(spacing: 6.z) {
                    Text(title).font(T.ui(13, .medium)).foregroundStyle(T.text)
                    if modified { Circle().fill(T.accent).frame(width: 6.z, height: 6.z).help("Unsaved") }
                }
                if !detail.isEmpty {
                    Text(detail).font(T.ui(12)).foregroundStyle(tint ?? T.text3).fixedSize(horizontal: false, vertical: true)
                }
                if !key.isEmpty { Text(key).font(T.mono(10.5)).foregroundStyle(T.text3.opacity(0.85)).textSelection(.enabled) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            control()
        }
        .padding(.horizontal, 16.z).padding(.vertical, 12.z)
        .frame(minHeight: 56.z)
    }
}

struct SToggle: View {
    @Binding var on: Bool
    var body: some View {
        Toggle("", isOn: $on).toggleStyle(.switch).controlSize(.small.z).labelsHidden().tint(T.accent)
    }
}

/// A pop-up menu that looks like the header pills.
struct SSelect: View {
    let value: String
    let choices: [(String, String)]
    let pick: (String) -> Void
    @StateObject private var hover = Box(false)

    var body: some View {
        let label = choices.first { $0.0 == value }?.1 ?? (value.isEmpty ? "Default" : value)
        Menu {
            ForEach(choices, id: \.0) { c in
                Button { pick(c.0) } label: {
                    if c.0 == value { Label(c.1, systemImage: "checkmark") } else { Text(c.1) }
                }
            }
        } label: { SelectFace(text: label, hover: hover.v) }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .hoverBox(hover)
    }
}

/// Every Settings picker's face, a menu's or a popover's: its value in a
/// bordered box with the up-down chevrons, an icon before it where one helps.
/// The control around it owns the hover (`.hoverBox` on the Menu or Button).
struct SelectFace<Lead: View>: View {
    let text: String
    var hover = false
    var open = false
    @ViewBuilder var lead: () -> Lead

    var body: some View {
        HStack(spacing: 6.z) {
            lead().foregroundStyle(T.text3)
            Text(text).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(1)
            Image(systemName: "chevron.up.chevron.down").font(T.ui(8.5, .bold)).foregroundStyle(T.text3)
        }
        .padding(.horizontal, 10.z).frame(height: 28.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(open ? T.selected : hover ? T.hover : T.raised))
        .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .contentShape(Rectangle())
    }
}

extension SelectFace where Lead == EmptyView {
    init(text: String, hover: Bool = false, open: Bool = false) { self.init(text: text, hover: hover, open: open) { EmptyView() } }
}

/// A bordered text input with Linear's focus ring; secure for secrets.
struct SInput: View {
    let placeholder: String
    @Binding var text: String
    var secure = false
    var width: CGFloat = 260
    var mono = false
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if secure { SecureField(placeholder, text: $text) } else { TextField(placeholder, text: $text) }
        }
        .textFieldStyle(.plain)
        .font(mono ? T.mono(12) : T.ui(12.5))
        .focused($focused)
        .padding(.horizontal, 9.z)
        .frame(width: width == .infinity ? nil : width.z, height: 28.z)
        .frame(maxWidth: width == .infinity ? .infinity : nil)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.bg.opacity(0.6)))
        .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(focused ? T.focus : T.line, lineWidth: 1))
    }
}

/// A row bound to one `.env` key: plain values edit in place, secrets show
/// Set / Replace / Remove and never their value. `masked` hides a plain
/// value behind dots until its eye is clicked.
struct EnvField: View {
    @ObservedObject var env: EnvStore
    let e: JSON
    /// What Bridge works out when the key is empty (server/identity.js), shown as the placeholder.
    var derived = ""
    var masked = false
    @StateObject private var shown = Box(false)

    static let titles: [String: String] = [
        "SLACK_USER_TOKEN": "User OAuth token", "SLACK_USER_NAME": "Display name",
        "GITHUB_LOGIN": "GitHub login", "BRANCH_PREFIX": "Branch prefix",
        "LINEAR_API_KEY": "Personal API key",
        "BRIDGE_PORT": "Server port", "LAUNCHD_LABEL": "launchd label",
        "EXTRA_PATH": "Extra PATH", "MCP_READ_PREFIXES": "Read-only MCP prefixes",
        "INCIDENT_API_KEY": "API key", "GRANOLA_API_KEY": "API key",
        "DD_API_KEY": "API key", "DD_APP_KEY": "Application key", "DD_SITE": "Site",
        "DEFAULT_DIR": "Default folder",
    ]
    static func title(_ key: String) -> String { titles[key] ?? key }

    var key: String { e["key"].string }
    var detail: String {
        let d = e["hint"].string
        return d.prefix(1).uppercased() + d.dropFirst()
    }

    var body: some View {
        SRow(title: EnvField.title(key), detail: detail, key: EnvField.titles[key] == nil ? "" : key, modified: env.edits[key] != nil) {
            if e["secret"].bool { secret } else if masked && e["set"].bool { revealable } else { input }
        }
    }

    var input: some View {
        SInput(placeholder: derived.isEmpty ? (e["example"].nonEmpty ?? "Not set") : derived, text: Binding(get: { env.edits[key] ?? e["value"].string }, set: { v in
            if v == e["value"].string { env.edits.removeValue(forKey: key) } else { env.edits[key] = v }
        }), mono: key.contains("PATH") || key.contains("REPO") || key.contains("ROOT"))
    }

    /// Dots until revealed; an unsaved edit stays visible.
    var revealable: some View {
        let open = shown.v || env.edits[key] != nil
        return HStack(spacing: 6.z) {
            if open { input } else { Dots() }
            IconButton(icon: open ? "eye.slash" : "eye", help: open ? "Hide the value" : "Show and edit the value", size: B.small) {
                withAnimation(M.snappy) { shown.v = !open }
            }
            .disabled(env.edits[key] != nil)
        }
    }

    @ViewBuilder var secret: some View {
        let set = e["set"].bool
        if masked && set && env.edits[key] == nil && !env.replacing.contains(key) {
            HStack(spacing: 8.z) {
                Dots(width: 160)
                Button("Replace") { withAnimation(M.snappy) { _ = env.replacing.insert(key) } }.buttonStyle(LButton())
                Button { env.edits[key] = "" } label: { Image(systemName: "trash").font(T.ui(11)) }
                    .buttonStyle(LButton(.danger, square: true)).help("Remove from .env")
            }
        } else if set && env.edits[key] == "" {
            HStack(spacing: 8.z) {
                Chip(text: "Will be removed", tint: T.red)
                Button("Undo") { env.edits.removeValue(forKey: key) }.buttonStyle(LButton())
            }
        } else if set && !env.replacing.contains(key) {
            HStack(spacing: 8.z) {
                Chip(text: "Set", dot: T.green)
                Button("Replace") { withAnimation(M.snappy) { _ = env.replacing.insert(key) } }.buttonStyle(LButton())
                Button { env.edits[key] = "" } label: { Image(systemName: "trash").font(T.ui(11)) }
                    .buttonStyle(LButton(.danger, square: true)).help("Remove from .env")
            }
        } else {
            HStack(spacing: 8.z) {
                SInput(placeholder: set ? "Paste the new value" : "Not set", text: Binding(get: { env.edits[key] ?? "" }, set: { v in
                    if v.isEmpty { env.edits.removeValue(forKey: key) } else { env.edits[key] = v }
                }), secure: true, width: set ? 200 : 260)
                if set {
                    Button("Cancel") { withAnimation(M.snappy) { env.replacing.remove(key); env.edits.removeValue(forKey: key) } }.buttonStyle(LButton())
                }
            }
        }
    }
}

/// A hidden value: the same box as `SInput`, filled with dots.
struct Dots: View {
    var width: CGFloat = 260
    var body: some View {
        Text(verbatim: "••••••••••")
            .font(T.mono(12)).foregroundStyle(T.text3)
            .padding(.horizontal, 9.z)
            .frame(width: width.z, height: 28.z, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(T.bg.opacity(0.6)))
            .overlay(RoundedRectangle(cornerRadius: 7.z, style: .continuous).stroke(T.line, lineWidth: 1))
            .accessibilityLabel("Hidden value")
    }
}

/// The pending `.env` edits, floating over the bottom of the page.
struct SaveBar: View {
    @Environment(AppModel.self) var model
    @ObservedObject var env: EnvStore

    var body: some View {
        HStack(spacing: 10.z) {
            Image(systemName: "pencil.circle.fill").font(T.ui(14)).foregroundStyle(T.accent)
            VStack(alignment: .leading, spacing: 1) {
                Text(env.edits.count == 1 ? "1 unsaved change" : "\(env.edits.count) unsaved changes").font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                Text(".env changes apply when the server restarts").font(T.ui(11)).foregroundStyle(T.text3)
            }
            Spacer()
            Button("Discard") { withAnimation(M.snappy) { env.discard() } }.buttonStyle(LButton())
            Button("Save") { save(restart: false) }.buttonStyle(LButton())
            Button("Save & restart") { save(restart: true) }.buttonStyle(LButton(.primary)).keyboardShortcut(.defaultAction)
        }
        .padding(.horizontal, 14.z).padding(.vertical, 10.z)
        .floatingPanel(radius: 12)
    }

    func save(restart: Bool) {
        let values = env.edits
        Task {
            if await model.saveEnv(values, restart: restart) {
                env.discard()
                if restart { try? await Task.sleep(nanoseconds: 1_500_000_000) }
                await env.load()
            }
        }
    }
}

/// What changed since the server started (`model.serverStale`), until a restart applies it.
struct RestartBanner: View {
    @Environment(AppModel.self) var model
    var body: some View {
        HStack(spacing: 12.z) {
            Image(systemName: "arrow.triangle.2.circlepath").font(T.ui(13, .semibold)).foregroundStyle(T.orange)
                .frame(width: 28.z, height: 28.z).background(Circle().fill(T.orange.opacity(0.14)))
            VStack(alignment: .leading, spacing: 2.z) {
                Text("Restart the server to apply your changes").font(T.ui(13, .medium)).foregroundStyle(T.text)
                Text("\(model.serverStale.joined(separator: " and ")) changed since the server started. It restarts once no chat is mid-turn, and new turns wait for it.").font(T.ui(12)).foregroundStyle(T.text2)
            }
            Spacer()
            Button("Later") { withAnimation(M.snappy) { model.restartLater = model.serverStale } }.buttonStyle(LButton())
            Button("Restart") { Task { await model.restartServer() } }.buttonStyle(LButton(.primary))
        }
        .padding(14.z)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(T.orange.opacity(0.07)))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.orange.opacity(0.3), lineWidth: 1))
        .transition(.opacity)
    }
}

struct StatusChip: View {
    let on: Bool
    var onText = "Connected"
    var offText = "Not connected"
    var body: some View { Chip(text: on ? onText : offText, dot: on ? T.green : T.text3) }
}

// MARK: - General

/// The app's own prefs (UserDefaults), and auto-archive (the server's, harness `autoArchiveDays` and `autoArchiveCleanup`).
struct GeneralSettings: View {
    @Environment(AppModel.self) var model
    let q: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SSection(title: "Appearance") { theme }
            SSection(title: "Chats") { chats }
            NotificationSettings(q: q)
            SSection(title: "This Mac") { mac }
            SSection(title: "Help") { help }
        }
    }

    @ViewBuilder var help: some View {
        if Prefs.hit(q, Self.walkthroughWords) {
            SRow(title: "Walkthroughs", detail: "A short tour the first time you open each page; Skip ends one for good") {
                Button("Restart walkthroughs") {
                    Walkthrough.shared.restart()
                    model.say("Each page shows its walkthrough again the next time you open it")
                }
                .buttonStyle(LButton(small: true))
            }
        }
    }
    static let walkthroughWords = "walkthroughs tour tips onboarding guide restart help first run"

    @ViewBuilder var theme: some View {
        if Prefs.hit(q, "appearance theme light dark mode system color") {
            SRow(title: "Theme") {
                SlidingTabs(tabs: [
                    .init(id: "system", label: "System", icon: "circle.lefthalf.filled"),
                    .init(id: "light", label: "Light", icon: "sun.max"),
                    .init(id: "dark", label: "Dark", icon: "moon"),
                ], selection: Binding(get: { model.appearance }, set: { v in model.appearance = v }))
            }
        }
        if Prefs.hit(q, "appearance zoom in out actual size bigger smaller larger text font scale percent") {
            let k = KeyMap.shared
            SRow(title: "Zoom", detail: "\(k.label("zoom-in")) and \(k.label("zoom-out")) step it, \(k.label("zoom-reset")) goes back to 100%") {
                SSelect(value: "\(Zoom.shared.percent)", choices: Zoom.steps.map { ("\($0)", "\($0)%") }) { Zoom.shared.set(Int($0) ?? 100) }
            }
        }
    }

    @ViewBuilder var chats: some View {
        if Prefs.hit(q, Self.hideWords) {
            SRow(title: "Hide Done chats", detail: "Finished ones leave the sidebar's projects: marked Done, done in Linear, PR merged, or a worker that ended with no PR. In Review, pinned and restored ones stay; Sessions and ⌘K still list them") {
                SToggle(on: Binding(get: { model.hideDone }, set: { v in withAnimation(M.snappy) { model.hideDone = v } }))
            }
        }
        if Prefs.hit(q, Self.archiveWords) { archiving }
        reading
    }

    /// Harness `autoArchiveDays`, and `autoArchiveCleanup` while it's on (server/harness.js `autoArchive`, `safeCleanup`).
    @ViewBuilder var archiving: some View {
        let h = model.config["harness"]
        let days = h["autoArchiveDays"].int
        SRow(title: "Auto-archive Done chats", detail: "This long after a chat finished and went quiet. Archived keeps them, with Unarchive; one you unarchive stays. Open PRs, running and pinned chats never go") {
            SSelect(value: String(days), choices: Self.archiveChoices(days)) { v in
                if let n = Int(v), n != days { Task { await model.saveConfig(["harness": ["autoArchiveDays": n]]) } }
            }
        }
        if days > 0, Prefs.hit(q, Self.cleanupWords) {
            SRow(title: "Remove their worktrees when safe", detail: "Only a worktree Bridge made, clean, pushed, its PRs merged, nothing running in it and no ignored files of its own. The branch and the chat stay; any other worktree is left as it is") {
                SToggle(on: Binding(get: { h["autoArchiveCleanup"].bool }, set: { v in Task { await model.saveConfig(["harness": ["autoArchiveCleanup": v]]) } }))
            }
        }
    }

    @ViewBuilder var reading: some View {
        if Prefs.hit(q, "jump latest message send scroll end follow chats transcript") {
            SRow(title: "Jump to the latest message when I send", detail: "Off, sending keeps your place") {
                SToggle(on: Binding(get: { model.jumpOnSend }, set: { v in model.jumpOnSend = v }))
            }
        }
        if Prefs.hit(q, Self.toolWords) {
            SRow(title: "Show tool calls in full", detail: "Off, a run of tool calls folds into one line") {
                SToggle(on: Binding(get: { model.toolsInFull }, set: { v in model.toolsInFull = v }))
            }
        }
        if Prefs.hit(q, Self.suggestWords) { suggestions }
    }
    static let suggestWords = "prompt suggestions suggest next prompt autocomplete faded ghost text tab composer model predict"

    /// Harness `suggest`, and the model Codex, Cursor and Devin chats' suggestions come from (server/suggest.js).
    @ViewBuilder var suggestions: some View {
        let h = model.config["harness"]
        SRow(title: "Prompt suggestions", detail: "Your likely next prompt, faded in an empty composer; Tab takes it. Claude chats get Claude Code's own, on the chat's model") {
            SToggle(on: Binding(get: { h["suggest"].bool }, set: { v in Task { await model.saveConfig(["harness": ["suggest": v]]) } }))
        }
        if h["suggest"].bool {
            SRow(title: "Suggestions for Codex, Cursor and Devin", detail: "One short call after each of their turns, for the chat on screen") {
                AgentModelPicker(agent: AgentKind.of(h["suggestAgent"].string), modelId: h["suggestModel"].string, effort: "", fast: false, window: "",
                                 pick: { a, m, _ in Task { await model.saveConfig(["harness": ["suggestAgent": a.rawValue, "suggestModel": m]]) } },
                                 tune: { _ in }, tuning: false)
            }
        }
    }
    static let hideWords = "hide done chats finished pr pull request merged merges sidebar projects"
    static let archiveWords = "auto archive done chats finished pr pull request merged merges days worktrees clean up remove delete"
    static let cleanupWords = "auto archive done chats worktrees clean up remove delete disk branch"
    static let toolWords = "show tool calls in full fold folded steps commands bash read thinking thought expand collapse chats transcript"

    /// Off, then days up to the server's cap of 30, with a value set some other way kept in its place.
    static func archiveChoices(_ days: Int) -> [(String, String)] {
        let list = Set([0, 1, 2, 3, 7, 14, 30] + [days]).filter { (0...30).contains($0) }.sorted()
        return list.map { (String($0), $0 == 0 ? "Off" : $0 == 1 ? "1 day" : "\($0) days") }
    }

    @ViewBuilder var mac: some View {
        if Prefs.hit(q, "keep mac awake sleep idle caffeinate power") {
            SRow(title: "Keep the Mac awake", detail: "So sessions keep working while you're away; the display can still sleep") {
                SToggle(on: Binding(get: { model.keepAwake }, set: { v in model.keepAwake = v }))
            }
        }
    }
}

/// macOS notifications from the app (UserDefaults); their banner style and sound are System Settings'.
struct NotificationSettings: View {
    @Environment(AppModel.self) var model
    let q: String
    /// Every row's: a search for banners or sound lands here, by the System Settings button.
    static let words = "notifications alerts banner sound"

    var body: some View {
        @Bindable var m = model
        SSection(title: "Notifications") {
            if Prefs.hit(q, Self.words, "notify session needs you question ask") {
                SRow(title: "When a session needs you", detail: "A question, a plan to approve, a permission card or a to-do it left you") { SToggle(on: $m.notifyAsks) }
            }
            if Prefs.hit(q, Self.words, "notify worker outcome finished blocked review") {
                SRow(title: "When a worker reports", detail: "Ready for review, blocked, gone or out of usage") { SToggle(on: $m.notifyOutcomes) }
            }
            if Prefs.hit(q, Self.words, "notify memory proposal approve") {
                SRow(title: "When an agent proposes a memory", detail: "Once per proposal; it waits in Memory › Requests") { SToggle(on: $m.notifyMemory) }
            }
            if Prefs.hit(q, Self.words, "dock badge count") {
                SRow(title: "Dock badge", detail: "Counts what needs you") { SToggle(on: $m.showBadge) }
            }
        } trailing: {
            Button { openURL("x-apple.systempreferences:com.apple.Notifications-Settings.extension") } label: { Label("System Settings", systemImage: "arrow.up.right") }
                .buttonStyle(LButton(small: true))
                .help("Banner style and sound")
        }
    }
}

/// Where Share publishes artifact pages (harness `artifactTeam`, server/share.js):
/// a Vercel team the CLI's login sees; Markdown and Mermaid go to a gist.
struct ArtifactTeamRow: View {
    @Environment(AppModel.self) var model
    @StateObject private var hover = Box(false)

    var body: some View {
        let info = model.shareTargets[""] ?? .null, team = info["vercel"]["team"].string
        let name = info["vercel"]["teams"].array.first { $0["slug"].string == team }?["name"].string ?? team
        SRow(title: "Share artifact pages to", detail: "Pages, images and PDFs go to this Vercel team, Markdown and Mermaid to a secret gist; anyone with the link can see them") {
            Menu {
                ForEach(info["vercel"]["teams"].array, id: \.self) { t in
                    Button { pick(t["slug"].string) } label: { if t["slug"].string == team { Label(t["name"].string, systemImage: "checkmark") } else { Text(t["name"].string) } }
                }
            } label: { SelectFace(text: name.isEmpty ? (info["vercel"]["error"].string.isEmpty ? "Loading" : "Vercel isn't signed in") : name, hover: hover.v) }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize().hoverBox(hover)
                .task { await model.loadShareTargets("") }
        }
    }

    func pick(_ slug: String) {
        Task {
            await model.saveConfig(["harness": ["artifactTeam": slug]])
            await model.loadShareTargets("", refresh: true)
        }
    }
}

/// Keep the Mac awake: a user-initiated activity holds off idle sleep (and
/// App Nap) while it's on; macOS lets go when Bridge quits.
@MainActor enum Awake {
    private static var activity: NSObjectProtocol?

    static func set(_ on: Bool) {
        if on, activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled], reason: "Settings › General › Keep the Mac awake")
        } else if !on, let a = activity {
            ProcessInfo.processInfo.endActivity(a)
            activity = nil
        }
    }
}

// MARK: - Agents & models

struct AgentSettings: View {
    @Environment(AppModel.self) var model
    @ObservedObject private var configs = AgentConfigStore.shared
    @ObservedObject private var upgrades = UpgradeStore.shared
    let q: String

    var body: some View {
        if q.isEmpty, let a = configs.open { AgentConfigEditor(agent: a) } else { list }
    }

    var list: some View {
        VStack(alignment: .leading, spacing: 0) {
            // A check, update or restart the server refused, or a read that failed: said where the rows are, with Retry.
            if !upgrades.error.isEmpty {
                LoadError(title: "Agent updates didn't answer", message: upgrades.error, compact: true) { Task { await upgrades.retry() } }.padding(.bottom, 12.z)
            }
            SSection(title: "Installed agents", detail: headerDetail) {
                ForEach(AgentKind.allCases.filter { Prefs.hit(q, $0.label, "agent installed version config settings file edit update upgrade check latest restart reload mcp plugins skills") }) { a in
                    agentRow(a)
                }
                if Prefs.hit(q, "update automatically auto upgrade agents latest version") { AutoUpdateRow() }
            } trailing: {
                if q.isEmpty { UpgradeAllButtons() }
            }
            .task { await upgrades.load() }
            DefaultsSettings(q: q)
        }
    }

    var headerDetail: String {
        let at = upgrades.data["checkedAt"].double / 1000
        return at > 0 ? "Found on this Mac's PATH · checked \(Fmt.since(at))" : "Found on this Mac's PATH"
    }

    func agentRow(_ a: AgentKind) -> some View {
        let r = upgrades.row(a), bad = UpgradeLine.failure(r), due = UpgradeLine.stale(r)
        return SRow(title: a.label, detail: installed(a) ? bad ?? due ?? UpgradeLine.text(r, version: version(a)) : "", tint: bad != nil ? T.red : due != nil ? T.orange : nil, icon: AnyView(AgentMark(agent: a, size: 24))) {
            HStack(spacing: 8.z) {
                if installed(a) {
                    UpgradeButton(agent: a)
                    AgentRestartButton(agent: a)
                    Button("Config") {
                        model.openSettings(.agents)
                        Task { await configs.show(a) }
                    }
                        .buttonStyle(LButton(small: true))
                        .help("Open \(a.label)'s own settings file to edit it")
                } else { agentStatus(a) }
            }
        }
    }

    func installed(_ a: AgentKind) -> Bool { model.agentCatalog["agents"].array.first { $0["id"].string == a.rawValue }?["installed"].bool ?? false }

    /// The version the last check read, else the catalog's: "codex-cli 0.172.0" and "devin 3000.14" as plain numbers, like the others.
    func version(_ a: AgentKind) -> String {
        upgrades.row(a)["version"].nonEmpty ?? model.agentCatalog["agents"].array.first { $0["id"].string == a.rawValue }?["version"].string.split(separator: " ").last.map(String.init) ?? ""
    }

    @ViewBuilder func agentStatus(_ a: AgentKind) -> some View {
        let j = model.agentCatalog["agents"].array.first { $0["id"].string == a.rawValue }
        if j == nil, !model.agentCatalogError.isEmpty {
            Chip(text: "Couldn't check", dot: T.red).help(model.agentCatalogError)
        } else if j == nil {
            Chip(text: "Checking…")
        } else {
            Chip(text: "Not installed", dot: T.text3)
        }
    }
}

struct DefaultsSettings: View {
    @Environment(AppModel.self) var model
    let q: String

    var agent: AgentKind { AgentKind.of(model.config["followup"]["agent"].nonEmpty ?? "claude") }

    var body: some View {
        SSection(title: "New sessions start with", detail: "A project can pick its orchestrator's and workers' own in Projects") {
            if Prefs.hit(q, "default agent new sessions") {
                SRow(title: "Agent") {
                    SSelect(value: agent.rawValue, choices: AgentKind.allCases.map { ($0.rawValue, $0.label) }) { save(["agent": $0]) }
                }
            }
            if Prefs.hit(q, "default model new sessions") {
                SRow(title: "Model") {
                    let key = agent == .claude ? "model" : "agentModel"
                    SSelect(value: model.config["followup"][key].string, choices: modelChoices) { save([key: $0]) }
                }
            }
            if Prefs.hit(q, "default thinking effort reasoning") {
                SRow(title: "Thinking", detail: "Reasoning effort, where the model supports it") {
                    SSelect(value: model.config["followup"]["effort"].string, choices: ([""] + Effort.levels).map { ($0, Effort.label($0)) }) { save(["effort": $0]) }
                }
            }
            if Prefs.hit(q, "default context window 1m long context") {
                SRow(title: "Context window", detail: "The largest each model offers, or its standard one") {
                    SSelect(value: model.config["followup"]["window"].string, choices: [("", "Largest"), ("standard", "Standard")]) { save(["window": $0]) }
                }
            }
            if Prefs.hit(q, "default permissions permission mode access") {
                SRow(title: "Permissions", detail: "How much a session may do unattended") {
                    SSelect(value: model.config["followup"]["permissionMode"].string, choices: AccessMode.allCases.map { ($0.rawValue, $0.label) }) { save(["permissionMode": $0]) }
                }
            }
        }
    }

    var modelChoices: [(String, String)] {
        let catalog = model.models(for: agent).map { ($0["id"].string, $0["label"].nonEmpty ?? $0["id"].string) }
        if agent == .claude { return catalog.isEmpty ? [("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku"), ("fable", "Fable")] : catalog }
        return [("", "Default")] + catalog
    }

    func save(_ patch: [String: Any]) { Task { await model.saveConfig(["followup": patch]) } }
}

// MARK: - Sources
//
// One group per service: a header with its status and "In sidebar" switch,
// then only what that service needs. Identities, teams and repos are worked
// out by the server (server/identity.js); pickers replace typed .env values,
// and the raw keys live under Advanced as overrides. Vercel, Modal and AWS
// sign in through their CLI instead of a key (Logins.swift).

/// A service's header: icon, name, what it powers, status, and the sidebar switch.
struct SourceHeader: View {
    @Environment(AppModel.self) var model
    let kind: SourceKind
    let title: String
    let detail: String
    let connected: Bool
    var status = ""
    var offText = "Not connected"

    var body: some View {
        HStack(alignment: .center, spacing: 12.z) {
            NavIcon(icon: kind.icon, size: 15).foregroundStyle(connected ? T.accent : T.text2)
                .frame(width: 34.z, height: 34.z)
                .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(connected ? T.accentSoft : T.raised))
                .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(T.line, lineWidth: connected ? 0 : 1))
            VStack(alignment: .leading, spacing: 2.z) {
                HStack(spacing: 8.z) {
                    Text(title).font(T.ui(15, .semibold)).foregroundStyle(T.text)
                    StatusChip(on: connected, onText: status.isEmpty ? "Connected" : status, offText: offText)
                }
                Text(detail).font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 12.z)
            HStack(spacing: 8.z) {
                Text("In sidebar").font(T.ui(12)).foregroundStyle(T.text2)
                SToggle(on: Binding(get: { model.sourceShown(kind) }, set: { model.setSource(kind, shown: $0) }))
            }
            .help("Show \(kind.label) in the sidebar's Feeds, and in ⌘K once it's connected")
        }
        .padding(.bottom, 12.z)
    }
}

struct SourceSettings: View {
    @Environment(AppModel.self) var model
    @ObservedObject var env: EnvStore
    let q: String

    var id: JSON { model.identity }

    /// What finds each group in a search, in the page's order.
    static let groups: [(SourceKind, String)] = [
        (.github, "github pull requests gh login checks default account accounts"),
        (.linear, "linear issues api key team tickets"),
        (.slack, "slack token mentions threads"),
        (.vercel, "vercel deployments cli login teams share artifact publish page gist"),
        (.incidents, "incident.io incidents api key"),
        (.granola, "granola meeting notes api key only my private shared public"),
        (.datadog, "datadog monitors errors error tracking api application key site"),
        (.modal, "modal apps containers gpu inference billing spend cli login"),
        (.aws, "aws amazon ec2 ecs lambda rds eks s3 cloudwatch alarms regions cli login"),
    ]

    var body: some View {
        let shown = Self.groups.filter { Prefs.hit(q, $0.1) }.map(\.0)
        // Connected first, then the rest; each keeps the page's order.
        VStack(alignment: .leading, spacing: 8.z) {
            ForEach(shown.filter(connected) + shown.filter { !connected($0) }) { group($0) }
        }
        .animation(M.snappy, value: shown.map(connected))
        // A source hidden from the sidebar isn't polled: read it once to say whether it's connected.
        .task { for k in [SourceKind.vercel, .incidents, .granola, .datadog, .modal, .aws] where model.feed(k).isNull { await model.load(k.rawValue) } }
        // The ones in the sidebar are the reload's own.
        .onReload { fresh in for k in [SourceKind.vercel, .incidents, .granola, .datadog, .modal, .aws] where !model.sourceShown(k) { await model.load(k.rawValue, refresh: fresh) } }
    }

    func connected(_ k: SourceKind) -> Bool {
        if k == .github { return githubLogin != nil }
        return model.feed(k)[k.cli == nil ? "configured" : "signedIn"].bool
    }

    @ViewBuilder func group(_ k: SourceKind) -> some View {
        switch k {
        case .github: github
        case .linear: linear
        case .slack: slack
        case .vercel: vercel
        case .incidents: incidents
        case .granola: granola
        case .datadog: datadog
        case .modal: modal
        case .aws: aws
        }
    }

    var githubLogin: String? { model.pulls["login"].nonEmpty ?? id["github"]["login"].nonEmpty }

    /// Who the feed reads as (one account, or all of gh's) and who chats open PRs as (gh's active account, unless their project picks one).
    var githubDetail: String {
        guard let login = githubLogin else { return "Run gh auth login in a terminal" }
        let active = id["github"]["login"].nonEmpty ?? login
        let n = model.githubAccounts.count
        let reads = model.pulls["login"].string.isEmpty && n > 1 ? (n == 2 ? "both gh accounts" : "all \(n) gh accounts") : "@\(login)"
        return "Bridge reads PRs as \(reads); chats open them as @\(active) unless their project picks an account. Branches start with \(id["derived"]["BRANCH_PREFIX"].nonEmpty ?? active)/"
    }

    var github: some View {
        let login = githubLogin
        return VStack(alignment: .leading, spacing: 0) {
            SourceHeader(kind: .github, title: "GitHub", detail: "Your pull requests, checks and reviews, through gh's login", connected: login != nil, status: login.map { "@\($0)" } ?? "")
            SSection(title: "") {
                SRow(title: login == nil ? "Not signed in" : "Signed in with gh", detail: githubDetail) {
                    if login == nil {
                        Button { ConsoleStore.shared.add(NSHomeDirectory()) } label: { Label("Open terminal", systemImage: "terminal") }.buttonStyle(LButton())
                    }
                }
                defaultAccount
            }
        }
        .task { await model.loadGithubAccounts() }
        .onReload { fresh in
            await model.loadGithubAccounts(refresh: fresh)
            await model.loadIdentity(refresh: fresh)
        }
    }

    /// With two or more gh accounts: what the feed reads, all of them ("") or one, unless the GitHub page picks otherwise.
    @ViewBuilder var defaultAccount: some View {
        let pick = model.config["harness"]["githubAccount"].string
        if model.githubAccounts.count > 1 || !pick.isEmpty {
            SRow(title: "Default account", detail: "Which of gh's accounts the GitHub page reads; its header can switch for a session") {
                SSelect(value: pick, choices: accountChoices(pick)) { v in
                    Task { await model.setDefaultGithubAccount(v) }
                }
            }
        }
    }

    func accountChoices(_ pick: String) -> [(String, String)] {
        var out: [(String, String)] = [("", "All accounts")]
        for a in model.githubAccounts { out.append((a, a)) }
        if !pick.isEmpty && !model.githubAccounts.contains(pick) { out.append((pick, pick)) }
        return out
    }

    var linear: some View {
        let on = model.linear["configured"].bool
        return VStack(alignment: .leading, spacing: 0) {
            SourceHeader(kind: .linear, title: "Linear", detail: "Issues assigned to you, linked to the sessions working on them", connected: on, status: id["linear"]["org"].nonEmpty ?? model.linear["viewer"].nonEmpty ?? "")
            SSection(title: "") {
                ForEach(env.rows(["LINEAR_API_KEY"], ""), id: \.self) { EnvField(env: env, e: $0) }
            }
        }
    }

    var slack: some View {
        let on = model.slack["configured"].bool
        let me = id["slack"]
        return VStack(alignment: .leading, spacing: 0) {
            SourceHeader(kind: .slack, title: "Slack", detail: "Your mentions and their threads, read as you", connected: on, status: model.slack["team"].nonEmpty ?? "")
            SSection(title: "") {
                ForEach(env.rows(["SLACK_USER_TOKEN"], ""), id: \.self) { EnvField(env: env, e: $0) }
                if on, let name = me["name"].nonEmpty {
                    SRow(title: "Signed in as \(name)", detail: [me["team"].string, me["userId"].string].filter { !$0.isEmpty }.joined(separator: " · ")) { EmptyView() }
                }
                if !on {
                    SRow(title: "Set up the Slack app", detail: "Create it from the manifest once, install it to yourself, and paste its xoxp- token above") {
                        HStack(spacing: 8.z) {
                            Button { openURL("https://api.slack.com/apps?new_app=1") } label: { Label("Create the app", systemImage: "arrow.up.right") }.buttonStyle(LButton())
                            SlackGuideButton()
                        }
                    }
                }
            }
        }
    }

    func keyGroup(_ kind: SourceKind, _ title: String, _ detail: String, _ keys: [String], on: Bool, status: String = "", link: (String, String)?) -> some View {
        keyGroup(kind, title, detail, keys, on: on, status: status, link: link) { EmptyView() }
    }

    /// A service connected by its .env keys: they, a way to get one, then `extra`, in one card.
    func keyGroup<Extra: View>(_ kind: SourceKind, _ title: String, _ detail: String, _ keys: [String], on: Bool, status: String = "", link: (String, String)?, @ViewBuilder extra: () -> Extra) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            SourceHeader(kind: kind, title: title, detail: detail, connected: on, status: status)
            SSection(title: "") {
                ForEach(env.rows(keys, ""), id: \.self) { EnvField(env: env, e: $0) }
                if !on, let link {
                    SRow(title: "Get a key", detail: link.0) {
                        Button { openURL(link.1) } label: { Label("Open", systemImage: "arrow.up.right") }.buttonStyle(LButton())
                    }
                }
                extra()
            }
        }
    }

    var incidents: some View {
        keyGroup(.incidents, "incident.io", "Live and recent incidents", ["INCIDENT_API_KEY"],
                 on: model.incidents["configured"].bool, link: ("Settings › API keys in incident.io (admins), read access to incidents", "https://app.incident.io/settings/api-keys"))
    }

    var granola: some View {
        let on = model.granola["configured"].bool
        return keyGroup(.granola, "Granola", "Your meeting notes, with summaries and attendees", ["GRANOLA_API_KEY"],
                        on: on, link: ("In the Granola app: Settings › Connectors › API keys (Business and Enterprise)", "https://docs.granola.ai")) {
            if on { GranolaMine() }
        }
    }

    var datadog: some View {
        keyGroup(.datadog, "Datadog", "Alerting monitors and open Error Tracking issues, read-only", ["DD_API_KEY", "DD_APP_KEY", "DD_SITE"],
                 on: model.datadog["configured"].bool, status: model.datadog["site"].string,
                 link: ("An API key (Organization Settings) and an application key with monitors_read and error_tracking_read (Personal Settings)", "https://app.datadoghq.com/personal-settings/application-keys"))
    }

}

/// Granola's API has no visibility flag and notes are private until shared, so
/// "yours" (owner = git's user.email) is the one reliable private/public line.
struct GranolaMine: View {
    @Environment(AppModel.self) var model

    var body: some View {
        let me = model.granola["me"].string
        let notes = model.granola["notes"].array
        let mine = notes.filter { $0["mine"].bool }.count
        SRow(title: "Only my notes", detail: me.isEmpty
             ? "Hides notes others shared with you or posted to the workspace. Bridge matches note owners to git's user.email, which isn't set"
             : "Hides notes others shared with you or posted to the workspace: \(mine) of the last \(notes.count) are yours (\(me))") {
            SToggle(on: Binding(get: { model.config["harness"]["granolaMine"].bool }, set: { v in Task { await model.saveConfig(["harness": ["granolaMine": v]]) } }))
        }
    }
}

// MARK: - Projects

/// One row per project (its ⋯ is the sidebar's `ProjectMenu`), then each
/// project's own settings below the list.
struct ProjectSettings: View {
    @Environment(AppModel.self) var model
    let q: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SSection(title: "All projects", detail: "Default holds sessions outside any repo") {
                ForEach(model.projects.filter { Prefs.hit(q, $0.name, $0.path, "project projects repository default orchestrator") }) { p in
                    SRow(title: p.name, detail: p.path, icon: AnyView(ProjectBadge(project: p, size: 24))) {
                        HStack(spacing: 6.z) {
                            Button("Open") { model.selectProject(p.id) }.buttonStyle(LButton(small: true))
                                .help("Its latest chat, or its page, with its orchestrator")
                            MoreMenu(size: B.small) { ProjectMenu(project: p) }
                        }
                    }
                    .contextMenu { ProjectMenu(project: p) }
                }
            } trailing: {
                if q.isEmpty { Button { model.addProject() } label: { Label("Add project", systemImage: "plus") }.buttonStyle(LButton(small: true)) }
            }
            // Per-project settings: pick the project in the section's header.
            ProjectAutomation(q: q)
        }
    }
}

// MARK: - Advanced

/// The keys set in `.env`, by `.env.example` section: plain values hidden
/// until revealed, secrets write-only. Unset documented keys can be added.
struct AdvancedSettings: View {
    @Environment(AppModel.self) var model
    @ObservedObject var env: EnvStore
    let q: String
    /// Keys picked from "Add key" this visit: shown with an empty field until saved.
    @StateObject private var adding = Box([String]())

    var shown: [JSON] { env.entries.filter { $0["set"].bool || adding.v.contains($0["key"].string) } }
    var unset: [JSON] { env.entries.filter { !$0["set"].bool && !adding.v.contains($0["key"].string) } }
    var sections: [String] {
        var seen: [String] = []
        for e in shown where !seen.contains(e["section"].string) { seen.append(e["section"].string) }
        return seen
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if env.loaded && shown.isEmpty && Prefs.hit(q, ".env environment keys empty") {
                SSection(title: "") {
                    SRow(title: "Nothing set in .env", detail: "Bridge works out the rest itself. Add a key to override it") { addMenu }
                }
            }
            ForEach(sections, id: \.self) { s in
                SSection(title: s) {
                    ForEach(env.rows(shown.filter { $0["section"].string == s }.map { $0["key"].string }, q), id: \.self) {
                        EnvField(env: env, e: $0, derived: model.identity["derived"][$0["key"].string].string, masked: true)
                    }
                } trailing: {
                    if s == sections.first { addMenu }
                }
            }
        }
    }

    /// Documented keys that aren't set yet, by section.
    var addMenu: some View {
        Menu {
            let groups = Dictionary(grouping: unset) { $0["section"].string }
            ForEach(Array(groups.keys).sorted(), id: \.self) { s in
                Section(s) {
                    ForEach(groups[s] ?? [], id: \.self) { e in
                        Button("\(EnvField.title(e["key"].string)) · \(e["key"].string)") { withAnimation(M.snappy) { adding.v.append(e["key"].string) } }
                    }
                }
            }
            if unset.isEmpty { Text("Every documented key is set") }
        } label: { Label("Add key", systemImage: "plus") }
        .menuStyle(.button).buttonStyle(LButton(small: true)).fixedSize()
    }
}
