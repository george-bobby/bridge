/**
 * The request handler's gate: loopback Host (DNS rebinding), this server's own
 * Origin, Sec-Fetch-Site for browsers that send no Origin, and the body cap.
 * A real server on a scratch data dir.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-http-")));
const PORT = 24500 + Math.floor(Math.random() * 500);
let server;
/** Everything the server printed: a config's keys must never show up here. */
let logged = "";

// A chat from before the server kept seen times (data/seen.json): its run file carried its own `seenAt`.
const writeRun = (id, updatedAt, seenAt) => {
  fs.mkdirSync(path.join(tmp, "data", "runs"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "data", "runs", `${id}.json`), JSON.stringify({ runId: id, who: id, createdAt: updatedAt, updatedAt, ...(seenAt ? { seenAt } : {}), action: "done", messages: [{ id: "m1", role: "assistant", text: "done", state: "done", ts: updatedAt }] }));
};

test.before(async () => {
  const t = Math.floor(Date.now() / 1000);
  writeRun("earlier", t - 600, t - 500);
  writeRun("unread", t - 600, t - 700);
  writeRun("unopened", t - 600);
  server = spawn(process.execPath, [path.join(__dirname, "..", "server")], {
    env: { ...process.env, BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_PORT: String(PORT), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_MCP_HOME: path.join(tmp, "home"), CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"), CLAUDE_BIN: path.join(__dirname, "stub.js"), PORT: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const out of [server.stdout, server.stderr]) out.on("data", (d) => (logged += d));
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (await fetch(`http://127.0.0.1:${PORT}/api/state`).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});

test.after(() => {
  if (server) server.kill("SIGTERM"); // the exact PID this test started
  fs.rmSync(tmp, { recursive: true, force: true });
});

function request(p, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: p, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", () => resolve({ status: 0, text: "" }));
    req.end(body);
  });
}

test("BRIDGE_PORT is the port; a stray PORT in the environment is ignored", async () => {
  assert.strictEqual((await request("/api/state")).status, 200);
});

test("a foreign Host is refused, reads included", async () => {
  for (const host of ["evil.example", `evil.example:${PORT}`, "127.0.0.1.evil.example"]) {
    const r = await request("/api/state", { headers: { Host: host } });
    assert.strictEqual(r.status, 403, host);
    assert.match(r.text, /loopback only/);
  }
  assert.strictEqual((await request("/api/state", { headers: { Host: `localhost:${PORT}` } })).status, 200);
});

test("only this server's own Origin may call it", async () => {
  for (const origin of ["http://evil.example", "http://localhost:3000", `http://localhost:${PORT}.evil.example`, "null"]) {
    assert.strictEqual((await request("/api/state", { headers: { Origin: origin } })).status, 403, origin);
    assert.strictEqual((await request("/api/runs/x/seen", { method: "POST", headers: { Origin: origin } })).status, 403, origin);
  }
  assert.strictEqual((await request("/api/state", { headers: { Origin: `http://127.0.0.1:${PORT}` } })).status, 200);
});

test("without an Origin, a browser's Sec-Fetch-Site must be same-origin", async () => {
  // `none` is a browser opening an address of its own: a link to a refreshing GET, clicked anywhere.
  for (const site of ["cross-site", "same-site", "none"]) assert.strictEqual((await request("/api/sources/ports", { headers: { "Sec-Fetch-Site": site } })).status, 403, site);
  assert.strictEqual((await request("/api/state", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 200);
  assert.strictEqual((await request("/api/state")).status, 200, "a program sends no Sec-Fetch headers at all");
});

test("a body over the cap is refused and the server stays up", async () => {
  const r = await request("/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "x".repeat(3e6) }) });
  assert.notStrictEqual(r.status, 200);
  assert.strictEqual((await request("/api/state")).status, 200);
});

test("a malformed id costs that request only", async () => {
  assert.strictEqual((await request("/api/runs/%E0%A4%A")).status, 500);
  assert.strictEqual((await request("/api/state")).status, 200);
});

test("half an emoji in a transcript never reaches the app as a lone surrogate", async () => {
  const half = "needle 😀".slice(0, 8);
  const dir = path.join(tmp, "data", "runs");
  fs.mkdirSync(dir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(dir, "cut.json"), JSON.stringify({ runId: "cut", who: half, text: half, createdAt: now, updatedAt: now, messages: [{ id: "m1", role: "assistant", text: half, state: "done", ts: now }] }));
  const lone = /(?<!\\)(\\\\)*\\ud[89a-f][0-9a-f]{2}/i;
  for (const p of ["/api/runs/cut", "/api/runs", "/api/search?q=needle"]) {
    const r = await request(p);
    assert.strictEqual(r.status, 200, p);
    assert.ok(r.text.includes("needle"), p);
    assert.doesNotMatch(r.text, lone, p);
  }
});

test("Settings › Agents › Config: read, save what parses, refuse the rest, keep an outside change, log nothing", async () => {
  const at = "/api/customize/config/claude";
  const body = (r) => JSON.parse(r.text);
  const post = (b) => request(at, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  const read = body(await request(at));
  assert.deepStrictEqual([read.ok, read.format, read.path], [true, "json", path.join(tmp, "home", ".claude", "settings.json")]);
  const saved = body(await post({ text: '{ "env": { "API_TOKEN": "sk-live-41" } }\n', version: read.version }));
  assert.strictEqual(saved.saved, true);
  const file = path.join(tmp, "home", ".claude", "settings.json");
  assert.strictEqual(fs.readFileSync(file, "utf8"), '{ "env": { "API_TOKEN": "sk-live-41" } }\n');

  const bad = await post({ text: '{ "env": { "API_TOKEN": sk-live-42 } }', version: saved.version });
  assert.strictEqual(bad.status, 400);
  assert.match(body(bad).error, /line 1, column 25/);
  assert.ok(!bad.text.includes("sk-live"), "the error never quotes the file");

  fs.writeFileSync(file, '{ "model": "sonnet" }\n'); // Claude Code rewrote it meanwhile
  const stale = body(await post({ text: '{ "model": "haiku" }\n', version: saved.version }));
  assert.deepStrictEqual([stale.saved, stale.conflict], [false, true]);
  assert.strictEqual(fs.readFileSync(file, "utf8"), '{ "model": "sonnet" }\n');
  assert.strictEqual(body(await post({ text: '{ "model": "haiku" }\n', version: stale.version })).saved, true, "saved over what's there now, once the app keeps its own");

  assert.strictEqual(body(await request("/api/customize/config/codex")).format, "toml");
  // Settings › Agents' updates: every agent's row; an agent Bridge doesn't run is a 404.
  const ups = body(await request("/api/agents/upgrades"));
  assert.deepStrictEqual([ups.ok, ups.on, ups.agents.map((a) => a.id)], [true, true, ["claude", "codex", "cursor", "devin"]]);
  assert.strictEqual((await request("/api/agents/upgrades/install", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"agent":"vim"}' })).status, 404);
  assert.strictEqual((await request("/api/agents/upgrades/restart", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404, "a restart names its agent");
  assert.strictEqual((await request("/api/customize/config/shared")).status, 404);
  assert.ok(!logged.includes("sk-live"), "nothing of the file reaches the server's log");
});

test("a chat's end comes with the stamp the app holds and `same` after it; opening it never rewrites it", async () => {
  const dir = path.join(tmp, "data", "runs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "big.json");
  const now = Math.floor(Date.now() / 1000);
  const write = (text) => fs.writeFileSync(file, JSON.stringify({ runId: "big", who: "big", createdAt: now, updatedAt: now, messages: [{ id: "m1", role: "assistant", text, state: "done", ts: now }] }));
  write("first");
  const get = async (q = "") => JSON.parse((await request(`/api/runs/big?rows=60${q}`)).text);
  const page = await get();
  assert.strictEqual(page.run.messages[0].text, "first");
  assert.ok(page.stamp, "the answer carries the file's stamp");
  const same = await get(`&have=${encodeURIComponent(page.stamp)}`);
  assert.deepStrictEqual([same.same, same.run, typeof same.seq], [true, undefined, "number"]);
  const before = fs.statSync(file);
  const origin = { method: "POST", headers: { Origin: `http://127.0.0.1:${PORT}` } };
  assert.strictEqual((await request("/api/runs/big/seen", origin)).status, 200);
  assert.strictEqual((await request("/api/runs/big/seen", origin)).status, 200);
  const after = fs.statSync(file);
  assert.deepStrictEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], "seen leaves the run file alone");
  assert.strictEqual((await get(`&have=${encodeURIComponent(page.stamp)}`)).same, true);
  write("second");
  const changed = await get(`&have=${encodeURIComponent(page.stamp)}`);
  assert.strictEqual(changed.run.messages[0].text, "second");
  assert.notStrictEqual(changed.stamp, page.stamp);
});

test("a long chat comes a page at a time: its end with the whole chat's prompts, then older pages by message id", async () => {
  const dir = path.join(tmp, "data", "runs");
  fs.mkdirSync(dir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const todo = (todos, merge) => ({ kind: "tool", name: "TodoWrite", raw: JSON.stringify(merge ? { todos, merge } : { todos }) });
  const messages = [];
  for (let i = 0; i < 40; i++) {
    messages.push({ id: `u${i}`, role: "user", text: `prompt ${i} with a } and a "quote"`, ts: now + i });
    const steps = [{ kind: "text", text: `reply ${i}` }, { kind: "tool", name: "Bash", detail: "ls" }];
    if (i === 3) steps.push(todo([{ content: "old plan", status: "pending" }]));
    if (i === 10) steps.push(todo([{ id: "a", content: "write it", status: "pending" }]));
    if (i === 30) steps.push(todo([{ id: "a", status: "completed" }], true));
    messages.push({ id: `a${i}`, role: "assistant", text: "", state: "done", steps, ...(i === 5 ? { tasks: [{ id: "t1", type: "agent", status: "completed" }] } : {}), ts: now + i });
  }
  // Indented like the demo's files: the byte scan reads both.
  fs.writeFileSync(path.join(dir, "long.json"), JSON.stringify({ runId: "long", who: "long", createdAt: now, updatedAt: now, messages, kind: "task" }, null, 1));
  const page = JSON.parse((await request("/api/runs/long?rows=20")).text);
  assert.strictEqual(page.total, 80);
  assert.strictEqual(page.from, 80 - page.run.messages.length);
  assert.ok(page.from > 60 && page.from < 75, `about 20 rows: from ${page.from}`);
  assert.deepStrictEqual(page.run.messages.map((m) => m.id), messages.slice(page.from).map((m) => m.id));
  assert.strictEqual(page.run.kind, "task", "the run's own fields come along, the ones after `messages` too");
  assert.deepStrictEqual(page.prompts.map((p) => p.i), messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0), "every prompt in the chat");
  assert.strictEqual(page.prompts[1].text, 'prompt 1 with a } and a "quote"');
  assert.deepStrictEqual(page.plan.map((c) => c.i), [21, 61], "the to-do calls a replay needs: the last full list on");
  assert.deepStrictEqual(page.tasks.map((t) => [t.i, t.task.id]), [[11, "t1"]]);
  const older = JSON.parse((await request(`/api/runs/long?before=${page.run.messages[0].id}&rows=20`)).text);
  assert.deepStrictEqual(older.messages.map((m) => m.id), messages.slice(older.from, page.from).map((m) => m.id));
  assert.ok(older.from < page.from);
  const jump = JSON.parse((await request(`/api/runs/long?before=${page.run.messages[0].id}&count=${page.from}`)).text);
  assert.deepStrictEqual([jump.from, jump.messages.length], [0, page.from]);
  assert.strictEqual(JSON.parse((await request("/api/runs/long?before=nope&rows=20")).text).gone, true);
  // Tool calls fold in the app, so a page counts a run of them as one row.
  const busy = Array.from({ length: 30 }, (_, i) => ({ id: `b${i}`, role: "assistant", state: "done", ts: now + i, steps: [...Array.from({ length: 10 }, (_, k) => (k % 2 ? { kind: "tool", name: "Bash", detail: "ls", ok: true } : { kind: "thinking", text: "next" })), { kind: "text", text: `reply ${i}` }] }));
  fs.writeFileSync(path.join(dir, "busy.json"), JSON.stringify({ runId: "busy", who: "busy", createdAt: now, updatedAt: now, messages: busy }));
  const folded = JSON.parse((await request("/api/runs/busy?rows=20")).text);
  assert.strictEqual(folded.run.messages.length, 7, "three rows a reply (itself, its fold, its words), not twelve");
  const whole = JSON.parse((await request("/api/runs/long")).text);
  assert.deepStrictEqual([whole.run.messages.length, whole.from, whole.stamp], [80, undefined, undefined], "no `rows`: the whole run, as Paseo reads it");
});

test("the first boot takes each chat's seen time from its run; one that ends later lights until opened", async () => {
  const unread = async (id) => JSON.parse((await request("/api/runs")).text).runs.find((r) => r.runId === id).unread;
  assert.strictEqual(await unread("earlier"), false, "seen after its last update: no dot");
  assert.strictEqual(await unread("unread"), true, "updated after it was last seen: still unread");
  assert.strictEqual(await unread("unopened"), true, "never opened: unread, as before seen times");
  assert.ok(JSON.parse(fs.readFileSync(path.join(tmp, "data", "seen.json"), "utf8")).earlier > 0);
  writeRun("later", Math.floor(Date.now() / 1000) + 5);
  assert.strictEqual(await unread("later"), true, "something new since boot");
  assert.strictEqual((await request("/api/runs/later/seen", { method: "POST", headers: { Origin: `http://127.0.0.1:${PORT}` } })).status, 200);
  assert.strictEqual(await unread("later"), true, "an update stamped after the open is still new");
  writeRun("later", Math.floor(Date.now() / 1000) - 5);
  assert.strictEqual(await unread("later"), false, "opened after its last update: read");
});
