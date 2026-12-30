import Foundation
import SwiftUI

// MARK: - JSON

/// The server's payloads are wide and loosely shaped (a run file carries steps,
/// asks, usage, phases...), so the client reads them through one dynamic type
/// and thin typed views on top, rather than a Codable mirror that breaks on
/// every new field.
enum JSON: Hashable {
    case null, bool(Bool), num(Double), str(String), arr([JSON]), obj([String: JSON])

    subscript(_ key: String) -> JSON {
        if case .obj(let o) = self { return o[key] ?? .null }
        return .null
    }

    var string: String {
        switch self {
        case .str(let s): return s
        case .num(let n): return n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        default: return ""
        }
    }
    var double: Double {
        switch self {
        case .num(let n): return n
        case .str(let s): return Double(s) ?? 0
        case .bool(let b): return b ? 1 : 0
        default: return 0
        }
    }
    var int: Int { Int(double) }
    var bool: Bool {
        switch self {
        case .bool(let b): return b
        case .num(let n): return n != 0
        case .str(let s): return !s.isEmpty
        default: return false
        }
    }
    var array: [JSON] { if case .arr(let a) = self { return a }; return [] }
    var object: [String: JSON] { if case .obj(let o) = self { return o }; return [:] }
    var isNull: Bool { if case .null = self { return true }; return false }
    var nonEmpty: String? { let s = string; return s.isEmpty ? nil : s }

    /// Decodes through JSONSerialization rather than Codable, which tries each
    /// case in turn and throws (and discards) an error on every miss: on a
    /// long transcript that was most of the time spent opening a chat.
    static func parse(_ data: Data) -> JSON? {
        guard !data.isEmpty, let o = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return nil }
        return JSON(any: o)
    }

    /// A JSON string held inside a payload (a tool call's `raw` input),
    /// parsed once: transcripts and the to-do pill read these on every render.
    /// `.null` when it isn't JSON (yet: arguments stream in as fragments).
    static func parse(text s: String) -> JSON {
        guard !s.isEmpty else { return .null }
        let key = s as NSString
        if let hit = parseMemo.object(forKey: key) { return hit.v }
        let v = parse(Data(s.utf8)) ?? .null
        parseMemo.setObject(JSONRef(v), forKey: key)
        return v
    }

    private static let parseMemo: NSCache<NSString, JSONRef> = {
        let c = NSCache<NSString, JSONRef>()
        c.countLimit = 4000
        return c
    }()

    init(any o: Any) {
        switch o {
        case let s as String: self = .str(JSON.native(s))
        case let n as NSNumber:
            self = CFGetTypeID(n) == CFBooleanGetTypeID() ? .bool(n.boolValue) : .num(n.doubleValue)
        case let a as [Any]: self = .arr(a.map(JSON.init(any:)))
        case let d as [String: Any]: self = .obj(d.mapValues(JSON.init(any:)))
        default: self = .null
        }
    }
}

extension JSON {
    /// A Swift-native copy of a string JSONSerialization returned. Left as the
    /// NSString underneath, every comparison walks it a character at a time
    /// through Foundation, and SwiftUI and the model compare transcripts on
    /// each update: 260 ms for an 8 MB chat, 3 ms once native. Copied as
    /// UTF-8 bytes, sized exactly; an unpaired surrogate takes Swift's
    /// repairing path.
    static func native(_ s: String) -> String {
        let ns = s as NSString
        let utf8 = String.Encoding.utf8.rawValue
        let size = ns.lengthOfBytes(using: utf8)
        if size > 0 {
            var rest = NSRange()
            let out = String(unsafeUninitializedCapacity: size) { buf in
                var used = 0
                ns.getBytes(buf.baseAddress, maxLength: buf.count, usedLength: &used, encoding: utf8, options: [], range: NSRange(location: 0, length: ns.length), remaining: &rest)
                return used
            }
            if rest.length == 0 { return out }
        } else if ns.length == 0 {
            return ""
        }
        var slow = s
        slow.makeContiguousUTF8()
        return slow
    }
}

final class JSONRef {
    let v: JSON
    init(_ v: JSON) { self.v = v }
}

// MARK: - API

struct APIError: LocalizedError {
    let message: String
    /// The answer it came with: a refusal's details (Share's `needsSso`), else null.
    var body: JSON = .null
    var errorDescription: String? { message }
}

enum API {
    static let port: String = {
        if let p = ProcessInfo.processInfo.environment["BRIDGE_PORT"], !p.isEmpty { return p }
        return Bundle.main.object(forInfoDictionaryKey: "BridgePort") as? String ?? "4319"
    }()
    static let base = URL(string: "http://127.0.0.1:\(port)")!
    /// The checkout the server runs from: BRIDGE_ROOT, the path a source
    /// build bakes in, else the folder a downloaded app was pointed at.
    static var root: String {
        if let r = ProcessInfo.processInfo.environment["BRIDGE_ROOT"], !r.isEmpty { return r }
        if let r = Bundle.main.object(forInfoDictionaryKey: "BridgeRoot") as? String, !r.isEmpty { return r }
        let saved = UserDefaults.standard.string(forKey: "bridge.root") ?? ""
        return FileManager.default.isExecutableFile(atPath: saved + "/scripts/install.sh") ? saved : ""
    }
    /// Where an update installs the new app: over the running one.
    static var appPath: String {
        let bundle = Bundle.main.bundlePath
        return bundle.hasSuffix(".app") ? bundle : NSHomeDirectory() + "/Applications/Bridge.app"
    }

    static func url(_ path: String) -> URL { URL(string: base.absoluteString + path)! }

    static func request(_ method: String, _ path: String, _ body: [String: Any]? = nil, timeout: TimeInterval = 30) async throws -> JSON {
        try await send(method, path, body, timeout: timeout).0
    }

    /// A GET's answer and how many bytes it came as (the run cache's budget).
    static func fetch(_ path: String) async throws -> (JSON, Int) { try await send("GET", path, nil, timeout: 30) }

    private static func send(_ method: String, _ path: String, _ body: [String: Any]?, timeout: TimeInterval) async throws -> (JSON, Int) {
        var req = URLRequest(url: url(path))
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, res) = try await URLSession.shared.data(for: req)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        guard let json = JSON.parse(data) else {
            throw APIError(message: status >= 400 ? "HTTP \(status)" : "The server sent something that isn't Bridge's API (is another app on port \(port)?)")
        }
        if status >= 400 || json["ok"] == .bool(false) {
            throw APIError(message: json["error"].nonEmpty ?? "HTTP \(status)", body: json)
        }
        return (json, data.count)
    }

    static func get(_ path: String) async throws -> JSON { try await request("GET", path) }
    @discardableResult
    static func post(_ path: String, _ body: [String: Any] = [:]) async throws -> JSON { try await request("POST", path, body) }
    @discardableResult
    static func delete(_ path: String) async throws -> JSON { try await request("DELETE", path) }

    static func q(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: unreserved) ?? s }
    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
}

// MARK: - Server-sent events

/// Reads /api/events for as long as the app runs, reconnecting after a drop.
/// Every frame the server writes is a single `event:` line then a single
/// `data:` line, so a data line completes a frame.
final class EventStream {
    func start(_ onEvent: @escaping @MainActor (String, JSON) -> Void, onConnect: @escaping @MainActor (Bool) -> Void) {
        Task.detached {
            while !Task.isCancelled {
                do {
                    var req = URLRequest(url: API.url("/api/events"))
                    req.timeoutInterval = .infinity
                    let (bytes, res) = try await URLSession.shared.bytes(for: req)
                    let http = res as? HTTPURLResponse
                    guard http?.statusCode == 200, (http?.value(forHTTPHeaderField: "Content-Type") ?? "").contains("event-stream") else {
                        throw APIError(message: "no event stream at /api/events")
                    }
                    await onConnect(true)
                    var event = "message"
                    for try await line in bytes.lines {
                        if line.hasPrefix("event:") {
                            event = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            let raw = Data(line.dropFirst(5).trimmingCharacters(in: .whitespaces).utf8)
                            if let json = JSON.parse(raw) {
                                let name = event
                                await onEvent(name, json)
                            }
                            event = "message"
                        }
                    }
                } catch {}
                await onConnect(false)
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
    }
}

// MARK: - Local view state

/// SwiftUI's `@State` is a compiler macro the Command Line Tools don't ship, so
/// views keep their local state in one of these instead.
final class Box<T>: ObservableObject {
    @Published var v: T
    init(_ v: T) { self.v = v }
}

// MARK: - Formatting

enum Fmt {
    /// "1 turn", "3 turns".
    static func plural(_ n: Int, _ word: String) -> String { "\(n) \(word)\(n == 1 ? "" : "s")" }

    /// "1 core", "6 cores", "2.5 cores" (the server rounds to halves).
    static func cores(_ n: Double) -> String {
        let s = n == n.rounded() ? "\(Int(n))" : String(format: "%.1f", n)
        return "\(s) core\(n == 1 ? "" : "s")"
    }

    /// "3.2 GB" (the server rounds to tenths).
    static func gb(_ n: Double) -> String { String(format: "%.1f GB", n) }

    /// "just now", "5m ago", or the date ("Nov 24") past a month.
    static func since(_ seconds: Double) -> String {
        let a = ago(seconds)
        return a.isEmpty ? "" : a == "now" ? "just now" : a.contains(" ") ? a : "\(a) ago"
    }

    // Formatters are costly to make (each loads locale data) and these run
    // per row and per message on every render: made once, reused. Rendering
    // happens on the main thread, so sharing them is safe.
    private static let monthDay: DateFormatter = { let f = DateFormatter(); f.dateFormat = "MMM d"; return f }()
    private static let hourMinute: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()
    private static let dayTime: DateFormatter = { let f = DateFormatter(); f.dateFormat = "MMM d, HH:mm"; return f }()
    private static let isoFrac: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
    private static let isoPlain: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f }()
    private static let isoLock = NSLock()
    private static var isoMemo: [String: Double] = [:]

    static func ago(_ seconds: Double) -> String {
        guard seconds > 0 else { return "" }
        let d = Date().timeIntervalSince1970 - seconds
        if d < 60 { return "now" }
        if d < 3600 { return "\(Int(d / 60))m" }
        if d < 86400 { return "\(Int(d / 3600))h" }
        if d < 86400 * 30 { return "\(Int(d / 86400))d" }
        return monthDay.string(from: Date(timeIntervalSince1970: seconds))
    }

    /// Memoised: PR and issue lists sort by these timestamps, which parsed
    /// every string O(n log n) times per render.
    static func iso(_ s: String) -> Double {
        guard !s.isEmpty else { return 0 }
        isoLock.lock()
        defer { isoLock.unlock() }
        if let v = isoMemo[s] { return v }
        let v = (isoFrac.date(from: s) ?? isoPlain.date(from: s))?.timeIntervalSince1970 ?? 0
        if isoMemo.count > 20_000 { isoMemo.removeAll(keepingCapacity: true) }
        isoMemo[s] = v
        return v
    }

    static func tokens(_ n: Int) -> String {
        let short = { (v: Double, u: String) in (v >= 100 || v.rounded() == v ? String(format: "%.0f", v) : String(format: "%.1f", v)) + u }
        return n >= 1_000_000_000 ? short(Double(n) / 1_000_000_000, "B") : n >= 1_000_000 ? short(Double(n) / 1_000_000, "M") : n >= 1000 ? short(Double(n) / 1000, "k") : "\(n)"
    }

    /// "Today", "Yesterday", else "Mon, Nov 24".
    static func day(_ seconds: Double) -> String {
        guard seconds > 0 else { return "" }
        let d = Date(timeIntervalSince1970: seconds)
        if Calendar.current.isDateInToday(d) { return "Today" }
        if Calendar.current.isDateInYesterday(d) { return "Yesterday" }
        return weekdayDay.string(from: d)
    }
    private static let weekdayDay: DateFormatter = { let f = DateFormatter(); f.setLocalizedDateFormatFromTemplate("EEE MMM d"); return f }()

    /// "14:05" in the user's clock style.
    static func time(_ seconds: Double) -> String {
        guard seconds > 0 else { return "" }
        return hourMinute.string(from: Date(timeIntervalSince1970: seconds))
    }

    static func clock(_ seconds: Double) -> String {
        let d = Date(timeIntervalSince1970: seconds)
        return (Calendar.current.isDateInToday(d) ? hourMinute : dayTime).string(from: d)
    }
}

func isWebLink(_ u: URL) -> Bool { ["http", "https", "mailto"].contains(u.scheme?.lowercased() ?? "") }

func openURL(_ s: String) {
    if let u = URL(string: s), isWebLink(u) { NSWorkspace.shared.open(u) }
}

/// Shows a folder in Finder (the file viewer, not whatever app opens folders).
/// A package (an .app: a repo can ship a skill folder named like one) is only
/// revealed, since opening it launches it.
func showFolder(_ path: String) {
    if NSWorkspace.shared.isFilePackage(atPath: path) { revealInFinder(path) } else { NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: path) }
}

/// Asks before unsaved edits to `name` are thrown away; true to discard them.
@MainActor func confirmDiscard(_ name: String) -> Bool {
    confirm("Discard your changes to \(name)?", button: "Discard", cancel: "Keep editing")
}

/// Selects a file or folder in its enclosing Finder window.
func revealInFinder(_ path: String) {
    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
}

func copyToPasteboard(_ s: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(s, forType: .string)
}

// MARK: - Streamed deltas

/// Applies one `delta` event (server/stream.js `push`) to a run held in memory:
/// the same patch vocabulary the stream writes to disk, so a streaming chat
/// updates per token without re-fetching its transcript. nil means "can't
/// apply here" (an ask, the turn's end, a step not seen yet): the caller
/// re-fetches.
enum Delta {
    static func apply(_ d: JSON, to run: JSON) -> JSON? {
        guard case .obj(var r) = run, case .arr(var msgs)? = r["messages"] else { return nil }
        let msgId = d["msgId"].string
        guard !msgId.isEmpty, let k = msgs.lastIndex(where: { $0["id"].string == msgId }), case .obj(var m) = msgs[k] else { return nil }
        var steps = (m["steps"] ?? .null).array

        func edit(_ i: Int, _ f: (inout [String: JSON]) -> Void) -> Bool {
            guard steps.indices.contains(i), case .obj(var st) = steps[i] else { return false }
            f(&st)
            steps[i] = .obj(st)
            return true
        }

        if case .obj(let b) = d["blockStart"] {
            let i = (b["i"] ?? .null).int, step = b["step"] ?? .null
            if i == steps.count { steps.append(step) } else if steps.indices.contains(i) { steps[i] = step } else { return nil }
        } else if case .obj(let b) = d["blockDelta"] {
            let text = (b["text"] ?? .null).string
            let ok = edit((b["i"] ?? .null).int) { st in
                let cur = (st["text"] ?? .null).string
                // The server's caps (stream.js CAP): past them it stops appending.
                if cur.utf16.count < ((st["kind"] ?? .null).string == "thinking" ? 40000 : 80000) { st["text"] = .str(cur + text) }
            }
            if !ok { return nil }
        } else if case .obj(let b) = d["blockEnd"] {
            if !edit((b["i"] ?? .null).int, { $0["streaming"] = .bool(false) }) { return nil }
        } else if case .obj(let b) = d["blockTokens"] {
            if !edit((b["i"] ?? .null).int, { $0["tokens"] = b["tokens"] ?? .null; $0["approx"] = b["approx"] ?? .null }) { return nil }
        } else if case .obj(let b) = d["blockDetail"] {
            let ok = edit((b["i"] ?? .null).int) { st in
                st["detail"] = b["detail"] ?? .null
                if let raw = b["raw"] { st["raw"] = raw }
                if let ask = b["ask"] { st["ask"] = ask }
            }
            if !ok { return nil }
        } else if case .obj(let b) = d["blockResult"] {
            let ok = edit((b["i"] ?? .null).int) { st in
                st["result"] = b["result"] ?? .null
                st["ok"] = b["ok"] ?? .null
                st["resultLines"] = b["resultLines"] ?? .null
            }
            if !ok { return nil }
        } else if !d["usage"].isNull, d["done"].isNull {
            m["usage"] = d["usage"]
            if d["contextWindow"].double > 0 { m["contextWindow"] = d["contextWindow"] }
            msgs[k] = .obj(m)
            r["messages"] = .arr(msgs)
            return .obj(r)
        } else if case .obj(let t) = d["record"] {
            // A subagent or background task, whole: matched like the server's taskFor.
            var tasks = (m["tasks"] ?? .null).array
            let id = (t["id"] ?? .null).string, use = (t["toolUseId"] ?? .null).string
            if let i = tasks.firstIndex(where: { $0["id"].string == id || (!use.isEmpty && $0["toolUseId"].string == use) }) { tasks[i] = .obj(t) } else { tasks.append(.obj(t)) }
            m["tasks"] = .arr(tasks)
            msgs[k] = .obj(m)
            r["messages"] = .arr(msgs)
            return .obj(r)
        } else {
            return nil
        }
        m["steps"] = .arr(steps)
        msgs[k] = .obj(m)
        r["messages"] = .arr(msgs)
        return .obj(r)
    }
}
