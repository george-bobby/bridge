import SwiftUI

// MARK: - Sources on a CLI's login
//
// Vercel, Modal and AWS read their CLI's own login (server/logins.js). A feed
// says `signedIn`, and when it isn't, `expired` (it was, so: Log in again),
// `login` (the command, to show) and `loginCommand` (the line to run). Log in
// runs that line in the terminal panel, where the CLI opens the browser and
// asks whatever it asks, then the app reads the source every few seconds
// until it's signed in. Signed out is quiet: the page says so, the sidebar
// row says "Signed out", and the server leaves the CLI alone until its login
// files change.
//
// Some logins are smaller than the source: each AWS profile signs in on its
// own (`profiles`, `aws sso login` per SSO session), and a Vercel team that
// enforces SAML SSO needs its own sign-in (`teams[].needsSso`, `ssoCommand`).
// Those sign out on their own while the rest keeps reading.

/// One command that logs something in: what it shows, what it runs, and when it's done.
struct CLILogin {
    let kind: SourceKind
    let login: String
    let command: String
    var again = false
    var what = ""
    var done: (JSON) -> Bool = { $0["signedIn"].bool }
}

extension AppModel {
    /// The source's own login (Log in / Log in again on its page and Settings).
    func cliLogin(_ k: SourceKind) -> CLILogin {
        let f = feed(k)
        return CLILogin(kind: k, login: f["login"].string, command: f["loginCommand"].string, again: f["signedIn"].bool || f["expired"].bool)
    }

    /// GitHub's: gh's own login, done once the feed reads an account.
    var ghLogin: CLILogin {
        CLILogin(kind: .github, login: "gh auth login", command: "gh auth login") { !$0["accounts"].array.isEmpty }
    }

    /// An AWS profile's login: `aws sso login` signs in every profile on its SSO session.
    func awsLogin(_ p: JSON) -> CLILogin {
        let cmd = p["loginCommand"].string
        let names = aws["profiles"].array.filter { $0["loginCommand"].string == cmd }.map(\.["name"].string)
        return CLILogin(kind: .aws, login: p["login"].string, command: cmd, again: p["signedIn"].bool || p["expired"].bool, what: names.joined(separator: ", ")) { f in
            f["profiles"].array.filter { names.contains($0["name"].string) && $0["watched"].bool }.allSatisfy { $0["signedIn"].bool }
        }
    }

    /// A Vercel team's SAML SSO sign-in: the CLI's own, run on a read of that team.
    func ssoLogin(_ team: JSON) -> CLILogin {
        let id = team["id"].string
        return CLILogin(kind: .vercel, login: team["ssoLogin"].string, command: team["ssoCommand"].string, what: team["name"].string) { f in
            !(f["teams"].array.first { $0["id"].string == id }?["needsSso"].bool ?? false)
        }
    }

    /// Runs a login in the terminal panel, then reads the source every 3
    /// seconds, for 5 minutes at most, until it's done.
    func logIn(_ l: CLILogin) {
        guard !l.command.isEmpty else { return }
        ConsoleStore.shared.run(l.command, name: l.login)
        watch(l.kind, l.command, until: l.done) { [weak self] in
            guard let self else { return }
            if l.kind == .github { Task { await self.loadIdentity(refresh: true); await self.loadGithubAccounts(refresh: true) } }
            self.say("Signed in to " + (l.what.isEmpty ? "\(l.kind.label) as \(self.loginWho(l.kind))" : l.what))
        }
    }

    /// Installs the source's CLI in the terminal panel, then reads it until it's there.
    func installCLI(_ k: SourceKind) {
        let cmd = feed(k)["install"].string
        guard !cmd.isEmpty else { return }
        ConsoleStore.shared.run(cmd, name: cmd)
        watch(k, cmd, refresh: true, until: { $0["configured"].bool }) {}
    }

    private func watch(_ k: SourceKind, _ key: String, refresh: Bool = false, until done: @escaping (JSON) -> Bool, then: @escaping () -> Void) {
        loginWatch[key]?.cancel()
        loggingIn.insert(key)
        loginWatch[key] = Task { [weak self] in
            for _ in 0..<100 {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard let self, !Task.isCancelled else { return }
                await self.load(k.rawValue, refresh: refresh)
                if done(self.feed(k)) { then(); break }
            }
            self?.loggingIn.remove(key)
        }
    }

    /// Who the source's login is: @user on Vercel, the user on Modal, the session (or how many accounts) on AWS.
    func loginWho(_ k: SourceKind) -> String {
        let f = feed(k)
        switch k {
        case .vercel: return f["user"].nonEmpty.map { "@\($0)" } ?? ""
        case .github: return f["accounts"].array.first.map { "@\($0.string)" } ?? ""
        case .aws:
            let live = f["profiles"].array.filter { $0["watched"].bool && $0["signedIn"].bool }
            return live.count == 1 ? live[0]["session"].nonEmpty ?? live[0]["account"].string : live.isEmpty ? "" : "\(live.count) accounts"
        default: return f["user"].string
        }
    }
}

extension AppModel {
    /// Snapshot pages (the demo is signed in everywhere): `-out` signs the
    /// three sources out; `vercel-sso`, `aws-partial` and `sources-sso` leave
    /// Acme Labs needing SSO and the staging profile signed out beside the rest.
    func snapshotLogins(_ page: String, _ feeds: (JSON, JSON, JSON)) {
        if page.hasSuffix("-out") {
            let out = { (cmd: String) in JSON(any: ["configured": true, "signedIn": false, "expired": true, "login": cmd, "loginCommand": cmd] as [String: Any]) }
            (vercel, modal, aws) = (out("vercel login"), out("modal token new"), out("aws login"))
            return
        }
        (vercel, modal, aws) = feeds
        if page == "vercel-sso" || page == "sources-sso" {
            let cmd = JSON.str("vercel project ls --scope acme-labs")
            let teams = vercel["teams"].array.map { $0["slug"].string == "acme-labs" ? $0.with("needsSso", .bool(true)).with("ssoLogin", cmd).with("ssoCommand", cmd) : $0 }
            vercel = vercel.with("teams", .arr(teams)).with("partial", .bool(true)).with("deployments", .arr(vercel["deployments"].array.filter { $0["team"].string != "acme-labs" }))
        }
        if page == "aws-partial" || page == "sources-sso" {
            var a = aws.with("partial", .bool(true))
            a = a.with("profiles", .arr(aws["profiles"].array.map { $0["name"].string == "staging" ? $0.with("signedIn", .bool(false)).with("expired", .bool(true)) : $0 }))
            for k in ["instances", "clusters", "databases", "kubernetes", "alarms"] { a = a.with(k, .arr(aws[k].array.filter { $0["profile"].string != "staging" })) }
            aws = a.with("regions", .arr(aws["regions"].array.filter { $0.string != "eu-west-1" }))
        }
        // `aws-error`: CloudWatch refused while the rest read; `aws-error-closed`: that bar
        // closed; `aws-error-again`: closed, then a clean read, then the same failure: back.
        closedErrors = [:]
        if page.hasPrefix("aws-error") {
            let denied = "AccessDeniedException: User: arn:aws:sts::123456789012:assumed-role/ReadOnly/demo is not authorized to perform: cloudwatch:DescribeAlarms on resource: arn:aws:cloudwatch:us-east-1:123456789012:alarm:* because no identity-based policy allows the cloudwatch:DescribeAlarms action"
            let clean = aws, failed = aws.with("errors", .obj(["alarms": .str(denied)])).with("alarms", .arr([]))
            if page != "aws-error" { aws = failed; closedErrors["aws.services"] = feedError("aws.services") }
            if page == "aws-error-again" { aws = clean; feedRead("aws", ok: true) }
            aws = failed
        }
    }
}

extension JSON {
    /// A copy with `key` set (snapshot pages patch the demo's feeds with it).
    func with(_ key: String, _ value: JSON) -> JSON {
        var o = object
        o[key] = value
        return .obj(o)
    }
}

/// Log in, or Log in again once there was a login: runs the CLI's own login in a terminal.
/// A login a feed lost, over the rest of the page that still reads: what's out, and Log in.
struct SignInBar: View {
    let icon: String
    let title: String
    let detail: String
    let login: CLILogin
    var label = ""

    var body: some View {
        HStack(spacing: 10.z) {
            Image(systemName: icon).font(T.ui(12)).foregroundStyle(T.text3)
            Text(title).font(T.ui(12, .medium)).foregroundStyle(T.text2)
            Text(detail).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1)
            Spacer()
            LoginButton(login: login, label: label, small: true)
        }
        .padding(.horizontal, 20.z).frame(height: 40.z)
        .background(T.raised.opacity(0.55))
        .overlay(alignment: .bottom) { Rectangle().fill(T.line).frame(height: 1) }
    }
}

/// Which of a feed's watched profiles, regions or teams its page shows (all, or one); Settings picks the list.
struct FeedPicker: View {
    struct Choice { let id: String, label: String, chip: String }
    @Environment(AppModel.self) var model
    let title: String
    /// The kind in Title Case ("Profiles"): the menu's All item, and its own Settings item.
    let all: String
    let icon: String
    @Binding var selection: String
    let help: String
    let query: String
    let choices: [Choice]

    var body: some View {
        let current = choices.first { $0.id == selection }
        Menu {
            Section(title) {
                Button { selection = "" } label: { if current == nil { Label("All \(all)", systemImage: "checkmark") } else { Text("All \(all)") } }
                ForEach(choices, id: \.id) { c in
                    Button { selection = c.id } label: { if c.id == current?.id { Label(c.label, systemImage: "checkmark") } else { Text(c.label) } }
                }
            }
            Button { model.openSettings(.sources, query: query) } label: { Label("\(all) in Settings…", systemImage: "gearshape") }
        } label: {
            PickerChip(text: current?.chip ?? "All \(all.lowercased())") { Image(systemName: icon).font(T.ui(11, .medium)) }
        }
        .chipMenu()
        .help(help)
    }
}

struct LoginButton: View {
    @Environment(AppModel.self) var model
    let login: CLILogin
    var label = ""
    var primary = false
    var small = false

    var body: some View {
        Button { model.logIn(login) } label: {
            Text(model.loggingIn.contains(login.command) && !login.command.isEmpty ? "Waiting for the login…" : !label.isEmpty ? label : login.again ? "Log in again" : "Log in")
        }
        .buttonStyle(LButton(primary ? .primary : .secondary, small: small))
        .disabled(login.command.isEmpty)
        .help(login.login.isEmpty ? "No login to run: keys or a role" : "Runs \(login.login) in a terminal")
    }
}

/// A CLI-login source's page when it can't read: its CLI isn't installed, or it's signed out.
struct LoginState: View {
    @Environment(AppModel.self) var model
    let kind: SourceKind

    var body: some View {
        let f = model.feed(kind)
        if !f["configured"].bool {
            EmptyState(icon: kind.icon, title: "The \(kind.cli ?? "") CLI isn't installed", detail: "Bridge reads \(kind.label) through it: \(f["install"].string)") {
                Button("Install") { model.installCLI(kind) }.buttonStyle(LButton(.primary)).padding(.top, 6.z)
            }
        } else if f["logins"].array.count > 1 {
            EmptyState(icon: kind.icon, title: "Signed out", detail: "Each login runs in a terminal.") { logins(f) }
        } else {
            let l = kind == .aws && !f["logins"].array.isEmpty ? model.awsLogin(f["profiles"].array.first { $0["loginCommand"] == f["logins"].array[0]["loginCommand"] } ?? .null) : model.cliLogin(kind)
            EmptyState(icon: kind.icon, title: "Signed out", detail: l.login.isEmpty ? f["reason"].string : "") {
                // The command reads as one, in the detail's place.
                if !l.login.isEmpty {
                    (Text("\(l.again ? "Log in again" : "Log in") runs ") + Text(verbatim: l.login).font(T.mono(11.5)).foregroundStyle(T.text2) + Text(" in a terminal."))
                        .font(T.ui(12)).foregroundStyle(T.text3).multilineTextAlignment(.center).frame(maxWidth: 340.z)
                }
                LoginButton(login: l, primary: true).padding(.top, 6.z)
            }
        }
    }

    /// One row per login to run (AWS profiles on different logins).
    func logins(_ f: JSON) -> some View {
        VStack(spacing: 8.z) {
            ForEach(f["logins"].array, id: \.self) { l in
                let p = f["profiles"].array.first { $0["loginCommand"] == l["loginCommand"] } ?? .null
                HStack(spacing: 8.z) {
                    Text(l["profiles"].array.map(\.string).joined(separator: ", ")).font(T.ui(12.5, .medium)).foregroundStyle(T.text2).lineLimit(1)
                    Text(p["kind"].string == "sso" ? "SSO" : "aws login").font(T.ui(12)).foregroundStyle(T.text3)
                    Spacer(minLength: 12.z)
                    LoginButton(login: model.awsLogin(p), small: true)
                }
                .frame(width: 400.z)
            }
        }
        .padding(.top, 6.z)
    }
}

// MARK: Settings › Feeds

extension SourceSettings {
    var vercel: some View {
        cliGroup(.vercel, "Deployments of the teams you pick, through the vercel CLI's login") {
            VercelTeams()
        }
    }

    var modal: some View {
        cliGroup(.modal, "Apps, containers and GPU spend, read-only, through the modal CLI's login") {
            EmptyView()
        }
    }

    var aws: some View {
        cliGroup(.aws, "What's running and alarming, read-only, for each profile in your ~/.aws/config on its own aws CLI login") {
            AWSRegionsRow()
        }
    }

    /// A source on a CLI's login: its header, the account row(s) with Log in, then `extra` once signed in.
    func cliGroup<Extra: View>(_ kind: SourceKind, _ detail: String, @ViewBuilder extra: () -> Extra) -> some View {
        let f = model.feed(kind)
        let off = f.isNull ? "Checking…" : !f["configured"].bool ? "Not installed" : "Signed out"
        return VStack(alignment: .leading, spacing: 0) {
            SourceHeader(kind: kind, title: kind.label, detail: detail, connected: f["signedIn"].bool, status: model.loginWho(kind), offText: off)
            SSection(title: "") {
                if kind == .aws && f["configured"].bool { AWSProfiles() } else { LoginRow(kind: kind) }
                if f["signedIn"].bool { extra() }
                if kind == .vercel { ArtifactTeamRow() }
            }
        }
    }
}

/// Who the CLI is signed in as, or what's missing, with the one action that fixes it.
struct LoginRow: View {
    @Environment(AppModel.self) var model
    let kind: SourceKind
    var f: JSON { model.feed(kind) }

    var body: some View {
        if f.isNull {
            SRow(title: "Checking the \(kind.cli ?? "") CLI…") { EmptyView() }
        } else if !f["configured"].bool {
            SRow(title: "The \(kind.cli ?? "") CLI isn't installed", detail: "Install runs \(f["install"].string) in a terminal") {
                Button("Install") { model.installCLI(kind) }.buttonStyle(LButton())
            }
        } else {
            SRow(title: f["signedIn"].bool ? "Signed in as \(model.loginWho(kind))" : "Signed out", detail: detail) { LoginButton(login: model.cliLogin(kind)) }
        }
    }

    var detail: String {
        guard f["signedIn"].bool else { return f["login"].nonEmpty.map { "\(f["expired"].bool ? "Log in again" : "Log in") runs \($0) in a terminal" } ?? f["reason"].string }
        if kind == .modal {
            let exp = f["expiresAt"].double / 1000
            return [f["workspace"].nonEmpty.map { "\($0) workspace" }, exp > 0 ? "token expires in \(Countdown.until(exp))" : nil].compactMap { $0 }.joined(separator: " · ")
        }
        return "Through the vercel CLI's login"
    }
}

/// One row per AWS profile: how it signs in, who it is or that it's signed
/// out, its login, and whether the page reads it (harness `awsHidden`).
struct AWSProfiles: View {
    @Environment(AppModel.self) var model
    var hidden: Set<String> { Set(model.config["harness"]["awsHidden"].array.map(\.string)) }

    var body: some View {
        ForEach(model.aws["profiles"].array, id: \.self) { p in
            let name = p["name"].string
            SRow(title: name, detail: detail(p)) {
                HStack(spacing: 10.z) {
                    if p["watched"].bool && !p["loginCommand"].string.isEmpty { LoginButton(login: model.awsLogin(p), small: true) }
                    SToggle(on: Binding(get: { !hidden.contains(name) }, set: { on in save(name, on) }))
                }
            }
        }
    }

    func detail(_ p: JSON) -> String {
        let how = ["sso": "SSO\(p["sso"].nonEmpty.map { " (\($0))" } ?? "")", "login": "aws login", "keys": "keys"][p["kind"].string] ?? "no login yet"
        guard p["watched"].bool else { return "\(how) · off" }
        guard p["signedIn"].bool else { return "\(how) · signed out" }
        let account = p["alias"].nonEmpty.map { "\($0) (\(p["account"].string))" } ?? p["account"].string
        return [how, p["session"].string, p["role"].string, account].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    func save(_ name: String, _ on: Bool) {
        var h = hidden
        if on { h.remove(name) } else { h.insert(name) }
        Task {
            guard await model.saveConfig(["harness": ["awsHidden": h.sorted()]]) else { return }
            await model.load("aws")
        }
    }
}

/// One switch per Vercel team: which ones the Vercel page reads (all by default,
/// harness `vercelHidden`); a team that needs SAML SSO has its sign-in beside it.
struct VercelTeams: View {
    @Environment(AppModel.self) var model
    var hidden: Set<String> { Set(model.config["harness"]["vercelHidden"].array.map(\.string)) }

    var body: some View {
        ForEach(model.vercel["teams"].array, id: \.self) { t in
            let id = t["id"].string
            SRow(title: t["name"].string, detail: detail(t)) {
                HStack(spacing: 10.z) {
                    if t["needsSso"].bool { LoginButton(login: model.ssoLogin(t), label: "Log in with SSO", small: true) }
                    SToggle(on: Binding(get: { !hidden.contains(id) }, set: { on in save(id, on) }))
                }
            }
        }
    }

    func detail(_ t: JSON) -> String {
        if t["needsSso"].bool { return "\(t["slug"].string) · needs SSO" }
        if t["blocked"].bool { return "\(t["slug"].string) · can't read it with this login" }
        return t["slug"].string
    }

    func save(_ id: String, _ on: Bool) {
        var h = hidden
        if on { h.remove(id) } else { h.insert(id) }
        Task {
            guard await model.saveConfig(["harness": ["vercelHidden": h.sorted()]]) else { return }
            await model.load("vercel")
        }
    }
}

/// The regions the AWS page reads (harness `awsRegions`; each profile's own by default).
struct AWSRegionsRow: View {
    @Environment(AppModel.self) var model
    var feed: JSON { model.aws }
    var watched: [String] { feed["regions"].array.map(\.string) }
    var picked: [String] { model.config["harness"]["awsRegions"].array.map(\.string) }
    @StateObject private var hover = Box(false)

    var body: some View {
        SRow(title: "Regions", detail: picked.isEmpty ? "What the AWS page reads; now each profile's own region" : "What the AWS page reads, for every profile") {
            Menu {
                if !picked.isEmpty { Button { save([]) } label: { Text("Each Profile's Own Region") } }
                ForEach(feed["available"].array.map(\.string), id: \.self) { r in
                    Button { toggle(r) } label: {
                        if watched.contains(r) { Label(r, systemImage: "checkmark") } else { Text(r) }
                    }
                    .disabled(watched == [r])
                }
            } label: {
                SelectFace(text: watched.count > 2 ? "\(watched.count) regions" : watched.joined(separator: ", "), hover: hover.v) { Image(systemName: "globe").font(T.ui(11, .medium)) }
            }
            .chipMenu().hoverBox(hover)
        }
    }

    func toggle(_ r: String) {
        var w = watched
        if let i = w.firstIndex(of: r) { w.remove(at: i) } else if w.count < 6 { w.append(r) }
        save(w)
    }

    func save(_ regions: [String]) {
        Task {
            guard await model.saveConfig(["harness": ["awsRegions": regions]]) else { return }
            await model.load("aws")
        }
    }
}
