import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI

// Settings › Connect: Bridge on your phone through Paseo. Its daemon on this
// Mac runs Bridge's plugin (paseo/), which shows every chat as a Paseo chat;
// a phone pairs over Paseo's end-to-end encrypted relay by scanning the QR
// code in `PairSheet`. The server side is server/paseo.js (`/api/paseo`).

enum PaseoLinks {
    static let appStore = "https://apps.apple.com/app/paseo-pocket-engineer/id6758887924"
    static let googlePlay = "https://play.google.com/store/apps/details?id=sh.paseo"
    static let app = "/Applications/Paseo.app"
}

/// Paseo on this Mac and Bridge's plugin in it, from `GET /api/paseo`.
@MainActor
final class ConnectStore: ObservableObject {
    static let shared = ConnectStore()
    @Published var status: JSON = .null
    @Published var loaded = false
    @Published var installing = false

    var cli: Bool { status["cli"].bool }
    var running: Bool { status["daemon"]["running"].bool }
    var version: String { status["daemon"]["version"].string }
    var relay: Bool { status["relay"].bool }
    var plugin: String { status["plugin"]["state"].string }
    var pluginHere: Bool { status["plugin"]["here"].bool }
    var pluginError: String { status["plugin"]["error"].string }
    /// Paseo runs and shows Bridge's chats: a phone that pairs sees them.
    var ready: Bool { running && plugin == "running" }
    var port: Int { status["port"].int }
    var portMoved: Bool { loaded && port != 0 && port != status["defaultPort"].int }

    func load() async {
        if let s = try? await API.get("/api/paseo") { status = s }
        loaded = true
    }

    func install(_ model: AppModel) async {
        installing = true
        do {
            status = try await API.request("POST", "/api/paseo/plugin", [:], timeout: 180)
            model.say(plugin == "running" ? "Bridge's plugin is running in Paseo" : "Paseo installed the plugin; it isn't running yet")
        } catch {
            model.say(error.localizedDescription, bad: true)
        }
        installing = false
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
            Color.clear.frame(height: 0).task { await store.load() }
            phone
            mac
        }
    }

    var phone: some View {
        SSection(title: "Your phone", detail: "Read, reply, steer, stop and answer questions from anywhere") {
            if Prefs.hit(q, "pair phone connect qr code scan paseo mobile iphone ipad android") {
                SRow(title: "Pair a phone", detail: store.ready || !store.loaded ? "Scan a code with Paseo on your phone" : "Finish setting up Paseo on this Mac first") {
                    Button { model.openPairing() } label: { Label("Show QR code", systemImage: "qrcode") }
                        .buttonStyle(LButton(.primary))
                        .disabled(!store.ready)
                }
            }
            if Prefs.hit(q, "get download paseo app store google play iphone ipad android") {
                SRow(title: "Get Paseo on your phone", detail: "Free, for iPhone, iPad and Android") {
                    HStack(spacing: 8) {
                        Button { openURL(PaseoLinks.appStore) } label: { Label("App Store", systemImage: "arrow.up.right") }.buttonStyle(LButton())
                        Button { openURL(PaseoLinks.googlePlay) } label: { Label("Google Play", systemImage: "arrow.up.right") }.buttonStyle(LButton())
                    }
                }
            }
        }
    }

    var mac: some View {
        SSection(title: "On this Mac", detail: "What your phone connects through") {
            if Prefs.hit(q, "paseo app daemon install download running version") {
                SRow(title: "Paseo", detail: "Its desktop app runs the daemon your phone talks to") { paseoStatus }
            }
            if Prefs.hit(q, "bridge plugin paseo install reload chats mirror") {
                SRow(title: "Bridge plugin", detail: pluginDetail) { pluginStatus }
            }
            if Prefs.hit(q, "relay end-to-end encrypted connection remote network") {
                SRow(title: "Relay", detail: "End-to-end encrypted, with no port forwarding: Paseo can't read your code or chats") { relayStatus }
            }
            if store.portMoved && Prefs.hit(q, "bridge address port url plugin") {
                SRow(title: "Bridge's address", detail: "Bridge runs on port \(String(store.port)), so tell the plugin: in Paseo, Settings › Plugins › Bridge") {
                    Button("Copy address") {
                        copyToPasteboard("http://127.0.0.1:\(String(store.port))")
                        model.say("Address copied")
                    }
                    .buttonStyle(LButton())
                }
            }
        }
    }

    @ViewBuilder var paseoStatus: some View {
        if !store.loaded {
            Chip(text: "Checking…")
        } else if !store.cli {
            Button { openURL(store.status["download"].nonEmpty ?? "https://paseo.sh/download") } label: { Label("Download Paseo", systemImage: "arrow.up.right") }
                .buttonStyle(LButton(.primary))
        } else if !store.running {
            HStack(spacing: 8) {
                Chip(text: "Not running", dot: T.orange)
                Button("Open Paseo") { openPaseo() }.buttonStyle(LButton())
            }
        } else {
            VStack(alignment: .trailing, spacing: 3) {
                Chip(text: "Running", dot: T.green)
                if !store.version.isEmpty { Text(verbatim: store.version).font(T.mono(10.5)).foregroundStyle(T.text3).lineLimit(1) }
            }
        }
    }

    var pluginDetail: String {
        switch store.plugin {
        case "running" where !store.pluginHere: return "Installed from another folder; this checkout's keeps it up to date with Bridge"
        case "disabled": return "Turned off in Paseo: turn it on in Paseo's Settings › Plugins"
        case "missing", "running", "": return "Shows each Bridge chat in Paseo and sends your replies back"
        default: return store.pluginError.isEmpty ? "Paseo couldn't start it" : store.pluginError
        }
    }

    @ViewBuilder var pluginStatus: some View {
        if !store.loaded {
            Chip(text: "Checking…")
        } else if store.installing {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Installing…").font(T.ui(12)).foregroundStyle(T.text2)
            }
        } else if store.plugin == "running" && store.pluginHere {
            Chip(text: "Running", dot: T.green)
        } else if store.plugin == "disabled" {
            Chip(text: "Off", dot: T.text3)
        } else {
            HStack(spacing: 8) {
                if store.plugin != "missing" { Chip(text: store.plugin == "running" ? "Elsewhere" : "Not running", dot: store.plugin == "running" ? T.orange : T.red) }
                Button(store.plugin == "missing" ? "Install" : store.plugin == "running" ? "Use this checkout" : "Reload") { Task { await store.install(model) } }
                    .buttonStyle(LButton(store.plugin == "missing" ? .primary : .secondary))
                    .disabled(!store.running)
                    .help(store.running ? "Runs paseo plugin install from \(model.bridgeRoot.isEmpty ? "Bridge's folder" : model.bridgeRoot)/paseo" : "Paseo isn't running")
            }
        }
    }

    @ViewBuilder var relayStatus: some View {
        if !store.loaded {
            Chip(text: "Checking…")
        } else if store.relay {
            Chip(text: "On", dot: T.green)
        } else {
            Button("Turn on") { model.openPairing(relay: true) }
                .buttonStyle(LButton())
                .disabled(!store.running)
        }
    }

    func openPaseo() {
        let url = URL(fileURLWithPath: PaseoLinks.app)
        NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                await ConnectStore.shared.load()
            }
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
            HStack(alignment: .top, spacing: 22) {
                code.frame(width: 208, height: 208)
                steps
            }
            .padding(20)
            Hairline()
            footer
        }
        .frame(width: 560)
        .floatingPanel()
        .onKeyPress(.escape) { model.pairAsk = nil; return .handled }
    }

    var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "iphone").font(.system(size: 13, weight: .medium)).foregroundStyle(T.accent)
                .frame(width: 28, height: 28).background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(T.accentSoft))
            VStack(alignment: .leading, spacing: 1) {
                Text("Connect your phone").font(T.ui(14, .semibold)).foregroundStyle(T.text)
                Text("Bridge's chats in the Paseo app, end-to-end encrypted").font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1)
            }
            Spacer()
            IconButton(icon: "xmark", help: "Close (Esc)") { model.pairAsk = nil }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    @ViewBuilder var code: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        if ask.loading {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity).background(T.panel, in: shape).overlay(shape.stroke(T.line, lineWidth: 1))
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
        VStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 18, weight: .medium)).foregroundStyle(T.text3)
            Text(text).font(T.ui(12)).foregroundStyle(T.text2).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            Button(action, action: run).buttonStyle(LButton(.primary, small: true))
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(T.panel, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(T.line, lineWidth: 1))
    }

    var steps: some View {
        VStack(alignment: .leading, spacing: 16) {
            PairStep(n: 1, title: "Get Paseo on your phone") {
                HStack(spacing: 12) {
                    LinkButton("App Store") { openURL(PaseoLinks.appStore) }
                    LinkButton("Google Play") { openURL(PaseoLinks.googlePlay) }
                }
            }
            PairStep(n: 2, title: "Open it, tap Add host, then Scan QR code") { EmptyView() }
            PairStep(n: 3, title: "Scan this code") {
                Text("Every orchestrator and worker shows up as a chat").font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Label("Each code pairs one phone, once. Anyone with it can reach this Mac's agents, so keep it to yourself.", systemImage: "lock")
                .font(T.ui(11.5)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: 208)
    }

    var footer: some View {
        HStack(spacing: 8) {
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
        .padding(.horizontal, 14).padding(.vertical, 12)
    }
}

struct PairStep<Extra: View>: View {
    let n: Int
    let title: String
    @ViewBuilder var extra: () -> Extra

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(verbatim: "\(n)").font(T.ui(11, .semibold)).foregroundStyle(T.accent)
                .frame(width: 20, height: 20).background(Circle().fill(T.accentSoft))
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 6 }
            VStack(alignment: .leading, spacing: 4) {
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
