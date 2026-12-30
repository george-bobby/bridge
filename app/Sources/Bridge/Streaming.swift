import Foundation
import Observation
import SwiftUI

// AppModel's chats as they stream: deltas applied to the loaded run, runs
// fetched and merged off the main thread, older pages loaded and dropped, and
// the run cache trimmed.

extension AppModel {
    // MARK: streaming

    func onDelta(_ d: JSON) {
        let id = d["runId"].string
        if d["done"].bool, turns[id]?["id"].string == d["msgId"].string { turns[id] = nil }
        guard id == openId || paneRuns.contains(id) else { return }
        var log = deltaLog[id] ?? []
        log.append(d)
        if log.count > 6000 { log.removeFirst(log.count - 6000) }
        deltaLog[id] = log
        let cur = runData(id)
        // Not loaded yet: the fetch in flight answers with it, replayed.
        guard !cur.isNull else { return }
        // One the turn left in its folder without showing it (`found`) gets a card, but never a pane of its own.
        let shown = d["blockStart"]["step"], new = shown["kind"].string == "artifact" && !shown["found"].bool && artifact(id, shown["id"].string) == nil
        if let next = Delta.apply(d, to: cur) { setRun(id, next) } else { scheduleRefresh(id, task: false) }
        if new { artifactArrived(id, shown["id"].string) }
    }

    /// A message the server just added (yours, or the reply starting): shown
    /// now rather than after the re-fetch it also triggers.
    func appendLocally(_ id: String, _ msg: JSON) {
        let cur = runData(id)
        guard case .obj(var r) = cur, !msg["id"].string.isEmpty else { return }
        var msgs = r["messages"]?.array ?? []
        guard !msgs.contains(where: { $0["id"].string == msg["id"].string }) else { return }
        msgs.append(msg)
        r["messages"] = .arr(msgs)
        setRun(id, .obj(r))
    }

    private func setRun(_ id: String, _ run: JSON) { box(id).set(run) }

    /// A fetched run (`{run, stamp, seq}`, merged off the main thread), with
    /// the deltas that came after it replayed; `same` keeps the one held.
    func adopt(_ id: String, _ r: JSON) {
        let b = box(id)
        let seq = r["seq"].int
        if r["same"].bool {
            // Dropped from the cache while the answer was on its way: read it whole.
            guard !b.run.isNull else {
                Task { await fetchRun(id) }
                return
            }
            // Every delta up to `seq` is in the run held (it was on screen
            // for them, or the file would have changed).
            deltaLog[id]?.removeAll { $0["seq"].int <= seq }
        } else {
            var run = r["run"]
            if var log = deltaLog[id] {
                log.removeAll { $0["seq"].int <= seq }
                for d in log { if let next = Delta.apply(d, to: run) { run = next } }
                deltaLog[id] = log.isEmpty ? nil : log
            }
            b.stamp = r["stamp"].string
            b.bytes = r["bytes"].int
            b.set(run, from: r["from"].int, index: RunIndex(r))
        }
        queues[id] = r["queue"].array
        runOrder.removeAll { $0 == id }
        runOrder.append(id)
        trimRunCache()
    }

    /// Chats opened earlier stay loaded so switching back is instant, up to
    /// a budget of the bytes they came as (a decoded transcript is several
    /// times that); the least recently opened go first, never one on screen.
    /// A Mac on battery or in Low Power Mode keeps a quarter as much
    /// (`Power.cacheBytes`), and `all` keeps none.
    private func trimRunCache(all: Bool = false) {
        let keep = paneRuns.union([openId])
        var total = runOrder.reduce(0) { $0 + (boxes[$1]?.bytes ?? 0) }
        for k in runOrder where !keep.contains(k) && (all || total > Power.cacheBytes || runOrder.count > Power.cacheChats) {
            guard let b = boxes[k] else { continue }
            total -= b.bytes
            // Freed off the main thread: a big transcript is a lot of nodes.
            let old = b.run
            DispatchQueue.global(qos: .utility).async { withExtendedLifetime(old) {} }
            b.set(.null, from: 0, index: RunIndex())
            b.stamp = ""
            b.bytes = 0
            deltaLog[k] = nil
            taskCache[k] = nil
            runOrder.removeAll { $0 == k }
        }
    }

    /// Everything held for a chat that isn't on screen, let go: the Mac is
    /// short of memory, or no window has been on screen for a while.
    func dropCachedRuns() {
        guard runOrder.contains(where: { $0 != openId && !paneRuns.contains($0) }) else { return }
        trimRunCache(all: true)
    }

    /// macOS says memory is tight: give back the chats nobody is reading.
    func watchMemory() {
        let source = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        source.setEventHandler { MainActor.assumeIsolated { self.dropCachedRuns() } }
        source.activate()
        memoryPressure = source
    }

    func scheduleRefresh(_ id: String, task: Bool) {
        staleRuns[id] = (staleRuns[id] ?? false) || task
        guard !refreshPending else { return }
        refreshPending = true
        Task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            refreshPending = false
            let ids = staleRuns
            staleRuns = [:]
            if let task = ids[openId] { await refreshOpen(task: task) }
            for id in ids.keys where id != openId && paneRuns.contains(id) { await fetchRun(id) }
        }
    }

    func fetchRun(_ id: String) async {
        if let r = await read(id) { adopt(id, r) }
    }

    /// `load`, keeping why it failed on the box (cleared by the next read that works).
    func read(_ id: String) async -> JSON? {
        let b = box(id)
        do {
            let r = try await Self.load(id, b)
            if !b.failed.isEmpty { b.failed = "" }
            return r
        } catch {
            let why = error.localizedDescription
            if b.failed != why { b.failed = why }
            return nil
        }
    }

    /// Read a chat's run again (⌘R, ⇧⌘R). `hard` first drops what's held
    /// (its messages, the pages loaded above them, its index and stamp) and
    /// fetches the end fresh, without `have`; otherwise only a run whose file
    /// changed comes back.
    func reloadRun(_ id: String, hard: Bool) async {
        if hard, let b = boxes[id] {
            let old = b.run
            DispatchQueue.global(qos: .utility).async { withExtendedLifetime(old) {} }
            b.set(.null, from: 0, index: RunIndex())
            b.stamp = ""
            b.bytes = 0
        }
        if id == openId { await refreshOpen() } else { await fetchRun(id) }
    }

    /// The end of the chat (`GET /api/runs/:id?rows=`), fetched and merged off
    /// the main thread with what the box holds: `have` its stamp, which comes
    /// back `same` when the file hasn't changed. A changed one keeps the
    /// older messages loaded when the chat only grew, and the held copy of
    /// every message that didn't change, so the views comparing them stop at
    /// the first pointer and the duplicates are freed here.
    static func load(_ id: String, _ b: RunBox) async throws -> JSON {
        let held = b.run, heldFrom = b.from, heldBytes = b.bytes
        let have = held.isNull ? "" : "&have=\(API.q(b.stamp))"
        let answer = try await API.fetch("/api/runs/\(API.q(id))?rows=\(TranscriptWindow.budget)\(have)")
        return await merged(answer, held: held, heldFrom: heldFrom, heldBytes: heldBytes)
    }

    nonisolated private static func merged(_ answer: (JSON, Int), held: JSON, heldFrom: Int, heldBytes: Int) async -> JSON {
        let (r, bytes) = answer
        guard case .obj(var out) = r, !r["same"].bool, case .obj(var run) = r["run"], case .arr(var msgs)? = run["messages"] else { return r }
        var from = r["from"].int, size = bytes
        let old = held["messages"].array
        if heldFrom < from, let first = msgs.first, let p = old.firstIndex(where: { $0["id"].string == first["id"].string }), heldFrom + p == from {
            msgs = Array(old[..<p]) + msgs
            from = heldFrom
            size += heldBytes
        }
        for k in msgs.indices {
            let j = from + k - heldFrom
            if j >= 0, j < old.count, msgs[k] == old[j] { msgs[k] = old[j] }
        }
        run["messages"] = .arr(msgs)
        out["run"] = .obj(run)
        out["from"] = .num(Double(from))
        out["bytes"] = .num(Double(size))
        return .obj(out)
    }

    /// Older messages, off the main thread: up to message `target` (a jump),
    /// else about a window's worth before the first one loaded. A chat that
    /// lost that message (a rewind, a clear) is read again from its end.
    func loadOlder(_ id: String, to target: Int? = nil) async {
        let b = box(id)
        guard b.from > 0, let first = b.messages.first?["id"].nonEmpty, !loadingOlder.contains(id) else { return }
        loadingOlder.insert(id)
        defer { loadingOlder.remove(id) }
        let page = target.map { "count=\(max(1, b.from - $0))" } ?? "rows=\(TranscriptWindow.budget)"
        guard let answer = try? await API.fetch("/api/runs/\(API.q(id))?before=\(API.q(first))&\(page)") else { return }
        let (r, bytes) = answer
        if r["gone"].bool { return await fetchRun(id) }
        guard b.messages.first?["id"].string == first, case .obj(var run) = b.run else { return }
        run["messages"] = .arr(r["messages"].array + b.messages)
        b.bytes += bytes
        b.set(.obj(run), from: r["from"].int)
    }

    /// Back to the end of the chat alone, once the transcript no longer shows
    /// what's above it (it left, or jumped to the end): what was loaded for
    /// reading up is freed, off the main thread.
    func dropOlder(_ id: String) {
        guard let b = boxes[id], case .obj(var run) = b.run else { return }
        let msgs = b.messages
        let k = TranscriptWindow.start(msgs, before: msgs.count, full: toolsInFull)
        guard k > 0 else { return }
        let old = Array(msgs[..<k])
        DispatchQueue.global(qos: .utility).async { withExtendedLifetime(old) {} }
        run["messages"] = .arr(Array(msgs[k...]))
        b.bytes = b.bytes * (msgs.count - k) / max(1, msgs.count)
        b.set(.obj(run), from: b.from + k)
    }

    /// Hovering a chat in the sidebar loads it, so the click opens it already
    /// drawn (the cache is refreshed again on open).
    func prefetch(_ id: String) {
        guard !id.isEmpty, id != openId, !isLoaded(id), !prefetching.contains(id) else { return }
        prefetching.insert(id)
        Task {
            await fetchRun(id)
            prefetching.remove(id)
        }
    }
}
