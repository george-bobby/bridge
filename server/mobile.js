/**
 * The approvals page: a listener of its own, off until Settings › Connect
 * turns it on, serving a few small pages to a browser on your network (an old
 * iPad's Safari 12 included). It lists what's waiting on you (permission
 * cards, live questions and plans, the Inbox's asks) and answers them with
 * plain HTML forms. Workers and their chats can be read there too.
 *
 * It is not a door to the API: it answers only /m, through the same
 * functions the API's routes call (jobs.answerAsk, harness.decide), and every
 * page but pairing needs a paired browser:
 *
 *   - Host must be an IP address or a local name (DNS rebinding), and a
 *     POST's Origin, when sent, the page's own;
 *   - a 6-digit code from Settings › Connect (POST /api/mobile/code, which
 *     sessions can't send; held in memory, never logged) works once, for 10
 *     minutes, and 5 wrong tries void it;
 *   - pairing sets a random cookie (HttpOnly, SameSite=Strict); mobile.json
 *     keeps only its hash, so reading the file pairs nobody; Settings revokes
 *     it, and 90 days unused ends it;
 *   - every form carries a CSRF token derived from that cookie.
 *
 * Every answer given here is logged in Activity (a `mobile` event). Plain
 * HTTP on your Wi-Fi: anyone on the network can read the pages as they go by
 * (docs/guide/mobile.md says so).
 */

const crypto = require("crypto");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const env = require("./env");
const store = require("./store");
const jobs = require("./jobs");
const tasks = require("./tasks");
const harness = require("./harness");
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
  return new Promise((resolve) => {
    const s = http.createServer((req, res) =>
      handle(req, res).catch((e) => {
        console.error(`approvals page ${req.method} ${req.url}:`, e.message);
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
    // Every interface: the iPad reaches it over the Wi-Fi. A port out of range throws here.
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
  for (const st of streams) st.res.end();
  streams.clear();
  if (!s) return Promise.resolve();
  return new Promise((resolve) => {
    s.close(() => resolve());
    for (const c of sockets) c.destroy();
  });
}

/** At startup: the page comes back on if it was on. */
function boot() {
  if (!read().enabled) return;
  start().then(() => error && console.error("approvals page:", error));
}

let localName;
/** This Mac's Bonjour name (`<name>.local`), as the iPad looks it up. */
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

/** Settings › Connect: the switch, where to open it, the paired browsers. Never the code or a token. */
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
  if (!server) throw new Error("turn the approvals page on first");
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
  for (const st of [...streams]) {
    if (st.device !== device) continue;
    st.res.end();
    streams.delete(st);
  }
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

const sessionCookie = (token) => `${COOKIE}=${token}; Path=/; Max-Age=${IDLE_DAYS * DAY}; HttpOnly; SameSite=Strict`;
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
  tasks.appendEvent({ taskId, name: "mobile", text: clip(`${device.name}: ${what}`.replace(/\s+/g, " "), 300, "…") });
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
      if (size > 65536) {
        reject(new Error("form too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

/** Where a form goes back to: one of these pages, never elsewhere. */
const backTo = (v) => (/^\/m(\/workers|\/chat\/[A-Za-z0-9._-]{1,80})?$/.test(String(v || "")) ? String(v) : "/m");

async function handle(req, res) {
  const url = new URL(req.url, "http://m");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  if (!localHost(req)) return text(res, 403, "Open this page by this Mac's IP address or .local name.");
  const post = req.method === "POST";
  if (!post && req.method !== "GET") return text(res, 405, "Not allowed.");
  if (post && !sameOrigin(req)) return text(res, 403, "Cross-origin request refused.");
  if (p === "/") return redirect(res, "/m");
  if (p !== "/m" && !p.startsWith("/m/")) return text(res, 404, "Not found.");
  const form = post ? await readForm(req) : null;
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
      return redirect(res, "/m", { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict` });
    }
    const act = p === "/m/answer" ? answer : p === "/m/decide" ? decide : null;
    if (!act) return text(res, 404, "Not found.");
    const back = backTo(form.get("back"));
    try {
      return redirect(res, `${back}?said=${encodeURIComponent(await act(form, who.device))}`);
    } catch (e) {
      return redirect(res, `${back}?err=${encodeURIComponent(clip(String(e.message || e), 200))}`);
    }
  }
  if (p === "/m") return queuePage(res, who, url);
  if (p === "/m/events") return stream(req, res, who.device);
  if (p === "/m/workers") return workersPage(res, who, url);
  const chat = /^\/m\/chat\/([A-Za-z0-9._-]{1,80})$/.exec(p);
  if (chat) return chatPage(res, who, url, chat[1]);
  return text(res, 404, "Not found.");
}

/** The code typed on the pairing page: right once, and a new browser is paired. */
function pair(req, res, form) {
  const typed = String(form.get("code") || "").replace(/\D/g, "");
  if (!code || code.expiresAt <= now()) {
    code = null;
    return pairPage(res, "No code is waiting. On your Mac, open Settings › Connect and click Show code.", 401);
  }
  if (!(typed.length === 6 && crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(code.value)))) {
    const left = CODE_TRIES - ++code.misses;
    if (left <= 0) {
      code = null;
      bus.broadcast("mobile", status());
    }
    return pairPage(res, left > 0 ? `That code doesn't match: ${left} ${left === 1 ? "try" : "tries"} left.` : "That code doesn't match, and it no longer works. Make a new one in Settings › Connect.", 401);
  }
  code = null;
  const token = crypto.randomBytes(32).toString("base64url");
  const device = { id: crypto.randomBytes(6).toString("hex"), name: deviceName(req.headers["user-agent"]), hash: sha(token), createdAt: now(), lastSeenAt: now(), ip: remote(req) };
  const s = read();
  save({ ...s, devices: [...s.devices, device] });
  record("", device, "paired with the approvals page");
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
  jobs.answerAsk(runId, askId, { behavior: allow ? "allow" : "deny", always: how === "always" && ask.always, message: allow ? "" : note });
  if (ask.tool === "ExitPlanMode") {
    record(runId, device, allow ? "approved the plan" : `sent the plan back${note ? `: ${note}` : ""}`);
    return allow ? "Plan approved: it builds now" : "Plan sent back";
  }
  const what = `${ask.display || ask.tool}: ${clip(ask.command || ask.summary, 120, "…")}`;
  record(runId, device, `${how === "always" ? "always allowed" : allow ? "allowed" : "denied"} ${what}`);
  return `${allow ? "Allowed" : "Denied"} ${ask.display || ask.tool}`;
}

/** An Inbox ask: answer it (an option, words, an approval, Resume) or dismiss it to Decisions. */
async function decide(form, device) {
  const id = String(form.get("id") || "");
  const d = /^[A-Za-z0-9-]+$/.test(id) ? tasks.openDecisions().find((x) => x.id === id) : null;
  if (!d) throw new Error("That one was already answered.");
  const action = form.get("action") === "dismiss" ? "dismiss" : "answer";
  const pick = String(form.get("pick") || "").trim();
  const note = String(form.get("note") || "").trim();
  const said = action === "dismiss" ? "" : pick && note ? `${pick}\n${note}` : pick || note;
  await harness.decide(id, { answer: said.slice(0, 8000), action });
  bus.broadcast("inbox", harness.inbox());
  const q = `"${clip(tasks.parseAsk(d.text).question, 100, "…")}"`;
  if (action === "dismiss") {
    record(d.taskId, device, `dismissed ${q}`);
    return "Dismissed to Decisions on your Mac";
  }
  const done = { resume: ["resumed the session", "Resumed"], digest: ["read the relay digest", "Got it"], action: [`approved ${q}`, "Approved"] }[d.kind] || [`answered ${q} with ${clip(said, 120, "…")}`, "Answer sent"];
  record(d.taskId, device, done[0]);
  return done[1];
}

/* ------------------------------------------------------------ live update */

/** What the queue holds: permission cards, live questions and plans, the Inbox's asks. */
function queue() {
  const box = harness.inbox();
  const live = jobs
    .liveAsks()
    .filter((a) => a.tool === "AskUserQuestion" || a.tool === "ExitPlanMode")
    .map((a) => ({ ...a, title: harness.titleOf(a.runId) }));
  const asks = [...box.permissions, ...live].sort((x, y) => x.askedAt - y.askedAt);
  const stamp = sha(JSON.stringify([asks.map((a) => a.askId), box.decisions.map((d) => [d.id, d.text])])).slice(0, 12);
  return { asks, decisions: box.decisions, count: asks.length + box.decisions.length, stamp };
}

const workers = () => harness.status().filter((t) => t.status !== "cleaned");
const workersStamp = (list = workers()) => sha(JSON.stringify(list.map((t) => [t.id, t.status, t.live, t.awaiting, t.tldr, t.pr]))).slice(0, 12);

const chats = new Set();
let timer = null;

function send(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${data}\n\n`);
  } catch {}
}

/** Each stream hears the queue's and the workers' stamps, then each change to them (against what it was last sent): a page whose stamp differs reloads. */
function stream(req, res, device) {
  res.writeHead(200, { ...HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
  res.write("retry: 5000\n\n");
  const st = { res, device: device.id, queue: queue().stamp, workers: workersStamp() };
  send(res, "queue", st.queue);
  send(res, "workers", st.workers);
  streams.add(st);
  const ping = setInterval(() => send(res, "ping", ""), 20000);
  const close = () => {
    clearInterval(ping);
    streams.delete(st);
  };
  req.on("close", close);
  res.on("error", close);
}

/** Every bus event (bus.listen): the ones that move the queue, the workers or a chat, coalesced. */
function changed(event, data) {
  if (!streams.size) return;
  if ((event === "message" || event === "run-updated") && data && data.runId) chats.add(String(data.runId));
  else if (!["inbox", "ask", "jobs", "runs", "outcome"].includes(event)) return;
  if (!timer) timer = setTimeout(flush, 400);
}

function flush() {
  timer = null;
  const stamps = { queue: queue().stamp, workers: workersStamp() };
  const ids = [...chats];
  chats.clear();
  for (const st of streams) {
    for (const key of ["queue", "workers"]) if (st[key] !== stamps[key]) send(st.res, key, (st[key] = stamps[key]));
    for (const id of ids) send(st.res, "chat", id);
  }
}

/* ----------------------------------------------------------------- render */

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function ago(t) {
  if (!t) return "";
  const s = Math.max(0, now() - t);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < DAY ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / DAY)}d ago`;
}

const chip = (label, tone = "") => `<span class="chip ${tone}">${esc(label)}</span>`;
const top = (label, tone, title, runId, at) =>
  `<div class="top">${chip(label, tone)}<a class="title" href="/m/chat/${esc(runId)}">${esc(title || runId)}</a><span class="ago">${esc(ago(at))}</span></div>`;
const note = (placeholder) => `<textarea name="note" rows="1" placeholder="${esc(placeholder)}"></textarea>`;
const button = (label, { name = "", value = "", tone = "" } = {}) => `<button type="submit"${tone ? ` class="${tone}"` : ""}${name ? ` name="${name}" value="${esc(value)}"` : ""}>${label}</button>`;

/** A POST form back to this server, with the CSRF token and where to come back to. */
function form(ctx, action, fields, inner) {
  const hidden = { csrf: csrf(ctx.token), back: ctx.back, ...fields };
  return `<form method="post" action="${action}">${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("")}${inner}</form>`;
}

function permissionCard(p, ctx) {
  const hint = p.always ? "Allow runs it once; Always allow also trusts the rules the agent proposed for calls like it." : "This call is gated by the harness policy; Allow runs it once.";
  const buttons = [button("Deny", { name: "behavior", value: "deny", tone: "danger" }), p.always ? button("Always allow", { name: "behavior", value: "always" }) : "", button("Allow", { name: "behavior", value: "allow", tone: "primary" })].join("");
  return `<section class="card hot">${top("Permission", "orange", p.title, p.runId, p.askedAt)}
<h2>Allow ${esc(p.display || p.tool)}?</h2><pre>${esc(p.command || p.summary)}</pre>
${p.description ? `<p class="muted">${esc(p.description)}</p>` : ""}${p.reason ? `<p class="warn">${esc(p.reason)}</p>` : ""}<p class="hint">${hint}</p>
${form(ctx, "/m/answer", { run: p.runId, ask: p.askId }, `${note("What to do instead (optional)")}<div class="row">${buttons}</div>`)}</section>`;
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
${form(ctx, "/m/answer", { run: a.runId, ask: a.askId }, `${body}<textarea name="note" rows="2" placeholder="Or answer in your own words"></textarea><div class="row">${button("Send", { tone: "primary" })}</div>`)}</section>`;
}

function planCard(a, ctx) {
  return `<section class="card hot">${top("Plan", "blue", a.title, a.runId, a.askedAt)}
<h2>Plan ready for review</h2><pre class="plan">${esc(a.plan)}</pre>
${form(ctx, "/m/answer", { run: a.runId, ask: a.askId }, `${note("What to change about the plan (optional)")}<div class="row">${button("Send back", { name: "behavior", value: "deny", tone: "danger" })}${button("Approve and build", { name: "behavior", value: "allow", tone: "primary" })}</div>`)}</section>`;
}

/** An Inbox ask, styled as the app's Inbox styles it (Inbox.swift AskStyle). */
function decisionCard(d, ctx) {
  const options = d.kind === "question" ? d.options || [] : [];
  const style =
    {
      action: ["Approval", "orange", "Approve sends the session to make this write; you see the exact payload once more before it goes out.", "Anything to add (optional)"],
      digest: ["Handled for you", "green", "What the orchestrator decided on its own while relay was on.", ""],
      resume: ["Stopped", "yellow", "The session stopped before it finished. Resume picks it up where it left off.", "Note for the session (optional)"],
    }[d.kind] || ["Question", "blue", "Your answer goes back to the session as its next message.", options.length ? "Or write your own answer" : "Your answer"];
  const [label, tone, hint, placeholder] = style;
  const picks = options.map((o) => `<button type="submit" class="opt${o.recommended ? " primary" : ""}" name="pick" value="${esc(`${o.key}) ${o.label}`)}"><b>${esc(o.key)})</b> ${esc(o.label)}${o.recommended ? "<small>Recommended</small>" : ""}</button>`).join("");
  const dismiss = button("Dismiss", { name: "action", value: "dismiss" });
  const controls =
    d.kind === "digest"
      ? button("Got it", { name: "action", value: "answer", tone: "primary" })
      : d.kind === "action"
        ? `${button("Decline", { name: "action", value: "dismiss", tone: "danger" })}${button("Approve", { name: "action", value: "answer", tone: "primary" })}`
        : d.kind === "resume"
          ? `${dismiss}${button("Resume", { name: "action", value: "answer", tone: "primary" })}`
          : `${dismiss}${button("Send", { name: "action", value: "answer", tone: options.length ? "" : "primary" })}`;
  return `<section class="card">${top(label, tone, d.title, d.taskId, d.createdAt)}
<h2>${esc(d.question || d.text)}</h2>${d.detail ? `<p class="muted pre">${esc(d.detail)}</p>` : ""}<p class="hint">${esc(hint)}</p>
${form(ctx, "/m/decide", { id: d.id }, `${picks}${placeholder ? note(placeholder) : ""}<div class="row">${controls}</div>`)}</section>`;
}

const askCard = (a, ctx) => (a.tool === "AskUserQuestion" ? questionCard(a, ctx) : a.tool === "ExitPlanMode" ? planCard(a, ctx) : permissionCard(a, ctx));

const CSS = `*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:#f2f2ef;color:#111;font:17px/1.45 -apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif}
header{position:-webkit-sticky;position:sticky;top:0;z-index:2;background:#111;color:#fff;display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;padding:6px 10px}
header a{color:#ddd;text-decoration:none;font-weight:600;padding:12px 14px;margin-right:4px;border-radius:10px}
header a.on{background:#fff;color:#111}
.count{display:inline-block;min-width:24px;padding:0 7px;margin-left:6px;border-radius:12px;background:#d35f00;color:#fff;font-size:15px;text-align:center}
.dot{margin-left:auto;width:12px;height:12px;border-radius:6px;background:#777}.dot.on{background:#3ccf5a}
main{max-width:760px;margin:0 auto;padding:6px 12px 30px}
.card{display:block;background:#fff;border:2px solid #d2d2cc;border-radius:14px;padding:14px 16px;margin:12px 0;color:#111;text-decoration:none}
.card.hot{border-color:#c25e00}
.top{display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;font-size:15px;color:#444}
.top .title{-webkit-flex:1;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin:0 10px;color:#222;text-decoration:none}
.ago{color:#555;white-space:nowrap}
.chip{display:inline-block;padding:2px 10px;border-radius:999px;font-size:14px;font-weight:700;color:#fff;background:#555;white-space:nowrap;vertical-align:middle}
.chip.orange{background:#b34f00}.chip.blue{background:#0b57d0}.chip.yellow{background:#7a5c00}.chip.green{background:#1b6e2d}.chip.red{background:#b3261e}
h1{font-size:26px;margin:24px 0 8px}h2{font-size:20px;line-height:1.3;margin:10px 0 6px}
p{margin:6px 0}.muted{color:#333;font-size:16px}.hint{color:#555;font-size:15px}.warn{color:#9a3d00;font-size:16px}.pre{white-space:pre-wrap;word-wrap:break-word}
pre{white-space:pre-wrap;word-wrap:break-word;background:#eeeee9;border-radius:8px;padding:10px 12px;margin:8px 0;font:15px/1.4 Menlo,Courier,monospace;max-height:55vh;overflow:auto;-webkit-overflow-scrolling:touch}
textarea,input[type=text],input[type=tel]{display:block;width:100%;font:18px -apple-system,Helvetica,Arial,sans-serif;padding:11px 12px;margin:10px 0 4px;border:2px solid #aaa;border-radius:10px;background:#fff;color:#111;-webkit-appearance:none}
.row{display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;margin:4px -5px 0}
button{-webkit-appearance:none;font:600 18px -apple-system,Helvetica,Arial,sans-serif;min-height:52px;padding:10px 18px;margin:5px;border-radius:12px;border:2px solid #777;background:#fff;color:#111;-webkit-flex:1 1 auto;flex:1 1 auto}
button.primary{background:#0b57d0;border-color:#0b57d0;color:#fff}
button.danger{border-color:#b3261e;color:#b3261e}
button.opt{display:block;width:100%;text-align:left;margin:8px 0}
button small,label.pick small{display:block;font-weight:400;font-size:15px;color:#444}
button.primary small{color:#dfe8fb}
button:disabled{opacity:.45}
button.link{min-height:0;border:0;padding:8px;margin:0;background:none;color:#0b57d0;font-weight:400;font-size:16px;text-decoration:underline}
label.pick{display:-webkit-flex;display:flex;-webkit-align-items:flex-start;align-items:flex-start;border:2px solid #c8c8c2;border-radius:12px;padding:12px;margin:8px 0;font-weight:600}
label.pick input{width:24px;height:24px;margin:0 12px 0 0;-webkit-flex:none;flex:none}
.flash{background:#1b6e2d;color:#fff;border-radius:12px;padding:12px 16px;margin:12px 0;font-weight:600}
.flash.err{background:#b3261e}
.stale{display:none;background:#0b57d0;color:#fff;border-radius:12px;padding:12px 16px;margin:12px 0;font-weight:600;text-decoration:none}
.empty{text-align:center;color:#444;padding:56px 10px}
.msg{background:#fff;border-radius:12px;padding:10px 14px;margin:10px 0;border:2px solid #e0e0da}
.msg.you{background:#e8effc;border-color:#c9d8f6}
.msg .who{font-size:14px;font-weight:700;color:#444;margin-bottom:2px}
.msg .body{white-space:pre-wrap;word-wrap:break-word}
.event{color:#555;font-size:15px;margin:8px 4px}
footer{max-width:760px;margin:0 auto;padding:0 16px 40px;color:#555;font-size:15px}
footer form{display:inline}
a{color:#0b57d0}`;

// ES5 for Safari 12: no arrows, optional chaining or flex gap. The stream says
// when the queue, the workers or this chat moved; the page reloads unless
// you're typing, then offers to.
const JS = `(function () {
  var b = document.body, run = b.getAttribute("data-run"), es = null, loaded = Date.now(), dot = document.getElementById("dot");
  if (location.search && window.history && history.replaceState) history.replaceState(null, "", location.pathname);
  function busy() {
    var a = document.activeElement, i, t = document.getElementsByTagName("textarea");
    if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT")) return true;
    for (i = 0; i < t.length; i++) if (t[i].value) return true;
    return document.querySelectorAll("input:checked").length > 0;
  }
  var waiting = false;
  function reload() {
    if (busy()) { document.getElementById("stale").style.display = "block"; return; }
    var wait = 3000 - (Date.now() - loaded);
    if (wait > 0) { if (!waiting) { waiting = true; setTimeout(function () { waiting = false; reload(); }, wait); } return; }
    location.replace(location.pathname);
  }
  function differs(key) { return function (e) { if (e.data !== b.getAttribute(key)) reload(); }; }
  function connect() {
    if (!window.EventSource || b.getAttribute("data-queue") === null) return;
    if (es) es.close();
    es = new EventSource("/m/events");
    es.onopen = function () { if (dot) dot.className = "dot on"; };
    es.onerror = function () { if (dot) dot.className = "dot"; };
    es.addEventListener("queue", differs("data-queue"));
    if (b.getAttribute("data-workers") !== null) es.addEventListener("workers", differs("data-workers"));
    if (run) es.addEventListener("chat", function (e) { if (e.data === run) reload(); });
  }
  connect();
  setInterval(function () {
    if (b.getAttribute("data-queue") === null) return;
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

/** One page: the header's tabs, a flash for what a form just did, the stream's stamps on <body>. */
function page(res, { title, body, who, q, tab = "", url = null, attrs = {}, status = 200 }) {
  const nonce = crypto.randomBytes(16).toString("base64");
  const said = url && url.searchParams.get("said");
  const err = url && url.searchParams.get("err");
  const flash = said ? `<div class="flash">${esc(said)}</div>` : err ? `<div class="flash err">${esc(err.charAt(0).toUpperCase() + err.slice(1))}</div>` : "";
  const nav = who
    ? `<header><a href="/m"${tab === "queue" ? ' class="on"' : ""}>Waiting${q.count ? `<span class="count">${q.count}</span>` : ""}</a><a href="/m/workers"${tab === "workers" ? ' class="on"' : ""}>Workers</a><span class="dot" id="dot"></span></header>`
    : "";
  const footer = who
    ? `<footer>Paired as ${esc(who.device.name)}. ${form({ token: who.token, back: "/m" }, "/m/forget", {}, '<button type="submit" class="link">Unpair this browser</button>')}</footer>`
    : "";
  const data = who ? { "data-queue": q.stamp, ...attrs } : {};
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
  const body = `<h1>Bridge</h1><p>Type the pairing code from Settings › Connect on your Mac. It works once, for 10 minutes.</p>
${err ? `<div class="flash err">${esc(err)}</div>` : ""}<form method="post" action="/m/pair"><input type="tel" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6-digit code" autofocus><div class="row">${button("Pair this browser", { tone: "primary" })}</div></form>`;
  page(res, { title: "Pair", body, status });
}

function queuePage(res, who, url) {
  const q = queue();
  const ctx = { token: who.token, back: "/m" };
  const cards = [...q.asks.map((a) => askCard(a, ctx)), ...q.decisions.map((d) => decisionCard(d, ctx))];
  const body = cards.length ? cards.join("\n") : `<div class="empty"><h2>You're all caught up</h2><p>When a session needs an answer or your OK, it shows up here.</p></div>`;
  page(res, { title: q.count ? `${q.count} waiting` : "Waiting", body, who, q, tab: "queue", url });
}

const STATUS_TONE = { working: "blue", "ready-for-review": "green", "needs-input": "orange", blocked: "orange", "worker-gone": "orange", "usage-limit": "orange", "idle-without-report": "orange" };

function workersPage(res, who, url) {
  const list = workers().sort((a, b) => b.live - a.live || (b.updatedAt || 0) - (a.updatedAt || 0));
  const rows = list.map(
    (t) => `<a class="card" href="/m/chat/${esc(t.id)}"><div class="top">${chip(t.live ? "working" : t.status || "idle", t.live ? "blue" : STATUS_TONE[t.status] || "")}${t.awaiting ? ` ${chip("waiting on you", "orange")}` : ""}<span class="title">${esc(t.title)}</span><span class="ago">${esc(ago(t.updatedAt))}</span></div>
${t.tldr ? `<p class="muted">${esc(t.tldr)}${t.tldr.length >= 300 ? "…" : ""}</p>` : ""}${t.pr ? `<p class="hint">${esc(t.pr)}</p>` : ""}</a>`,
  );
  const body = rows.length ? rows.join("\n") : `<div class="empty"><h2>No workers</h2><p>Tasks you or an orchestrator start show up here.</p></div>`;
  page(res, { title: "Workers", body, who, q: queue(), tab: "workers", url, attrs: { "data-workers": workersStamp(list) } });
}

const AGENTS = { claude: "Claude", codex: "Codex", cursor: "Cursor", devin: "Devin" };

function message(m) {
  if (m.role === "event") return `<p class="event">${esc(clip(String(m.text || "").replace(/\*\*/g, ""), 400, "…"))}</p>`;
  const who = m.role === "user" ? "You" : m.role === "assistant" ? AGENTS[m.agent] || "Agent" : "Bridge";
  const steps = Array.isArray(m.steps) && m.steps.length ? ` · ${m.steps.length} step${m.steps.length === 1 ? "" : "s"}` : "";
  const state = m.state === "running" ? " · working…" : m.state === "stopped" ? " · stopped" : "";
  const body = clip(String(m.text || ""), m.role === "assistant" ? 8000 : 3000, "…");
  return `<div class="msg${m.role === "user" ? " you" : ""}"><div class="who">${esc(who + steps + state)}</div>${body ? `<div class="body">${esc(body)}</div>` : ""}</div>`;
}

/** One chat, read-only: its report's TL;DR and PR, the last turns, and what it waits on you for. */
function chatPage(res, who, url, id) {
  const run = store.loadRun(id);
  const q = queue();
  if (!run) return page(res, { title: "Not found", body: `<div class="empty"><h2>No such chat</h2></div>`, who, q, url, status: 404 });
  const ctx = { token: who.token, back: `/m/chat/${id}` };
  const isTask = tasks.exists(id);
  const meta = isTask ? tasks.readMeta(id) || {} : {};
  const report = isTask ? tasks.readReport(id) : null;
  const pr = [report && report.parsed.fields.pr, meta.prUrl].find((u) => /^https?:\/\//.test(u || "")) || "";
  const live = jobs.isRunning(id);
  const status = live ? chip("working", "blue") : meta.status ? chip(meta.status, STATUS_TONE[meta.status] || "") : "";
  const head = `<h1>${esc(harness.titleOf(id))}</h1><p>${status}${pr ? ` <a href="${esc(pr)}">Open the PR</a>` : ""}</p>${report && report.parsed.tldr ? `<p class="muted">${esc(report.parsed.tldr)}</p>` : ""}`;
  const turns = run.messages.filter((m) => m.text || m.role === "assistant").slice(-15).map(message).join("\n");
  const asks = [...q.asks.filter((a) => a.runId === id).map((a) => askCard(a, ctx)), ...q.decisions.filter((d) => d.taskId === id).map((d) => decisionCard(d, ctx))].join("\n");
  page(res, { title: harness.titleOf(id), body: `${head}${turns || '<p class="hint">Nothing here yet.</p>'}${asks}`, who, q, url, attrs: { "data-run": id } });
}

module.exports = { boot, status, setEnabled, newCode, revoke, stop, PORT };
