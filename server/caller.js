/**
 * Which running session sent a request, if any. Sessions run as you, so
 * nothing they send or can read proves who they are: a session leaves out
 * `by`, or forges the app's, as easily as the app sends it. What they can't
 * change is where they run. The request's TCP peer is a process (lsof); its
 * parents (ps) lead up to the agent process a job started, or never do.
 *
 * Every process inside a session's tree counts as that session: its shell
 * commands, scripts, MCP servers and subagents. Anything else is the app's:
 * the app, the Paseo plugin's daemon, a terminal, a test. So is a process a
 * session detached from its tree on purpose (re-parented to launchd once its
 * parent exits), which this can't see. Answers "" (the app) when no session
 * is running, which costs nothing, and when ps or lsof fail (then it asks
 * again next time). One lookup per connection: a keep-alive socket keeps its
 * answer, which can't go stale, as a process never joins a tree it wasn't
 * born in.
 */

const { execFile } = require("child_process");

/** A command's output, or null when it didn't run to its end (lsof's exit 1 is "nothing matched"). */
const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 3000, maxBuffer: 8e6 }, (e, out) => resolve(e && !(e.code === 1 && !e.killed) ? null : String(out || ""))));

const known = new WeakMap(); // socket -> run id, or "" for the app

/** The run id of the session `req` came from, or "": `roots` maps each running job's agent pid to its run id. */
async function of(req, roots) {
  const sock = req.socket;
  if (!roots.size) return "";
  if (known.has(sock)) return known.get(sock);
  const ps = await run("ps", ["-A", "-o", "pid=,ppid="]);
  if (!ps) return "";
  const parent = new Map();
  for (const line of ps.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid) parent.set(pid, ppid);
  }
  const owner = new Map(); // pid -> the session whose tree it's in
  for (const pid of parent.keys()) {
    for (let p = pid, hops = 0; p > 1 && hops < 200; p = parent.get(p), hops++) {
      if (roots.has(p)) {
        owner.set(pid, roots.get(p));
        break;
      }
    }
  }
  let id = "";
  if (owner.size) {
    const out = await run("lsof", ["-nP", "-a", "-p", [...owner.keys()].join(","), `-iTCP@${sock.remoteAddress}:${sock.remotePort}`, "-Fp"]);
    if (out == null) return "";
    const pid = out.split("\n").map((l) => (l[0] === "p" ? Number(l.slice(1)) : 0)).find((p) => owner.has(p));
    id = pid ? owner.get(pid) : "";
  }
  if (!sock.destroyed) known.set(sock, id);
  return id;
}

module.exports = { of };
