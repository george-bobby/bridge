/**
 * The approvals page (server/mobile.js): off until switched on, pairing by a
 * one-time code with a capped number of tries, the cookie and CSRF token on
 * every write, and its forms answering a live permission card and an Inbox
 * question. A real server on a scratch data dir, with the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mobile-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 48400 + Math.floor(Math.random() * 600);
const MOBILE = PORT + 700;
const API = `http://127.0.0.1:${PORT}`;
const IPAD = "Mozilla/5.0 (iPad; CPU OS 12_5_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1.2 Mobile/15E148 Safari/604.1";
let server;

const git = (args) => execFileSync("git", args, { cwd: REPO, stdio: ["ignore", "pipe", "pipe"] });

test.before(async () => {
  fs.mkdirSync(REPO, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  git(["add", "."]);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
  server = spawn(process.execPath, [path.join(__dirname, "..", "server")], {
    env: { ...process.env, BRIDGE_DATA_DIR: DATA, BRIDGE_PORT: String(PORT), BRIDGE_MOBILE_PORT: String(MOBILE), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_MCP_HOME: path.join(tmp, "home"), CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"), CLAUDE_BIN: path.join(__dirname, "stub.js"), BRANCH_PREFIX: "test" },
    stdio: "ignore",
  });
  await waitFor(() => fetch(`${API}/api/state`).then((r) => r.ok).catch(() => false), 10000, "server up");
  await api("POST", "/api/projects", { path: REPO });
});

test.after(() => {
  if (server) server.kill("SIGTERM"); // the exact PID this test started
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function waitFor(fn, ms = 15000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}

/** A request to the approvals page as a browser on the network makes it. */
function page(p, { method = "GET", form = null, cookie = "", headers = {} } = {}) {
  const body = form ? new URLSearchParams(form).toString() : undefined;
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port: MOBILE, path: p, method, headers: { Host: `192.168.1.20:${MOBILE}`, "User-Agent": IPAD, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...headers } },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on("error", (e) => resolve({ status: 0, headers: {}, text: e.code }));
    req.end(body);
  });
}

const field = (html, name) => (new RegExp(`name="${name}" value="([^"]*)"`).exec(html) || [])[1] || "";
const unesc = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const code = async () => (await api("POST", "/api/mobile/code")).code;
let cookie = "";

test("off by default: nothing listens, and no code is made", async () => {
  const s = await api("GET", "/api/mobile");
  assert.deepEqual([s.enabled, s.listening, s.port], [false, false, MOBILE]);
  assert.equal((await page("/m")).status, 0, "connection refused");
  assert.equal((await api("POST", "/api/mobile/code")).status, 400);
});

test("on: only /m, by an IP or local name, and nothing but the pairing page without a cookie", async () => {
  const on = await api("POST", "/api/mobile", { enabled: true });
  assert.equal(on.listening, true);
  assert.ok(on.addresses.every((a) => a.endsWith(`:${MOBILE}/m`)));
  assert.match((await page("/m")).text, /name="code"/);
  assert.equal((await page("/")).headers.location, "/m");
  assert.equal((await page("/api/state")).status, 404, "the API isn't served here");
  assert.equal((await page("/m/workers")).headers.location, "/m");
  assert.equal((await page("/m/events")).status, 401);
  assert.equal((await page("/m/answer", { method: "POST", form: { run: "x", ask: "y", behavior: "allow" } })).status, 401);
  for (const host of ["evil.example", `evil.example:${MOBILE}`, `192.168.1.20:${MOBILE + 1}`]) assert.equal((await page("/m", { headers: { Host: host } })).status, 403, host);
  for (const host of [`localhost:${MOBILE}`, `mac.local:${MOBILE}`, `[fe80::1]:${MOBILE}`]) assert.equal((await page("/m", { headers: { Host: host } })).status, 200, host);
  for (const origin of ["http://evil.example", "null"]) assert.equal((await page("/m/pair", { method: "POST", form: { code: "123456" }, headers: { Origin: origin } })).status, 403, origin);
  assert.match((await page("/m")).headers["referrer-policy"], /^same-origin$/, "no-referrer would make the page's own forms post `Origin: null`");
});

test("a code pairs once; five wrong tries void it; the file keeps only a hash", async () => {
  assert.match((await page("/m/pair", { method: "POST", form: { code: "123456" } })).text, /No code is waiting/);
  const first = await code();
  const wrong = String((Number(first) + 1) % 1e6).padStart(6, "0");
  for (let left = 4; left >= 1; left--) assert.match(unesc((await page("/m/pair", { method: "POST", form: { code: wrong } })).text), new RegExp(`${left} tr(y|ies) left`));
  assert.match(unesc((await page("/m/pair", { method: "POST", form: { code: wrong } })).text), /no longer works/);
  assert.equal((await page("/m/pair", { method: "POST", form: { code: first } })).status, 401, "the voided code is gone");

  const good = await code();
  assert.equal((await api("GET", "/api/mobile")).code !== null, true);
  const r = await page("/m/pair", { method: "POST", form: { code: good } });
  assert.equal(r.status, 303);
  const set = String(r.headers["set-cookie"]);
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  cookie = set.split(";")[0];
  assert.equal((await page("/m/pair", { method: "POST", form: { code: good } })).status, 401, "it works once");

  const s = await api("GET", "/api/mobile");
  assert.equal(s.code, null);
  assert.deepEqual(s.devices.map((d) => d.name), ["iPad Safari"]);
  const stored = fs.readFileSync(path.join(DATA, "mobile.json"), "utf8");
  assert.ok(!stored.includes(cookie.split("=")[1]), "no token on disk");
  assert.ok(!JSON.stringify(s).includes(cookie.split("=")[1]), "nor in the API");
  assert.match((await page("/m", { cookie })).text, /You're all caught up/);
});

test("a permission card is answered from the page, with the CSRF token, and logged in Activity", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "ticket write", brief: "stub:ask\nstub:report=ready-for-review" });
  assert.equal(t.ok, true, t.error);
  const html = await waitFor(async () => {
    const r = await page("/m", { cookie });
    return r.text.includes("gh issue create --title stub") && r.text;
  }, 10000, "the card");
  const form = { run: field(html, "run"), ask: field(html, "ask"), behavior: "allow", back: "/m" };
  assert.equal(form.run, t.taskId);
  assert.equal((await page("/m/answer", { method: "POST", cookie, form })).status, 403, "no CSRF token");
  assert.equal((await page("/m/answer", { method: "POST", cookie, form: { ...form, csrf: "0".repeat(32) } })).status, 403, "a wrong one");
  assert.equal((await page("/m/answer", { method: "POST", cookie, form: { ...form, csrf: field(html, "csrf") }, headers: { Origin: "http://evil.example" } })).status, 403, "a foreign Origin");
  const ok = await page("/m/answer", { method: "POST", cookie, form: { ...form, csrf: field(html, "csrf") }, headers: { Origin: `http://192.168.1.20:${MOBILE}` } });
  assert.equal(ok.headers.location, "/m?said=Allowed%20Bash");
  await waitFor(async () => (await api("GET", `/api/tasks/${t.taskId}`)).meta.status === "ready-for-review", 15000, "the worker went on");
  assert.match(JSON.stringify((await api("GET", `/api/runs/${t.taskId}`)).run.messages), /answer: allow/);
  const again = await page("/m/answer", { method: "POST", cookie, form: { ...form, csrf: field(html, "csrf") } });
  assert.match(decodeURIComponent(again.headers.location), /already answered/);
  const events = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.name === "mobile").map((e) => e.text);
  assert.ok(events.includes("iPad Safari: allowed Bash: gh issue create --title stub"), events.join("\n"));
});

test("an Inbox question is answered with an option and words; the worker hears both", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "rate limit", brief: "stub:report=needs-input\nstub:question=Which rate limit?\\nA) Per user (recommended)\\nB) Per IP" });
  const html = await waitFor(async () => {
    const r = await page("/m", { cookie });
    return r.text.includes("Which rate limit?") && r.text;
  }, 10000, "the question");
  assert.match(html, /class="opt primary" name="pick" value="A\) Per user"/);
  const r = await page("/m/decide", { method: "POST", cookie, form: { csrf: field(html, "csrf"), id: field(html, "id"), pick: "B) Per IP", note: "and log it" } });
  assert.equal(r.headers.location, "/m?said=Answer%20sent");
  await waitFor(async () => JSON.stringify((await api("GET", `/api/runs/${t.taskId}`)).run.messages).includes("B) Per IP\\nand log it"), 10000, "the answer reached the worker");
  assert.ok(!(await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === t.taskId && /rate limit/.test(d.text)));
});

test("a port the listener can't take is an error in Settings, not a server that won't start", async () => {
  const data = path.join(tmp, "bad-port");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "mobile.json"), JSON.stringify({ enabled: true, devices: [] }));
  const port = PORT + 350;
  const other = spawn(process.execPath, [path.join(__dirname, "..", "server")], {
    env: { ...process.env, BRIDGE_DATA_DIR: data, BRIDGE_PORT: String(port), BRIDGE_MOBILE_PORT: "70000", BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_MCP_HOME: path.join(tmp, "home"), CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"), CLAUDE_BIN: path.join(__dirname, "stub.js") },
    stdio: "ignore",
  });
  try {
    const s = await waitFor(() => fetch(`http://127.0.0.1:${port}/api/mobile`).then((r) => r.json()).catch(() => null), 10000, "the server up with a bad port");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(other.exitCode, null, "still running");
    assert.deepEqual([s.enabled, s.listening], [true, false]);
    assert.match(s.error, /isn't a port/);
  } finally {
    other.kill("SIGTERM"); // the exact PID this test started
  }
});

test("workers and a chat read back; revoke and off end the pairing", async () => {
  const w = await page("/m/workers", { cookie });
  assert.match(w.text, /ticket write/);
  const id = /href="\/m\/chat\/([^"]+)"/.exec(w.text)[1];
  assert.equal((await page(`/m/chat/${id}`, { cookie })).status, 200);
  assert.equal((await page("/m/chat/..%2Fconfig", { cookie })).status, 404);

  const device = (await api("GET", "/api/mobile")).devices[0];
  assert.equal((await api("POST", "/api/mobile/revoke", { id: device.id })).devices.length, 0);
  assert.match((await page("/m", { cookie })).text, /name="code"/, "back to pairing");
  assert.equal((await api("POST", "/api/mobile", { enabled: false })).listening, false);
  assert.equal((await page("/m")).status, 0);
});
