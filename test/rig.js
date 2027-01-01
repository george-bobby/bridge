/**
 * The end-to-end tests' rig: a real dashboard process on its own port, a
 * scratch repo with a bare origin, the stub agent (test/stub.js) as Claude,
 * Codex, Devin and Cursor, a fake gh and a fake Anthropic API on port + 1.
 * Nothing here touches the real data/, the real repos or costs usage.
 *
 *   const { api, spawnTask, … } = require("./rig")(<port>, { tick });
 *
 * registers the file's before/after hooks: the server starts once per file.
 * `tick` is the server's BRIDGE_TICK_MS (retries, PR wakes, the stuck
 * watch); `ticks(n)` waits that many.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync, spawnSync } = require("child_process");
const scratch = require("./scratch");
const { waitFor, initRepo } = scratch;

module.exports = function rig(PORT, { tick = 300, env = {} } = {}) {
  const ROOT = path.join(__dirname, "..");
  const STUB = path.join(__dirname, "stub.js");
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-harness-")));
  const DATA = path.join(tmp, "data");
  const REPO = path.join(tmp, "repo");
  const ORIGIN = path.join(tmp, "origin.git");
  const URL_ = `http://127.0.0.1:${PORT}`;

  const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  function makeRepo() {
    initRepo(REPO);
    fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);
    execFileSync("git", ["init", "-q", "--bare", ORIGIN]);
    git(["remote", "add", "origin", ORIGIN]);
    git(["push", "-q", "-u", "origin", "main"]);
    git(["remote", "set-head", "origin", "main"]);
  }

  const ENV = {
    ...process.env,
    BRIDGE_DATA_DIR: DATA,
    CLAUDE_BIN: STUB,
    BRIDGE_PORT: String(PORT),
    BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
    SLACK_USER_NAME: "Alex",
    BRANCH_PREFIX: "test",
    BRIDGE_TICK_MS: String(tick),
    STUB_LOG: path.join(tmp, "stub.log"),
    // A scratch ~/.claude: no user skills or settings leak into the tests.
    CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
    BRIDGE_MCP_HOME: path.join(tmp, "home"),
    BRIDGE_URL: URL_,
    BRIDGE_TASK_ID: "",
    BRIDGE_GH: path.join(tmp, "gh"),
    // Checks and reviews the fake gh gives a listed PR (test/gh.js), set per test.
    FAKE_GH_STATE: path.join(tmp, "gh-state.json"),
    // test/stub.js as Codex (`codex app-server`), Devin (`devin acp`) and Cursor.
    CODEX_BIN: path.join(tmp, "codex"),
    DEVIN_BIN: path.join(tmp, "devin"),
    CURSOR_AGENT_BIN: path.join(tmp, "cursor-agent"),
    // While this file exists the stub agents' service is down (test/stub.js).
    STUB_DOWN: path.join(tmp, "down"),
    // Anthropic's API at Claude Code's base URL: a fake one (test/anthropic.js) that lists
    // the stub's opus in a 1M window and answers the check that it's back (agents.answers).
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT + 1}`,
    ANTHROPIC_API_KEY: "test-key",
    // A token in the developer's environment isn't one of the fake gh's accounts.
    GH_TOKEN: "",
    ...env,
  };

  let server = null;
  const startServer = async () => {
    server = await scratch.startServer(ENV);
  };
  const stopServer = () => {
    const s = server;
    server = null;
    return scratch.stopServer(s);
  };
  /**
   * The API's JSON answer with its HTTP status, on a connection of its own:
   * a kept-alive one can be closed by the server while a spawnSync (bin/bridge)
   * holds this process, and the next request on it is reset.
   */
  async function api(method, p, body) {
    const headers = { Connection: "close", ...(body ? { "Content-Type": "application/json" } : {}) };
    const r = await fetch(URL_ + p, { method, headers, body: body ? JSON.stringify(body) : undefined }).catch((e) => Promise.reject(new Error(`${method} ${p}: ${e.message} (${(e.cause && (e.cause.code || e.cause.message)) || "no cause"})`)));
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  }

  function cli(...args) {
    return cliAs({}, ...args);
  }
  /** bin/bridge as a session: `{ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: … }`. */
  function cliAs(session, ...args) {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "", ...session }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  const ticks = (n) => new Promise((r) => setTimeout(r, n * tick));
  /** Ends a chat's stub:wait now, as if its seconds were up, and every one after it (test/stub.js); `go` false makes its waits whole again. */
  const release = (id, go = true) => (go ? fs.writeFileSync(path.join(tmp, `go-${id}`), "") : fs.rmSync(path.join(tmp, `go-${id}`), { force: true }));

  const meta = (id) => JSON.parse(fs.readFileSync(path.join(DATA, "tasks", id, "meta.json"), "utf8"));
  const statusIs = (id, s) => () => {
    try {
      return meta(id).status === s;
    } catch {
      return false;
    }
  };
  const idle = (id) => async () => !(await api("GET", "/api/state")).jobs.running.includes(id);

  /** The scratch repo's project's relay switch (server/relay.js): off unless a test turns it on. */
  async function relay(on) {
    const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
    const r = await api("POST", `/api/projects/${project.id}`, { relay: on });
    assert.equal(r.project.relay, on, r.error);
    return project;
  }

  async function spawnTask(title, brief, extra = {}) {
    const r = await api("POST", "/api/tasks", { repo: REPO, title, brief, ...extra });
    assert.equal(r.ok, true, r.error);
    return r;
  }

  /** What the stub logged for a chat: its processes' argv lines, prompts and exits, in order. */
  const stubLines = (id) => fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.env && l.env.BRIDGE_TASK_ID === id);
  const argvOf = (id) => stubLines(id).filter((l) => l.argv).map((l) => l.argv);
  const modeFlag = (argv) => argv[argv.indexOf("--permission-mode") + 1];
  const modeOf = async (id) => (await api("GET", `/api/runs/${id}`)).run.opts.permissionMode;
  /** What relay logged for you: its `relay` events, oldest first. */
  const relayLines = () => {
    try {
      return fs.readFileSync(path.join(DATA, "tasks", "events.log"), "utf8").trim().split("\n").map(JSON.parse).filter((e) => e.name === "relay");
    } catch {
      return [];
    }
  };

  let anthropic = null;
  const ANTHROPIC_LOG = path.join(tmp, "anthropic.log");
  /** agents.answers' HEADs so far: is Claude back? */
  const anthropicChecks = () => (fs.existsSync(ANTHROPIC_LOG) ? fs.readFileSync(ANTHROPIC_LOG, "utf8").split("\n").length - 1 : 0);
  test.before(async () => {
    anthropic = spawn(process.execPath, [path.join(__dirname, "anthropic.js"), String(PORT + 1), ENV.STUB_DOWN, ANTHROPIC_LOG], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((r, j) => (anthropic.stdout.once("data", r), anthropic.once("exit", () => j(new Error("the fake Anthropic API didn't start")))));
    makeRepo();
    fs.writeFileSync(ENV.BRIDGE_GH, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
    for (const bin of [ENV.CODEX_BIN, ENV.DEVIN_BIN, ENV.CURSOR_AGENT_BIN]) fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
    fs.mkdirSync(DATA, { recursive: true });
    await startServer();
    await api("POST", "/api/projects", { path: REPO });
    assert.equal((await api("GET", "/api/projects")).projects.find((p) => !p.root).relay, false, "relay is off until switched on");
  });
  test.after(async () => {
    await stopServer();
    await scratch.stopServer(anthropic);
    if (!process.env.BRIDGE_TEST_KEEP) for (const d of [tmp, `${tmp}-worktrees`]) fs.rmSync(d, { recursive: true, force: true });
  });

  /** The dashboard's broadcasts from now on (what the app hears and notifies from), as { name, data }. */
  async function listen() {
    const seen = [];
    const ctl = new AbortController();
    const res = await fetch(`${URL_}/api/events`, { signal: ctl.signal });
    (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) {
          const frame = buf.slice(0, i);
          const name = /^event: (.+)$/m.exec(frame);
          const data = /^data: (.+)$/m.exec(frame);
          if (name && data) seen.push({ name: name[1], data: JSON.parse(data[1]) });
        }
      }
    })().catch(() => {});
    return { seen, stop: () => ctl.abort() };
  }

  /** The stub agents' service down (`how`: test/stub.js › STUB_DOWN), or back up. */
  const down = (how = "") => fs.writeFileSync(ENV.STUB_DOWN, how);

  const up = () => fs.rmSync(ENV.STUB_DOWN, { force: true });

  const eventsOf = (id) => fs.readFileSync(path.join(DATA, "tasks", "events.log"), "utf8").trim().split("\n").map(JSON.parse).filter((e) => e.taskId === id);

  /** A worker whose checkout has work to report, started now: one the harness would nudge. */
  async function worker(title, brief, opts) {
    const t = await spawnTask(title, brief, { start: false, opts });
    fs.writeFileSync(path.join(t.worktree, "work.txt"), "done\n");
    assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
    return t;
  }

  /** A chat's messages, and the one stub process (argv line) its turns ran in. */
  const messagesOf = async (id) => (await api("GET", `/api/runs/${id}`)).run.messages;

  const resultOut = (id) => async () => {
    const m = (await messagesOf(id)).filter((x) => x.role === "assistant")[0];
    return m.state === "done" && (m.tasks || []).some((x) => x.id === "bg2" && x.status === "running");
  };

  /** The app's Delta.apply (app/Sources/Bridge/Core.swift), for the test below. */
  function applyDelta(d, run) {
    const m = [...run.messages].reverse().find((x) => x.id === d.msgId);
    if (!m) return false;
    const steps = (m.steps = m.steps || []);
    const at = (i) => (i >= 0 && i < steps.length ? steps[i] : null);
    if (d.blockStart) {
      if (d.blockStart.i === steps.length) steps.push(structuredClone(d.blockStart.step));
      else if (at(d.blockStart.i)) steps[d.blockStart.i] = structuredClone(d.blockStart.step);
      else return false;
    } else if (d.blockDelta) {
      const st = at(d.blockDelta.i);
      if (!st) return false;
      st.text = (st.text || "") + d.blockDelta.text;
    } else if (d.blockEnd) {
      const st = at(d.blockEnd.i);
      if (!st) return false;
      st.streaming = false;
    } else if (d.blockTokens) {
      const st = at(d.blockTokens.i);
      if (!st) return false;
      Object.assign(st, { tokens: d.blockTokens.tokens, approx: d.blockTokens.approx });
    } else if (d.blockDetail) {
      const st = at(d.blockDetail.i);
      if (!st) return false;
      st.detail = d.blockDetail.detail;
      if ("raw" in d.blockDetail) st.raw = d.blockDetail.raw;
    } else if (d.blockResult) {
      const st = at(d.blockResult.i);
      if (!st) return false;
      Object.assign(st, { result: d.blockResult.result, ok: d.blockResult.ok, resultLines: d.blockResult.resultLines });
    } else if (d.usage && !d.done) {
      m.usage = d.usage;
    } else if (d.record) {
      const tasks = (m.tasks = m.tasks || []);
      const i = tasks.findIndex((t) => t.id === d.record.id || (d.record.toolUseId && t.toolUseId === d.record.toolUseId));
      if (i >= 0) tasks[i] = structuredClone(d.record);
      else tasks.push(structuredClone(d.record));
    } else return false;
    return true;
  }

  /** Every `delta` event on the stream from now until `stop()`. */
  async function collectDeltas() {
    const controller = new AbortController();
    const res = await fetch(URL_ + "/api/events", { signal: controller.signal });
    const reader = res.body.getReader();
    const deltas = [];
    const reading = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let end;
          while ((end = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, end);
            buf = buf.slice(end + 2);
            if (frame.startsWith("event: delta\n")) deltas.push(JSON.parse(frame.split("\ndata: ")[1]));
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) throw e;
      }
    })();
    return { deltas, stop: () => (controller.abort(), reading) };
  }

  const running = (id) => async () => (await api("GET", "/api/state")).jobs.running.includes(id);

  const replies = async (id) => (await api("GET", `/api/runs/${id}`)).run.messages.filter((m) => m.role === "assistant");
  /** A chat's turn is in its stub:wait (the Bash call it opens), where an interrupt or a steer finds it. */
  const waiting = (id) => async () => (((await replies(id)).at(-1) || {}).steps || []).some((x) => x.kind === "tool" && x.name === "Bash");

  return { ticks, release, ROOT, tmp, DATA, REPO, ORIGIN, URL_, ENV, git, startServer, stopServer, api, cli, cliAs, waitFor, meta, statusIs, idle, relay, spawnTask, stubLines, argvOf, modeFlag, modeOf, relayLines, anthropicChecks, listen, down, up, eventsOf, worker, messagesOf, resultOut, applyDelta, collectDeltas, running, replies, waiting };
};
