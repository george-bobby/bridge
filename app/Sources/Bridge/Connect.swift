import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI

// Settings › Remote: Bridge on your phone through Paseo. Bridge runs a Paseo
// daemon of its own (its host), whose plugin (paseo/) shows every chat as a
// Paseo chat; a phone pairs with it over Paseo's end-to-end encrypted relay by
// scanning the QR code in `PairSheet`. The phone remote has its own switch
// (`ConnectStore.phoneOn`, `/api/paseo/enabled`): off stops the daemon (and
// the plugin with it) and stays off across restarts. On and Set up only start
// the server's setup, which takes minutes: the page reads `/api/paseo` every
// beat while it runs (`AppModel.pollEvery`) and says how it ended. The server side is
// server/paseo.js. Below it, the browser Inbox (server/mobile.js): a small
// web page on your Wi-Fi for any browser, paired with a one-time code.

enum PaseoLinks {
    static let appStore = "https://apps.apple.com/app/paseo-pocket-engineer/id6758887924"
    static let googlePlay = "https://play.google.com/store/apps/details?id=sh.paseo"
    }

/// Paseo on this Mac, Bridge's own host in it and the plugin there, from `GET /api/paseo`.
@MainActor
final class ConnectStore: ObservableObject {
    static let shared = ConnectStore()
    @Published var status: JSON = .null
    @Published var loaded = false

    var cli: Bool { status["cli"].bool }
    /// The server's setup (the switch turned on, Set up, Repair) is still running.
    var working: Bool { status["working"].bool }
    /// Why the last setup stopped, in Paseo's words.
    var failed: String { status["failed"].string }
    var setUp: Bool { status["host"]["setUp"].bool }
    var running: Bool { status["host"]["running"].bool }
    /// Paseo updated itself under the running daemon: it can't start the plugin until restarted.
    var stale: Bool { status["host"]["stale"].bool }
    var version: String { status["host"]["version"].string }
    var port: Int { status["host"]["port"].int }
    var relay: Bool { status["relay"].bool }
    var plugin: String { status["plugin"]["state"].string }
    var pluginHere: Bool { status["plugin"]["here"].bool }
    var pluginError: String { status["plugin"]["error"].string }
    /// Bridge's host runs and shows its chats: a phone that pairs sees them.
    var ready: Bool { running && plugin == "running" }
    /// The phone remote's own switch: off stops the daemon and the plugin with it.
    var phoneOn: Bool { status["enabled"].bool }
    @Published var togglingPhone = false

    /// The browser Inbox, from `GET /api/mobile`; its code only from the POST that made it.
    @Published var mobile: JSON = .null
    @Published var code = ""
    @Published var codeUntil: Double = 0
    @Published var switching = false
    /// One code request at a time: a late answer to an earlier one would show a code that no longer works.
    private var makingCode = false
    var mobileOn: Bool { mobile["enabled"].bool }
    /// On and actually listening: a busy port leaves it on with an error.
    var mobileUp: Bool { mobile["listening"].bool }
    var addresses: [String] { mobile["addresses"].array.map(\.string) }
    var devices: [JSON] { mobile["devices"].array }

    func load(_ model: AppModel? = nil) async {
        if let m = try? await API.get("/api/mobile") { mobile = m }
        await loadPaseo(model)
        loaded = true
    }

    /// `/api/paseo`, saying how a setup ended once it has.
    func loadPaseo(_ model: AppModel? = nil) async {
        let was = working
        guard let s = try? await API.get("/api/paseo") else { return }
        status = s
        guard was, !working, let model else { return }
        if !failed.isEmpty { model.say("Bridge's host didn't start: \(failed)", bad: true) }
        else { model.say(ready ? "Bridge's host is running: pair your phone next" : "Bridge's host is set up but its plugin isn't running yet", bad: !ready) }
    }

    func setMobile(_ on: Bool, _ model: AppModel) async {
        switching = true
        do {
            mobile = try await API.post("/api/mobile", ["enabled": on])
            code = ""
            if let e = mobile["error"].nonEmpty { model.say(e, bad: true) }
        } catch {
            model.say(error.localizedDescription, bad: true)
        }
        switching = false
    }

    /// A fresh code; the one before it stops working.
    func newCode(_ model: AppModel) async {
        guard !makingCode else { return }
        makingCode = true
        defer { makingCode = false }
        do {
            let out = try await API.post("/api/mobile/code")
            let made = out["code"].string
            code = made
            codeUntil = out["expiresAt"].double
            makingCode = false
            try? await Task.sleep(nanoseconds: UInt64(max(0, codeUntil - Date().timeIntervalSince1970) * 1_000_000_000))
            if code == made { code = "" }
        } catch {
            model.say(error.localizedDescription, bad: true)
        }
    }

    func revoke(_ id: String, _ model: AppModel) async {
        do { mobile = try await API.post("/api/mobile/revoke", ["id": id]) } catch { model.say(error.localizedDescription, bad: true) }
    }

    /// The server's `mobile` event: a browser paired (its code is spent) or was revoked.
    func changed(_ d: JSON) {
        mobile = d
        if d["code"].isNull { code = "" }
    }

    /// Turns the phone remote on or off: off really stops Bridge's daemon
    /// (and its plugin's polling, listeners and timers with it), and stays
    /// off across restarts; on starts the server's setup and answers at once.
    func setPhone(_ on: Bool, _ model: AppModel) async {
        togglingPhone = true
        do {
            status = try await API.post("/api/paseo/enabled", ["enabled": on])
        } catch {
            model.say(error.localizedDescription, bad: true)
        }
        togglingPhone = false
    }

    /// Starts setting up Bridge's host, or repairing it: daemon, relay and plugin.
    func setup(_ model: AppModel) async {
        do {
            status = try await API.post("/api/paseo/setup")
        } catch {
            model.say(error.localizedDescription, bad: true)
        }
    }
}

/// The pairing dialog's state: the link it shows as a QR code, once Paseo made one.
struct PairAsk: Equatable {
    var loading = true
    var relay = true
    var url = ""
    var error = ""
}

extension AppModel {
    /// The pairing dialog with a fresh code; `relay` turns Paseo's relay on first.
    func openPairing(relay: Bool = false) {
        pairAsk = PairAsk()
        Task {
            var ask = PairAsk(loading: false)
            do {
                let out = try await API.request("POST", "/api/paseo/pair", ["relay": relay], timeout: 45)
                ask.relay = out["relay"].bool
                ask.url = out["url"].string
            } catch {
                ask.error = error.localizedDescription
            }
            guard pairAsk != nil else { return }
            pairAsk = ask
            if relay { await ConnectStore.shared.load() }
        }
    }
}

// MARK: - Settings pane

struct ConnectSettings: View {
    @Environment(AppModel.self) var model
    @ObservedObject private var store = ConnectStore.shared
    let q: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Color.clear.frame(height: 0).task { await store.load(model) }.onReload { _ in await store.load(model) }
            phone
            browser
        }
    }

    /// The phone remote's own switch, then (while it's on) pairing and what
    /// it runs on here: Paseo, Bridge's host in it, the plugin and the relay.
    var phone: some View {
        SSection(title: "Your phone", detail: "Every chat in the Paseo app, from anywhere") {
            if Prefs.hit(q, "phone remote off on switch turn off power paseo mobile") {
                SRow(title: "Phone remote", detail: phoneDetail) { phoneSwitch }
            }
            if !store.loaded || store.phoneOn {
                if Prefs.hit(q, "pair phone connect qr code scan paseo mobile iphone ipad android host download app store google play") {
                    SRow(title: "Pair a phone", detail: store.ready || !store.loaded ? "Scan a code with Paseo on your phone" : "Set up Bridge's host first") {
                        Button { model.openPairing() } label: { Label("Show QR code", systemImage: "qrcode") }
                            .buttonStyle(LButton(.primary))
                            .disabled(!store.ready)
                    }
                }
                if Prefs.hit(q, "paseo app install download") {
                    SRow(title: "Paseo", detail: "Runs Bridge’s host on this Mac") { paseoStatus }
                }
                if Prefs.hit(q, "bridge host paseo daemon set up start port") {
                    SRow(title: "Bridge's host", detail: "Bridge's own Paseo daemon, on port \(String(store.port == 0 ? 6768 : store.port))") { hostStatus }
                }
                if Prefs.hit(q, "bridge plugin paseo install reload chats mirror") {
                    SRow(title: "Bridge plugin", detail: pluginDetail) { pluginStatus }
                }
                if Prefs.hit(q, "encrypted relay end-to-end connection remote network phone") {
                    SRow(title: "Encrypted relay", detail: "Paseo can’t read your code or chats") { relayStatus }
                }
            }
        }
    }

    var phoneDetail: String {
        if !store.loaded { return "" }
        if !store.phoneOn { return "Off: Bridge’s Paseo daemon and plugin aren’t running" }
        if store.working { return "Starting Bridge’s Paseo daemon and plugin: this can take a few minutes" }
        if !store.failed.isEmpty { return "Didn’t start: \(store.failed)" }
        return "Runs Bridge’s own Paseo daemon and plugin on this Mac"
    }

    @ViewBuilder var phoneSwitch: some View {
        if !store.loaded || store.togglingPhone {
            ProgressView().controlSize(.small.z)
        } else {
            SToggle(on: Binding(get: { store.phoneOn }, set: { v in Task { await store.setPhone(v, model) } }))
                .disabled(store.working)
        }
    }

    var browser: some View {
        SSection(title: "The Inbox in a browser", detail: "Read and reply on your Wi-Fi") {
            if Prefs.hit(q, "browser inbox approvals page web wifi network mobile port message") {
                SRow(title: "Browser Inbox", detail: pageDetail) { pageSwitch }
            }
            if store.mobileUp && Prefs.hit(q, "browser inbox approvals address url link wifi") {
                SRow(title: "Address", detail: "Open one in a browser on the same Wi-Fi", key: store.addresses.joined(separator: "\n")) {
                    Button { copyToPasteboard(store.addresses.first ?? ""); model.say("Address copied") } label: { Label("Copy link", systemImage: "link") }
                        .buttonStyle(LButton())
                        .disabled(store.addresses.isEmpty)
                }
            }
            if store.mobileUp && Prefs.hit(q, "browser inbox approvals pair code") {
                SRow(title: "Pair a browser", detail: codeDetail) { codeControl }
            }
            ForEach(store.mobileOn ? store.devices : [], id: \.self) { d in
                if Prefs.hit(q, "browser inbox approvals paired revoke", d["name"].string) { deviceRow(d) }
            }
        }
    }

    var pageDetail: String {
        if let e = store.mobile["error"].nonEmpty { return e }
        let port = store.mobile["port"].int == 0 ? 4321 : store.mobile["port"].int
        return store.mobileOn ? "On port \(String(port)), over plain HTTP: anyone on your Wi-Fi can read it as it goes by" : ""
    }

    @ViewBuilder var pageSwitch: some View {
        if store.switching {
            ProgressView().controlSize(.small.z)
        } else {
            SToggle(on: Binding(get: { store.mobileOn }, set: { v in Task { await store.setMobile(v, model) } }))
        }
    }

    var codeDetail: String {
        store.code.isEmpty ? "Open the address, then type a code there: each works once, for 10 minutes" : "Type it on the pairing page before \(Fmt.time(store.codeUntil)): it works once"
    }

    var codeControl: some View {
        HStack(spacing: 10.z) {
            if !store.code.isEmpty { Text(verbatim: store.code).font(T.mono(20, .semibold)).foregroundStyle(T.text).textSelection(.enabled) }
            Button(store.code.isEmpty ? "Show code" : "New code") { Task { await store.newCode(model) } }
                .buttonStyle(LButton(store.code.isEmpty ? .primary : .secondary))
        }
    }

    func deviceRow(_ d: JSON) -> some View {
        SRow(title: d["name"].string, detail: "Paired \(Fmt.clock(d["createdAt"].double)), last seen \(Fmt.clock(d["lastSeenAt"].double)) from \(d["ip"].string)") {
            Button("Revoke") { Task { await store.revoke(d["id"].string, model) } }
                .buttonStyle(LButton(.danger))
                .help("This browser has to pair again")
        }
    }

    @ViewBuilder var paseoStatus: some View {
        if !store.loaded {
            Chip(text: "Checking…")
        } else if store.cli {
            Chip(text: "Installed", dot: T.green)
        } else {
            Button { openURL(store.status["download"].nonEmpty ?? "https://paseo.sh/download") } label: { Label("Download Paseo", systemImage: "arrow.up.right") }
                .buttonStyle(LButton(.primary))
        }
    }

    @ViewBuilder var hostStatus: some View {
        if !store.loaded {
            Chip(text: "Checking…")
        } else if store.working {
            HStack(spacing: 8.z) {
                ProgressView().controlSize(.small.z)
                Text("Setting up…").font(T.ui(12)).foregroundStyle(T.text2)
            }
        } else if store.running && store.stale {
            HStack(spacing: 8.z) {
                Chip(text: "Outdated", dot: T.orange)
                Button("Restart") { Task { await store.setup(model) } }
                    .buttonStyle(LButton())
                    .help("Paseo updated itself while Bridge's host kept running \(store.version): a restart moves it to the new version")
            }
        } else if store.running {
            VStack(alignment: .trailing, spacing: 3.z) {
                Chip(text: "Running", dot: T.green)
                if !store.version.isEmpty { Text(verbatim: store.version).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1) }
            }
        } else {
            HStack(spacing: 8.z) {
                if store.setUp { Chip(text: "Stopped", dot: T.orange) }
                Button(store.setUp ? "Start" : "Set up") { Task { await store.setup(model) } }
                    .buttonStyle(LButton(store.setUp ? .secondary : .primary))
                    .disabled(!store.cli)
                    .help(store.cli ? "Starts Bridge's own Paseo daemon, with the relay on and Bridge's plugin from \(model.bridgeRoot.isEmpty ? "Bridge's folder" : model.bridgeRoot)/paseo" : "Install Paseo first")
            }
        }
    }

    var pluginDetail: String {
        switch store.plugin {
        case "running" where !store.pluginHere: return "Installed from another folder; this checkout's keeps it up to date with Bridge"
        case "disabled": return "Turned off in Bridge's host"
        case "missing", "running", "": return "Shows each Bridge chat in Paseo and sends your replies back"
        default:
            if store.stale { return "Paseo updated itself under Bridge’s host, which can’t start the plugin until it restarts: Repair does that" }
            return store.pluginError.isEmpty ? "Paseo couldn’t start it: Repair tries again" : "Paseo couldn’t start it (\(store.pluginError)): Repair tries again"
        }
    }

    @ViewBuilder var pluginStatus: some View {
        if !store.loaded || store.working {
            Chip(text: store.working ? "Waiting…" : "Checking…")
        } else if store.plugin == "running" && store.pluginHere {
            Chip(text: "Running", dot: T.green)
        } else if !store.running {
            Chip(text: "Not running", dot: T.text3)
        } else {
            HStack(spacing: 8.z) {
                Chip(text: store.plugin == "missing" ? "Not installed" : store.plugin == "running" ? "Elsewhere" : "Not running", dot: store.plugin == "running" ? T.orange : T.red)
                Button(store.plugin == "running" ? "Use this checkout" : "Repair") { Task { await store.setup(model) } }
                    .buttonStyle(LButton())
            }
        }
    }

    @ViewBuilder var relayStatus: some View {
        if !store.loaded {
            Chip(text: "Checking…")
        } else if store.relay {
            Chip(text: "On", dot: T.green)
        } else if store.running {
            Button("Turn on") { model.openPairing(relay: true) }.buttonStyle(LButton())
        } else {
            Chip(text: "Off", dot: T.text3)
        }
    }
}

// MARK: - Pairing dialog

struct PairSheet: View {
    @Environment(AppModel.self) var model
    let ask: PairAsk

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Hairline()
            HStack(alignment: .top, spacing: 22.z) {
                code.frame(width: 208.z, height: 208.z)
                steps
            }
            .padding(20.z)
            Hairline()
            footer
        }
        .frame(width: 560.z)
        .floatingPanel()
        .onKeyPress(.escape) { model.pairAsk = nil; return .handled }
    }

    var header: some View {
        SheetHeader(icon: "iphone", title: "Connect your phone", detail: "Bridge's chats in the Paseo app, end-to-end encrypted") { model.pairAsk = nil }
    }

    @ViewBuilder var code: some View {
        let shape = RoundedRectangle(cornerRadius: 12.z, style: .continuous)
        if ask.loading {
            ProgressView().controlSize(.small.z).frame(maxWidth: .infinity, maxHeight: .infinity).background(T.panel, in: shape).overlay(shape.stroke(T.line, lineWidth: 1))
        } else if !ask.error.isEmpty || (ask.relay && ask.url.isEmpty) {
            placeholder(icon: "exclamationmark.triangle", text: ask.error.isEmpty ? "Paseo didn't make a code" : ask.error, action: "Try again") { model.openPairing() }
        } else if !ask.relay {
            placeholder(icon: "antenna.radiowaves.left.and.right", text: "A phone pairs through Paseo's relay, which is off", action: "Turn on relay") { model.openPairing(relay: true) }
        } else if let image = QRCode.image(ask.url) {
            Image(nsImage: image).interpolation(.none).resizable().clipShape(shape)
                .overlay(shape.stroke(T.line, lineWidth: 1))
                .accessibilityLabel("Pairing QR code")
        }
    }

    func placeholder(icon: String, text: String, action: String, run: @escaping () -> Void) -> some View {
        VStack(spacing: 10.z) {
            Image(systemName: icon).font(T.ui(18, .medium)).foregroundStyle(T.text3)
            Text(text).font(T.ui(12)).foregroundStyle(T.text2).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            Button(action, action: run).buttonStyle(LButton(.primary, small: true))
        }
        .padding(16.z)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(T.panel, in: RoundedRectangle(cornerRadius: 12.z, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12.z, style: .continuous).stroke(T.line, lineWidth: 1))
    }

    var steps: some View {
        VStack(alignment: .leading, spacing: 16.z) {
            PairStep(n: 1, title: "Get Paseo on your phone") {
                HStack(spacing: 12.z) {
                    LinkButton("App Store") { openURL(PaseoLinks.appStore) }
                    LinkButton("Google Play") { openURL(PaseoLinks.googlePlay) }
                }
            }
            PairStep(n: 2, title: "Open it, tap Add host, then Scan QR code") { EmptyView() }
            PairStep(n: 3, title: "Scan this code") {
                Text("Bridge joins as a host of its own, named after this Mac: rename it Bridge from its page in Paseo").font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Label("Each code pairs one phone, once. Anyone with it can reach this Mac's agents, so keep it to yourself.", systemImage: "lock")
                .font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: 208.z)
    }

    var footer: some View {
        HStack(spacing: 8.z) {
            Button { copyToPasteboard(ask.url); model.say("Pairing link copied: paste it into Paseo on your phone") } label: { Label("Copy link", systemImage: "link") }
                .buttonStyle(LButton())
                .disabled(ask.url.isEmpty)
                .help("For a phone that can't scan: Paseo › Add host › Paste pairing link")
            Button { model.openPairing() } label: { Label("New code", systemImage: "arrow.clockwise") }
                .buttonStyle(LButton())
                .disabled(ask.loading)
            Spacer()
            Button("Done") { model.pairAsk = nil }
                .buttonStyle(LButton(.primary))
                .keyboardShortcut(.defaultAction)
        }
        .padding(.horizontal, 14.z).padding(.vertical, 12.z)
    }
}

struct PairStep<Extra: View>: View {
    let n: Int
    let title: String
    @ViewBuilder var extra: () -> Extra

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10.z) {
            Text(verbatim: "\(n)").font(T.ui(11, .semibold)).foregroundStyle(T.accent)
                .frame(width: 20.z, height: 20.z).background(Circle().fill(T.accentSoft))
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 6 }
            VStack(alignment: .leading, spacing: 4.z) {
                Text(title).font(T.ui(13, .medium)).foregroundStyle(T.text).fixedSize(horizontal: false, vertical: true)
                extra()
            }
        }
    }
}

/// A QR code as dark modules on a light quiet zone, the contrast every scanner reads.
enum QRCode {
    static func image(_ text: String, scale: CGFloat = 10) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let raw = filter.outputImage else { return nil }
        // Four modules of quiet zone around the code, as the spec asks.
        let quiet: CGFloat = 4
        let framed = raw.transformed(by: CGAffineTransform(translationX: quiet, y: quiet))
            .composited(over: CIImage(color: .white).cropped(to: raw.extent.insetBy(dx: -quiet, dy: -quiet).offsetBy(dx: quiet, dy: quiet)))
            .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let cg = CIContext().createCGImage(framed, from: framed.extent) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: framed.extent.width, height: framed.extent.height))
    }
}
