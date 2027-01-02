/**
 * Settings › Health (`GET /api/health`), all from what's on this Mac:
 *
 *   errors    the server's own log (server/errors.js)
 *   crashes   the app's crash reports macOS wrote (Bridge-*.ips, and
 *             BridgeServer's, the launcher node runs under): each one's
 *             time, exception, the reason it gives and its crashed
 *             thread's top frames; its file name, never a path
 *   agents    per agent, the last 7 days of Activity (tasks/events.log):
 *             failed turns, stuck turns, usage-limit stops, Bridge's own
 *             retries and failovers away from it
 *
 *   mac       This Mac (server/load.js `health`, the harness's `mac`): its
 *             load, Bridge's share and each chat's
 *
 * A new kind of error, or a new crash report, is one Inbox to-do (`watch`);
 * so is a strain that lasts STRAIN_TODO_MS, once each (`noteStrain`).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const env = require("./env");
const errors = require("./errors");
const tasks = require("./tasks");
const bus = require("./bus");
const { oneLine } = require("./text");

const AGENTS = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["cursor", "Cursor"],
  ["devin", "Devin"],
];
const WEEK = 7 * 86400;
const CRASH = /^Bridge(Server)?-.+\.(ips|crash)$/;
const SHOWN = 20;
const FRAMES = 8;

/** Where macOS writes crash reports (the demo's: its own scratch home). */
const crashDir = () => path.join(env.demo ? require("./customize").home() : os.homedir(), "Library", "Logs", "DiagnosticReports");

/* ------------------------------------------------------------- crashes */

const parsed = new Map(); // `${file} ${mtime}` -> its summary

/** An .ips report (a JSON header line, then the report as JSON), or a .crash (text), as { app, at, type, reason, frames }. */
function parse(file, text) {
  if (file.endsWith(".ips")) {
    const nl = text.indexOf("\n");
    const head = JSON.parse(text.slice(0, nl));
    const body = JSON.parse(text.slice(nl + 1));
    const ex = body.exception || {};
    const images = body.usedImages || [];
    const thread = (body.threads || [])[body.faultingThread] || {};
    // An uncaught Objective-C or Swift exception aborts from its own thread: the backtrace it was raised with says where.
    const frames = (body.lastExceptionBacktrace && body.lastExceptionBacktrace.length ? body.lastExceptionBacktrace : thread.frames || []).slice(0, FRAMES).map((f) => {
      const image = (images[f.imageIndex] || {}).name || "???";
      return f.symbol ? `${image}  ${f.symbol}` : `${image}  +${f.imageOffset || 0}`;
    });
    const asi = Object.values(body.asi || {}).flat().map(String);
    const reason = asi[0] || (body.termination && body.termination.indicator) || "";
    return { app: head.app_name || head.name || "", version: head.app_version || "", at: Date.parse(String(head.timestamp || body.captureTime || "").replace(/^(\S+) (\S+) ([+-]\d{4})$/, "$1T$2$3")) / 1000 || 0, type: [ex.type, ex.signal].filter(Boolean).join(" · "), reason: oneLine(reason, 300), frames };
  }
  // The older text format: its header's fields, then the crashed thread's lines.
  const field = (k) => (new RegExp(`^${k}:\\s*(.+)$`, "m").exec(text) || [])[1] || "";
  const crashed = /^Thread \d+ Crashed:.*\n((?:\d+\s+.+\n?)+)/m.exec(text);
  const frames = crashed ? crashed[1].trim().split("\n").slice(0, FRAMES).map((l) => l.replace(/^\d+\s+/, "").replace(/\s+0x[0-9a-f]+\s+/, "  ").replace(/\s+\+\s+\d+$/, "").trim()) : [];
  return { app: field("Process").replace(/\s*\[\d+\]$/, ""), version: field("Version"), at: Date.parse(field("Date/Time")) / 1000 || 0, type: field("Exception Type"), reason: oneLine(field("Application Specific Information") || field("Termination Reason"), 300), frames };
}

/** The Bridge crash report files there, newest first: [{ file, mtime }]. */
function crashFiles() {
  let names = [];
  try {
    names = fs.readdirSync(crashDir()).filter((f) => CRASH.test(f));
  } catch {
    return [];
  }
  return names
    .map((file) => {
      try {
        return { file, mtime: fs.statSync(path.join(crashDir(), file)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
}

/** One report, read once per change. One that won't parse still lists, with what it is. */
function summary({ file, mtime }) {
  const key = `${file} ${mtime}`;
  if (!parsed.has(key)) {
    let s;
    try {
      s = parse(file, fs.readFileSync(path.join(crashDir(), file), "utf8"));
    } catch {
      s = { app: file.split("-")[0], version: "", at: 0, type: "", reason: "couldn't read this report", frames: [] };
    }
    parsed.set(key, { file, ...s, at: s.at || Math.floor(mtime / 1000) });
  }
  return parsed.get(key);
}

/** The newest reports for the page. */
function crashes() {
  const files = crashFiles();
  const out = files.slice(0, SHOWN).map(summary);
  if (parsed.size > 4 * SHOWN) for (const k of [...parsed.keys()].slice(0, parsed.size - 2 * SHOWN)) parsed.delete(k);
  return { list: out.sort((a, b) => b.at - a.at), total: files.length };
}

/* -------------------------------------------------------------- agents */

/** What one event counts as, if anything: errors, stuck, limits, retries or failovers. */
function counts(e) {
  if (e.name === "agent-error") return e.turn === false ? "" : "errors";
  if (e.name === "stuck") return "stuck";
  if (e.name === "usage-limit") return "limits";
  if (e.name === "failover") return "failovers";
  if ((e.name === "retried" || e.name === "relaunched") && e.auto) return "retries";
  return "";
}

/** Each agent's counts over the 7 days to `now` (seconds), from the events tagged with their `agent`. */
function agents(now = Math.floor(Date.now() / 1000)) {
  const rows = new Map(AGENTS.map(([id, label]) => [id, { agent: id, label, errors: 0, stuck: 0, limits: 0, retries: 0, failovers: 0 }]));
  for (const e of tasks.readEvents({ since: now - WEEK, limit: Infinity })) {
    const what = counts(e);
    const row = what && rows.get(e.agent);
    if (row) row[what]++;
  }
  return [...rows.values()];
}

/* --------------------------------------------------------------- view */

function view() {
  const c = crashes();
  return { errors: errors.list(), crashes: c.list, crashTotal: c.total, crashDir: crashDir().replace(os.homedir(), "~"), agents: agents(), days: 7 };
}

/* -------------------------------------------------------------- inbox */

/** One Inbox to-do, once per key: the app hears of it with the Inbox. */
function file(key, text) {
  const added = tasks.addTodo({ key, text, kind: "todo" });
  if (added.duplicate) return;
  try {
    bus.broadcast("inbox", require("./harness").inbox());
  } catch {}
}

const when = (s) => new Date(s * 1000).toTimeString().slice(0, 5);

/** Each crash report new since the last look: one to-do each, oldest first, and seen once it's filed (a failed write tries again next look). */
function scanCrashes() {
  const files = crashFiles();
  const fresh = new Set(errors.newCrashes(files.map((f) => f.file)));
  for (const c of files.filter((f) => fresh.has(f.file)).map(summary).sort((a, b) => a.at - b.at)) {
    file(`health:crash:${c.file}`, `${c.app || "Bridge"} crashed at ${when(c.at)}${c.type ? ` (${c.type})` : ""}. Settings › Health has its report.`);
    errors.seenCrashes([c.file]);
  }
}

const STRAIN_TODO_MS = 10 * 60_000;

/**
 * The to-do for a strain that has lasted STRAIN_TODO_MS (`mac`: load.health();
 * `title`: a chat's name), or "": the chat using the most, else what outside
 * Bridge does.
 */
function strainText(mac, title, now = Date.now()) {
  if (!mac || mac.status !== "strained" || now - mac.since * 1000 < STRAIN_TODO_MS) return "";
  const mins = Math.round((now - mac.since * 1000) / 60_000);
  const head = `The Mac has been strained for ${mins} min (load ${Math.round(mac.load[0])} on ${mac.cores} cores${mac.pressure !== "normal" ? `, memory pressure ${mac.pressure}` : ""}).`;
  const top = mac.chats.find((c) => c.share >= 5 && c.state !== "idle");
  const out = mac.other[0];
  const who = top
    ? `${title(top.runId)} uses the most: ${top.share}% of the Mac with ${top.procs} process${top.procs === 1 ? "" : "es"}${top.state === "ended" ? ", left over from a finished turn" : ""}.`
    : out
      ? `Most of it is outside Bridge: ${out.name}${out.count > 1 ? ` ×${out.count}` : ""} at ${out.share}%.`
      : "";
  return [head, who, "Settings › Health shows what to stop or pause."].filter(Boolean).join(" ");
}

let strainFiled = 0; // the strain (its `since`) a to-do was filed for
/** The tick's look found the Mac strained: one to-do per strain, once it has lasted. */
function noteStrain(mac, title) {
  if (!mac || mac.status !== "strained" || strainFiled === mac.since) return;
  const text = strainText(mac, title);
  if (!text) return;
  strainFiled = mac.since;
  file("health:strain", text);
}

let lookedAt = 0;
/**
 * Start filing: a new error kind as it's recorded, and the crash reports on
 * the harness's tick, looked at once a minute at most.
 */
function watch() {
  errors.onNew((e) => file(`health:error:${e.id}`, `Bridge's server hit a new error: ${oneLine(e.message, 200)} (${e.source || e.kind}). Settings › Health has the details.`));
  return () => {
    if (Date.now() - lookedAt < 60_000) return;
    lookedAt = Date.now();
    scanCrashes();
  };
}

module.exports = { view, agents, crashes, parse, scanCrashes, watch, crashDir, counts, strainText, noteStrain, STRAIN_TODO_MS };
