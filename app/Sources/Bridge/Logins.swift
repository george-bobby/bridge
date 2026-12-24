import SwiftUI

// MARK: - Sources on a CLI's login
//
// Vercel, Modal and AWS read their CLI's own login (server/logins.js). A feed
// says `signedIn`, and when it isn't, `expired` (it was, so: Log in again),
// `login` (the command, to show) and `loginCommand` (the line to run). Log in
// runs that line in the terminal panel, where the CLI opens the browser and
// asks whatever it asks, then the app reads the source every few seconds
// until it's signed in. Signed out is quiet: the page says so with one
// button, the sidebar row says "Signed out", and the server leaves the CLI
// alone until its login files change.

extension AppModel {
    /// Runs the source's CLI login in the terminal panel, then reads the source
    /// every 3 seconds, for 5 minutes at most, until it's signed in.
    func logIn(_ k: SourceKind) {
        let f = feed(k)
        guard !f["loginCommand"].string.isEmpty else { return }
        ConsoleStore.shared.run(f["loginCommand"].string, name: f["login"].nonEmpty ?? k.label)
        watchLogin(k) { $0["signedIn"].bool }
    }

    /// Installs the source's CLI in the terminal panel, then reads it until it's there.
    func installCLI(_ k: SourceKind) {
        let cmd = feed(k)["install"].string
        guard !cmd.isEmpty else { return }
        ConsoleStore.shared.run(cmd, name: cmd)
        watchLogin(k, refresh: true) { $0["configured"].bool }
    }

    private func watchLogin(_ k: SourceKind, refresh: Bool = false, until done: @escaping (JSON) -> Bool) {
        let key = k.rawValue
        loginWatch[key]?.cancel()
        loggingIn.insert(key)
        loginWatch[key] = Task { [weak self] in
            for _ in 0..<100 {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard let self, !Task.isCancelled else { return }
                await self.load(key, refresh: refresh)
                if done(self.feed(k)) {
                    if self.feed(k)["signedIn"].bool { self.say("Signed in to \(k.label) as \(self.loginWho(k))") }
                    break
                }
            }
            self?.loggingIn.remove(key)
        }
    }

    /// Who the source's login is: @user on Vercel, the user on Modal, the session on AWS.
    func loginWho(_ k: SourceKind) -> String {
        let f = feed(k)
        switch k {
        case .vercel: return f["user"].nonEmpty.map { "@\($0)" } ?? ""
        case .aws: return f["session"].nonEmpty ?? f["account"].string
        default: return f["user"].string
        }
    }
}

/// Log in, or Log in again once there was a login: runs the CLI's own login in a terminal.
struct LoginButton: View {
    @Environment(AppModel.self) var model
    let kind: SourceKind
    var primary = false

    var body: some View {
        let f = model.feed(kind)
        let waiting = model.loggingIn.contains(kind.rawValue)
        Button { model.logIn(kind) } label: {
            Text(waiting ? "Waiting for the login…" : f["signedIn"].bool || f["expired"].bool ? "Log in again" : "Log in")
        }
        .buttonStyle(LButton(primary ? .primary : .secondary))
        .disabled(f["loginCommand"].string.isEmpty)
        .help(f["login"].nonEmpty.map { "Runs \($0) in a terminal" } ?? "This profile has keys, not a login")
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
                Button("Install") { model.installCLI(kind) }.buttonStyle(LButton(.primary)).padding(.top, 6)
            }
        } else {
            let again = f["expired"].bool ? "Log in again" : "Log in"
            EmptyState(icon: kind.icon, title: "Signed out", detail: f["login"].nonEmpty.map { "\(again) runs \($0) in a terminal." } ?? f["reason"].string) {
                LoginButton(kind: kind, primary: true).padding(.top, 6)
            }
        }
    }
}

// MARK: Settings › Sources

extension SourceSettings {
    var vercel: some View {
        cliGroup(.vercel, "Deployments of the teams you pick, through the vercel CLI's login; a preview opens next to the session on its branch.") {
            VercelTeams()
        }
    }

    var modal: some View {
        cliGroup(.modal, "Apps per environment with their functions and web endpoints, live containers, GPU spend and this month's bill, through the modal CLI's login. Read-only.") {
            EmptyView()
        }
    }

    var aws: some View {
        cliGroup(.aws, "What's running and what's alarming in the regions you pick, through the aws CLI's login. Read-only.") {
            AWSRegionsRow()
        }
    }

    /// A source on a CLI's login: its header, the account row with Log in, then `extra` once signed in.
    func cliGroup<Extra: View>(_ kind: SourceKind, _ detail: String, @ViewBuilder extra: () -> Extra) -> some View {
        let f = model.feed(kind)
        let off = f.isNull ? "Checking…" : !f["configured"].bool ? "Not installed" : "Signed out"
        return VStack(alignment: .leading, spacing: 0) {
            SourceHeader(kind: kind, title: kind.label, detail: detail, connected: f["signedIn"].bool, status: model.loginWho(kind), offText: off)
            SSection(title: "") {
                LoginRow(kind: kind)
                if f["signedIn"].bool { extra() }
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
            SRow(title: f["signedIn"].bool ? "Signed in as \(model.loginWho(kind))" : "Signed out", detail: detail) { LoginButton(kind: kind) }
        }
    }

    var detail: String {
        guard f["signedIn"].bool else { return f["login"].nonEmpty.map { "\(f["expired"].bool ? "Log in again" : "Log in") runs \($0) in a terminal" } ?? f["reason"].string }
        switch kind {
        case .modal:
            let exp = f["expiresAt"].double / 1000
            return [f["workspace"].nonEmpty.map { "\($0) workspace" }, exp > 0 ? "token expires in \(Countdown.until(exp))" : nil].compactMap { $0 }.joined(separator: " · ")
        case .aws:
            let account = f["alias"].nonEmpty.map { "\($0) (\(f["account"].string))" } ?? f["account"].string
            return [f["role"].string, account, "profile \(f["profile"].string)"].filter { !$0.isEmpty }.joined(separator: " · ")
        default:
            return "Through the vercel CLI's login"
        }
    }
}

/// One switch per Vercel team: which ones the Vercel page reads (all by default, harness `vercelHidden`).
struct VercelTeams: View {
    @Environment(AppModel.self) var model
    var hidden: Set<String> { Set(model.config["harness"]["vercelHidden"].array.map(\.string)) }

    var body: some View {
        ForEach(model.vercel["teams"].array, id: \.self) { t in
            let id = t["id"].string
            SRow(title: t["name"].string, detail: t["blocked"].bool ? "\(t["slug"].string) · can't read it with this login" : t["slug"].string) {
                SToggle(on: Binding(get: { !hidden.contains(id) }, set: { on in save(id, on) }))
            }
        }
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

/// The regions the AWS page reads (harness `awsRegions`; the profile's own by default).
struct AWSRegionsRow: View {
    @Environment(AppModel.self) var model
    var feed: JSON { model.aws }
    var watched: [String] { feed["regions"].array.map(\.string) }

    var body: some View {
        SRow(title: "Regions", detail: "What the AWS page reads; the profile's own is \(feed["region"].string)") {
            Menu {
                ForEach(feed["available"].array.map(\.string), id: \.self) { r in
                    Button { toggle(r) } label: {
                        if watched.contains(r) { Label(r, systemImage: "checkmark") } else { Text(r) }
                    }
                    .disabled(watched == [r])
                }
            } label: {
                PickerChip(text: watched.count > 2 ? "\(watched.count) regions" : watched.joined(separator: ", ")) { Image(systemName: "globe").font(.system(size: 11, weight: .medium)) }
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        }
    }

    func toggle(_ r: String) {
        var w = watched
        if let i = w.firstIndex(of: r) { w.remove(at: i) } else if w.count < 6 { w.append(r) }
        let save = w == [feed["region"].string] ? [] : w
        Task {
            guard await model.saveConfig(["harness": ["awsRegions": save]]) else { return }
            await model.load("aws")
        }
    }
}
