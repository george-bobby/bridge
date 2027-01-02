#!/usr/bin/env node
/**
 * Bridge's server: the HTTP API and event stream the app talks to, and the
 * harness that runs every session (server/jobs.js, server/harness.js). State
 * is plain files under data/ (server/store.js, server/tasks.js).
 *
 * A session can run with permissions skipped, so the listener is pinned to
 * loopback and every request is origin-checked (sameOrigin below): a page on
 * the open web must never reach a route that starts or steers one.
 *
 * Run:  node server
 */

const http = require("http");
const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const env = require("./env");
// First, so a crash while the rest loads is recorded too (server/errors.js).
const errors = require("./errors");
errors.watchProcess();
const store = require("./store");
const jobs = require("./jobs");
const memory = require("./memory");
const bus = require("./bus");
const harness = require("./harness");
const versions = require("./versions");
const tasks = require("./tasks");
const sources = require("./sources");
const projects = require("./projects");
const adaptive = require("./adaptive");
const roster = require("./roster");
const caller = require("./caller");
const policy = require("./policy");
const identity = require("./identity");
const accounts = require("./accounts");
const dotenv = require("./dotenv");
const slack = env.demo ? require("./demo").slack : require("./slack");
const rules = require("./rules");
const restart = require("./restart");
const pages = require("./pages");
const artifacts = require("./artifacts");
const whatStarted = require("./started");
const stuck = require("./stuck");
const plan = require("./plan");
const lane = require("./lane");
const { json } = require("./text");

// A turn's edits to its artifacts become one version each (server/artifacts.js).
jobs.events.on("end", (e) => artifacts.keepAll(store.loadRun(e.runId)));

const ROOT = path.join(__dirname, "..");
const PORT = env.port;
// The commit this process serves, captured once: update.sh reads it back
// through /api/state to tell whether a restart is owed after a pull.
const HEAD = (() => {
  try {
    return require("child_process").execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
})();

/* ------------------------------------------------------------- http utils */

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(json(body));
}

/** An error's message as a JSON answer. */
const fail = (res, status, e) => sendJson(res, status, { ok: false, error: String(e.message || e) });

// A poll still reads the source (including status updates and forced refreshes).
// Ignore only its fetch time. Errors, login state and row order all matter.
// A cached answer keeps its digest for exactly as long as sources holds it.
const feedStamps = new WeakMap();
function sendFeed(res, url, data) {
  const have = url.searchParams.get("have");
  if (have === null) return sendJson(res, 200, { ok: true, ...data });
  let stamp = feedStamps.get(data);
  if (!stamp) {
    stamp = createHash("sha256").update(json({ ...data, at: undefined })).digest("hex");
    feedStamps.set(data, stamp);
  }
  if (have === stamp) return sendJson(res, 200, { ok: true, same: true });
  sendJson(res, 200, { ok: true, ...data, stamp });
}

// Buffers, decoded once at the end: a multi-byte character split across two
// chunks would otherwise turn into two replacement characters.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2e6) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** A request's JSON body, {} when it has none. */
const jsonBody = async (req) => JSON.parse((await readBody(req)) || "{}");

/**
 * Who may talk to this server: programs on this machine, never a web page.
 *
 * Binding 127.0.0.1 stops remote connections but not a browser. Any page you
 * visit can send requests to http://localhost:4319, DNS rebinding can make
 * one arrive with a foreign Host, and a dev server on another localhost port
 * (the very apps the sessions work on, opened in a browser tab) is a
 * different origin too. A POST here can start a session with full access, so:
 *
 *   - Host must be loopback (rebinding);
 *   - an Origin, when sent, must be this server's own: same host set, same port;
 *   - without one, a browser's Sec-Fetch-Site must say same-origin.
 *
 * The app's URLSession, curl and bin/bridge send none of these. `none` is
 * refused with the rest: it means a browser opening an address of its own (a
 * bookmark, a typed URL, a link handed to it by another app), which nothing
 * in Bridge does and any page, chat message or artifact can offer as a link.
 * A GET that refreshes a feed runs a CLI and spends a token, so one click
 * must not reach it.
 */
function loopbackHost(req) {
  return /^(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?$/i.test(String(req.headers.host || ""));
}

function sameOrigin(req) {
  if (!loopbackHost(req)) return false;
  const origin = req.headers.origin;
  if (origin) return new RegExp(`^https?://(127\\.0\\.0\\.1|\\[::1\\]|localhost):${PORT}$`, "i").test(origin);
  const site = req.headers["sec-fetch-site"];
  return !site || site === "same-origin";
}

/**
 * The orchestrator a write comes from, whose scope the route checks
 * (server/roster.js): the session it was traced to (`req.session`, see
 * handle()) whatever `by` it sent, else the chat id bin/bridge sends as `by`;
 * "" for the app and for workers.
 */
const byOf = (body, req) => (req.session ? (projects.isOrchestrator(req.session) ? req.session : "") : body && body.by ? store.safeId(String(body.by)) || "-" : "");

/* -------------------------------------------------------------- job opts */

/**
 * A worker from text holding a Linear issue or Slack thread link (New task,
 * the Slack page's Start, `bridge slack`; `store.linkIn` picks the link). An
 * issue gets a new worker; a thread opens its chat, starting a worker unless
 * a job already ran there, and what you wrote beside the link goes in the
 * brief, or to a chat that already ran as your next message.
 */
async function startFromText(text, { project, opts, by = "", wait = true } = {}) {
  const link = store.linkIn(text);
  if (!link) throw new Error("no Slack thread or Linear issue link in that: copy a Slack message's link, or a Linear issue's");
  if (link.kind === "linear") {
    const out = await harness.spawnLinear(link, { project, opts, wait });
    return { kind: "linear", runId: out.taskId, created: true, started: true, state: out.state, branch: out.branch };
  }
  const { run, created } = store.createFromLink(link.url);
  // A thread that already has a chat is an orchestrator's only inside its scope.
  const why = !created && by && roster.refuse(by, run.runId);
  if (why) throw Object.assign(new Error(why), { status: 403 });
  if (created && project) store.setProject(run.runId, String(project));
  // With the Slack connector on, the chat starts knowing who asked and what.
  const describe = async () => {
    if (!created || !slack.configured()) return;
    const about = await slack.describeThread(store.parseSlackLink(link.url)).catch(() => null);
    const fresh0 = about && store.loadRun(run.runId);
    if (fresh0) {
      Object.assign(fresh0, { who: about.who, channel: about.channel, text: about.text, userId: about.userId || "" });
      store.saveRun(fresh0);
      bus.runsChanged();
    }
  };
  // One that already ran, or is being set up, opens as it is (spawnSlack would refuse it), your words its next message.
  const fresh = store.loadRun(run.runId);
  const started = fresh.setup !== "pending" && !jobs.isRunning(run.runId) && !store.hasSession(fresh) && fresh.action !== "running";
  if (started) {
    applyOpts(run.runId, opts);
    if (wait) {
      await describe();
      await harness.spawnSlack(run.runId, { words: link.words, title: link.title });
    } else harness.startSlack(run.runId, { words: link.words, title: link.title, before: describe });
  } else if (link.words) await harness.followup(run.runId, link.words);
  return { kind: "slack", runId: run.runId, created, started, sent: !started && !!link.words };
}

/** Fold a composer's picks into a chat before its job launches. Silent when
 *  there is nothing to apply — every caller passes an optional field. */
function applyOpts(id, opts) {
  const clean = store.sanitizeJobOpts(opts);
  if (!Object.keys(clean).length) return;
  let run = store.loadRun(id);
  if (!run) return;
  if (orchestratorPick(run, clean)) run = store.loadRun(id);
  run.opts = { ...run.opts, ...clean };
  store.saveRun(run);
}

/**
 * An orchestrator runs on its project's agent and model, so a pick in its
 * composer sets the project's (harness.updateProject) rather than the chat's.
 * Takes the agent and models out of `clean`; true when the project's changed.
 */
function orchestratorPick(run, clean) {
  if (run.kind !== "orchestrator") return false;
  const keys = ["agent", "model", "agentModel"].filter((k) => clean[k] !== undefined);
  if (!keys.length) return false;
  const now = store.jobOpts(store.readConfig(), run);
  const agent = clean.agent || now.agent || "claude";
  const key = agent === "claude" ? "model" : "agentModel";
  // Another agent without a model named: that agent's own default.
  const model = clean[key] !== undefined ? clean[key] : agent === (now.agent || "claude") ? now[key] || "" : "";
  const project = projects.get(run.project || projects.of(run));
  const wasAdaptive = !!(project && project.agents && project.agents.orchestrator.mode);
  for (const k of keys) delete clean[k];
  if (!wasAdaptive && agent === (now.agent || "claude") && model === (now[key] || "")) return false;
  setOrchestrator(run, agent, model);
  return true;
}

const setOrchestrator = (run, agent, model) => {
  harness.updateProject(run.project || projects.of(run), { agents: { orchestrator: { agent, model } } });
  bus.broadcast("projects", { projects: projects.withRoot() });
};

/* ---------------------------------------------------------------- payload */

/** GET /api/state and the `state` event: settings, live jobs, what Bridge
 *  watches for chats (harness.watching), the folder a new chat runs in
 *  (Default's), Bridge's checkout and commit, projects, and a pending
 *  restart with what one would apply (server/restart.js). */
function snapshot() {
  const config = store.readConfig();
  return {
    config,
    jobs: { running: jobs.runningIds(), awaiting: jobs.awaitingIds(), turns: jobs.activeTurns() },
    watches: harness.watching(),
    meta: { workdir: jobs.resolveWorkdir(), root: ROOT, head: HEAD, projects: projects.withRoot(), demo: !!env.demo, modes: require("./modes").MODES },
    restart: restart.view(),
  };
}

/* ----------------------------------------------------------------- routes */

// A task's output file never changes once named, and the app tails it every
// second: found once, it is served without parsing the transcript again.
const outputFiles = new Map(); // `<run>/<task>` -> { id, outputFile }

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    // A bad id (a malformed %-escape) or a bug in one route must cost that
    // request, never the server and every worker it is watching.
    console.error(`${req.method} ${req.url}:`, e);
    errors.route(req, e);
    if (!res.headersSent) fail(res, 500, e);
    else res.end();
  });
});

/**
 * A project patch's GitHub account (a login, or {login, host}) checked with gh
 * and turned into its commit identity; its Linear team key checked against the
 * teams Bridge resolved (any key passes when none are known).
 */
async function projectIdentity(body) {
  const out = { ...body };
  // A model the agent doesn't list is refused, never run as its default.
  if (body.agents !== undefined) {
    const picks = projects.checkAgents(body.agents);
    for (const pick of Object.values(picks)) if (pick && pick.model) await require("./agents").checkModel(pick.agent, pick.model);
    out.agents = picks;
  }
  if (body.github) {
    const g = typeof body.github === "string" ? { login: body.github } : body.github;
    out.github = await accounts.profile(String(g.login || ""), String(g.host || "github.com"));
  }
  if (body.linear) {
    const key = String(body.linear).trim().toUpperCase();
    if (key !== "NONE") {
      const teams = ((identity.cached().linear || {}).teams || []).map((t) => t.key);
      if (teams.length && !teams.includes(key)) throw new Error(`no Linear team ${key} (yours: ${teams.join(", ")})`);
    }
    out.linear = key === "NONE" ? "none" : key;
  }
  return out;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  // Reads too: every transcript, file list and report is behind a GET, and
  // some GETs do work (a probe, a refresh) a foreign page must not trigger.
  if (!sameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: loopbackHost(req) ? "cross-origin request refused" : "loopback only" });
    return;
  }

  // Sessions run as you and can reach this port, so their word isn't taken: a
  // write traced to one (server/caller.js) may use only bin/bridge's routes,
  // and an orchestrator's carries its own id as `by` (byOf). On a route every
  // session may use, only an orchestrator's id changes anything, so the app's
  // messages pay for the lookup only while an orchestrator's turn runs; but a
  // decision (yours alone when an orchestrator asked it), a cleanup (whose
  // `force` is the app's), a new worker (its `spawnedBy`) and a worker's word
  // to its orchestrator (`tell`: whose it is) always say which session sent them.
  const open = !policy.sessionRefusal(p, "task");
  const attributed = /^\/api\/(decisions\/[^/]+|tasks\/[^/]+\/cleanup|tasks|runs|tell)$/.test(p);
  if (req.method !== "GET" && req.method !== "HEAD" && (!open || attributed || jobs.runningIds().some(projects.isOrchestrator))) {
    req.session = await caller.of(req, jobs.sessionPids());
    const why = req.session && policy.sessionRefusal(p, projects.isOrchestrator(req.session) ? "orchestrator" : "task");
    if (why) return sendJson(res, 403, { ok: false, error: why });
  }

  // --- live stream ---------------------------------------------------------
  if (req.method === "GET" && p === "/api/events") {
    bus.subscribe(req, res);
    // Seed the new stream so the app never renders an empty shell waiting for a push.
    res.write(`event: state\ndata: ${json(snapshot())}\n\n`);
    res.write(`event: runs\ndata: ${json({ runs: store.listRunSummaries() })}\n\n`);
    res.write(`event: inbox\ndata: ${json(harness.inbox())}\n\n`);
    res.write(`event: schedules\ndata: ${json({ schedules: require("./schedules").list() })}\n\n`);
    return;
  }

  // --- every session an orchestrator can see (`bridge sessions`) ---------------
  // ?orchestrator=<run id> scopes it like that orchestrator's roster;
  // ?project=<id> to one project; neither = every project.
  if (req.method === "GET" && p === "/api/sessions") {
    const orch = store.loadRun(store.safeId(url.searchParams.get("orchestrator") || "") || "-");
    const project = String(url.searchParams.get("project") || "");
    const view = orch && orch.kind === "orchestrator" ? roster.forOrchestrator(orch, { isRunning: jobs.isRunning }) : { sessions: roster.list({ project, all: !project, isRunning: jobs.isRunning }), scope: project ? `project ${project}` : "all projects" };
    return sendJson(res, 200, { ok: true, scope: view.scope, sessions: view.sessions, markdown: roster.markdown(view.sessions, { scope: view.scope, bridge: path.join(ROOT, "bin", "bridge") }) });
  }

  // --- the harness ---------------------------------------------------------
  // What bin/bridge and the Inbox talk to. Same origin rules as every other route.
  if (p === "/api/tasks" || p.startsWith("/api/tasks/") || p === "/api/inbox" || p.startsWith("/api/inbox/") || p === "/api/catchup" || p.startsWith("/api/decisions/") || p.startsWith("/api/todos") || p === "/api/brief" || p === "/api/explain") {
    try {
      const body = req.method === "POST" ? await jsonBody(req) : {};
      const ok = (extra) => sendJson(res, 200, { ok: true, ...extra });
      const forbid = (why) => sendJson(res, 403, { ok: false, error: why });
      const by = byOf(body, req);

      if (req.method === "GET" && p === "/api/tasks") return ok({ tasks: harness.status(), working: harness.workingCount(), harness: store.readConfig().harness });
      if (req.method === "POST" && p === "/api/tasks") {
        // An orchestrator's worker starts in its own project (its checkout when no repo is named).
        const scope = by ? roster.spawnScope(by, body.repo) : { repo: body.repo };
        if (scope.why) return forbid(scope.why);
        // The session that asked (`bridge started` lists its workers); never a body field but an orchestrator's checked `by`.
        const spawnedBy = req.session || by;
        // Its item on the spawner's task list (`--item <n>`) is checked before anything is made.
        const item = body.item === undefined || body.item === null || body.item === "" ? undefined : String(body.item);
        if (item !== undefined && !(spawnedBy && plan.read(spawnedBy).items[Number(item) - 1])) return sendJson(res, 400, { ok: false, error: spawnedBy ? `no item ${item} on your task list` : "--item needs a session's task list" });
        const out = await harness.spawnTask({ repo: scope.repo, title: body.title, brief: body.brief, branch: body.branch, base: body.base, workspace: body.workspace, opts: body.opts, model: body.model, mode: body.mode, start: body.start !== false, wait: body.wait !== false, meta: spawnedBy ? { spawnedBy } : {} });
        // An orchestrator's worker is an item on its list, the one it named or a new one with its title.
        if (spawnedBy && (item !== undefined || projects.isOrchestrator(spawnedBy))) plan.link(spawnedBy, out.taskId, String(body.title || "").slice(0, 80) || out.taskId, item);
        return ok(out);
      }
      if (req.method === "GET" && p === "/api/inbox") return ok(harness.inbox());
      if (req.method === "POST" && p === "/api/inbox/bulk") return ok(await harness.bulk(String(body.action || ""), Array.isArray(body.ids) ? body.ids.slice(0, 500) : []));
      // The orchestrator's own asks and to-dos for you (`bridge ask|todo`), filed under its own chat (`by`).
      if (req.method === "POST" && p === "/api/inbox/ask") {
        const options = Array.isArray(body.options) ? body.options.map(String) : [];
        return ok(harness.ask({ by, question: String(body.question || ""), why: String(body.why || ""), options }));
      }
      if (req.method === "POST" && p === "/api/inbox/todo") return ok(harness.todo({ by, text: String(body.text || "") }));
      // Inbox › Stuck's Dismiss and a hung turn's Stop command (the app's; Resume is the chat's resume route, Stop its stop).
      if (req.method === "POST" && p === "/api/inbox/stuck" && body.action === "dismiss") return ok(harness.dismissStuck(store.safeId(String(body.runId || "")) || "-", String(body.turn || "")));
      if (req.method === "POST" && p === "/api/inbox/stuck" && body.action === "stop-command") return ok(await harness.stopCommand(store.safeId(String(body.runId || "")) || "-", String(body.turn || "")));
      if (req.method === "GET" && p === "/api/catchup") return ok(harness.catchup(url.searchParams.get("since") || "8h"));
      if (req.method === "POST" && p === "/api/brief") return ok(await harness.brief({ since: String(body.since || "8h"), orchestrator: String(body.orchestrator || ""), runId: String(body.runId || "") }));
      if (req.method === "POST" && p === "/api/explain") return ok(await harness.explain({ orchestrator: String(body.orchestrator || ""), runId: String(body.runId || "") }));
      if (req.method === "POST" && (p === "/api/todos/done" || p === "/api/todos/undo")) {
        // The app ticks off any and takes one back (Undo); an orchestrator (`bridge todo --done`) ticks off only its own project's, logged in Activity.
        const key = String(body.key || "");
        const done = p === "/api/todos/done";
        const t = done && by && tasks.todos().find((x) => x.key === key && !x.done);
        const why = t && roster.refuse(by, t.taskId, { self: true });
        if (why) return forbid(why);
        // Who ticked it off is kept on it and said in Activity (harness.tickOff); Undo is the app's alone.
        const out = done ? harness.tickOff(key, { by: by ? "orchestrator" : "" }) : harness.untick(key);
        return ok({ todo: out });
      }
      const dm = p.match(/^\/api\/decisions\/([A-Za-z0-9-]+)$/);
      if (req.method === "POST" && dm) {
        // bin/bridge says which session decided (an orchestrator's chat id, or "worker"); the app sends no `by`.
        // Its own chat's are its own asks, which harness.decide lets it only withdraw.
        const d = projects.isOrchestrator(by) && tasks.decisions().find((x) => x.id === dm[1]);
        const why = d && roster.refuse(by, d.taskId, { self: true });
        if (why) return forbid(why);
        const out = await harness.decide(dm[1], { answer: String(body.answer || "").slice(0, 8000), action: body.action || "answer", by: projects.isOrchestrator(by) ? "orchestrator" : req.session || body.by === "worker" ? "worker" : "" });
        bus.broadcast("inbox", harness.inbox());
        return ok({ decision: out });
      }
      // A chat's task list (`bridge plan`, server/plan.js): any chat's, an orchestrator's own too.
      const pm = req.method === "POST" && p.match(/^\/api\/tasks\/([^/]+)\/plan$/);
      if (pm) {
        const id = store.safeId(decodeURIComponent(pm[1]));
        if (!id || !store.loadRun(id)) return sendJson(res, 404, { ok: false, error: "no such chat" });
        const why = by && roster.refuse(by, id, { self: true });
        if (why) return forbid(why);
        const items = plan.op(id, String(body.op || ""), Array.isArray(body.args) ? body.args.map(String) : []);
        return ok({ plan: items, lines: plan.lines(items) });
      }
      // The heavy lane (`bridge lane`, server/lane.js): a chat's command asks for a slot, waits its turn, leaves.
      const lm = req.method === "POST" && p.match(/^\/api\/tasks\/([^/]+)\/lane$/);
      if (lm) {
        const id = store.safeId(decodeURIComponent(lm[1]));
        if (!id || !store.loadRun(id)) return sendJson(res, 404, { ok: false, error: "no such chat" });
        const why = by && roster.refuse(by, id, { self: true });
        if (why) return forbid(why);
        const op = String(body.op || "");
        if (op === "join") {
          if (!Number.isInteger(Number(body.pid)) || Number(body.pid) < 2) return sendJson(res, 400, { ok: false, error: "join needs its process's pid" });
          try {
            const out = await lane.join(id, { pid: Number(body.pid), label: body.label });
            harness.publishWatches();
            return ok({ lane: out });
          } catch (e) {
            return sendJson(res, 400, { ok: false, error: e.message });
          }
        }
        if (op === "poll" || op === "leave") {
          const out = await lane[op](String(body.id || ""));
          harness.publishWatches();
          return ok({ lane: out });
        }
        return sendJson(res, 400, { ok: false, error: "op is join, poll or leave" });
      }
      const tm = p.match(/^\/api\/tasks\/([^/]+)(?:\/(\w+))?$/);
      if (tm) {
        const id = store.safeId(decodeURIComponent(tm[1]));
        if (!id || !tasks.exists(id)) return sendJson(res, 404, { ok: false, error: "no such task" });
        const verb = tm[2];
        const why = req.method === "POST" && by && roster.refuse(by, id);
        if (why) return forbid(why);
        if (req.method === "GET" && !verb) {
          const pth = tasks.paths(id);
          const read = (f) => {
            try {
              return fs.readFileSync(f, "utf8");
            } catch {
              return "";
            }
          };
          const report = tasks.readReport(id);
          const meta = tasks.readMeta(id);
          return ok({
            meta,
            brief: read(pth.brief),
            report: report ? report.text : "",
            parsed: report ? { ...report.parsed, sections: undefined } : null,
            // Each of its questions and action requests as the Inbox has it: open, with relay, answered (by whom) or dismissed.
            asks: report ? harness.reportAsks(id, report.parsed) : null,
            paths: pth,
            worktree: meta.worktree && meta.status !== "cleaned" ? await tasks.inspectWorktree(meta.worktree) : null,
            live: jobs.isRunning(id),
          });
        }
        if (req.method === "POST" && verb === "relaunch") {
          // A stuck worker's running turn is stopped and resumed (harness.unstick).
          await harness.relaunch(id, String(body.note || "").slice(0, 2000), { by: projects.isOrchestrator(by) ? "orchestrator" : "" });
          return ok({});
        }
        // Like archive's, `force` (deleting unpushed work) is never taken from a session.
        if (req.method === "POST" && verb === "cleanup") return ok(await harness.cleanup(id, { force: !!body.force && !by && !req.session }));
        if (req.method === "POST" && verb === "merge") return ok(await harness.merge(id, { by: by ? "orchestrator" : "" }));
      }
      return sendJson(res, 404, { ok: false, error: `no harness route for ${req.method} ${p}` });
    } catch (e) {
      return fail(res, e.refused ? 409 : e.forbidden ? 403 : 400, e);
    }
  }

  // --- everything the header + settings drawer render ----------------------
  if (req.method === "GET" && p === "/api/state") {
    sendJson(res, 200, snapshot());
    return;
  }

  // --- slash commands: the skills and commands a session's agent can run ---
  // Claude Code's own list (built-ins, skills, plugins) from its initialize
  // handshake, plus the skill folders the other agents read, plus anything on
  // disk the probe didn't report (it can time out, or not be Claude at all).
  // Devin's commands that Bridge's own pickers own (its modes, the fast model) or that mean
  // nothing from a chat (its login, plan billing, a title, a cloud hand-off, a bug report).
  const DEVIN_LEFT_OUT = new Set(["login", "logout", "status", "billing", "ask", "plan", "code", "smart", "bypass", "normal", "fast", "rename", "handoff", "bug"]);
  if (req.method === "GET" && p === "/api/commands") {
    const runId = store.safeId(url.searchParams.get("runId") || "");
    const run = runId ? store.loadRun(runId) : null;
    const proj = url.searchParams.get("project") ? projects.get(String(url.searchParams.get("project"))) : null;
    const dir = run ? jobs.resolveWorkdir(run) : proj && proj.path && fs.existsSync(proj.path) ? proj.path : jobs.resolveWorkdir();
    const out = new Map();
    const { frontmatter, claudeRoots } = require("./customize");
    const add = (c) => {
      if (!c.name || out.has(c.name)) return;
      out.set(c.name, { name: c.name, description: String(c.description || "").slice(0, 240), source: c.source, scope: c.scope || "", hint: c.hint || "" });
    };
    const read = (base, kind, scope) => {
      let names = [];
      try {
        names = fs.readdirSync(base);
      } catch {
        return;
      }
      for (const n of names) {
        const file = kind === "skill" ? path.join(base, n, "SKILL.md") : path.join(base, n);
        if (kind === "command" && !n.endsWith(".md")) continue;
        let text = "";
        try {
          text = fs.readFileSync(file, "utf8").slice(0, 6000);
        } catch {
          continue;
        }
        const f = frontmatter(text);
        const name = kind === "skill" ? f.name || n : n.replace(/\.md$/, "");
        const desc = f.description || text.replace(/^---[\s\S]*?---/, "").trim().split("\n")[0] || "";
        add({ name, description: desc, source: kind, scope, hint: f["argument-hint"] });
      }
    };
    const refresh = url.searchParams.get("refresh") === "1";
    // A Devin chat lists Devin's own: its built-ins and the skills it loads (agents.devinCommands).
    const agent = store.jobOpts(store.readConfig(), run || (proj ? { project: proj.id } : null)).agent || "claude";
    const devin = agent === "devin" && !env.demo ? await require("./agents").devinCommands(dir, { refresh }) : null;
    if (devin) {
      for (const c of devin) {
        if (DEVIN_LEFT_OUT.has(c.name)) continue;
        const skill = c.category === "Skills";
        add({ name: c.name, description: c.description, source: skill ? "skill" : "built-in", scope: skill ? (c.name.includes(":") ? c.name.split(":")[0] : "devin") : "built-in", hint: c.hint });
      }
      if (run && run.kind === "orchestrator") add({ name: "brief", description: "Summary: what needs you, to-dos, workers and what moved", source: "built-in", scope: "bridge", hint: "[3h | 8h | 24h | 3d]" });
      return sendJson(res, 200, { ok: true, dir, commands: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)) });
    }
    const probe = env.demo ? null : await require("./agents").claudeProbe(dir, { refresh });
    const BUILTIN = new Set(["compact", "review", "init", "security-review", "pr-comments", "context", "cost", "usage", "clear", "model", "effort", "mcp", "agents", "config", "doctor", "recap", "insights", "ultrareview", "goal", "loop", "schedule", "batch", "simplify", "verify", "debug", "code-review", "fewer-permission-prompts", "update-config", "claude-api", "autocompact", "fast", "focus", "rename", "color", "output-style", "import", "heapdump", "reload-plugins", "reload-skills", "skill-doctor", "extra-usage", "usage-credits", "auto-mode-setup", "list-agents", "team-onboarding", "design-consent", "design-revoke"]);
    // Interactive-only commands do nothing in a headless turn.
    const TUI = new Set(["clear", "color", "config", "focus", "heapdump", "rename", "output-style", "model", "effort", "mcp", "fast", "autocompact", "reload-plugins", "reload-skills", "extra-usage", "usage-credits", "design-consent", "design-revoke", "import", "list-agents", "auto-mode-setup", "agents", "skill-doctor", "team-onboarding", "doctor", "insights", "recap", "workflow-launch-exec"]);
    for (const c of (probe && probe.commands) || []) {
      if (!c || !c.name || c.name.startsWith("__") || TUI.has(c.name)) continue;
      const tag = (/\(([^()]+)\)\s*$/.exec(c.description || "") || [])[1] || "";
      const own = tag === "user" || tag === "project";
      const plugin = !own && tag && !BUILTIN.has(c.name);
      const desc = own || plugin ? String(c.description || "").replace(/\s*\([^()]+\)\s*$/, "") : String(c.description || "");
      if (own) add({ name: c.name, description: desc, source: "skill", scope: tag, hint: c.argumentHint });
      else if (plugin) add({ name: c.name, description: desc, source: "plugin", scope: c.name.includes(":") ? c.name.split(":")[0] : tag.replace(/ sync$/, ""), hint: c.argumentHint });
      else if (BUILTIN.has(c.name)) add({ name: c.name, description: desc, source: "built-in", scope: "built-in", hint: c.argumentHint });
      else add({ name: c.name, description: desc, source: "skill", scope: "bundled", hint: c.argumentHint });
    }
    for (const [root, scope] of claudeRoots(dir)) {
      read(path.join(root, "skills"), "skill", scope);
      read(path.join(root, "commands"), "command", scope);
    }
    const home = os.homedir();
    for (const [base, scope] of [[path.join(dir, ".agents", "skills"), "project"], [path.join(dir, ".devin", "skills"), "devin · project"], [path.join(dir, ".cursor", "skills"), "cursor · project"], [path.join(home, ".agents", "skills"), "user"], [path.join(home, ".devin", "skills"), "devin"], [path.join(home, ".config", "devin", "skills"), "devin"], [path.join(home, ".codex", "skills"), "codex"]]) read(base, "skill", scope);
    // Bridge's own, handled by the app before anything reaches the agent.
    if (run && run.kind === "orchestrator") add({ name: "brief", description: "Summary: what needs you, to-dos, workers and what moved", source: "built-in", scope: "bridge", hint: "[3h | 8h | 24h | 3d]" });
    for (const b of [["compact", "Summarise the conversation so far to free up context"], ["review", "Review the current changes"], ["init", "Write a CLAUDE.md for this repo"], ["security-review", "Security review of the pending changes"]]) add({ name: b[0], description: b[1], source: "built-in", scope: "built-in" });
    return sendJson(res, 200, { ok: true, dir, commands: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)) });
  }

  // --- files in a project folder, for the `@` picker when there's no session yet ---
  if (req.method === "GET" && p === "/api/files") {
    try {
      const proj = projects.get(String(url.searchParams.get("project") || ""));
      const dir = proj && proj.path ? proj.path : jobs.resolveWorkdir();
      return sendJson(res, 200, { ok: true, ...(await require("./files").list(dir)) });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- the agents installed here and their models (composer pickers) --------
  if (req.method === "GET" && p === "/api/agents") {
    if (env.demo) return sendJson(res, 200, { ok: true, agents: require("./demo").agents() });
    return sendJson(res, 200, { ok: true, ...(await require("./agents").catalog({ refresh: url.searchParams.get("refresh") === "1" })) });
  }

  // --- their updates (Settings › Agents, server/upgrades.js): the app's alone, never a session's ---
  if (p === "/api/agents/upgrades" || p.startsWith("/api/agents/upgrades/")) {
    const upgrades = require("./upgrades");
    try {
      if (req.method === "GET" && p === "/api/agents/upgrades") return sendJson(res, 200, { ok: true, ...upgrades.view() });
      if (req.method === "POST" && (p === "/api/agents/upgrades/check" || p === "/api/agents/upgrades/install")) {
        const body = await jsonBody(req);
        const agent = String(body.agent || "");
        if (agent && !["claude", "codex", "cursor", "devin"].includes(agent)) return sendJson(res, 404, { ok: false, error: `no agent "${agent.slice(0, 40)}"` });
        return sendJson(res, 200, { ok: true, ...(p.endsWith("/check") ? await upgrades.check(agent) : upgrades.request(agent)) });
      }
      // One agent's chats load what it reads at start again; the others' are left alone.
      if (req.method === "POST" && p === "/api/agents/upgrades/restart") {
        const agent = String(await jsonBody(req).agent || "");
        if (!["claude", "codex", "cursor", "devin"].includes(agent)) return sendJson(res, 404, { ok: false, error: `no agent "${agent.slice(0, 40)}"` });
        return sendJson(res, 200, { ok: true, ...(await upgrades.restart(agent)) });
      }
      return sendJson(res, 404, { ok: false, error: `no upgrades route for ${req.method} ${p}` });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- Settings › Health: the server's error log, the app's crash reports, each agent's week (server/health.js) ---
  // ... and This Mac (server/load.js via harness.mac), whose chat actions are the app's alone (never in BRIDGE_WRITES).
  if (req.method === "GET" && p === "/api/health") return sendJson(res, 200, { ok: true, ...require("./health").view(), mac: await harness.mac() });
  if (req.method === "POST" && (p === "/api/health/leftovers" || p === "/api/health/pause")) {
    try {
      const body = await jsonBody(req);
      const id = store.safeId(String(body.runId || "")) || "-";
      return sendJson(res, 200, { ok: true, ...(p === "/api/health/pause" ? harness.pauseChat(id, body.paused !== false) : await harness.stopLeftovers(id)) });
    } catch (e) {
      return fail(res, 409, e);
    }
  }

  // --- plan usage for Claude, Codex, Cursor and Devin (status bar, Usage page) ---
  if (req.method === "GET" && p === "/api/usage") {
    try {
      return sendJson(res, 200, { ok: true, ...(await require("./usage").all({ refresh: url.searchParams.get("refresh") === "1" })) });
    } catch (e) {
      return fail(res, 500, e);
    }
  }

  // --- Settings › Spend and Tokens: CodeBurn spend, the token savers and their options (server/tokens.js) ---
  if (p.startsWith("/api/tokens/")) {
    const tokens = require("./tokens");
    try {
      if (req.method === "GET" && p === "/api/tokens/codeburn") {
        return sendJson(res, 200, await tokens.codeburn({ period: url.searchParams.get("period") || "30days", refresh: url.searchParams.get("refresh") === "1" }));
      }
      if (req.method === "GET" && p === "/api/tokens/savers") return sendJson(res, 200, { ok: true, savers: await tokens.savers() });
      if (req.method === "POST" && p === "/api/tokens/savers") {
        const body = await jsonBody(req);
        return sendJson(res, 200, { ok: true, ...(await tokens.toggle(String(body.id || ""), body.on === true)) });
      }
      if (req.method === "POST" && p === "/api/tokens/savers/option") {
        const body = await jsonBody(req);
        return sendJson(res, 200, { ok: true, ...(await tokens.setOption(String(body.id || ""), String(body.key || ""), body.value)) });
      }
      return sendJson(res, 404, { ok: false, error: `no tokens route for ${req.method} ${p}` });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- chats from the agents' own histories (Import chat) ------------------
  // GET /api/history[?agent=&q=] lists them, GET /api/history/:agent/:id
  // previews one, POST /api/history/import {agent, id} makes it a worker.
  if (p === "/api/history" || p.startsWith("/api/history/")) {
    const history = env.demo ? require("./demo").history : require("./history");
    try {
      if (req.method === "GET" && p === "/api/history") {
        const agent = String(url.searchParams.get("agent") || "");
        const opts = { agents: agent ? [agent] : undefined, q: url.searchParams.get("q") || "", runs: store.listRunSessions() };
        const out = await history.listAsync(opts);
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (req.method === "POST" && p === "/api/history/import") {
        const body = await jsonBody(req);
        const out = await harness.importChat({ agent: String(body.agent || ""), id: String(body.id || ""), project: String(body.project || ""), history });
        return sendJson(res, 200, { ok: true, ...out });
      }
      const m = p.match(/^\/api\/history\/([a-z]+)\/([^/]+)$/);
      if (req.method === "GET" && m) {
        const t = await history.readAsync(m[1], decodeURIComponent(m[2]));
        return sendJson(res, 200, { ok: true, cwd: t.cwd, total: t.messages.length, messages: t.messages.slice(-40) });
      }
      return sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- a repo's branches and worktrees (New task's workspace pickers) -------
  if (req.method === "GET" && p === "/api/git") {
    try {
      const proj = projects.get(String(url.searchParams.get("project") || ""));
      const repo = proj && proj.path ? proj.path : jobs.resolveWorkdir();
      return sendJson(res, 200, { ok: true, ...(env.demo ? require("./demo").git() : await tasks.branches(repo)) });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- MCP servers of each agent (Settings, the composer's MCP menu) --------
  if (p === "/api/mcp" || p.startsWith("/api/mcp/")) {
    try {
      const mcp = env.demo ? require("./demo").mcp : require("./mcp");
      const body = req.method === "POST" ? await jsonBody(req) : {};
      // Which folder's view: a session's (its worktree), a project's, or the default repo.
      const runId = url.searchParams.get("run") || body.run || "";
      const proj = projects.get(String(url.searchParams.get("project") || body.project || ""));
      const run = runId ? store.loadRun(runId) : null;
      // Where the chat's next turn runs: that's what its agent loads servers for.
      const dir = run ? jobs.resolveWorkdir(run) : proj && proj.path ? proj.path : jobs.resolveWorkdir();
      const refresh = url.searchParams.get("refresh") === "1";
      const ok = (extra) => sendJson(res, 200, { ok: true, dir, ...extra });
      if (req.method === "GET" && p === "/api/mcp") return ok(await mcp.all({ dir, refresh }));
      const m = p.match(/^\/api\/mcp\/(claude|codex|cursor|devin)(?:\/([^/]+)(?:\/(tools|enabled|login|test))?)?$/);
      if (!m) return sendJson(res, 404, { ok: false, error: "not found" });
      const [, agent, rawName, verb] = m;
      const name = rawName ? decodeURIComponent(rawName) : "";
      if (req.method === "GET" && !name) return ok(await mcp.list(agent, { dir, refresh }));
      if (req.method === "POST" && !name) return ok(await mcp.save(agent, { name: body.name, original: body.original || "", form: body.form || {} }, { dir }));
      if (req.method === "GET" && verb === "tools") return ok(await mcp.tools(agent, name, { dir, refresh }));
      if (req.method === "POST" && verb === "enabled") return ok(await mcp.setEnabled(agent, name, body.enabled !== false, { dir }));
      if (req.method === "POST" && verb === "login") return ok(await mcp.login(agent, name, { dir }));
      if (req.method === "POST" && verb === "test") return ok(await mcp.test(agent, name, { dir }));
      if (req.method === "DELETE" && name && !verb) return ok(await mcp.remove(agent, name, { dir }));
      return sendJson(res, 405, { ok: false, error: "method not allowed" });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- .env from Settings; a restart applies it ----------------------------
  if (p === "/api/env" || p === "/api/restart") {
    try {
      if (req.method === "GET" && p === "/api/env") return sendJson(res, 200, { ok: true, ...dotenv.describe() });
      if (req.method === "POST" && p === "/api/env") {
        const body = await jsonBody(req);
        return sendJson(res, 200, { ok: true, ...dotenv.save(body.values) });
      }
      // Once no turn runs (server/restart.js): `now` forces it, `hold` is
      // scripts/idle.js renewing its lease, `wait` moves the bound (seconds),
      // DELETE calls it off.
      if (p === "/api/restart") {
        if (req.method === "GET") return sendJson(res, 200, { ok: true, ...restart.view() });
        if (req.method === "DELETE") return sendJson(res, 200, { ok: true, cancelled: restart.cancel() });
        if (req.method === "POST") {
          const body = await jsonBody(req);
          return sendJson(res, 200, { ok: true, plan: restart.request({ now: !!body.now, hold: !!body.hold, renew: !!body.renew, except: String(body.except || ""), wait: body.wait == null ? null : Number(body.wait) }) });
        }
      }
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- the native Slack connector (a user token; no bot, no channel installs) ---
  if (p.startsWith("/api/slack/")) {
    try {
      const body = req.method === "POST" ? await jsonBody(req) : {};
      const link = (u) => store.parseSlackLink(u);
      if (req.method === "GET" && p === "/api/slack/status") return sendJson(res, 200, { ok: true, ...(await slack.status({ refresh: url.searchParams.get("refresh") === "1" })) });
      if (req.method === "GET" && p === "/api/slack/mentions") return sendFeed(res, url, { mentions: await slack.mentions() });
      if (req.method === "GET" && p === "/api/slack/thread") return sendJson(res, 200, { ok: true, ...(await slack.thread(link(url.searchParams.get("url")))) });
      if (req.method === "POST" && p === "/api/slack/reply") return sendJson(res, 200, { ok: true, ...(await slack.reply({ ...link(body.url), text: body.text })) });
      return sendJson(res, 404, { ok: false, error: `no slack route for ${req.method} ${p}` });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- what Bridge works out itself (server/identity.js) -------------------
  if ((req.method === "GET" && p === "/api/identity") || (req.method === "POST" && p === "/api/identity/refresh")) {
    if (req.method === "POST") await refreshIdentity();
    return sendJson(res, 200, { ok: true, ...identity.summary() });
  }

  // --- schedules: a chat's follow-up or a new task at a time or on a repeat (server/schedules.js) ---
  // The app's alone: sessions can't write here (policy.js BRIDGE_WRITES).
  if (p === "/api/schedules" || p.startsWith("/api/schedules/")) {
    const schedules = require("./schedules");
    try {
      const body = req.method === "POST" ? await jsonBody(req) : {};
      if (req.method === "GET" && p === "/api/schedules") return sendJson(res, 200, { ok: true, schedules: schedules.list() });
      if (req.method === "POST" && p === "/api/schedules") return sendJson(res, 200, { ok: true, schedule: schedules.create(body) });
      if (req.method === "POST" && p === "/api/schedules/preview") return sendJson(res, 200, { ok: true, next: schedules.preview(body.when) });
      const m = p.match(/^\/api\/schedules\/(s-[a-f0-9]+)(\/run)?$/);
      if (m && req.method === "POST" && m[2]) return sendJson(res, 200, { ok: true, ...(await schedules.runNow(m[1])) });
      if (m && req.method === "POST") return sendJson(res, 200, { ok: true, schedule: schedules.update(m[1], body) });
      if (m && req.method === "DELETE" && !m[2]) return sendJson(res, 200, { ok: true, deleted: schedules.remove(m[1]) });
      return sendJson(res, 404, { ok: false, error: `no schedules route for ${req.method} ${p}` });
    } catch (e) {
      return fail(res, e.missing ? 404 : e.busy ? 409 : 400, e);
    }
  }

  // --- Settings › Remote: Bridge on your phone through Paseo (server/paseo.js) ---
  if (p === "/api/paseo" || p.startsWith("/api/paseo/")) {
    const paseo = require("./paseo");
    try {
      const body = req.method === "POST" ? await jsonBody(req) : {};
      if (req.method === "GET" && p === "/api/paseo") return sendJson(res, 200, { ok: true, ...(await paseo.status()) });
      if (req.method === "POST" && p === "/api/paseo/setup") return sendJson(res, 200, { ok: true, ...(await paseo.begin()) });
      if (req.method === "POST" && p === "/api/paseo/pair") return sendJson(res, 200, { ok: true, ...(await paseo.pair({ relay: body.relay === true })) });
      if (req.method === "POST" && p === "/api/paseo/enabled") return sendJson(res, 200, { ok: true, ...(await paseo.setEnabled(body.enabled === true)) });
      return sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- Settings › Remote: the browser Inbox on your network (server/mobile.js) ---
  // Its code comes only from a POST, which sessions can't send (policy.js).
  if (p === "/api/mobile" || p.startsWith("/api/mobile/")) {
    const mobile = require("./mobile");
    try {
      const body = req.method === "POST" ? await jsonBody(req) : {};
      if (req.method === "GET" && p === "/api/mobile") return sendJson(res, 200, { ok: true, ...mobile.status() });
      if (req.method === "POST" && p === "/api/mobile") return sendJson(res, 200, { ok: true, ...(await mobile.setEnabled(body.enabled === true)) });
      if (req.method === "POST" && p === "/api/mobile/code") return sendJson(res, 200, { ok: true, ...mobile.newCode() });
      if (req.method === "POST" && p === "/api/mobile/revoke") return sendJson(res, 200, { ok: true, ...mobile.revoke(String(body.id || "")) });
      return sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- Settings › Skills, Settings › Plugins and Settings › Agents › Config (server/customize.js) ---
  if (p === "/api/customize/skills" || p.startsWith("/api/customize/")) {
    const customize = require("./customize");
    try {
      const body = req.method === "POST" ? await jsonBody(req) : Object.fromEntries(url.searchParams);
      const proj = body.project ? projects.get(String(body.project)) : null;
      const repo = proj && !proj.root ? proj.path : "";
      const ok = (extra) => sendJson(res, 200, { ok: true, ...extra });
      if (req.method === "GET" && p === "/api/customize/skills") return ok(customize.listSkills(repo));
      if (req.method === "GET" && p === "/api/customize/skills/file") return ok(customize.readSkill(body.path, repo));
      if (req.method === "POST" && p === "/api/customize/skills/file") return ok(customize.writeSkill(body.path, body.text, repo));
      if (req.method === "POST" && p === "/api/customize/skills") return ok(customize.createSkill({ ...body, repo }));
      if (req.method === "POST" && p === "/api/customize/skills/delete") return ok(customize.deleteSkill(body.path, repo));
      if (req.method === "GET" && p === "/api/customize/plugins") {
        const refresh = url.searchParams.get("refresh") === "1";
        const [claude, devin] = await Promise.all([customize.claudePlugins({ refresh }), customize.devinPlugins({ refresh })]);
        return ok({ claude, codex: customize.codexPlugins(), cursor: customize.cursorPlugins(), devin });
      }
      const agentPlugin = req.method === "POST" && p.match(/^\/api\/customize\/plugins\/(claude|codex|devin)$/);
      if (agentPlugin) return ok(await customize.agentPlugin(agentPlugin[1], String(body.action || ""), String(body.id || "")));
      // Settings › Agents › Config: the app's alone (not in policy.js BRIDGE_WRITES); never logged.
      const config = p.match(/^\/api\/customize\/config\/(claude|codex|cursor|devin)$/);
      if (config && req.method === "GET") return ok(customize.readConfig(config[1]));
      if (config && req.method === "POST") return ok(customize.writeConfig(config[1], { text: body.text, version: String(body.version || "") }));
      return sendJson(res, 404, { ok: false, error: `no customize route for ${req.method} ${p}` });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- the GitHub accounts gh is logged in to (a project's commit identity) ---
  if (req.method === "GET" && p === "/api/github/accounts") {
    return sendJson(res, 200, { ok: true, accounts: await accounts.list({ refresh: url.searchParams.get("refresh") === "1" }) });
  }

  // --- projects: the repos in the sidebar, each with its own orchestrator ---
  if (p === "/api/projects" || p.startsWith("/api/projects/")) {
    try {
      const body = req.method === "POST" ? await jsonBody(req) : {};
      const m = p.match(/^\/api\/projects\/([a-z0-9-]+)(?:\/(orchestrator))?$/);
      const all = () => projects.withRoot();
      let out;
      if (req.method === "GET" && p === "/api/projects") out = { projects: all() };
      else if (req.method === "POST" && p === "/api/projects") out = { project: projects.add(body) };
      else if (m && req.method === "POST" && m[2]) out = { runId: harness.ensureOrchestrator(m[1]).runId };
      else if (m && req.method === "POST") {
        // Through the one path that also moves its orchestrator to the agent picked for it.
        out = { project: harness.updateProject(m[1], await projectIdentity(body)) };
        if (Object.values(out.project.agents || {}).some((pick) => pick.mode)) void adaptive.warm();
        // Relay off: what it held for the project's orchestrator is yours now.
        if (body.relay === false) harness.release(projects.orchestratorId(m[1]));
      } else if (m && req.method === "DELETE") out = (projects.remove(m[1]), {});
      else return sendJson(res, 404, { ok: false, error: `no project route for ${req.method} ${p}` });
      if (req.method !== "GET") {
        memory.connect();
        bus.broadcast("projects", { projects: all() });
        bus.runsChanged();
      }
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  // --- read-only feeds for the workspace views (GitHub PRs, Linear issues) ---
  const note = req.method === "GET" && p.match(/^\/api\/sources\/granola\/([^/]+)$/);
  if (note) {
    try {
      return sendJson(res, 200, { ok: true, note: await sources.granolaNote(decodeURIComponent(note[1]), { refresh: url.searchParams.get("refresh") === "1" }) });
    } catch (e) {
      return fail(res, 502, e);
    }
  }
  const mapp = req.method === "GET" && p.match(/^\/api\/sources\/modal\/(ap-[A-Za-z0-9]+)$/);
  if (mapp) {
    try {
      return sendJson(res, 200, { ok: true, app: await sources.modalApp(mapp[1], url.searchParams.get("env") || "", { refresh: url.searchParams.get("refresh") === "1" }) });
    } catch (e) {
      return fail(res, 502, e);
    }
  }
  // Stop a listed dev server. The app's own action: deliberately not in policy.js
  // BRIDGE_WRITES, so a session can't call it.
  const stop = req.method === "POST" && p.match(/^\/api\/servers\/(\d+)\/stop$/);
  if (stop) {
    const r = await sources.stopServer(Number(stop[1]));
    return sendJson(res, r.ok ? 200 : r.status || 500, r.ok ? { ok: true, signal: r.signal } : { ok: false, error: r.error });
  }
  // Bridge's own merged PRs, newest first (Settings › Docs › Changelog).
  if (req.method === "GET" && p === "/api/changelog") {
    try {
      return sendJson(res, 200, { ok: true, ...(await sources.changelog({ refresh: url.searchParams.get("refresh") === "1" })) });
    } catch (e) {
      return fail(res, e.status || 502, e);
    }
  }
  const src = req.method === "GET" && p.match(/^\/api\/sources\/(pulls|linear|ports|vercel|incidents|granola|datadog|modal|aws)$/);
  if (src) {
    try {
      // ?account=<login>: the GitHub feed as one of gh's accounts (server/sources.js).
      const data = await sources[src[1]]({ refresh: url.searchParams.get("refresh") === "1", account: url.searchParams.get("account") || "" });
      sendFeed(res, url, data);
    } catch (e) {
      fail(res, e.status || 502, e);
    }
    return;
  }

  // --- project memory: one per project, shared by every agent (server/memory.js) ---
  if (p === "/api/memory" || p.startsWith("/api/memory/")) {
    try {
      const body =
        req.method === "POST" ? await jsonBody(req) : Object.fromEntries(url.searchParams);
      const project = String(body.project || projects.DEFAULT);
      const verb = p.slice("/api/memory".length);
      const ok = (extra) => sendJson(res, 200, { ok: true, ...extra });
      if (req.method === "GET" && verb === "") ok(memory.list(project));
      else if (req.method === "GET" && verb === "/file") ok(memory.read(project, body.name, body.proposed === "1"));
      else if (req.method === "POST" && verb === "/file") ok(memory.write(project, body.name, body.text));
      else if (req.method === "POST" && verb === "/approve") {
        ok(memory.approve(project, body.name, body.text));
        proposalsChanged();
      }
      else if (req.method === "POST" && verb === "/discard") {
        ok(memory.discard(project, body.name));
        proposalsChanged();
      }
      else if (req.method === "POST" && verb === "/type") {
        ok(memory.setType(project, body.name, body.type));
        bus.broadcast("inbox", harness.inbox()); // same time, so the scan sees no change
      }
      else if (req.method === "POST" && verb === "/bulk") {
        ok(memory.bulk(String(body.action || ""), Array.isArray(body.items) ? body.items.slice(0, 500).map((i) => ({ project: String(i?.project || ""), name: String(i?.name || "") })) : []));
        proposalsChanged();
      }
      else if (req.method === "POST" && verb === "/delete") ok(memory.remove(project, body.name));
      // Clean up: a chat that proposes a tidier memory (harness.cleanMemory).
      else if (req.method === "POST" && verb === "/cleanup") ok(await harness.cleanMemory(project));
      else sendJson(res, 404, { ok: false, error: `no memory route for ${req.method} ${p}` });
    } catch (e) {
      fail(res, 400, e);
    }
    return;
  }

  // --- transcript search (the ⌘K palette) -----------------------------------
  if (req.method === "GET" && p === "/api/search") {
    sendJson(res, 200, { ok: true, hits: store.searchRuns(url.searchParams.get("q")) });
    return;
  }

  // --- where an artifact can be shared, and a chat's shared links ------------
  if (req.method === "GET" && p === "/api/share/targets") {
    const share = require("./share");
    const run = store.safeId(url.searchParams.get("run") || "");
    sendJson(res, 200, { ok: true, ...(await share.targets({ refresh: url.searchParams.get("refresh") === "1" })), shares: run ? share.shares(run) : {} });
    return;
  }

  // --- sidebar -------------------------------------------------------------
  if (req.method === "GET" && p === "/api/runs") {
    sendJson(res, 200, { runs: store.listRunSummaries() });
    return;
  }

  // --- a worker from a Slack thread or Linear issue link (startFromText) ----
  if (req.method === "POST" && p === "/api/runs") {
    try {
      const body = await jsonBody(req);
      // An orchestrator's Slack or Linear worker starts in its own project.
      const by = byOf(body, req);
      const scope = by ? roster.slackScope(by, body.project) : { project: body.project };
      if (scope.why) return sendJson(res, 403, { ok: false, error: scope.why });
      const out = await startFromText(body.text, { project: scope.project, opts: body.opts, by, wait: body.wait !== false });
      const spawnedBy = req.session || by;
      if (spawnedBy && out.started) tasks.writeMeta(out.runId, { spawnedBy });
      bus.runsChanged();
      sendJson(res, 200, { ok: true, ...out });
    } catch (e) {
      fail(res, e.status || 400, e);
    }
    return;
  }

  // --- an artifact's versions (server/artifacts.js `keep`) -----------------
  const versionMatch = p.match(/^\/api\/runs\/([^/]+)\/artifacts\/([0-9a-f]{1,32})\/versions$/);
  if (versionMatch && req.method === "GET") {
    const id = store.safeId(decodeURIComponent(versionMatch[1]));
    const run = id ? store.loadRun(id) : null;
    const out = run && artifacts.versions(run, versionMatch[2]);
    return out ? sendJson(res, 200, { ok: true, ...out }) : sendJson(res, 404, { ok: false, error: "no such artifact" });
  }

  // --- what a chat started (`bridge started`): its tasks and its workers -----
  const startedMatch = req.method === "GET" && p.match(/^\/api\/runs\/([^/]+)\/started$/);
  if (startedMatch) {
    const id = store.safeId(decodeURIComponent(startedMatch[1]));
    if (!id || !store.loadRun(id)) return sendJson(res, 404, { ok: false, error: "no such chat" });
    const out = whatStarted.list(id, { isRunning: jobs.isRunning });
    return sendJson(res, 200, { ok: true, ...out, markdown: whatStarted.markdown(out) });
  }

  // --- whether a chat's turn is moving, and what waits behind it (`bridge ping`): a read, no turn ---
  const pingMatch = req.method === "GET" && p.match(/^\/api\/runs\/([^/]+)\/ping$/);
  if (pingMatch) {
    const id = store.safeId(decodeURIComponent(pingMatch[1]));
    if (!id || !store.runSummary(id)) return sendJson(res, 404, { ok: false, error: "no such chat" });
    const shells = whatStarted.list(id, { isRunning: jobs.isRunning }).tasks.filter((t) => t.status === "running").map(({ id: tid, type, what, startedAt }) => ({ id: tid, type, what, startedAt }));
    return sendJson(res, 200, { ok: true, turn: jobs.turns().find((t) => t.runId === id) || null, stuck: stuck.get(id), shells, queue: jobs.queueOf(id), notes: jobs.pendingCount(id) - jobs.queueOf(id).length, title: harness.titleOf(id), user: env.slackUserName });
  }

  // --- a worker's word to its project's orchestrator (`bridge tell`): from the session it's traced to ---
  if (req.method === "POST" && p === "/api/tell") {
    try {
      const body = await jsonBody(req);
      // Traced, a session is who it is; untraced (the app, a test) may name the worker.
      const from = req.session || store.safeId(String(body.from || "")) || "";
      return sendJson(res, 200, { ok: true, ...harness.tell(from, String(body.text || ""), { now: !!body.now }) });
    } catch (e) {
      return fail(res, e.status || 400, e);
    }
  }

  // --- a chat's subagents and background tasks ------------------------------
  // The output file is only ever the one Claude named for that task.
  const taskMatch = p.match(/^\/api\/runs\/([^/]+)\/tasks\/([A-Za-z0-9_-]{1,80})\/(output|stop)$/);
  if (taskMatch) {
    const id = store.safeId(decodeURIComponent(taskMatch[1]));
    const key = `${id}/${taskMatch[2]}`;
    let task = req.method === "GET" && outputFiles.get(key);
    if (!task) {
      const run = id ? store.loadRun(id) : null;
      task = run && (run.messages || []).flatMap((m) => m.tasks || []).find((t) => t.id === taskMatch[2] || t.toolUseId === taskMatch[2]);
    }
    if (!task) return sendJson(res, 404, { ok: false, error: "no such task" });
    if (req.method === "POST" && taskMatch[3] === "stop") {
      if (task.status !== "running") return sendJson(res, 409, { ok: false, error: "that task isn't running" });
      if (task.stoppable === false) return sendJson(res, 409, { ok: false, error: "its agent can't stop one task on its own" });
      const sent = jobs.stopTask(id, task.id);
      return sendJson(res, sent ? 200 : 409, sent ? { ok: true } : { ok: false, error: "the session has ended or can't stop it" });
    }
    if (req.method === "GET" && taskMatch[3] === "output") {
      // Only the file named for this task: Claude's or Bridge's own `<task id>.output`, or a
      // Cursor shell's `terminals/<task id>.txt`.
      const name = task.outputFile ? path.basename(task.outputFile) : "";
      const file = name === `${task.id}.output` || (name === `${task.id}.txt` && path.basename(path.dirname(task.outputFile)) === "terminals") ? task.outputFile : "";
      if (file) {
        if (outputFiles.size >= 1000) outputFiles.clear();
        outputFiles.set(key, { id: task.id, outputFile: file });
      }
      let text = "";
      let size = 0;
      let fd = null;
      try {
        const st = fs.statSync(file);
        size = st.size;
        const cap = 256 * 1024;
        fd = fs.openSync(file, "r");
        const buf = Buffer.alloc(Math.min(cap, size));
        const n = fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - cap));
        text = buf.subarray(0, n).toString("utf8");
      } catch {
      } finally {
        if (fd != null) fs.closeSync(fd);
      }
      return sendJson(res, 200, { ok: true, task: task.id, text, size, truncated: size > 256 * 1024, exists: !!file && fs.existsSync(file) });
    }
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  }

  // --- a chat's queued messages: reorder (`order`: the ids, first goes first) ---
  const orderMatch = p.match(/^\/api\/runs\/([^/]+)\/queue$/);
  if (orderMatch) {
    const id = store.safeId(decodeURIComponent(orderMatch[1]));
    if (!id) return sendJson(res, 400, { ok: false, error: "bad run id" });
    if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
    const body = await jsonBody(req);
    if (!Array.isArray(body.order) || !body.order.every((q) => typeof q === "string")) return sendJson(res, 400, { ok: false, error: "order: a list of queued ids" });
    return sendJson(res, 200, { ok: true, moved: jobs.reorderQueued(id, body.order), queue: jobs.queueOf(id) });
  }

  // --- a chat's queued messages: edit, remove, steer into the turn, or send now (interrupting) ---
  const queueMatch = p.match(/^\/api\/runs\/([^/]+)\/queue\/([\w-]+)(\/send|\/steer)?$/);
  if (queueMatch) {
    const id = store.safeId(decodeURIComponent(queueMatch[1]));
    const qid = queueMatch[2];
    if (!id) return sendJson(res, 400, { ok: false, error: "bad run id" });
    try {
      if (req.method === "DELETE" && !queueMatch[3]) return sendJson(res, 200, { ok: jobs.editQueued(id, qid, null) });
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
      const body = await jsonBody(req);
      if (queueMatch[3] === "/steer") return sendJson(res, 200, { ok: true, ...jobs.steerItem(id, qid, String(body.turn || "")) });
      if (queueMatch[3]) {
        const item = jobs.queueOf(id).find((m) => m.id === qid);
        if (!item) throw new Error("that message has already gone out");
        return sendJson(res, 200, { ok: true, ...jobs.interrupt(id, item.text, { config: store.readConfig(), id: qid }) });
      }
      const text = String(body.text || "").trim();
      if (!text) throw new Error("empty message");
      if (text.length > 20000) throw new Error("message too long");
      return sendJson(res, 200, { ok: jobs.editQueued(id, qid, text) });
    } catch (e) {
      return fail(res, 409, e);
    }
  }

  // --- one chat ------------------------------------------------------------
  const runMatch = p.match(/^\/api\/runs\/([^/]+)(?:\/(\w+))?$/);
  if (runMatch) {
    const id = store.safeId(decodeURIComponent(runMatch[1]));
    const verb = runMatch[2];
    if (!id) {
      sendJson(res, 400, { ok: false, error: "bad run id" });
      return;
    }
    // A write from an orchestrator (`bin/bridge`, body `by`: its chat id) may
    // only touch chats in its scope; `self` lets it write its own (agent).
    const outOfScope = (body, opts) => (byOf(body, req) ? roster.refuse(byOf(body, req), id, opts) : "");

    if (req.method === "GET" && !verb) {
      // Current to the last streamed delta: `seq` tells the app which of the
      // deltas it holds are already in here (see jobs.flushLive).
      const seq = jobs.flushLive(id);
      // The app reads a chat a page at a time (server/pages.js): its end
      // (`rows`, `have` the stamp it holds), or the messages before one it has.
      const rows = Number(url.searchParams.get("rows")) || 0;
      const older = url.searchParams.get("before");
      if (rows || older) {
        const page = older
          ? pages.before(id, older, { rows: rows || pages.ROWS, count: Number(url.searchParams.get("count")) || 0 })
          : pages.tail(id, { rows, have: url.searchParams.get("have") || "" });
        if (!page) {
          sendJson(res, 404, { ok: false, error: "no such run" });
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(`${page},"seq":${seq},"queue":${json(jobs.queueOf(id))}}`);
        return;
      }
      const body = store.runBytes(id);
      if (!body) {
        sendJson(res, 404, { ok: false, error: "no such run" });
        return;
      }
      // No `running` alongside it: the app tracks live jobs through the
      // `jobs` event on the SSE stream, which is pushed the moment one starts
      // or ends rather than only when a chat happens to be fetched.
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.write('{"run":');
      res.write(body);
      res.end(`,"seq":${seq},"queue":${json(jobs.queueOf(id))}}`);
      return;
    }

    // This chat's job options — which repo, model, permission mode, effort and
    // context window its next job runs with. Sparse: only the keys you have
    // actually changed are stored, so a chat you never tuned keeps following
    // the Settings defaults.
    if (req.method === "POST" && verb === "opts") {
      try {
        const body = await jsonBody(req);
        const run = store.loadRun(id);
        if (!run) throw new Error("unknown run");
        const clean = store.sanitizeJobOpts(body.opts);
        if (orchestratorPick(run, clean)) Object.assign(run, store.loadRun(id));
        // A chat handed to another agent keeps its mode's rung (jobs.agentMode), said in the chat.
        const from = store.jobOpts(store.readConfig(), run).agent || "claude";
        const mode = clean.agent && clean.agent !== from && clean.permissionMode == null && jobs.agentMode(run, from, clean.agent);
        const move = mode ? jobs.modeMove(run, from, clean.agent, mode) : "";
        run.opts = { ...run.opts, ...clean, ...(mode ? { permissionMode: mode } : {}) };
        const { AGENTS } = require("./agents");
        if (move) bus.broadcast("message", { runId: id, message: store.appendMessage(run, { role: "event", phase: "agent", text: `Agent changed from ${AGENTS[from].label} to ${AGENTS[clean.agent].label}${move}` }) });
        store.saveRun(run);
        bus.broadcast("run-updated", { runId: id });
        sendJson(res, 200, { ok: true, opts: run.opts, effective: store.jobOpts(store.readConfig(), run) });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    if (req.method === "POST" && verb === "followup") {
      try {
        // A worker's word goes to its orchestrator alone (`bridge tell`, capped): never as yours into any chat.
        if (req.session && !projects.isOrchestrator(req.session)) return sendJson(res, 403, { ok: false, error: "a worker messages only its orchestrator: bridge tell" });
        const body = await jsonBody(req);
        const why = outOfScope(body);
        if (why) return sendJson(res, 403, { ok: false, error: why });
        // A replacement's text comes as `replacement`, never `text`: a server without corrections refuses it as empty rather than sending it as new.
        const fix = { replace: String(body.replace || ""), withdraw: String(body.withdraw || ""), promote: String(body.promote || "") };
        const text = String((fix.replace ? body.replacement : body.text) || "").trim();
        if (!text && !fix.withdraw && !fix.promote) throw new Error("empty follow-up");
        if (text.length > 20000) throw new Error("follow-up too long");
        // The composer sends what it is showing along with the message, so the
        // job can never run under options you changed but that hadn't landed.
        if (!fix.replace && !fix.withdraw && !fix.promote) applyOpts(id, body.opts);
        sendJson(res, 200, { ok: true, ...(await harness.followup(id, text, { mode: String(body.mode || ""), by: byOf(body, req), ...fix })) });
      } catch (e) {
        fail(res, 409, e);
      }
      return;
    }

    // `bridge artifact <file>`: the file rendered beside the chat, a card in the
    // reply streaming now (server/artifacts.js). A worker's alone: an
    // orchestrator's chat takes none, and an orchestrator makes none (traced or
    // by its `by`), so a picture it wants is a worker's to draw.
    if (req.method === "POST" && verb === "artifact") {
      try {
        const body = await jsonBody(req);
        if (projects.isOrchestrator(id) || projects.isOrchestrator(byOf(body, req))) return sendJson(res, 403, { ok: false, error: "orchestrators don't make artifacts: answer in text, or ask a worker to make one (followup, or spawn)" });
        jobs.flushLive(id);
        const run = store.loadRun(id);
        if (!run) return sendJson(res, 404, { ok: false, error: "no such run" });
        const step = artifacts.step(run, body);
        if (jobs.addLiveStep(id, step) < 0) return sendJson(res, 409, { ok: false, error: "no turn is running in that chat: an artifact shows in the reply that made it" });
        artifacts.keep(id, step);
        sendJson(res, 200, { ok: true, ...step });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    // Share an artifact (server/share.js): the app's alone, so no session
    // publishes anything (not in policy.js BRIDGE_WRITES).
    if (req.method === "POST" && verb === "share") {
      try {
        const body = await jsonBody(req);
        sendJson(res, 200, { ok: true, ...(await require("./share").publish(id, String(body.artifact || ""), { team: String(body.team || ""), file: String(body.file || "") })) });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: String(e.message || e), ...(e.needsSso ? { needsSso: true } : {}) });
      }
      return;
    }

    if (req.method === "POST" && verb === "agent") {
      try {
        const body = await jsonBody(req);
        const why = outOfScope(body, { self: true });
        if (why) return sendJson(res, 403, { ok: false, error: why });
        const clean = store.sanitizeJobOpts({ agent: body.agent });
        if (!clean.agent) throw new Error("agent is claude, codex, cursor or devin");
        // A model the agent doesn't list is refused, never run as its default.
        clean.agentModel = body.model ? await require("./agents").checkModel(clean.agent, String(body.model)) : "";
        const run = store.loadRun(id);
        if (!run) throw new Error("unknown run");
        if (run.kind === "orchestrator") {
          setOrchestrator(run, clean.agent, clean.agentModel);
          const after = store.jobOpts(store.readConfig(), store.loadRun(id));
          return sendJson(res, 200, { ok: true, agent: clean.agent, model: clean.agent === "claude" ? after.model || "" : after.agentModel || "", queued: jobs.isRunning(id) });
        }
        const { before, move } = require("./failover").pin(run, clean.agent, clean.agentModel);
        const labels = { claude: "Claude", codex: "Codex", cursor: "Cursor", devin: "Devin" };
        const label = labels[clean.agent];
        const text = `Agent changed from ${labels[before]} to ${label}; ${jobs.isRunning(id) ? "the current turn will finish and " : ""}the next turn will use ${label}${move}`;
        const msg = store.appendMessage(run, { role: "event", phase: "agent", text });
        store.saveRun(run);
        bus.broadcast("message", { runId: id, message: msg });
        bus.broadcast("run-updated", { runId: id });
        return sendJson(res, 200, { ok: true, agent: clean.agent, model: clean.agent === "claude" ? run.opts.model || "" : run.opts.agentModel || "", queued: jobs.isRunning(id) });
      } catch (e) {
        return fail(res, 400, e);
      }
    }

    // Spawn a worker on a chat that hasn't had one yet (a Slack thread).
    if (req.method === "POST" && verb === "start") {
      try {
        const body = await jsonBody(req);
        applyOpts(id, body.opts);
        const out = await harness.spawnSlack(id);
        bus.runsChanged();
        sendJson(res, 200, { ok: true, ...out });
      } catch (e) {
        fail(res, 409, e);
      }
      return;
    }

    // Answer whatever the running session stopped to ask — a permission
    // request, a question, or a plan waiting for approval. The session is
    // blocked until this lands, which is why it is the one route that reaches
    // straight into a live child process rather than going through the run file.
    if (req.method === "POST" && verb === "answer") {
      try {
        const body = await jsonBody(req);
        const askId = String(body.askId || "");
        if (!askId) throw new Error("which question?");
        const out = jobs.answerAsk(id, askId, {
          behavior: body.behavior,
          message: body.message,
          answers: body.answers,
          always: body.always,
          text: body.text,
        });
        sendJson(res, 200, out);
      } catch (e) {
        // 409, not 400: the usual cause is another window (or a stale one) having
        // answered it already, which is a race rather than a bad request.
        fail(res, 409, e);
      }
      return;
    }

    // The composer's `@` picker: the files in this session's folder.
    if (req.method === "GET" && verb === "files") {
      try {
        const run = store.loadRun(id);
        if (!run) throw new Error("no such run");
        const meta = tasks.exists(id) ? tasks.readMeta(id) || {} : {};
        const dir = meta.worktree && fs.existsSync(meta.worktree) ? meta.worktree : jobs.resolveWorkdir(run);
        return sendJson(res, 200, { ok: true, ...(await require("./files").list(dir)) });
      } catch (e) {
        return fail(res, 400, e);
      }
    }

    // Start the orchestrator over: an empty chat and a fresh agent session.
    if (req.method === "POST" && verb === "clear") {
      if (!projects.isOrchestrator(id)) return sendJson(res, 409, { ok: false, error: "only an orchestrator chat can be cleared" });
      try {
        harness.clear(id);
        bus.runsChanged();
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return fail(res, 409, e);
      }
    }

    // Retry, fork and resume (server/harness.js): what going back to a
    // message would touch, then the move itself.
    if (req.method === "GET" && verb === "version") {
      const reply = versions.get(id, url.searchParams.get("message"), url.searchParams.get("version"));
      return reply ? sendJson(res, 200, { ok: true, reply }) : sendJson(res, 404, { ok: false, error: "Answer unavailable" });
    }
    if (req.method === "GET" && verb === "rewind") {
      try {
        return sendJson(res, 200, { ok: true, ...(await harness.rewind(id, { message: String(url.searchParams.get("message") || ""), mode: url.searchParams.get("mode") === "fork" ? "fork" : "retry" })) });
      } catch (e) {
        return fail(res, 409, e);
      }
    }
    if (req.method === "POST" && (verb === "retry" || verb === "fork" || verb === "resume")) {
      try {
        const body = await jsonBody(req);
        const out =
          verb === "retry"
            ? await harness.retry(id, { message: String(body.message || ""), revert: body.revert === true })
            : verb === "fork"
              ? await harness.fork(id, { message: String(body.message || ""), files: body.files === "then" ? "then" : "now" })
              : await harness.resume(id, { note: String(body.note || "").slice(0, 2000), turn: String(body.turn || "") });
        bus.runsChanged();
        return sendJson(res, 200, { ok: true, ...out, message: undefined });
      } catch (e) {
        return fail(res, 409, e);
      }
    }

    // Free up context: /compact for Claude, a self-handoff for the others.
    if (req.method === "POST" && verb === "compact") {
      try {
        const body = await jsonBody(req);
        const out = jobs.compact(id, { config: store.readConfig(), instructions: body.instructions });
        return sendJson(res, 200, { ok: true, native: out.native });
      } catch (e) {
        return fail(res, 409, e);
      }
    }

    // `#` in the composer: a briefing of this session, written to a file
    // another session's agent can read, plus where its transcript lives.
    if (req.method === "GET" && verb === "reference") {
      try {
        const run = store.loadRun(id);
        if (!run) throw new Error("no such run");
        const meta = tasks.exists(id) ? tasks.readMeta(id) || {} : {};
        const title = meta.title || run.title || run.who || id;
        const transcript = path.join(store.PATHS.runs, `${id}.json`);
        const text = require("./agents").briefing(run, {
          meta,
          report: tasks.exists(id) ? tasks.readReport(id) : null,
          title: `# Referenced session: ${title}`,
          intro: `Session id \`${id}\`. This is a summary of another Bridge session, for context: don't act on it unless asked. The full transcript is the JSON file below.`,
          transcript,
          now: false,
          lines: 40,
        });
        const dir = path.join(env.dataDir, "references");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${id}.md`);
        fs.writeFileSync(file, text);
        return sendJson(res, 200, { ok: true, path: file, transcript, title, worktree: meta.worktree || "" });
      } catch (e) {
        return fail(res, 400, e);
      }
    }

    if (req.method === "POST" && verb === "stop") {
      let body = {};
      try {
        body = await jsonBody(req);
      } catch {}
      const why = outOfScope(body);
      if (why) return sendJson(res, 403, { ok: false, error: why });
      // From a Stuck card: only the turn it showed, never one that started since.
      const live = body.turn ? jobs.turns().find((t) => t.runId === id) : null;
      if (body.turn && (!live || live.msgId !== String(body.turn))) return sendJson(res, 409, { ok: false, error: "that stuck turn already ended" });
      sendJson(res, 200, { ok: true, stopped: jobs.stop(id) });
      return;
    }

    // A chat's title (the sidebar's name for it): a task's in its meta, any
    // other's on the run; an orchestrator goes by its project's name.
    if (req.method === "POST" && verb === "title") {
      try {
        const body = await jsonBody(req);
        const why = outOfScope(body);
        if (why) return sendJson(res, 403, { ok: false, error: why });
        const title = String(body.title || "").replace(/\s+/g, " ").trim().slice(0, 80);
        if (!title) throw new Error("a title can't be empty");
        const chat = store.runSummary(id);
        if (!chat) throw new Error(`no such chat: ${id}`);
        if (chat.kind === "orchestrator" || projects.isOrchestrator(id)) throw new Error("an orchestrator goes by its project's name");
        if (chat.kind === "task" && tasks.exists(id)) {
          tasks.writeMeta(id, { title });
          await harness.nameBranch(id);
        } else store.setTitle(id, title);
        bus.runsChanged();
        sendJson(res, 200, { ok: true, title });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    // The chat's Terminal tab: the command that resumes its session in a shell.
    if (req.method === "GET" && verb === "terminal") {
      try {
        if (env.demo && !store.loadRun(id)) throw new Error("unknown run");
        sendJson(res, 200, { ok: true, ...(env.demo ? require("./demo").terminal(id) : jobs.terminalInfo(id, { config: store.readConfig() })) });
      } catch (e) {
        fail(res, 404, e);
      }
      return;
    }

    // The session's working folder: what changed, per-file diffs, and the
    // commit / push / PR actions you take on them from the app. An
    // orchestrator's is its project's checkout, with the graph, fetch, pull
    // (fast-forward only) and sync of a Source Control view. Whatever reaches
    // Git or GitHub runs as the chat's project's GitHub account, if it has one.
    if (["changes", "diff", "commit", "push", "pr", "graph", "show", "fetch", "pull", "sync"].includes(verb)) {
      const changes = env.demo ? require("./demo").changes : require("./changes");
      try {
        const run = store.loadRun(id);
        if (!run) throw new Error("no such run");
        const meta = tasks.exists(id) ? tasks.readMeta(id) || {} : {};
        const project = run.kind === "orchestrator" ? projects.get(run.project) : null;
        const dir = env.demo ? (project ? require("./demo").REPO : meta.worktree) || "" : project && project.path && fs.existsSync(project.path) ? project.path : meta.worktree && fs.existsSync(meta.worktree) ? meta.worktree : jobs.resolveWorkdir(run);
        const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
        const account = (projects.get(projects.of(run, meta)) || {}).github || null;
        if (req.method === "GET" && verb === "pr") {
          return sendJson(res, 200, { ok: true, ...(await changes.activity(url.searchParams.get("url") || store.prLinks(run, meta)[0], { refresh: url.searchParams.get("refresh") === "1", account })) });
        }
        if (req.method === "GET" && verb === "changes") {
          // The files it wrote outside the checkout (another worktree of its repo's labelled), and the home the app shortens them to `~` by.
          const written = env.demo ? require("./demo").written(id) : require("./written").list(run, { dir, id, worktrees: await tasks.worktreeList(dir) });
          return sendJson(res, 200, { ok: true, ...(await changes.status(dir)), written, home: env.demo ? require("./customize").home() : os.homedir() });
        }
        if (req.method === "GET" && verb === "diff") return sendJson(res, 200, { ok: true, diff: await changes.diff(dir, url.searchParams.get("file")) });
        if (req.method === "GET" && verb === "graph") return sendJson(res, 200, { ok: true, ...(await changes.graph(dir, url.searchParams.get("limit"))) });
        if (req.method === "GET" && verb === "show") {
          const sha = url.searchParams.get("sha");
          if (url.searchParams.has("file")) return sendJson(res, 200, { ok: true, ...(await changes.showFile(dir, sha, url.searchParams.get("file"), url.searchParams.get("from") || "")) });
          return sendJson(res, 200, { ok: true, ...(await changes.show(dir, sha, account, { refresh: url.searchParams.get("refresh") === "1" })) });
        }
        if (req.method === "POST" && verb === "commit") return sendJson(res, 200, { ok: true, ...(await changes.commit(dir, body.message, account)) });
        if (req.method === "POST" && (verb === "push" || verb === "sync")) {
          const out = await (verb === "push" ? changes.push(dir, account) : changes.sync(dir, account));
          sources.prChanged(store.prLinks(run, meta));
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (req.method === "POST" && verb === "fetch") return sendJson(res, 200, { ok: true, ...(await changes.fetchRemote(dir, account)) });
        if (req.method === "POST" && verb === "pull") return sendJson(res, 200, { ok: true, ...(await changes.pull(dir, account)) });
        if (req.method === "POST" && verb === "pr") {
          const prUrl = await changes.openPr(dir, body, account);
          const fresh = store.loadRun(id);
          fresh.prUrl = prUrl;
          store.saveRun(fresh);
          if (tasks.exists(id)) tasks.writeMeta(id, { prUrl });
          bus.broadcast("runs", { runs: store.listRunSummaries() });
          sources.prChanged([prUrl]);
          return sendJson(res, 200, { ok: true, prUrl });
        }
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e.message || e) });
      }
    }

    // Pinned: the sidebar's Pinned and the board's first column.
    if (req.method === "POST" && (verb === "pin" || verb === "project")) {
      try {
        const body = await jsonBody(req);
        const why = outOfScope(body);
        if (why) return sendJson(res, 403, { ok: false, error: why });
        // Moving a chat into a project takes it out of Pinned when the caller
        // asks (`pinned: false`): the sidebar lists a pinned chat only under
        // Pinned, so a move that kept the pin would look like nothing happened.
        const out = verb === "pin" ? { pinned: store.setPinned(id, !!body.pinned) } : { project: store.setProject(id, String(body.project || "")) };
        if (verb === "project" && body.pinned === false) out.pinned = store.setPinned(id, false);
        bus.runsChanged();
        sendJson(res, 200, { ok: true, ...out });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    // The PR and Linear links you set by hand in the Details panel.
    if (req.method === "POST" && verb === "links") {
      try {
        const links = store.setLinks(id, await jsonBody(req));
        if (links.linear) await harness.nameBranch(id);
        bus.runsChanged();
        sendJson(res, 200, { ok: true, links });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    // The status you picked for this chat (status.js; "" = Automatic): a drag,
    // Properties › Status or `bridge move`. Dragged out of Pinned,
    // `pinned: false` unpins it in the same write.
    if (req.method === "POST" && verb === "status") {
      try {
        const body = await jsonBody(req);
        const why = outOfScope(body);
        if (why) return sendJson(res, 403, { ok: false, error: why });
        const pick = store.setStatus(id, body.status);
        if (body.pinned === false) store.setPinned(id, false);
        bus.runsChanged();
        sendJson(res, 200, { ok: true, pick, status: (store.runSummary(id) || {}).status || "" });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    // Clears the unread dot (on every chat open and leave).
    if (req.method === "POST" && verb === "seen") {
      if (store.markSeen(id)) bus.runsChanged();
      sendJson(res, 200, { ok: true });
      return;
    }

    // What archiving would do with the chat's worktree (the archive dialog asks first).
    if (req.method === "GET" && verb === "archive") {
      try {
        sendJson(res, 200, { ok: true, worktree: env.demo ? require("./demo").archive(id) : await harness.worktreeState(id) });
      } catch (e) {
        fail(res, 400, e);
      }
      return;
    }

    // Archive a chat, or bring it back ({ archived: false }); `deleteWorktree`
    // removes a worktree Bridge made, refusing (409, `refused`) on uncommitted
    // or unpushed work unless `force`.
    if (req.method === "POST" && verb === "archive") {
      try {
        const body = await jsonBody(req);
        const on = body.archived !== false;
        const why = outOfScope(body);
        if (why) return sendJson(res, 403, { ok: false, error: why });
        if (on && projects.isOrchestrator(id)) {
          sendJson(res, 409, { ok: false, error: "the orchestrator chat can't be archived" });
          return;
        }
        if (on && jobs.isRunning(id)) {
          sendJson(res, 409, { ok: false, error: "stop the running job first" });
          return;
        }
        sendJson(res, 200, { ok: true, ...(await harness.archive(id, on, { deleteWorktree: !!body.deleteWorktree, force: !!body.force && !byOf(body, req) && !req.session })) });
      } catch (e) {
        sendJson(res, e.refused ? 409 : 400, { ok: false, error: String(e.message || e), ...(e.refused ? { refused: true } : {}) });
      }
      return;
    }
  }

  // --- toggles + settings --------------------------------------------------
  // Common rules: { text, default, custom, home }.
  if (p === "/api/rules" && (req.method === "GET" || req.method === "POST")) {
    try {
      if (req.method === "GET") return sendJson(res, 200, { ok: true, ...rules.get() });
      const body = await jsonBody(req);
      sendJson(res, 200, { ok: true, ...(body.reset ? rules.reset() : rules.save(body.text)) });
    } catch (e) {
      fail(res, 400, e);
    }
    return;
  }

  // The chats on screen with an empty composer: where prompt suggestions are made (server/suggest.js).
  if (req.method === "POST" && p === "/api/suggest/focus") {
    try {
      const body = await jsonBody(req);
      sendJson(res, 200, { ok: true, ...require("./suggest").setFocus(body.runs) });
    } catch (e) {
      fail(res, 400, e);
    }
    return;
  }

  if (req.method === "POST" && p === "/api/config") {
    try {
      const incoming = await jsonBody(req);
      // The GitHub feed's default account: one gh is logged in to, or "" for gh's active one.
      const gha = incoming.harness && incoming.harness.githubAccount;
      if (gha && !(await accounts.list({ refresh: true })).some((a) => a.host === "github.com" && a.login === String(gha))) throw new Error(`gh isn't logged in to ${gha} on github.com (gh auth login)`);
      const config = store.writeConfig(incoming);
      // Prompt suggestions turned on or off: Claude turns running now follow it (jobs.pauseSuggestions).
      for (const id of jobs.runningIds()) jobs.pauseSuggestions(id);
      bus.broadcast("state", snapshot());
      sendJson(res, 200, { ok: true, config });
    } catch (e) {
      fail(res, 400, e);
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
}

/* ---------------------------------------------------- watching the files */

// config.json can be edited by hand while the dashboard is open; stat-polling
// one small file costs nothing and keeps the app honest.
let configStamp = 0;

function pollFiles() {
  let mtime = 0;
  try {
    mtime = fs.statSync(store.PATHS.config).mtimeMs;
  } catch {}
  if (mtime !== configStamp) {
    configStamp = mtime;
    bus.broadcast("state", snapshot());
  }
  proposalsChanged();
  restart.announce();
}

// Memory proposals can come from any agent, Bridge's or not: a new one is
// announced once (the app notifies) and the Memory page's Requests follow the folder.
// Never throws: it runs on a timer and after a route has already answered.
function proposalsChanged() {
  try {
    const { changed, added } = memory.scan();
    if (!changed) return;
    const list = harness.inbox();
    for (const a of added) {
      const p = list.memory.find((m) => m.project === a.project && m.name === a.name);
      if (p) bus.broadcast("memory", { project: p.project, projectName: p.projectName, name: p.name, title: p.title, desc: p.desc });
    }
    bus.broadcast("inbox", list);
  } catch (e) {
    console.error("memory proposals:", e.message);
  }
}

/* -------------------------------------------------------------------- go */

// The rules go into your home before any turn starts, so none carries them twice.
rules.connect();
if (projects.withRoot().some((project) => Object.values(project.agents || {}).some((pick) => pick.mode))) void adaptive.warm();

// Every session died with the last process: settle what it left running
// before the first render (and, on the first boot with seen times, seed
// them from each chat's own), start what a restart held, then recovery
// turns lost workers into outcomes, and schedules run what came due meanwhile.
jobs.resumeHeld(store.settleInterrupted());
harness.start();
require("./schedules").start();
require("./upgrades").start();
// What only the files say (the config changed, a memory proposal arrived, a
// restart is pending) is noticed by looking. With no app stream open and no
// turn running there is nobody to tell, so the look goes to once every ten
// seconds; an app connecting or a turn starting puts it back to every 1.5s
// at once.
const FILES_FAST = 1500, FILES_SLOW = 10000;
let filesTimer = null;
function pollFilesLoop() {
  pollFiles();
  const busy = bus.watching() || jobs.runningIds().length > 0;
  filesTimer = setTimeout(pollFilesLoop, busy ? FILES_FAST : FILES_SLOW);
  filesTimer.unref();
}
const pollFilesNow = () => {
  clearTimeout(filesTimer);
  pollFilesLoop();
};
bus.onLive(pollFilesNow);
jobs.events.on("start", pollFilesNow);
pollFilesLoop();

// Almost always means a dashboard from an earlier terminal is still alive —
// it survives the shell that started it. Say so instead of dumping a stack.
server.on("error", (err) => {
  if (err.code !== "EADDRINUSE") throw err;
  console.error(`port ${PORT} is already in use — a dashboard is probably already running.`);
  console.error(`  open it:   http://localhost:${PORT}`);
  console.error(`  stop it:   npm stop   (the background copy npm start runs)`);
  console.error(`  find it:   lsof -nP -iTCP:${PORT} -sTCP:LISTEN`);
  console.error(`  replace:   kill $(lsof -t -iTCP:${PORT} -sTCP:LISTEN) && node server`);
  console.error(`  or move:   BRIDGE_PORT=4320 node server`);
  process.exit(1);
});

/** Work out identities and PATH again; broadcast what changed to the app. */
async function refreshIdentity() {
  await identity.resolve().catch(() => null);
  bus.broadcast("identity", identity.summary());
}

server.listen(PORT, "127.0.0.1", () => {
  setTimeout(() => refreshIdentity(), 1500);
  memory.connect();
  // An RTK Cursor hook from before Bridge wrapped it asks about every command headless Cursor runs.
  if (require("./home").ownsHome()) {
    require("./tokens").rtkCursorFix();
    // Cursor and Devin read hooks only from their files: the guard goes there.
    require("./home").guardHooks();
    require("./projects").shield();
  }
  require("./paseo").boot();
  require("./mobile").boot();
  const config = store.readConfig();
  console.log(`bridge server  ->  http://localhost:${PORT}/api`);
  console.log(`  runs:      ${store.PATHS.runs}`);
  console.log(`  config:    ${store.PATHS.config}`);
  console.log(`  follow-up: ${jobs.resolveWorkdir()}  (model: ${config.followup.model})`);
});
