import Darwin

// BridgeServer <program> [args…]: launchd's job (scripts/install.sh) runs the
// server through this, as its child, and exits with its status. macOS charges
// privacy access (Screen Recording, Accessibility, Files and Folders) to the app
// bundle of the process responsible for the request, and children inherit that,
// so the server and every session it starts ask as Bridge instead of node.
// That holds only while this binary's bundle is on disk: when an update replaces
// Bridge.app, it re-execs into the new copy, keeping its pid and its child.

var child: pid_t = 0

func cStrings(_ args: [String]) -> [UnsafeMutablePointer<CChar>?] { args.map { strdup($0) } + [nil] }

func spawn(_ args: [String]) -> pid_t? {
    var pid: pid_t = 0
    var argv = cStrings(args)
    defer { argv.forEach { free($0) } }
    return posix_spawnp(&pid, args[0], nil, nil, &argv, environ) == 0 ? pid : nil
}

/// What tells two copies of a file apart, or nil while there's none.
func stamp(_ path: String) -> [Int]? {
    var s = stat()
    guard stat(path, &s) == 0 else { return nil }
    return [Int(s.st_dev), Int(s.st_ino), Int(s.st_size), s.st_mtimespec.tv_sec, s.st_mtimespec.tv_nsec]
}

/// A new copy runs only once it has sat unchanged for a check and starts cleanly.
func runs(_ path: String) -> Bool {
    guard let pid = spawn([path, "--check"]) else { return false }
    var status: Int32 = 0
    return waitpid(pid, &status, 0) == pid && status == 0
}

var args = Array(CommandLine.arguments.dropFirst())
if args.first == "--check" { exit(0) }
let me: String = {
    guard let p = realpath(CommandLine.arguments[0], nil) else { return CommandLine.arguments[0] }
    defer { free(p) }
    return String(cString: p)
}()

for sig in [SIGTERM, SIGINT, SIGHUP] { signal(sig) { if child > 0 { kill(child, $0) } } }

if args.count > 2, args[0] == "--adopt", let pid = pid_t(args[1]) {
    child = pid
    args.removeFirst(2)
} else if !args.isEmpty, let pid = spawn(args) {
    child = pid
} else {
    fputs("BridgeServer: can't run \(args.first ?? "nothing")\n", stderr)
    exit(127)
}

let mine = stamp(me)
var seen: [Int]?
var tick = 0
while true {
    var status: Int32 = 0
    let done = waitpid(child, &status, WNOHANG)
    if done == child { exit(status & 0x7f == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)) }
    if done < 0 && errno == ECHILD { exit(1) }
    sleep(1)
    tick += 1
    guard tick % 5 == 0 else { continue }
    let now = stamp(me)
    if now != nil, now != mine, now == seen, runs(me) {
        var argv = cStrings([me, "--adopt", String(child)] + args)
        execv(me, &argv)
        argv.forEach { free($0) }
    }
    seen = now == mine ? nil : now
}
