/**
 * Bridge's own failures, kept on this Mac and nowhere else (Settings ›
 * Health): a route that throws into handle()'s 500, an uncaught exception or
 * unhandled rejection (recorded, then the process dies as it always has), an
 * agent CLI that fails to start, and a harness job that throws.
 *
 * data/errors.json holds one entry per kind, source and message (numbers in
 * the message don't tell two apart), with a count and when it was first and
 * last seen, so a loop adds to a count instead of flooding the file; the 200
 * seen last are kept. A new entry is announced once (`onNew`: an Inbox item).
 * Nothing from a request but its method and path is kept, and every message
 * and stack loses secrets first (`redact`).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createHash } = require("crypto");
const env = require("./env");
const { readJson, writeJson, clip } = require("./text");

const FILE = path.join(env.dataDir, "errors.json");
const ROOT = path.join(__dirname, "..");
const MAX = 200;
const FRAMES = 8;

const now = () => Math.floor(Date.now() / 1000);

let state = null; // { errors: [...], crashes: [file names seen] | undefined }
const load = () => (state ||= { errors: [], ...readJson(FILE, {}) });

let timer = null;
/** Written a second after the last change (a loop rewrites it once); `flush` at once. */
function save() {
  if (timer) return;
  timer = setTimeout(flush, 1000);
  timer.unref();
}
function flush() {
  clearTimeout(timer);
  timer = null;
  if (!state) return;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    writeJson(FILE, state);
  } catch {}
}

/* ----------------------------------------------------------- redaction */

// Shapes a credential has wherever it turns up: GitHub, Slack, OpenAI/Anthropic,
// Linear and AWS keys, JWTs, and a long run mixing cases and digits.
const SHAPES = [
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[\w-]{16,}/g,
  /\blin_(api|oauth)_\w{16,}/g,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /\b(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}/g,
];
const HEADER = /\b((?:proxy-)?authorization|cookie|set-cookie|x-api-key)(["']?\s*[:=]\s*)[^\n]*/gi;
const SCHEME = /\b(bearer|basic)\s+[\w.~+/=-]{6,}/gi;
const PAIR = /\b([\w-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)[\w-]*)(["']?\s*[:=]\s*["']?)([^\s"'&,;)}\]]+)/gi;
const USERINFO = /(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g;
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|API_KEY|_KEY)$/i;

/** `text` with every secret Bridge knows of, and anything shaped like one, replaced; your home as `~`, Bridge's checkout as its relative paths. */
function redact(text) {
  let s = String(text == null ? "" : text);
  const known = [...env.secrets(), ...Object.entries(process.env).filter(([k, v]) => SECRET_NAME.test(k) && v).map(([, v]) => v)];
  for (const v of known) if (String(v).length >= 6) s = s.split(String(v)).join("[redacted]");
  s = s.replace(HEADER, "$1$2[redacted]").replace(SCHEME, "$1 [redacted]").replace(USERINFO, "$1[redacted]@").replace(PAIR, "$1$2[redacted]");
  for (const shape of SHAPES) s = s.replace(shape, "[redacted]");
  s = s.split(`${ROOT}/`).join("");
  const home = os.homedir();
  return home && home !== "/" ? s.split(home).join("~") : s;
}

/* ------------------------------------------------------------- entries */

/** A request's route as one source: its method and path, a segment holding a digit (an id) as `:id`; never its query or body. */
function routeOf(method, pathname) {
  const parts = String(pathname || "").split("/").map((p) => (/\d|%/.test(p) || p.length > 40 ? ":id" : p));
  return `${method} ${parts.join("/")}`;
}

/** The chat a route names (`/api/runs/<id>…`, `/api/tasks/<id>…`), else "". */
function taskOf(pathname) {
  const m = /^\/api\/(?:runs|tasks)\/([^/]+)/.exec(String(pathname || ""));
  if (!m) return "";
  try {
    return require("./store").safeId(decodeURIComponent(m[1])) || "";
  } catch {
    return "";
  }
}

/** A request that threw into handle()'s 500: its route and the chat it named. */
function route(req, e) {
  let p = "";
  try {
    p = new URL(req.url, "http://localhost").pathname;
  } catch {}
  return record({ kind: "route", source: routeOf(req.method, p), error: e, taskId: taskOf(p) });
}

/** A thrown value's message, kept to one paragraph; a JSON.parse error loses the text it quotes (a request's body). */
function messageOf(e) {
  let m = e && typeof e === "object" && "message" in e ? String(e.message) : String(e);
  if (e instanceof SyntaxError) m = m.replace(/"[^]*"/, '"…"');
  return clip(redact(m).trim(), 500, "…");
}

/** Its stack's first frames, redacted. */
function stackOf(e) {
  const lines = String((e && e.stack) || "").split("\n").filter((l) => /^\s+at /.test(l));
  return lines.slice(0, FRAMES).map((l) => clip(redact(l.trim()), 300, "…"));
}

const listeners = new Set();
/** `fn(entry)` once for each entry new to the log. */
function onNew(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * One failure: `kind` (route, exception, rejection, spawn, harness), where
 * (`source`), the thrown value (`error`) or its words (`message`), and the
 * chat it was about when known. Never throws. The entry it counted in.
 */
function record({ kind, source = "", error = null, message = "", taskId = "" }) {
  try {
    const s = load();
    const text = message ? clip(redact(message).trim(), 500, "…") : messageOf(error);
    const where = clip(redact(source), 200, "…");
    const id = createHash("sha1").update(`${kind}\n${where}\n${text.replace(/\d+/g, "N")}`).digest("hex").slice(0, 12);
    const at = now();
    let entry = s.errors.find((x) => x.id === id);
    const fresh = !entry;
    if (entry) {
      entry.count++;
      entry.last = at;
      entry.message = text;
      if (error) entry.stack = stackOf(error);
      if (taskId) entry.taskId = taskId;
    } else {
      entry = { id, kind, source: where, message: text, stack: error ? stackOf(error) : [], ...(taskId ? { taskId } : {}), count: 1, first: at, last: at };
      s.errors.push(entry);
      // Over the cap, the one seen longest ago goes (in the order they came, on a tie).
      while (s.errors.length > MAX) s.errors.splice(s.errors.reduce((old, x, i) => (x.last < s.errors[old].last ? i : old), 0), 1);
    }
    save();
    if (fresh)
      for (const fn of listeners) {
        try {
          fn(entry);
        } catch {}
      }
    return entry;
  } catch {
    return null;
  }
}

/** Every entry, seen last first. */
const list = () => [...load().errors].sort((a, b) => b.last - a.last || b.first - a.first);

/**
 * The crash reports in `names` not seen before (and remembers them all). The
 * first look ever only remembers: reports from before the log started
 * aren't news.
 */
function newCrashes(names) {
  const s = load();
  const first = !Array.isArray(s.crashes);
  const seen = new Set(s.crashes || []);
  const fresh = first ? [] : names.filter((n) => !seen.has(n));
  if (first || fresh.length) {
    s.crashes = [...new Set([...names, ...(s.crashes || [])])].slice(0, 500);
    save();
  }
  return fresh;
}

/**
 * The server's own crash, recorded before it dies as before: the monitor
 * doesn't handle the error, so Node still prints it and exits (launchd starts
 * the next server).
 */
function watchProcess() {
  process.on("uncaughtExceptionMonitor", (e, origin) => {
    record({ kind: origin === "unhandledRejection" ? "rejection" : "exception", source: "server", error: e });
    flush();
  });
  process.on("exit", flush);
}

/** `fn()`'s failure, sync or async, recorded as a harness job's rather than taking the server down. */
function guard(source, fn) {
  try {
    const out = fn();
    if (out && typeof out.catch === "function") out.catch((e) => record({ kind: "harness", source, error: e }));
  } catch (e) {
    record({ kind: "harness", source, error: e });
  }
}

module.exports = { FILE, MAX, record, route, list, onNew, newCrashes, watchProcess, guard, redact, routeOf, taskOf, flush };
