/**
 * The browser Inbox: a listener of its own, off until Settings › Remote
 * turns it on, serving a few small pages to any browser on your network, as a simple
 * browser interface. It is the Inbox in five tabs: Needs you (permission
 * cards, live questions and plans, the Inbox's asks), To-dos, Activity,
 * Memory, and Chats, where a message box reaches any project's orchestrator
 * or any chat. All of it plain HTML forms.
 *
 * It is not a door to the API: it answers only /m, through the same
 * functions the API's routes call (jobs.answerAsk, harness.decide and
 * followup, tasks.doneTodo, memory.approve and discard), and every page but
 * pairing needs a paired browser:
 *
 *   - Host must be an IP address or a local name (DNS rebinding), and a
 *     POST's Origin, when sent, the page's own;
 *   - a 6-digit code from Settings › Remote (POST /api/mobile/code, which
 *     sessions can't send; held in memory, never logged) works once, for 10
 *     minutes, and 5 wrong tries void it;
 *   - pairing sets a random cookie (HttpOnly; no SameSite, which some WebKit
 *     browsers never send back to a .local or IP host); mobile.json
 *     keeps only its hash, so reading the file pairs nobody; Settings revokes
 *     it, and 90 days unused ends it;
 *   - every form carries a CSRF token derived from that cookie.
 *
 * Everything done here (answers, ticks, memories, messages) is logged in Activity (a `mobile` event). Plain
 * HTTP on your Wi-Fi: anyone on the network can read the pages as they go by
 * (docs/guide/mobile.md says so).
 */

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const env = require("./env");
const store = require("./store");
const jobs = require("./jobs");
const tasks = require("./tasks");
const { LABELS } = require("./status");
const harness = require("./harness");
const memory = require("./memory");
const projects = require("./projects");
const bus = require("./bus");
const { readJson, writeJson, clip } = require("./text");

const PORT = env.mobilePort;
const COOKIE = "bridge_m";
const DAY = 86400;
const IDLE_DAYS = 90;
const CODE_TTL = 600;
const CODE_TRIES = 5;

const now = () => Math.floor(Date.now() / 1000);
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const file = () => path.join(env.dataDir, "mobile.json");
const EVENTS = path.join(tasks.DIR, "events.log");
const FORM_MAX = 2e6;

/* ------------------------------------------------------------------ state */

/** The switch and the paired browsers; a device unused for 90 days is gone. */
function read() {
  const s = readJson(file(), {}) || {};
  const devices = (Array.isArray(s.devices) ? s.devices : []).filter((d) => d && d.id && d.hash && now() - (d.lastSeenAt || d.createdAt || 0) < IDLE_DAYS * DAY);
  return { enabled: s.enabled === true, devices };
}
const save = (s) => writeJson(file(), s, { mode: 0o600 });

let server = null;
let error = "";
let code = null; // { value, expiresAt, misses }
let unlisten = null;
const sockets = new Set();
const streams = new Set(); // { res, device }

function start() {
  if (server) return Promise.resolve();
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    error = `BRIDGE_MOBILE_PORT ${PORT} isn't a port: pick one from 1 to 65535`;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const s = http.createServer((req, res) =>
      handle(req, res).catch((e) => {
        console.error(`browser inbox ${req.method} ${req.url}:`, e.message);
        if (!res.headersSent) text(res, 500, "Something went wrong.");
        else res.end();
      }),
    );
    server = s;
    s.on("connection", (c) => {
      sockets.add(c);
      c.on("close", () => sockets.delete(c));
    });
    s.once("error", (e) => {
      error = e.code === "EADDRINUSE" ? `Port ${PORT} is in use: set BRIDGE_MOBILE_PORT in .env` : String(e.message || e);
      if (server === s) server = null;
      resolve();
    });
    // Every interface: a browser reaches it over the Wi-Fi. A port out of range throws here.
    try {
      s.listen(PORT, () => {
        error = "";
        unlisten = bus.listen(changed);
        resolve();
      });
    } catch (e) {
      error = `BRIDGE_MOBILE_PORT ${PORT} isn't a port: ${e.message}`;
      server = null;
      resolve();
    }
  });
}

function stop() {
  const s = server;
  server = null;
  code = null;
  if (unlisten) unlisten();
  unlisten = null;
  for (const st of [...streams]) st.close();
  if (!s) return Promise.resolve();
  return new Promise((resolve) => {
    s.close(() => resolve());
    for (const c of sockets) c.destroy();
  });
}

/** At startup: the page comes back on if it was on. */
function boot() {
  if (!read().enabled) return;
  start().then(() => error && console.error("browser inbox:", error));
}

let localName;
/** This Mac's Bonjour name (`<name>.local`), as a browser on the network looks it up. */
function bonjour() {
  if (localName === undefined) {
    try {
      localName = execFileSync("scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      localName = "";
    }
    if (!localName) localName = os.hostname().replace(/\.local$/i, "");
  }
  return localName.toLowerCase();
}

/** Where a browser on your network opens the page: the .local name, then each IPv4 address. */
function addresses() {
  const out = bonjour() ? [`http://${bonjour()}.local:${PORT}/m`] : [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if ((a.family === "IPv4" || a.family === 4) && !a.internal && !a.address.startsWith("169.254.")) out.push(`http://${a.address}:${PORT}/m`);
  }
  return out;
}

/** Settings › Remote: the switch, where to open it, the paired browsers. Never the code or a token. */
function status() {
  const s = read();
  return {
    enabled: s.enabled,
    port: PORT,
    listening: !!(server && server.listening),
    error,
    addresses: s.enabled ? addresses() : [],
    devices: s.devices.map(({ id, name, createdAt, lastSeenAt, ip }) => ({ id, name, createdAt, lastSeenAt, ip })),
    code: code && code.expiresAt > now() ? { expiresAt: code.expiresAt } : null,
  };
}

async function setEnabled(on) {
  const s = read();
  s.enabled = !!on;
  save(s);
  if (on) await start();
  else {
    await stop();
    error = "";
  }
  bus.broadcast("mobile", status());
  return status();
}

/** A fresh pairing code; the one before it stops working. */
function newCode() {
  if (!server) throw new Error("turn the browser Inbox on first");
  code = { value: String(crypto.randomInt(0, 1e6)).padStart(6, "0"), expiresAt: now() + CODE_TTL, misses: 0 };
  bus.broadcast("mobile", status());
  return { code: code.value, expiresAt: code.expiresAt };
}

function revoke(id) {
  const s = read();
  const left = s.devices.filter((d) => d.id !== id);
  if (left.length === s.devices.length) throw new Error("no such browser");
  save({ ...s, devices: left });
  endStreams(id);
  bus.broadcast("mobile", status());
  return status();
}

/** A browser that no longer pairs hears nothing more. */
function endStreams(device) {
  for (const st of [...streams]) if (st.device === device) st.close();
}

/* ------------------------------------------------------------------ guard */

/** An IP address or a name only your network resolves: a rebinding page's Host is a public domain. */
function localHost(req) {
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d+))?$/i.exec(String(req.headers.host || ""));
  if (!m || (m[2] && Number(m[2]) !== PORT)) return false;
  const h = m[1].toLowerCase();
  return h.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || /^[a-z0-9-]+$/.test(h) || /\.(local|lan|home|home\.arpa|internal)$/.test(h);
}

const sameOrigin = (req) => !req.headers.origin || String(req.headers.origin).toLowerCase() === `http://${String(req.headers.host).toLowerCase()}`;

function cookieOf(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return "";
}

/** The paired browser behind a request, with its token, or null. */
function paired(req) {
  const token = cookieOf(req);
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) return null;
  const hash = sha(token);
  const device = read().devices.find((d) => d.hash === hash);
  return device ? { device, token } : null;
}

const csrf = (token) => sha(`csrf:${token}`).slice(0, 32);
function csrfOk(form, token) {
  const a = Buffer.from(String(form.get("csrf") || ""));
  const b = Buffer.from(csrf(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// No SameSite: some WebKit browsers never send back a cookie that has one when the host's TLD isn't on
// their list (`.local`, an IP: WebKit bug 228261), so pairing looped. The Origin check and CSRF token guard the forms.
const sessionCookie = (token, age = IDLE_DAYS * DAY) => `${COOKIE}=${token}; Path=/; Max-Age=${age}; HttpOnly`;
const remote = (req) => String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");

/** Last seen, written at most once a minute. */
function touch(device, req) {
  const ip = remote(req);
  if (now() - (device.lastSeenAt || 0) < 60 && device.ip === ip) return;
  const s = read();
  const d = s.devices.find((x) => x.id === device.id);
  if (!d) return;
  Object.assign(d, { lastSeenAt: now(), ip });
  save(s);
}

function deviceName(ua) {
  const u = String(ua || "");
  const kind = /iPad/.test(u) ? "iPad" : /iPhone|iPod/.test(u) ? "iPhone" : /Android/.test(u) ? "Android" : /Macintosh/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "Browser";
  const browser = /CriOS|Chrome\//.test(u) ? "Chrome" : /FxiOS|Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : "";
  return browser && kind !== "Browser" ? `${kind} ${browser}` : kind;
}

/** What was done from here, in Activity beside the app's own. */
function record(taskId, device, what) {
  try {
    tasks.appendEvent({ taskId, name: "mobile", text: clip(`${device.name}: ${what}`.replace(/\s+/g, " "), 300, "…") });
  } catch (e) {
    console.error("browser inbox: Activity:", e.message);
  }
}

/* ----------------------------------------------------------------- routes */

// same-origin, not no-referrer: under no-referrer a browser's form POST says `Origin: null`, which sameOrigin refuses.
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" };

function text(res, status, msg) {
  res.writeHead(status, { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" });
  res.end(msg);
}

function redirect(res, to, extra = {}) {
  res.writeHead(303, { ...HEADERS, Location: to, ...extra });
  res.end();
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > FORM_MAX) {
        reject(Object.assign(new Error("form too large"), { tooLarge: true }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    // A browser sends a textarea's lines as CRLF: Bridge's files and messages use LF.
    req.on("end", () => {
      const out = new URLSearchParams();
      for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString("utf8"))) out.append(k, v.replace(/\r\n?/g, "\n"));
      resolve(out);
    });
    req.on("error", reject);
  });
}

/** Where a form goes back to: one of these pages, never elsewhere. */
const backTo = (v) => (/^\/m(\/(todos|activity|memory|chats)|\/chat\/[A-Za-z0-9._-]{1,80})?$/.test(String(v || "")) ? String(v) : "/m");

/** What each POST does; it returns what the page says next (and where, when it isn't `back`). */
const ACTIONS = { "/m/answer": answer, "/m/decide": decide, "/m/done": done, "/m/memory": memoryAct, "/m/send": message };

async function handle(req, res) {
  const url = new URL(req.url, "http://m");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  if (!localHost(req)) return text(res, 403, "Open this page by this Mac's IP address or .local name.");
  const post = req.method === "POST";
  if (!post && req.method !== "GET") return text(res, 405, "Not allowed.");
  if (post && !sameOrigin(req)) return text(res, 403, "Cross-origin request refused.");
  if (p === "/") return redirect(res, "/m");
  if (p !== "/m" && !p.startsWith("/m/")) return text(res, 404, "Not found.");
  let form = null;
  try {
    form = post ? await readForm(req) : null;
  } catch (e) {
    if (e.tooLarge) return text(res, 413, "That's too long to send from here.");
    throw e;
  }
  if (post && p === "/m/pair") return pair(req, res, form);

  const who = paired(req);
  if (!who) {
    if (p === "/m" && !post) return pairPage(res);
    return post || p === "/m/events" ? text(res, 401, "Pair this browser first: open /m.") : redirect(res, "/m");
  }
  touch(who.device, req);

  if (post) {
    if (!csrfOk(form, who.token)) return text(res, 403, "This page was out of date. Go back, reload it and try again.");
    if (p === "/m/forget") {
      const s = read();
      save({ ...s, devices: s.devices.filter((d) => d.id !== who.device.id) });
      endStreams(who.device.id);
      bus.broadcast("mobile", status());
      return redirect(res, "/m", { "Set-Cookie": sessionCookie("", 0) });
    }
    const act = ACTIONS[p];
    if (!act) return text(res, 404, "Not found.");
    const back = backTo(form.get("back"));
    try {
      const out = await act(form, who.device);
      const { said, to = back } = typeof out === "string" ? { said: out } : out;
      return redirect(res, `${to}?said=${encodeURIComponent(said)}`);
    } catch (e) {
      const err = clip(String(e.message || e), 200);
      // A memory edited here keeps its text when approving it fails, unless the agent rewrote it meanwhile.
      if (p === "/m/memory" && form.get("text") !== null) return memoryEditPage(res, who, form.get("project"), form.get("name"), { text: e.stale ? null : form.get("text"), err, status: 400 });
      // A message that didn't go keeps its words in the box.
      if (p === "/m/send") {
        const chat = /^\/m\/chat\/(.+)$/.exec(back);
        const draft = { text: form.get("text") || "", to: form.get("run") || "", err, status: 400 };
        return chat ? chatPage(res, who, null, chat[1], draft) : chatsPage(res, who, null, draft);
      }
      return redirect(res, `${back}?err=${encodeURIComponent(err)}`);
    }
  }
  if (p === "/m/events") return stream(req, res, who.device);
  const pages = { "/m": asksPage, "/m/todos": todosPage, "/m/activity": activityPage, "/m/memory": memoryPage, "/m/chats": chatsPage };
  if (pages[p]) return pages[p](res, who, url);
  if (p === "/m/memory/edit") return memoryEditPage(res, who, url.searchParams.get("project"), url.searchParams.get("name"), { url });
  const chat = /^\/m\/chat\/([A-Za-z0-9._-]{1,80})$/.exec(p);
  if (chat) return chatPage(res, who, url, chat[1]);
  return text(res, 404, "Not found.");
}

/** The code typed on the pairing page: right once, and a new browser is paired. */
function pair(req, res, form) {
  const typed = String(form.get("code") || "").replace(/\D/g, "");
  if (!code || code.expiresAt <= now()) {
    code = null;
    return pairPage(res, "No code is waiting. On your Mac, open Settings › Remote and click Show code.", 401);
  }
  if (!(typed.length === 6 && crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(code.value)))) {
    const left = CODE_TRIES - ++code.misses;
    if (left <= 0) {
      code = null;
      bus.broadcast("mobile", status());
    }
    return pairPage(res, left > 0 ? `That code doesn't match: ${left} ${left === 1 ? "try" : "tries"} left.` : "That code doesn't match, and it no longer works. Make a new one in Settings › Remote.", 401);
  }
  code = null;
  const token = crypto.randomBytes(32).toString("base64url");
  const device = { id: crypto.randomBytes(6).toString("hex"), name: deviceName(req.headers["user-agent"]), hash: sha(token), createdAt: now(), lastSeenAt: now(), ip: remote(req) };
  const s = read();
  save({ ...s, devices: [...s.devices, device] });
  record("", device, "paired with the browser Inbox");
  bus.broadcast("mobile", status());
  return redirect(res, "/m", { "Set-Cookie": sessionCookie(token) });
}

/** A live prompt: allow or deny a call, answer a question, approve or send back a plan. */
function answer(form, device) {
  const runId = store.safeId(form.get("run"));
  const askId = String(form.get("ask") || "");
  const ask = jobs.liveAsks().find((a) => a.runId === runId && a.askId === askId);
  if (!ask) throw new Error("That one was already answered, or its session stopped.");
  const note = String(form.get("note") || "").trim();
  if (ask.tool === "AskUserQuestion") {
    const qs = ask.questions || [];
    const answers = {};
    qs.forEach((q, i) => {
      const picks = form.getAll(`q${i}`).map((v) => String(v).trim()).filter(Boolean);
      const value = picks.length ? picks.join(", ") : note;
      if (value) answers[String(q.question || "")] = value;
    });
    const given = Object.keys(answers).length;
    if (!given) throw new Error("Pick an option or type an answer.");
    if (given < new Set(qs.map((q) => String(q.question || ""))).size) throw new Error("Answer every question, or type one answer for them all.");
    jobs.answerAsk(runId, askId, { behavior: "allow", answers });
    record(runId, device, `answered ${Object.entries(answers).map(([q, v]) => `"${clip(q, 80, "…")}" with ${v}`).join("; ")}`);
    return "Answer sent";
  }
  const how = String(form.get("behavior") || "");
  const allow = how === "allow" || how === "always";
  // A form sends a textarea's line breaks as CRLF: back to the agent's own.
  const text = ask.message && allow ? String(form.get("text") || "").replace(/\r\n?/g, "\n") : "";
  if (ask.message && allow && !text.trim()) throw new Error("The message is empty: write it, or Deny.");
  if (ask.message && allow) {
    // Untouched, it goes as the agent wrote it, its own line breaks and all.
    const edited = text !== ask.message.text.replace(/\r\n?/g, "\n");
    jobs.answerAsk(runId, askId, { behavior: "allow", ...(edited ? { text } : {}) });
    record(runId, device, `approved the message to ${ask.message.name || ask.message.to}${edited ? ", edited" : ""}`);
    return edited ? "Approved as you edited it" : "Approved";
  }
  jobs.answerAsk(runId, askId, { behavior: allow ? "allow" : "deny", always: how === "always" && ask.always, message: allow ? "" : note });
  if (ask.tool === "ExitPlanMode") {
    record(runId, device, allow ? "approved the plan" : `sent the plan back${note ? `: ${note}` : ""}`);
    return allow ? "Plan approved: it builds now" : "Plan sent back";
  }
  const what = `${ask.display || ask.tool}: ${clip(ask.command || ask.summary, 120, "…")}`;
  record(runId, device, `${how === "always" ? "always allowed" : allow ? "allowed" : "denied"} ${what}`);
  return `${allow ? "Allowed" : "Denied"} ${ask.display || ask.tool}`;
}

/** Tomorrow on this Mac's calendar, as the Inbox's Remind Me Tomorrow sends it. */
function tomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** An Inbox ask: answer it (an option, words, an approval, Resume), put it off to tomorrow, move it to To-dos, or dismiss it. */
async function decide(form, device) {
  const id = String(form.get("id") || "");
  const d = /^[A-Za-z0-9-]+$/.test(id) ? tasks.openDecisions().find((x) => x.id === id) : null;
  if (!d) throw new Error("That one was already answered.");
  const action = ["dismiss", "defer", "todo"].includes(form.get("action")) ? form.get("action") : "answer";
  const pick = String(form.get("pick") || "").trim();
  const note = String(form.get("note") || "").trim();
  const said = action === "defer" ? tomorrow() : action !== "answer" ? "" : pick && note ? `${pick}\n${note}` : pick || note;
  // Answered or dismissed here, Activity's line is harness.decide's, tagged as yours with this device.
  await harness.decide(id, { answer: said.slice(0, 8000), action, via: device.name });
  bus.broadcast("inbox", harness.inbox());
  const q = `"${clip(tasks.parseAsk(d.text).question, 100, "…")}"`;
  if (action === "todo") {
    record(d.taskId, device, `moved ${q} to To-dos`);
    return "Moved to To-dos";
  }
  if (action === "dismiss") return d.kind === "action" ? "Declined" : "Dismissed";
  if (action === "defer") {
    record(d.taskId, device, `put off ${q} until tomorrow`);
    return "It comes back tomorrow";
  }
  return { resume: "Resumed", action: "Approved" }[d.kind] || "Answer sent";
}

/** A to-do ticked off: done, or decided. */
function done(form, device) {
  const key = String(form.get("key") || "");
  const t = tasks.todos().find((x) => x.key === key && !x.done);
  if (!t) throw new Error("That one was already ticked off.");
  harness.tickOff(key, { via: device.name });
  return "Ticked off";
}

/** A memory proposal approved (as written, or as edited here) or discarded. */
function memoryAct(form, device) {
  const project = String(form.get("project") || "");
  const name = String(form.get("name") || "");
  const p = projects.get(project);
  if (!p || !memory.pending().some((m) => m.project === project && m.name === name)) throw new Error("That proposal was already approved or discarded.");
  if (version(p.id, name) !== form.get("seen")) throw Object.assign(new Error("The agent changed this proposal since you opened it. This is its new version: check it again."), { stale: true });
  const where = `${p.name} · ${name}`;
  if (form.get("action") === "discard") {
    memory.discard(project, name);
    bus.broadcast("inbox", harness.inbox());
    record("", device, `discarded the memory ${where}`);
    return { said: "Discarded", to: "/m/memory" };
  }
  const edited = form.get("text");
  memory.approve(project, name, edited === null ? undefined : edited);
  bus.broadcast("inbox", harness.inbox());
  record("", device, `approved the memory ${where}${edited === null ? "" : " (edited)"}`);
  return { said: "Approved: every agent reads it now", to: "/m/memory" };
}

/** Which version of a proposal a page showed you, so an approve or discard applies to that one only. */
function version(projectId, name) {
  try {
    return sha(memory.read(projectId, name, true).text).slice(0, 16);
  } catch {
    return "";
  }
}

/** A message into a chat, through the composer's own path (harness.followup): queued behind a running turn. */
async function message(form, device) {
  const id = store.safeId(form.get("run"));
  const text = String(form.get("text") || "").trim();
  if (!id) throw new Error("Pick who it goes to.");
  if (!text) throw new Error("Type a message first.");
  // A project's orchestrator is made on its first message.
  const project = projects.isOrchestrator(id) ? projects.withRoot().find((x) => projects.orchestratorId(x.id) === id) : null;
  if (project) harness.ensureOrchestrator(project.id);
  else if (!store.loadRun(id)) throw new Error("No such chat.");
  const out = await harness.followup(id, text);
  record(id, device, `sent "${clip(text, 160, "…")}"`);
  const said = out.cleared ? "Chat cleared" : out.compacted ? "Compacting the chat" : out.held ? "Held: it goes in once Bridge's server has restarted" : out.queued ? "Queued: it goes in once the current turn ends" : "Sent";
  return { said, to: `/m/chat/${id}` };
}

/* ------------------------------------------------------------ live update */

/** A chat's title; an orchestrator's is its project's ("storefront's orchestrator"). */
function titleFor(id) {
  const p = projects.isOrchestrator(id) && projects.withRoot().find((x) => projects.orchestratorId(x.id) === id);
  return p ? `${p.name}'s orchestrator` : harness.titleOf(id);
}

/** The Inbox as the Mac shows it, plus live questions and plans in Needs you; `stamp` changes when any of it does. */
function box() {
  const ib = harness.inbox();
  const live = jobs.liveAsks().filter((a) => a.tool === "AskUserQuestion" || a.tool === "ExitPlanMode");
  const asks = [...ib.permissions, ...live].map((a) => ({ ...a, title: a.title && !projects.isOrchestrator(a.runId) ? a.title : titleFor(a.runId) })).sort((x, y) => x.askedAt - y.askedAt);
  const counts = { asks: asks.length + ib.decisions.length, todos: ib.todos.length, memory: ib.memory.length };
  const stamp = sha(JSON.stringify([asks.map((a) => a.askId), ib.decisions.map((d) => [d.id, d.text]), ib.todos.map((t) => t.key), ib.memory.map((m) => [m.project, m.name, m.mtime])])).slice(0, 12);
  return { asks, decisions: ib.decisions, todos: ib.todos, memory: ib.memory, counts, stamp };
}

/** Every worker, with its status as the app shows it (server/status.js) as `chatStatus`. */
const workers = () =>
  harness
    .status()
    .filter((t) => t.status !== "cleaned")
    .map((t) => ({ ...t, chatStatus: (store.runSummary(t.id) || {}).status || "" }))
    .sort((a, b) => b.live - a.live || (b.updatedAt || 0) - (a.updatedAt || 0));
const workersStamp = (list = workers()) => sha(JSON.stringify(list.map((t) => [t.id, t.title, t.chatStatus, t.live, t.tldr, t.pr]))).slice(0, 12);
/** The event log's size and time: Activity's stamp. */
function eventsStamp() {
  try {
    const s = fs.statSync(EVENTS);
    return `${s.size}-${Math.floor(s.mtimeMs)}`;
  } catch {
    return "0";
  }
}
const stampsNow = () => ({ inbox: box().stamp, workers: workersStamp(), events: eventsStamp() });

const chats = new Set();
let timer = null;

/** One frame to a stream; one that stopped reading (over 1 MB queued) is ended, as the desktop bus does. */
function send(st, event, data) {
  if (st.res.writableLength > 1e6) return st.close();
  try {
    st.res.write(`event: ${event}\ndata: ${data}\n\n`);
  } catch {}
}

/** Each stream hears the Inbox's and the workers' stamps, then each change to them (against what it was last sent): a page whose stamp differs reloads. */
function stream(req, res, device) {
  res.writeHead(200, { ...HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
  res.write("retry: 5000\n\n");
  const st = { res, device: device.id, ...stampsNow() };
  const ping = setInterval(() => send(st, "ping", ""), 20000);
  st.close = () => {
    clearInterval(ping);
    streams.delete(st);
    if (!res.writableEnded) res.end();
  };
  for (const key of STAMPS) send(st, key, st[key]);
  streams.add(st);
  req.on("close", st.close);
  res.on("error", st.close);
}

const STAMPS = ["inbox", "workers", "events"];

/** Each chat's status as the last `runs` event had it, and the ones that moved since the last flush: sent as `status` events, which an open chat page compares with the status it shows. */
const statuses = new Map();
const moved = new Map();

/** Every bus event (bus.listen): the ones that move the Inbox, the workers or a chat, coalesced. */
function changed(event, data) {
  if (event === "runs" && data && Array.isArray(data.runs)) {
    for (const r of data.runs) {
      if (statuses.get(r.runId) === r.status) continue;
      statuses.set(r.runId, r.status);
      if (streams.size) moved.set(String(r.runId), String(r.status || ""));
    }
  }
  if (!streams.size) return;
  if ((event === "message" || event === "run-updated") && data && data.runId) chats.add(String(data.runId));
  else if (!["inbox", "ask", "jobs", "runs", "outcome", "mobile"].includes(event)) return;
  if (!timer) timer = setTimeout(flush, 400);
}

function flush() {
  timer = null;
  const stamps = stampsNow();
  const ids = [...chats];
  chats.clear();
  const statusNow = [...moved].map(([id, s]) => `${id} ${s}`);
  moved.clear();
  // A browser that expired (90 days unused) hears nothing more.
  const paired = new Set(read().devices.map((d) => d.id));
  for (const st of [...streams]) {
    if (!paired.has(st.device)) {
      st.close();
      continue;
    }
    for (const key of STAMPS) if (st[key] !== stamps[key]) send(st, key, (st[key] = stamps[key]));
    for (const id of ids) send(st, "chat", id);
    for (const s of statusNow) send(st, "status", s);
  }
}

/* ----------------------------------------------------------------- render */

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function ago(t) {
  if (!t) return "";
  const s = Math.max(0, now() - t);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < DAY ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / DAY)}d ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "14:05" today, else "Nov 3, 14:05": this Mac's clock, as Activity shows it. */
function clock(t) {
  const d = new Date(t * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${hm}`;
}

const chip = (label, tone = "") => `<span class="chip ${tone}">${esc(label)}</span>`;
const chatLink = (runId, label) => (runId ? `<a class="title" href="/m/chat/${esc(runId)}">${esc(label || runId)}</a>` : `<span class="title">${esc(label)}</span>`);
const top = (label, tone, title, runId, at) => `<div class="top">${chip(label, tone)}${chatLink(runId, title)}<span class="ago">${esc(ago(at))}</span></div>`;
const note = (placeholder) => `<textarea name="note" rows="1" placeholder="${esc(placeholder)}"></textarea>`;
const button = (label, { name = "", value = "", tone = "" } = {}) => `<button type="submit"${tone ? ` class="${tone}"` : ""}${name ? ` name="${name}" value="${esc(value)}"` : ""}>${label}</button>`;
const openChat = (runId) => (runId ? `<a class="btn small" href="/m/chat/${esc(runId)}">Open chat</a>` : "");

/** A POST form back to this server, with the CSRF token and where to come back to. */
function form(ctx, action, fields, inner) {
  const hidden = { csrf: csrf(ctx.token), back: ctx.back, ...fields };
  return `<form method="post" action="${action}">${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("")}${inner}</form>`;
}

/** A message the session would send: whom to, and its text in a box to edit before Send. */
function messageCard(p, ctx) {
  const m = p.message;
  const to = `${m.name || m.to}${m.thread ? ", in a thread" : ""}`;
  const buttons = button("Deny", { name: "behavior", value: "deny", tone: "danger" }) + button("Send", { name: "behavior", value: "allow", tone: "primary" });
  return `<section class="card hot">${top("Message", "orange", p.title, p.runId, p.askedAt)}
<h2>Send to ${esc(to)}?</h2>
${form(ctx, "/m/answer", { run: p.runId, ask: p.askId }, `<textarea name="text" rows="6">${esc(m.text)}</textarea><p class="hint">Edit it here: Send sends what the box holds. Deny sends nothing.</p>${note("Why not (optional, with Deny)")}<div class="row">${buttons}</div>`)}${sub(openChat(ctx.chat ? "" : p.runId))}</section>`;
}

function permissionCard(p, ctx) {
  if (p.message) return messageCard(p, ctx);
  const hint = p.always ? "Allow runs it once; Always allow also trusts the rules the agent proposed for calls like it." : "Allow runs it once.";
  const buttons = [button("Deny", { name: "behavior", value: "deny", tone: "danger" }), p.always ? button("Always allow", { name: "behavior", value: "always" }) : "", button("Allow", { name: "behavior", value: "allow", tone: "primary" })].join("");
  return `<section class="card hot">${top("Permission", "orange", p.title, p.runId, p.askedAt)}
<h2>Allow ${esc(p.display || p.tool)}?</h2><pre>${esc(p.command || p.summary)}</pre>
${p.description ? `<p class="muted">${esc(p.description)}</p>` : ""}${p.reason ? `<p class="warn">${esc(p.reason)}</p>` : ""}<p class="hint">${hint}</p>
${form(ctx, "/m/answer", { run: p.runId, ask: p.askId }, `${note("What to do instead (optional)")}<div class="row">${buttons}</div>`)}${sub(openChat(ctx.chat ? "" : p.runId))}</section>`;
}

function questionCard(a, ctx) {
  const qs = a.questions || [];
  const tap = qs.length === 1 && !qs[0].multiSelect;
  const body = qs
    .map((q, i) => {
      const head = `<h2>${q.header ? `${chip(q.header, "blue")} ` : ""}${esc(q.question)}</h2>`;
      const small = (o) => (o.description ? `<small>${esc(o.description)}</small>` : "");
      const opts = (q.options || []).map((o) =>
        tap ? `<button type="submit" class="opt" name="q${i}" value="${esc(o.label)}">${esc(o.label)}${small(o)}</button>` : `<label class="pick"><input type="${q.multiSelect ? "checkbox" : "radio"}" name="q${i}" value="${esc(o.label)}"><span>${esc(o.label)}${small(o)}</span></label>`,
      );
      return head + opts.join("");
    })
    .join("");
  return `<section class="card hot">${top("Question", "blue", a.title, a.runId, a.askedAt)}
${form(ctx, "/m/answer", { run: a.runId, ask: a.askId }, `${body}<textarea name="note" rows="2" placeholder="Or answer in your own words"></textarea><div class="row">${button("Send", { tone: "primary" })}</div>`)}${sub(openChat(ctx.chat ? "" : a.runId))}</section>`;
}

function planCard(a, ctx) {
  return `<section class="card hot">${top("Plan", "blue", a.title, a.runId, a.askedAt)}
<h2>Plan ready for review</h2><pre class="plan">${esc(a.plan)}</pre>
${form(ctx, "/m/answer", { run: a.runId, ask: a.askId }, `${note("What to change about the plan (optional)")}<div class="row">${button("Send back", { name: "behavior", value: "deny", tone: "danger" })}${button("Approve and build", { name: "behavior", value: "allow", tone: "primary" })}</div>`)}${sub(openChat(ctx.chat ? "" : a.runId))}</section>`;
}

/** The quieter second row of a card: later, dismiss, open its chat. */
const sub = (inner) => (inner ? `<div class="row sub">${inner}</div>` : "");

/** An Inbox ask, styled and acted on as the app's Inbox does it (Inbox.swift AskStyle, InboxAskRow). */
function decisionCard(d, ctx) {
  const options = d.kind === "question" ? d.options || [] : [];
  const style =
    {
      action: ["Approval", "orange", "Approve sends the session to make this write; you see the exact payload once more before it goes out.", "Anything to add (optional)"],
      resume: ["Stopped", "yellow", "The session stopped before it finished. Resume picks it up where it left off.", "Note for the session (optional)"],
    }[d.kind] || ["Question", "blue", options.length ? "Pick an option, or write your own. It goes back to the session as its next message." : "Your answer goes back to the session as its next message.", options.length ? "Or write your own answer" : "Your answer"];
  const [label, tone, hint, placeholder] = style;
  const picks = options.map((o) => `<button type="submit" class="opt${o.recommended ? " primary" : ""}" name="pick" value="${esc(`${o.key}) ${o.label}`)}"><b>${esc(o.key)})</b> ${esc(o.label)}${o.recommended ? "<small>Recommended</small>" : ""}</button>`).join("");
  const main =
    d.kind === "action"
      ? `${button("Decline", { name: "action", value: "dismiss", tone: "danger" })}${button("Approve", { name: "action", value: "answer", tone: "primary" })}`
      : d.kind === "resume"
        ? button("Resume", { name: "action", value: "answer", tone: "primary" })
        : button("Send", { name: "action", value: "answer", tone: options.length ? "" : "primary" });
  // Decline is an approval's dismiss; a stopped session has nothing to keep in To-dos.
  const later = `${button("Remind me tomorrow", { name: "action", value: "defer", tone: "small" })}${d.kind === "resume" ? "" : button("Move to To-dos", { name: "action", value: "todo", tone: "small" })}${d.kind === "action" ? "" : button("Dismiss", { name: "action", value: "dismiss", tone: "small" })}`;
  return `<section class="card">${top(label, tone, d.title, d.taskId, d.createdAt)}
<h2>${esc(d.question || d.text)}</h2>${d.detail ? `<p class="muted pre">${esc(d.detail)}</p>` : ""}<p class="hint">${esc(hint)}</p>
${form(ctx, "/m/decide", { id: d.id }, `${picks}${note(placeholder)}<div class="row">${main}</div><div class="row sub">${later}${openChat(ctx.chat ? "" : d.taskId)}</div>`)}</section>`;
}

const askCard = (a, ctx) => (a.tool === "AskUserQuestion" ? questionCard(a, ctx) : a.tool === "ExitPlanMode" ? planCard(a, ctx) : permissionCard(a, ctx));

/** A to-do (Inbox.swift TodoRow): something only you can do, or an ask you moved here; tick it off once it's done or decided. */
function todoCard(t, ctx) {
  const kind = t.kind === "todo" ? ["To-do", "green"] : t.kind === "action" ? ["Approval", "orange"] : ["Question", "blue"];
  return `<section class="card">${top(kind[0], kind[1], t.title ? `From ${t.title}` : "", t.taskId, t.createdAt)}
<h2>${esc(t.question || t.text)}</h2>${t.detail ? `<p class="muted pre">${esc(t.detail)}</p>` : ""}
${form(ctx, "/m/done", { key: t.key }, `<div class="row">${t.taskId ? `<a class="btn" href="/m/chat/${esc(t.taskId)}">Open chat</a>` : ""}${button("Mark done", { tone: "primary" })}</div>`)}</section>`;
}

/** A memory an agent proposed (Inbox.swift MemoryProposalRow): approve it as written, edit it first, or discard it. */
function memoryCard(m, ctx) {
  const edit = `/m/memory/edit?project=${encodeURIComponent(m.project)}&name=${encodeURIComponent(m.name)}`;
  return `<section class="card"><div class="top">${chip(MEMORY_ACTIONS[m.action] || "New memory", "blue")}${m.type ? ` ${chip(m.type)}` : ""}<span class="title">${esc(`${m.projectName || m.project} · ${m.name}`)}</span><span class="ago">${esc(ago(m.mtime))}</span></div>
<h2>${esc(m.desc || m.title)}</h2>${(m.merges || []).length ? `<p>Merges ${esc(m.merges.join(", "))} into it</p>` : ""}${m.body ? `<pre>${esc(m.body)}</pre>` : ""}${m.problem ? `<p class="warn">${esc(m.problem)}</p>` : ""}
${form(ctx, "/m/memory", { project: m.project, name: m.name, seen: version(m.project, m.name) }, `<div class="row">${button("Discard", { name: "action", value: "discard", tone: "danger" })}<a class="btn" href="${esc(edit)}">Edit</a>${button("Approve", { name: "action", value: "approve", tone: m.problem ? "" : "primary" })}</div>`)}</section>`;
}

const CSS = `*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:#f2f2ef;color:#111;font:17px/1.45 -apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif}
header{position:-webkit-sticky;position:sticky;top:0;z-index:2;background:#111;color:#fff;display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;padding:6px 10px;overflow-x:auto;-webkit-overflow-scrolling:touch;white-space:nowrap}
header a{color:#ddd;text-decoration:none;font-weight:600;padding:12px 13px;margin-right:2px;border-radius:10px;-webkit-flex:none;flex:none}
header a.on{background:#fff;color:#111}
.count{display:inline-block;min-width:24px;padding:0 7px;margin-left:6px;border-radius:12px;background:#d35f00;color:#fff;font-size:15px;text-align:center}
.count.quiet{background:#666}
.dot{margin-left:auto;-webkit-flex:none;flex:none;width:12px;height:12px;border-radius:6px;background:#777}.dot.on{background:#3ccf5a}
main{max-width:760px;margin:0 auto;padding:6px 12px 30px}
.lead{margin:14px 4px 4px}
.card{display:block;background:#fff;border:2px solid #d2d2cc;border-radius:14px;padding:14px 16px;margin:12px 0;color:#111;text-decoration:none}
.card.hot{border-color:#c25e00}
.top{display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;font-size:15px;color:#444}
.top .title{-webkit-flex:1;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin:0 10px;color:#222;text-decoration:none}
.top a.title{color:#0b57d0}
.ago{color:#555;white-space:nowrap}
.chip{display:inline-block;padding:2px 10px;border-radius:999px;font-size:14px;font-weight:700;color:#fff;background:#555;white-space:nowrap;vertical-align:middle}
.chip+.chip{margin-left:6px}
.chip.orange{background:#b34f00}.chip.blue{background:#0b57d0}.chip.yellow{background:#7a5c00}.chip.green{background:#1b6e2d}.chip.red{background:#b3261e}
h1{font-size:26px;margin:24px 0 8px}h2{font-size:20px;line-height:1.3;margin:10px 0 6px}
p{margin:6px 0}.muted{color:#333;font-size:16px}.hint{color:#555;font-size:15px}.warn{color:#9a3d00;font-size:16px}.pre{white-space:pre-wrap;word-wrap:break-word}
pre{white-space:pre-wrap;word-wrap:break-word;background:#eeeee9;border-radius:8px;padding:10px 12px;margin:8px 0;font:15px/1.4 Menlo,Courier,monospace;max-height:55vh;overflow:auto;-webkit-overflow-scrolling:touch}
textarea,select,input[type=text],input[type=tel]{display:block;width:100%;font:18px -apple-system,Helvetica,Arial,sans-serif;padding:11px 12px;margin:10px 0 4px;border:2px solid #aaa;border-radius:10px;background:#fff;color:#111;-webkit-appearance:none}
textarea.code{font:15px/1.45 Menlo,Courier,monospace;min-height:50vh}
select{min-height:52px;background:#fff;padding-right:44px;margin:0}
.to{position:relative;margin:10px 0 4px}
.to:after{content:"";position:absolute;right:18px;top:50%;margin-top:-3px;border:7px solid transparent;border-top-color:#444;pointer-events:none}
label.lbl{display:block;font-weight:700;margin-top:10px}
.row{display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;margin:4px -5px 0}
button,a.btn{-webkit-appearance:none;display:block;text-align:center;text-decoration:none;font:600 18px/1.3 -apple-system,Helvetica,Arial,sans-serif;min-height:52px;padding:13px 18px;margin:5px;border-radius:12px;border:2px solid #777;background:#fff;color:#111;-webkit-flex:1 1 auto;flex:1 1 auto}
button.primary{background:#0b57d0;border-color:#0b57d0;color:#fff}
button.danger{border-color:#b3261e;color:#b3261e}
.sub button,.sub a.btn,button.small,a.btn.small{min-height:44px;padding:9px 16px;font-size:16px;border-color:#bbb;color:#333;-webkit-flex:0 1 auto;flex:0 1 auto}
button.opt{display:block;width:100%;text-align:left;margin:8px 0}
button small,label.pick small{display:block;font-weight:400;font-size:15px;color:#444}
button.primary small{color:#dfe8fb}
button:disabled{opacity:.45}
button.link{min-height:0;border:0;padding:8px;margin:0;background:none;color:#0b57d0;font-weight:400;font-size:16px;text-decoration:underline;display:inline}
label.pick{display:-webkit-flex;display:flex;-webkit-align-items:flex-start;align-items:flex-start;border:2px solid #c8c8c2;border-radius:12px;padding:12px;margin:8px 0;font-weight:600}
label.pick input{width:24px;height:24px;margin:0 12px 0 0;-webkit-flex:none;flex:none}
.flash{background:#1b6e2d;color:#fff;border-radius:12px;padding:12px 16px;margin:12px 0;font-weight:600}
.flash.err{background:#b3261e}
.stale{display:none;background:#0b57d0;color:#fff;border-radius:12px;padding:12px 16px;margin:12px 0;font-weight:600;text-decoration:none}
.empty{text-align:center;color:#444;padding:56px 10px}
.seg{display:-webkit-flex;display:flex;margin:12px 0}
.seg a{-webkit-flex:1;flex:1;text-align:center;padding:11px 0;border:2px solid #bbb;margin-right:-2px;color:#222;text-decoration:none;font-weight:600;background:#fff}
.seg a:first-child{border-radius:10px 0 0 10px}.seg a:last-child{border-radius:0 10px 10px 0;margin-right:0}
.seg a.on{background:#111;border-color:#111;color:#fff}
.act{display:-webkit-flex;display:flex;background:#fff;border:2px solid #e0e0da;border-radius:12px;padding:12px 14px;margin:8px 0;color:#111;text-decoration:none}
.act .when{-webkit-flex:none;flex:none;width:112px;color:#555;font-size:15px;padding-top:2px}
.act .what{-webkit-flex:1;flex:1;min-width:0;word-wrap:break-word}
.act small{display:block;color:#555;font-size:14px;margin-top:2px}
.msg{background:#fff;border-radius:12px;padding:10px 14px;margin:10px 0;border:2px solid #e0e0da}
.msg.you{background:#e8effc;border-color:#c9d8f6}
.msg .who{font-size:14px;font-weight:700;color:#444;margin-bottom:2px}
.msg .body{white-space:pre-wrap;word-wrap:break-word}
.event{color:#555;font-size:15px;margin:8px 4px}
h3{font-size:16px;text-transform:uppercase;letter-spacing:.04em;color:#555;margin:22px 4px 6px}
footer{max-width:760px;margin:0 auto;padding:0 16px 40px;color:#555;font-size:15px}
footer form{display:inline}
a{color:#0b57d0}`;

// ES5, so older browsers run it too: no arrows, optional chaining or flex gap. The stream says
// when the Inbox, the workers or this chat moved; the page reloads unless
// you're typing, then offers to.
const JS = `(function () {
  var b = document.body, run = b.getAttribute("data-run"), self = b.getAttribute("data-self") || location.pathname, es = null, loaded = Date.now(), dot = document.getElementById("dot");
  if (location.search && window.history && history.replaceState) history.replaceState(null, "", self);
  function busy() {
    var a = document.activeElement, i, t = document.getElementsByTagName("textarea");
    if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT" || a.tagName === "SELECT")) return true;
    for (i = 0; i < t.length; i++) if (t[i].value && t[i].value !== t[i].defaultValue) return true;
    return document.querySelectorAll("input:checked").length > 0;
  }
  var waiting = false;
  function reload() {
    if (busy()) { document.getElementById("stale").style.display = "block"; return; }
    var wait = 3000 - (Date.now() - loaded);
    if (wait > 0) { if (!waiting) { waiting = true; setTimeout(function () { waiting = false; reload(); }, wait); } return; }
    location.replace(self);
  }
  function differs(key) { return function (e) { if (e.data !== b.getAttribute(key)) reload(); }; }
  function connect() {
    if (!window.EventSource || b.getAttribute("data-inbox") === null) return;
    if (es) es.close();
    es = new EventSource("/m/events");
    es.onopen = function () { if (dot) dot.className = "dot on"; };
    es.onerror = function () { if (dot) dot.className = "dot"; };
    es.addEventListener("inbox", differs("data-inbox"));
    if (b.getAttribute("data-workers") !== null) es.addEventListener("workers", differs("data-workers"));
    if (b.getAttribute("data-events") !== null) es.addEventListener("events", differs("data-events"));
    if (run) es.addEventListener("chat", function (e) { if (e.data === run) reload(); });
    if (run) es.addEventListener("status", function (e) { var i = e.data.lastIndexOf(" "); if (e.data.slice(0, i) === run && e.data.slice(i + 1) !== b.getAttribute("data-status")) reload(); });
  }
  connect();
  setInterval(function () {
    if (b.getAttribute("data-inbox") === null) return;
    if (!es) reload();
    else if (es.readyState === 2) connect();
  }, 30000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && (!es || es.readyState !== 1)) connect(); });
  document.addEventListener("submit", function (e) {
    var f = e.target;
    setTimeout(function () { var x = f.getElementsByTagName("button"), i; for (i = 0; i < x.length; i++) x[i].disabled = true; }, 0);
  }, true);
  if (run && !location.hash) window.scrollTo(0, document.body.scrollHeight);
})();`;

const TABS = [
  ["asks", "/m", "Needs you"],
  ["todos", "/m/todos", "To-dos"],
  ["activity", "/m/activity", "Activity"],
  ["memory", "/m/memory", "Memory"],
  ["chats", "/m/chats", "Chats"],
];

/** One page: the tabs with their counts, a flash for what a form just did, the stream's stamps on <body>. */
function page(res, { title, body, who, ib, tab = "", url = null, attrs = {}, self = "", status = 200 }) {
  const nonce = crypto.randomBytes(16).toString("base64");
  const said = url && url.searchParams.get("said");
  const err = url && url.searchParams.get("err");
  const flash = said ? `<div class="flash">${esc(said)}</div>` : err ? `<div class="flash err">${esc(err.charAt(0).toUpperCase() + err.slice(1))}</div>` : "";
  const tabs = TABS.map(([id, href, label]) => {
    const n = ib && ib.counts[id];
    return `<a href="${href}"${tab === id ? ' class="on"' : ""}>${label}${n ? `<span class="count${id === "asks" ? "" : " quiet"}">${n}</span>` : ""}</a>`;
  }).join("");
  const nav = who ? `<header>${tabs}<span class="dot" id="dot"></span></header>` : "";
  const footer = who
    ? `<footer>Paired as ${esc(who.device.name)}. ${form({ token: who.token, back: "/m" }, "/m/forget", {}, '<button type="submit" class="link">Unpair this browser</button>')}</footer>`
    : "";
  const data = who ? { "data-inbox": ib.stamp, "data-self": self || (url ? url.pathname : "/m"), ...attrs } : {};
  const headers = {
    ...HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    ...(who ? { "Set-Cookie": sessionCookie(who.token) } : {}),
  };
  res.writeHead(status, headers);
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="format-detection" content="telephone=no">
<title>${esc(title)} · Bridge</title>${who ? '<noscript><meta http-equiv="refresh" content="30"></noscript>' : ""}<style nonce="${nonce}">${CSS}</style></head>
<body${Object.entries(data).map(([k, v]) => ` ${k}="${esc(v)}"`).join("")}>${nav}<main>${flash}${who ? '<a class="stale" id="stale" href="">Something changed: tap to refresh</a>' : ""}${body}</main>${footer}<script nonce="${nonce}">${JS}</script></body></html>`);
}

function pairPage(res, err = "", status = 200) {
  const body = `<h1>Bridge</h1><p>Type the pairing code from Settings › Remote on your Mac. It works once, for 10 minutes.</p>
${err ? `<div class="flash err">${esc(err)}</div>` : ""}<form method="post" action="/m/pair"><input type="tel" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6-digit code" autofocus><div class="row">${button("Pair this browser", { tone: "primary" })}</div></form>`;
  page(res, { title: "Pair", body, status });
}

const lead = (text) => `<p class="hint lead">${esc(text)}</p>`;
const empty = (title, detail) => `<div class="empty"><h2>${esc(title)}</h2><p>${esc(detail)}</p></div>`;

// Each tab's line, as the Mac's Inbox says it (InboxView.hint).
function asksPage(res, who, url) {
  const ib = box();
  const ctx = { token: who.token, back: "/m" };
  const cards = [...ib.asks.map((a) => askCard(a, ctx)), ...ib.decisions.map((d) => decisionCard(d, ctx))];
  const body = lead("What a chat can't go on without: questions and approvals relay can't take. Answer here, or tap a card's title to open its chat.") + (cards.length ? cards.join("\n") : empty("Nothing needs you", "When a chat can't go on without your answer or your OK, it lands here."));
  page(res, { title: ib.counts.asks ? `${ib.counts.asks} need you` : "Needs you", body, who, ib, tab: "asks", url });
}

function todosPage(res, who, url) {
  const ib = box();
  const ctx = { token: who.token, back: "/m/todos" };
  const body = lead("What only you can do, and asks you moved here to come back to. Mark one done once it is; tap its title to open its chat.") + (ib.todos.length ? ib.todos.map((t) => todoCard(t, ctx)).join("\n") : empty("Nothing to do", "What a session leaves you to do, and asks you move here, wait until you tick them off."));
  page(res, { title: "To-dos", body, who, ib, tab: "todos", url });
}

const SINCE = ["3h", "8h", "24h", "3d"];

function activityPage(res, who, url) {
  const ib = box();
  const since = SINCE.includes(url.searchParams.get("since")) ? url.searchParams.get("since") : "24h";
  const titles = new Map();
  const title = (id) => (titles.has(id) ? titles.get(id) : titles.set(id, titleFor(id)).get(id));
  const rows = tasks
    .readEvents({ since: tasks.parseSince(since) })
    .reverse()
    .map((e) => {
      const inner = `<span class="when">${esc(clock(e.at))}</span><span class="what">${chip(e.name)} ${esc(clip(e.text || "", 300, "…"))}${e.taskId ? `<small>${esc(title(e.taskId))}</small>` : ""}</span>`;
      return e.taskId ? `<a class="act" href="/m/chat/${esc(e.taskId)}">${inner}</a>` : `<div class="act">${inner}</div>`;
    });
  const seg = `<nav class="seg">${SINCE.map((s) => `<a href="/m/activity?since=${s}"${s === since ? ' class="on"' : ""}>${s}</a>`).join("")}</nav>`;
  const body = lead("What happened across your sessions, newest first. Tap a row to open its chat.") + seg + (rows.length ? rows.join("\n") : empty("Quiet", `Nothing happened in the last ${since}.`));
  page(res, { title: "Activity", body, who, ib, tab: "activity", url, self: `/m/activity?since=${since}`, attrs: { "data-events": eventsStamp() } });
}

// What approving it does (memory.js `intent`).
const MEMORY_ACTIONS = { add: "New memory", update: "Update", delete: "Delete", merge: "Merge", index: "New index" };

function memoryPage(res, who, url) {
  const ib = box();
  const ctx = { token: who.token, back: "/m/memory" };
  const body = lead("Memories agents proposed. Every agent reads one once you approve it; edit it first if it needs it.") + (ib.memory.length ? ib.memory.map((m) => memoryCard(m, ctx)).join("\n") : empty("No memories to review", "When an agent proposes something to remember, it lands here."));
  page(res, { title: "Memory", body, who, ib, tab: "memory", url });
}

/** A proposal's whole file in a box: approve it as edited, or discard it. */
function memoryEditPage(res, who, projectId, name, { text: edited = null, err = "", url = null, status = 200 } = {}) {
  const ib = box();
  const p = projects.get(String(projectId || ""));
  let current = null;
  try {
    current = p ? memory.read(p.id, String(name || ""), true).text : null;
  } catch {}
  if (current === null) return page(res, { title: "Memory", body: empty("That proposal is gone", "It was approved or discarded already.") + `<div class="row"><a class="btn" href="/m/memory">Back to Memory</a></div>`, who, ib, tab: "memory", url, status: 404 });
  const ctx = { token: who.token, back: "/m/memory" };
  const body = `<h1>Edit memory</h1><p class="hint">${esc(`${p.name} · ${name}`)}. Approve saves it as you edited it, and every agent reads it from then on.</p>${err ? `<div class="flash err">${esc(err)}</div>` : ""}
${form(ctx, "/m/memory", { project: p.id, name, seen: sha(current).slice(0, 16) }, `<textarea name="text" class="code" rows="18" autocapitalize="off" autocorrect="off" spellcheck="false">${esc(edited === null ? current : edited)}</textarea><div class="row">${button("Discard", { name: "action", value: "discard", tone: "danger" })}${button("Approve as edited", { name: "action", value: "approve", tone: "primary" })}</div>`)}
<div class="row sub"><a class="btn small" href="/m/memory">Back to Memory</a></div>`;
  page(res, { title: "Edit memory", body, who, ib, tab: "memory", url, self: `/m/memory/edit?project=${encodeURIComponent(p.id)}&name=${encodeURIComponent(name)}`, status });
}

/** A chat's status as the app shows it: its words and its colour. */
const STATUS_TONE = { needs: "orange", progress: "yellow", review: "green", done: "blue" };
const statusChip = (status) => (LABELS[status] ? chip(LABELS[status], STATUS_TONE[status]) : "");

/** Every project's orchestrator (made on its first message), Default first. */
const orchestrators = () => projects.withRoot().map((p) => ({ id: projects.orchestratorId(p.id), name: p.name, run: store.runSummary(projects.orchestratorId(p.id)) }));

/** A message box to an orchestrator or any chat, then the orchestrators and the workers to open. */
function chatsPage(res, who, url, draft = {}) {
  const ib = box();
  const orch = orchestrators();
  const list = workers();
  const others = store.listRunSummaries().filter((s) => !s.archived && !projects.isOrchestrator(s.runId));
  const option = (id, label) => `<option value="${esc(id)}"${id === draft.to ? " selected" : ""}>${esc(clip(label, 80, "…"))}</option>`;
  const to = `<div class="to"><select name="run" id="to"><optgroup label="Orchestrators">${orch.map((o) => option(o.id, `${o.name}'s orchestrator`)).join("")}</optgroup><optgroup label="Chats">${others.map((s) => option(s.runId, titleFor(s.runId))).join("")}</optgroup></select></div>`;
  const compose = `<section class="card"><h2>Send a message</h2>${draft.err ? `<div class="flash err">${esc(draft.err)}</div>` : ""}${form({ token: who.token, back: "/m/chats" }, "/m/send", {}, `<label class="lbl" for="to">To</label>${to}<textarea name="text" rows="3" placeholder="Message">${esc(draft.text || "")}</textarea><div class="row">${button("Send", { tone: "primary" })}</div>`)}<p class="hint">It goes in as your next message there; a chat that's mid-turn gets it once that turn ends.</p></section>`;
  const orchRows = orch.map((o) => {
    const live = jobs.isRunning(o.id);
    const inner = `<div class="top">${chip("Orchestrator", live ? "blue" : "")}<span class="title">${esc(o.name)}</span><span class="ago">${esc(o.run ? ago(o.run.updatedAt) : "not started")}</span></div>`;
    return o.run ? `<a class="card" href="/m/chat/${esc(o.id)}">${inner}</a>` : `<div class="card">${inner}</div>`;
  });
  const rows = list.map(
    (t) => `<a class="card" href="/m/chat/${esc(t.id)}"><div class="top">${statusChip(t.chatStatus)}<span class="title">${esc(t.title)}</span><span class="ago">${esc(ago(t.updatedAt))}</span></div>
${t.tldr ? `<p class="muted">${esc(t.tldr)}${t.tldr.length >= 300 ? "…" : ""}</p>` : ""}${t.pr ? `<p class="hint">${esc(t.pr)}</p>` : ""}</a>`,
  );
  const body = `${compose}<h3>Orchestrators</h3>${orchRows.join("\n")}<h3>Workers</h3>${rows.length ? rows.join("\n") : empty("No workers", "Tasks you or an orchestrator start show up here.")}`;
  page(res, { title: "Chats", body, who, ib, tab: "chats", url, attrs: { "data-workers": workersStamp(list) }, self: "/m/chats", status: draft.status || 200 });
}

const AGENTS = { claude: "Claude", codex: "Codex", cursor: "Cursor", devin: "Devin" };

function turn(m) {
  if (m.role === "event") return `<p class="event">${esc(clip(String(m.text || "").replace(/\*\*/g, ""), 400, "…"))}</p>`;
  const who = m.role === "user" ? (m.by ? "Orchestrator" : "You") : m.role === "assistant" ? AGENTS[m.agent] || "Agent" : "Bridge";
  const steps = Array.isArray(m.steps) && m.steps.length ? ` · ${m.steps.length} step${m.steps.length === 1 ? "" : "s"}` : "";
  const state = m.state === "running" ? " · working…" : m.state === "stopped" ? " · stopped" : "";
  const body = clip(String(m.text || ""), m.role === "assistant" ? 8000 : 3000, "…");
  return `<div class="msg${m.role === "user" && !m.by ? " you" : ""}"><div class="who">${esc(who + steps + state)}</div>${body ? `<div class="body">${esc(body)}</div>` : ""}</div>`;
}

/** One chat: its report's TL;DR and PR, the last turns, what it waits on you for, and a box to message it. */
function chatPage(res, who, url, id, draft = {}) {
  const run = store.loadRun(id);
  const ib = box();
  if (!run) return page(res, { title: "Not found", body: empty("No such chat", "It may have been removed."), who, ib, tab: "chats", url, status: 404 });
  const ctx = { token: who.token, back: `/m/chat/${id}`, chat: id };
  const isTask = tasks.exists(id);
  const meta = isTask ? tasks.readMeta(id) || {} : {};
  const report = isTask ? tasks.readReport(id) : null;
  const pr = [report && report.parsed.fields.pr, meta.prUrl].find((u) => /^https?:\/\//.test(u || "")) || "";
  const live = jobs.isRunning(id);
  const status = projects.isOrchestrator(id) ? (live ? chip("working", "blue") : "") : statusChip((store.runSummary(id) || {}).status);
  const title = titleFor(id);
  const head = `<h1>${esc(title)}</h1><p>${status}${pr ? ` <a href="${esc(pr)}">Open the PR</a>` : ""}</p>${report && report.parsed.tldr ? `<p class="muted">${esc(report.parsed.tldr)}</p>` : ""}`;
  const turns = run.messages.filter((m) => m.text || m.role === "assistant").slice(-15).map(turn).join("\n");
  const asks = [...ib.asks.filter((a) => a.runId === id).map((a) => askCard(a, ctx)), ...ib.decisions.filter((d) => d.taskId === id).map((d) => decisionCard(d, ctx))].join("\n");
  const compose = `<section class="card">${draft.err ? `<div class="flash err">${esc(draft.err)}</div>` : ""}${form(ctx, "/m/send", { run: id }, `<textarea name="text" rows="3" placeholder="${esc(`Message ${clip(title, 60, "…")}`)}">${esc(draft.text || "")}</textarea><div class="row">${button("Send", { tone: "primary" })}</div>`)}<p class="hint">${live ? "A turn is running: this goes in once it ends." : "It starts the chat's next turn."}</p></section>`;
  page(res, { title, body: `${head}${turns || '<p class="hint">Nothing here yet.</p>'}${asks}${compose}`, who, ib, tab: "chats", url, attrs: { "data-run": id, "data-status": (store.runSummary(id) || {}).status || "" }, self: `/m/chat/${id}`, status: draft.status || 200 });
}

module.exports = { boot, status, setEnabled, newCode, revoke, stop, PORT };
