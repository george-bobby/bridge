/**
 * The browser Inbox (server/mobile.js): off until switched on, pairing by a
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
const { execFileSync } = require("child_process");
const { waitFor, client, startServer, stopServer, initRepo } = require("./scratch");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mobile-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 26400 + Math.floor(Math.random() * 600);
const MOBILE = PORT + 700;
const API = `http://127.0.0.1:${PORT}`;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
let server;
const api = client(API);

const git = (args) => execFileSync("git", args, { cwd: REPO, stdio: ["ignore", "pipe", "pipe"] });

test.before(async () => {
  initRepo(REPO);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  server = await startServer({ ...process.env, BRIDGE_DATA_DIR: DATA, BRIDGE_PORT: String(PORT), BRIDGE_MOBILE_PORT: String(MOBILE), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_MCP_HOME: path.join(tmp, "home"), CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"), CLAUDE_BIN: path.join(__dirname, "stub.js"), BRANCH_PREFIX: "test" });
  await api("POST", "/api/projects", { path: REPO });
});

test.after(async () => {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
});



/** A request to the browser Inbox as a browser on the network makes it. */
function page(p, { method = "GET", form = null, cookie = "", headers = {} } = {}) {
  const body = form ? new URLSearchParams(form).toString() : undefined;
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port: MOBILE, path: p, method, headers: { Host: `192.168.1.20:${MOBILE}`, "User-Agent": UA, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...headers } },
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
  cookie = set.split(";")[0];
  assert.equal((await page("/m/pair", { method: "POST", form: { code: good } })).status, 401, "it works once");

  const s = await api("GET", "/api/mobile");
  assert.equal(s.code, null);
  assert.deepEqual(s.devices.map((d) => d.name), ["Windows Firefox"]);
  const stored = fs.readFileSync(path.join(DATA, "mobile.json"), "utf8");
  assert.ok(!stored.includes(cookie.split("=")[1]), "no token on disk");
  assert.ok(!JSON.stringify(s).includes(cookie.split("=")[1]), "nor in the API");
  assert.match(unesc((await page("/m", { cookie })).text), /Nothing needs you/);
});

// A strict WebKit cookie jar (WebKit bug 228261): a cookie with any SameSite is never sent to a host whose
// TLD isn't on its list, `.local` and IPs included; without SameSite it is.
const strictJar = (setCookie) => (/;\s*SameSite=/i.test(setCookie) ? "" : setCookie.split(";")[0]);

test("a browser with a strict cookie jar stays paired: it pairs at mac.local, follows the redirect and sends the cookie", async () => {
  const host = { Host: `mac.local:${MOBILE}` };
  const r = await page("/m/pair", { method: "POST", form: { code: await code() }, headers: host });
  assert.equal(r.status, 303);
  const jar = strictJar(String(r.headers["set-cookie"]));
  assert.ok(jar, "the jar keeps the cookie for this host");
  const next = await page(r.headers.location, { cookie: jar, headers: host });
  assert.match(unesc(next.text), /Nothing needs you/, "the page after pairing is the Inbox, not the code again");
  assert.ok(!/name="code"/.test(next.text));
  assert.equal(strictJar(String(next.headers["set-cookie"])), jar, "and each page re-sends it as the jar keeps it");
  const dev = (await api("GET", "/api/mobile")).devices.at(-1);
  await api("POST", "/api/mobile/revoke", { id: dev.id });
});

test("a permission card is answered from the page, with the CSRF token, and logged in Activity", async () => {
  // Outside Bypass: on it nothing waits for a card.
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "ticket write", brief: "stub:ask\nstub:report=ready-for-review", mode: "acceptEdits" });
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
  assert.ok(events.includes("Windows Firefox: allowed Bash: gh issue create --title stub"), events.join("\n"));
});

test("a Slack post's card shows its text in a box to edit; Send sends the box, its line breaks as the agent's", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "slack post", brief: "stub:ask=slack\nstub:report=ready-for-review", mode: "acceptEdits" });
  assert.equal(t.ok, true, t.error);
  const html = await waitFor(async () => {
    const r = await page("/m", { cookie });
    return r.text.includes("Shipped the export fix") && r.text;
  }, 10000, "the card");
  assert.match(html, /<h2>Send to C123, in a thread\?<\/h2>/);
  assert.match(html, /<textarea name="text" rows="6">Shipped the export fix<\/textarea>/);
  const form = { csrf: field(html, "csrf"), run: field(html, "run"), ask: field(html, "ask"), back: "/m", behavior: "allow" };
  assert.match(decodeURIComponent((await page("/m/answer", { method: "POST", cookie, form: { ...form, text: " " } })).headers.location), /The message is empty/);
  // Past the cap it waits for you to shorten it: the card stays.
  assert.match(decodeURIComponent((await page("/m/answer", { method: "POST", cookie, form: { ...form, text: "z".repeat(40001) } })).headers.location), /over 40,000 characters/);
  assert.ok((await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), "still waiting");
  const ok = await page("/m/answer", { method: "POST", cookie, form: { ...form, text: "Shipped it.\r\nThanks all" } });
  assert.equal(ok.headers.location, "/m?said=Approved%20as%20you%20edited%20it");
  await waitFor(async () => JSON.stringify((await api("GET", `/api/runs/${t.taskId}`)).run.messages).includes('sent: \\"Shipped it.\\\\nThanks all\\"'), 15000, "the edit reached the worker");
  const events = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.name === "mobile").map((e) => e.text);
  assert.ok(events.includes("Windows Firefox: approved the message to C123, edited"), events.join("\n"));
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

for (const bad of ["70000", "0"]) test(`a port the listener can't take (${bad}) is an error in Settings, not a server that won't start`, async () => {
  const data = path.join(tmp, `bad-port-${bad}`);
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "mobile.json"), JSON.stringify({ enabled: true, devices: [] }));
  const port = PORT + 350 + Number(bad === "0");
  const other = await startServer({ ...process.env, BRIDGE_DATA_DIR: data, BRIDGE_PORT: String(port), BRIDGE_MOBILE_PORT: bad, BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_MCP_HOME: path.join(tmp, "home"), CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"), CLAUDE_BIN: path.join(__dirname, "stub.js") });
  try {
    const s = await fetch(`http://127.0.0.1:${port}/api/mobile`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(other.exitCode, null, "still running");
    assert.deepEqual([s.enabled, s.listening], [true, false]);
    assert.match(s.error, /isn't a port/);
  } finally {
    await stopServer(other);
  }
});

test("To-dos: an ask moved to To-dos, put off or dismissed leaves Needs you; a report's For-you bullet and the moved ask are ticked off from To-dos", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "two asks", brief: "stub:report=needs-input\nstub:question=Cache it?\\nA) Yes\\nB) No\nstub:question=Rename it?\nstub:action=Post the changelog\nstub:you=Add CACHE_TOKEN to .env" });
  const html = await waitFor(async () => {
    const r = await page("/m", { cookie });
    return r.text.includes("Cache it?") && r.text.includes("Rename it?") && r.text.includes("Post the changelog") && r.text;
  }, 10000, "the asks");
  const ids = [...html.matchAll(/name="id" value="([^"]+)"/g)].map((m) => m[1]);
  const inbox = (await api("GET", "/api/inbox")).decisions.filter((d) => d.taskId === t.taskId);
  const q = inbox.find((d) => d.text.startsWith("Cache it?")).id;
  const gone = inbox.find((d) => d.text.startsWith("Rename it?")).id;
  const a = inbox.find((d) => d.kind === "action").id;
  assert.ok(ids.includes(q) && ids.includes(a) && ids.includes(gone));
  assert.match(html, /value="todo"[^>]*>Move to To-dos<[\s\S]*value="dismiss"[^>]*>Dismiss</, "a question offers both");
  const csrfv = field(html, "csrf");
  assert.equal((await page("/m/decide", { method: "POST", cookie, form: { csrf: csrfv, id: q, action: "todo" } })).headers.location, "/m?said=Moved%20to%20To-dos");
  assert.equal((await page("/m/decide", { method: "POST", cookie, form: { csrf: csrfv, id: gone, action: "dismiss" } })).headers.location, "/m?said=Dismissed");
  assert.equal((await page("/m/decide", { method: "POST", cookie, form: { csrf: csrfv, id: a, action: "defer" } })).headers.location, "/m?said=It%20comes%20back%20tomorrow");
  assert.ok(!(await api("GET", "/api/inbox")).decisions.some((d) => [q, a, gone].includes(d.id)), "all three left Needs you");
  let list = await page("/m/todos", { cookie });
  assert.match(list.text, /Cache it\?/);
  assert.doesNotMatch(list.text, /Rename it\?/, "a dismissed ask is gone, not a to-do");
  assert.match(list.text, /<span class="chip green">To-do<\/span>[\s\S]*Add CACHE_TOKEN to \.env/, "the report's For-you bullet");
  assert.match(list.text, /<span class="count quiet">2<\/span>/, "the tab counts both");
  for (const left of [1, 0]) {
    const r = await page("/m/done", { method: "POST", cookie, form: { csrf: field(list.text, "csrf"), key: field(list.text, "key"), back: "/m/todos" } });
    assert.equal(r.headers.location, "/m/todos?said=Ticked%20off");
    assert.equal((await api("GET", "/api/inbox")).todos.length, left);
    list = await page("/m/todos", { cookie });
  }
});

test("Memory: a proposal is approved as edited here; one that can't be approved keeps its edits", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id;
  const dir = path.join(DATA, "memory", project, ".proposed");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "port-fact.md"), "---\nname: port-fact\ndescription: The page listens on 4321\nmetadata:\n  type: project\n---\nThe browser Inbox listens on 4321.\n");
  const list = await waitFor(async () => {
    const r = await page("/m/memory", { cookie });
    return r.text.includes("The page listens on 4321") && r.text;
  }, 5000, "the proposal");
  assert.match(list, /href="\/m\/memory\/edit\?project=[^"]+&amp;name=port-fact\.md"/);
  const edit = await page(`/m/memory/edit?project=${project}&name=port-fact.md`, { cookie });
  assert.match(edit.text, /The browser Inbox listens on 4321\./);
  const form = { csrf: field(edit.text, "csrf"), project, name: "port-fact.md", action: "approve", seen: field(edit.text, "seen") };
  assert.equal(form.seen, field(list, "seen"), "the card and the editor show the same version");
  const bad = await page("/m/memory", { method: "POST", cookie, form: { ...form, text: "no frontmatter, my edit" } });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /frontmatter needs a description/);
  assert.match(bad.text, /no frontmatter, my edit/, "the edit is still in the box");
  // The agent rewrites it while the editor is open: that approve shows the new version instead of overwriting it.
  const rewritten = "---\nname: port-fact\ndescription: The page listens on 4321\nmetadata:\n  type: project\n---\nRewritten by the agent.\n";
  fs.writeFileSync(path.join(dir, "port-fact.md"), rewritten);
  const stale = await page("/m/memory", { method: "POST", cookie, form: { ...form, text: "my edit of the old version" } });
  assert.equal(stale.status, 400);
  assert.match(unesc(stale.text), /changed this proposal since you opened it/);
  assert.match(stale.text, /Rewritten by the agent\./);
  assert.ok(!fs.existsSync(path.join(DATA, "memory", project, "port-fact.md")), "nothing approved");
  form.seen = field(stale.text, "seen");
  const text = "---\nname: port-fact\ndescription: The page listens on 4321 by default\nmetadata:\n  type: project\n---\nEdited in the browser.\n";
  // As a browser sends a textarea: CRLF line endings.
  assert.equal((await page("/m/memory", { method: "POST", cookie, form: { ...form, text: text.replace(/\n/g, "\r\n") } })).headers.location, "/m/memory?said=Approved%3A%20every%20agent%20reads%20it%20now");
  assert.equal(fs.readFileSync(path.join(DATA, "memory", project, "port-fact.md"), "utf8"), text);
  assert.ok(!fs.existsSync(path.join(dir, "port-fact.md")));
  assert.match((await page("/m/memory", { cookie })).text, /No memories to review/);
});

test("Activity lists what was done, from here too; Chats sends to an orchestrator and queues behind a running turn", async () => {
  const act = await page("/m/activity?since=3h", { cookie });
  assert.match(act.text, /Windows Firefox: allowed Bash: gh issue create --title stub/);
  assert.match(act.text, /<a href="\/m\/activity\?since=3h" class="on">3h<\/a>/);

  const chats = await page("/m/chats", { cookie });
  assert.match(chats.text, /<option value="orchestrator">/, "Default's orchestrator");
  assert.match(chats.text, /<option value="orchestrator-[^"]+">/, "the project's");
  const csrfv = field(chats.text, "csrf");
  const sent = await page("/m/send", { method: "POST", cookie, form: { csrf: csrfv, run: "orchestrator", text: "What needs me today?" } });
  assert.equal(sent.headers.location.split("?")[0], "/m/chat/orchestrator");
  await waitFor(async () => {
    const r = (await api("GET", "/api/runs/orchestrator")).run;
    return r && r.messages.some((m) => m.role === "user" && m.text === "What needs me today?");
  }, 10000, "the orchestrator got it");

  const busy = await api("POST", "/api/tasks", { repo: REPO, title: "long turn", brief: "stub:wait=3\nstub:report=ready-for-review" });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(busy.taskId), 10000, "running");
  const q = await page("/m/send", { method: "POST", cookie, form: { csrf: csrfv, run: busy.taskId, text: "And add a test" } });
  assert.match(decodeURIComponent(q.headers.location), /^\/m\/chat\/t-[^?]+\?said=Queued/);
  const empty = await page("/m/send", { method: "POST", cookie, form: { csrf: csrfv, run: busy.taskId, text: "  ", back: `/m/chat/${busy.taskId}` } });
  assert.equal(empty.status, 400, "an empty message is refused");
  const long = "x".repeat(20001);
  const refused = await page("/m/send", { method: "POST", cookie, form: { csrf: csrfv, run: busy.taskId, text: long, back: "/m/chats" } });
  assert.equal(refused.status, 400);
  assert.match(refused.text, /follow-up too long/);
  assert.ok(refused.text.includes(`>${long}</textarea>`), "the draft stays in the box");
  assert.match(refused.text, new RegExp(`<option value="${busy.taskId}" selected>`), "and so does who it was for");
  assert.equal((await page("/m/send", { method: "POST", cookie, form: { run: busy.taskId, text: "no token" } })).status, 403);
  const events = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.name === "mobile").map((e) => e.text);
  assert.ok(events.includes('Windows Firefox: sent "What needs me today?"'), events.join("\n"));
});

/** The first `event` frame a fresh /m/events stream sends. */
function firstEvent(event) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: MOBILE, path: "/m/events", headers: { Host: `192.168.1.20:${MOBILE}`, Cookie: cookie } }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        const m = new RegExp(`event: ${event}\ndata: ([^\n]*)\n`).exec(buf);
        if (m) {
          req.destroy();
          resolve(m[1]);
        }
      });
    });
    req.on("error", () => {});
    req.end();
  });
}

test("a page's stamps match what the stream sends for the same state, so nothing reloads in a loop", async () => {
  const live = await api("POST", "/api/tasks", { repo: REPO, title: "still running", brief: "stub:wait=5\nstub:report=ready-for-review" });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(live.taskId), 10000, "running");
  // A newer idle worker behind the running one: newest-made and live-first orders differ.
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await api("POST", "/api/tasks", { repo: REPO, title: "not started", brief: "x", start: false })).ok, true);
  const chats = await page("/m/chats", { cookie });
  assert.equal(/data-workers="([^"]+)"/.exec(chats.text)[1], await firstEvent("workers"));
  assert.equal(/data-inbox="([^"]+)"/.exec(chats.text)[1], await firstEvent("inbox"));
  const act = await page("/m/activity", { cookie });
  assert.equal(/data-events="([^"]+)"/.exec(act.text)[1], await firstEvent("events"));
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes(live.taskId), 15000, "done");
});

test("an open chat hears its status move, the first move after the server started included", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "status moves", brief: "x", start: false });
  const html = (await page(`/m/chat/${t.taskId}`, { cookie })).text;
  const shown = /data-status="([^"]*)"/.exec(html)[1];
  const want = shown === "review" ? "progress" : "review";
  const heard = new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: MOBILE, path: "/m/events", headers: { Host: `192.168.1.20:${MOBILE}`, Cookie: cookie } }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        if (buf.includes(`event: status\ndata: ${t.taskId} ${want}\n`)) {
          req.destroy();
          resolve(true);
        }
      });
    });
    req.on("error", () => {});
    req.end();
    setTimeout(() => (req.destroy(), resolve(false)), 8000);
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await api("POST", `/api/runs/${t.taskId}/status`, { status: want })).ok, true);
  assert.equal(await heard, true, "the page compares it with the status it shows, and reloads");
});

test("workers and a chat read back; revoke and off end the pairing", async () => {
  const w = await page("/m/chats", { cookie });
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
