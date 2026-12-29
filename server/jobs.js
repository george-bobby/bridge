/**
 * Jobs — the thing that makes a chat a chat.
 *
 * Two kinds, one machine:
 *
 *   task       a worker's first turn, from a brief: `bridge spawn`, New task,
 *              or a Slack thread. It reads the brief and begins, in its own
 *              worktree.
 *   followup   every later turn: a message you typed, or one the harness
 *              sends (a relay, an answer, a nudge). It resumes the chat's
 *              session, on Claude Code, Codex, Cursor or Devin (the last
 *              three translated by server/agents.js), in the chat's workdir.
 *
 * Both default to running with permissions skipped:
 * they edit files, push commits and can reply in Slack. That is the point — a
 * dashboard where you can only leave notes is an archive, not a control panel.
 * The composer can narrow any single chat to plan, manual or edit mode (see
 * permissionArgs below), and also picks the repo, model, effort and context
 * window per chat; Settings only supplies the starting values.
 *
 * Session continuity is by minted uuid rather than by scraping one out of the
 * output: the first job in a chat passes `--session-id <uuid>` and every later
 * one passes `--resume <uuid>`, so a follow-up already knows what the earlier
 * turns did.
 *
 * ## The session can talk back
 *
 * Jobs are spawned over the CLI's bidirectional stream protocol
 * (`--input-format stream-json` with a live stdin) rather than as a one-shot
 * `-p "<prompt>"`, and with `--permission-prompt-tool stdio`. That single flag
 * is what turns this from a viewer into a console:
 *
 *   - the CLI emits `control_request`/`can_use_tool` on stdout instead of
 *     silently refusing, so *you* decide, from the dashboard, mid-run;
 *   - it enables AskUserQuestion, EnterPlanMode and ExitPlanMode, which are
 *     absent from a headless session's toolset otherwise. A plan-mode run can
 *     now hand you a plan and wait, and you approve it into a build.
 *
 * Those prompts are the agent's own (the guard only ever denies) and reach
 * you unless Bridge answers them itself (onAsk, server/relay.js live()): a
 * worker relay covers leaves none waiting. Under `bypassPermissions` only
 * questions, plan approvals and Claude Code's own checks (an rm it can't
 * resolve) route here; Bridge allows the last itself, so a full-access job
 * stops only when it genuinely needs an answer. Codex and Devin raise theirs
 * through their adapters (server/agents.js), as the same control request.
 *
 * With a live stdin the child doesn't exit on its own: it waits for more
 * input. `result` is the signal to close stdin, and that is the only way a
 * job ends cleanly — see `wire()`. Not while Claude has more coming (a
 * background task, a /loop's scheduled prompt): it starts turns of its own,
 * whose permission prompts need stdin like any other, and a message sent
 * meanwhile goes into the same process as a turn of its own.
 */

const { spawn, execFileSync } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const projects = require("./projects");
const accounts = require("./accounts");
const agents = require("./agents");

const { EventEmitter } = require("events");

const env = require("./env");
const store = require("./store");
const bus = require("./bus");
const tasks = require("./tasks");
const memory = require("./memory");
const roster = require("./roster");
const commonRules = require("./rules");
const checkpoint = require("./checkpoint");
const relay = require("./relay");
const asks = require("./asks");
const suggest = require("./suggest");
const { json, clip, readJson, writeJson } = require("./text");
const versions = require("./versions");

const ROOT = path.join(__dirname, "..");
const BRIDGE = path.join(ROOT, "bin", "bridge");

/**
 * Job lifecycle, for server/harness.js: `start` and `end` per job. The watcher is
 * what turns "a job ended" into a harness outcome (report, idle-without-report,
 * usage-limit, ...), so it listens here rather than being called from wire().
 */
const events = new EventEmitter();

/** Follow-ups that arrived while a job was mid-turn, delivered when it ends.
 *  The harness's equivalent of "wait until the worker is idle, then type". */
const pending = new Map(); // runId -> [{ id, text, label, role, at }]

// One in-flight job per chat. A second send while the first is streaming would
// resume the same session id concurrently, which is a good way to corrupt it.
const running = new Map(); // runId -> { child, msgId, kind, startedAt, lastEventAt, openTool, asks, ... }

const isRunning = (runId) => running.has(runId);

// Chats a retry is putting back files in: no turn starts there until it's done.
const reserved = new Set();
// Chats whose failed turn waits for its agent to answer again (harness.agentFailed):
// what's queued meanwhile goes after that turn has run again. A start of
// your own (a retry, a relaunch, an interrupt) goes at once and ends the wait.
const retrying = new Set();
let steerSeq = 0; // steers in the order they were sent, across chats and processes
const awaitAgent = (runId, on) => (on ? retrying.add(runId) : retrying.delete(runId));
/** Hold `runId` for a rewind; returns the release. */
function reserve(runId) {
  if (running.has(runId) || reserved.has(runId)) throw new Error("this chat is busy: stop its turn first");
  reserved.add(runId);
  return () => reserved.delete(runId);
}
const runningIds = () => [...running.keys()];
/** Seed the app's message/done stream on reconnect. A process can outlive its reply. */
const activeTurns = () => Object.fromEntries([...running].filter(([, j]) => j.replyRunning?.()).map(([id, j]) => [id, { id: j.msgId, agent: j.agent || "claude" }]));
/** Each running job's agent pid -> its run id: server/caller.js traces a request to the session it came from. */
const sessionPids = () => new Map([...running].filter(([, j]) => j.child && j.child.pid).map(([id, j]) => [j.child.pid, id]));
/** What a live job was last seen doing, for `bridge status`. */
function activity(runId) {
  const j = running.get(runId);
  if (!j) return null;
  return {
    lastEventAt: j.lastEventAt,
    tool: j.openTool || "",
    awaiting: !!(j.asks && j.asks.size),
  };
}
/** Every turn running now, as the stuck watch reads it (server/stuck.js): its
 *  last event, open tool calls and last one, whether it waits on you or only
 *  on its background work, and what's queued behind it. */
const turns = () =>
  [...running].map(([runId, j]) => ({
    runId,
    msgId: j.msgId,
    role: j.role,
    agent: j.agent || "claude",
    session: j.session || "",
    lastEventAt: j.lastEventAt,
    calls: j.calls ? j.calls.size : 0,
    tool: j.openTool || "",
    last: j.lastTool ? j.lastTool() : null,
    awaiting: !!(j.asks && j.asks.size),
    idle: !!(j.idle && j.idle()),
    stopping: !!(j.stopped || j.interrupting),
    queued: (pending.get(runId) || []).map(({ id, at }) => ({ id, at })),
  }));
/** Chats with a session sitting blocked on a question. Drives the top-bar
 *  indicator without the app having to scan every run summary. */
const isAwaiting = (runId) => !!(running.has(runId) && running.get(runId).asks && running.get(runId).asks.size);
const awaitingIds = () => runningIds().filter(isAwaiting);
require("./status").use({ isRunning, isAwaiting });
/** A turn started: the app's live chats, and their statuses (server/status.js) with them. */
function announceStart() {
  bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
  bus.broadcast("runs", { runs: store.listRunSummaries() });
}
/** Sessions only waiting on their background work or a /loop (wire's idle): no turn runs. */
const waitingIds = () => [...running.entries()].filter(([, j]) => j.idle && j.idle()).map(([id]) => id);

/** Tools whose ask is a question or a plan, not an allow/deny on a tool call. */
const NOT_PERMISSION = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Every allow/deny prompt a live session is blocked on, oldest first: the
 * Inbox's Approval items. `always` is offered only when the agent sent
 * permission suggestions (Claude Code's own prompts); Codex's and Devin's
 * come without any, so they are allowed once at a time. `routine`: the
 * Inbox's Approve All may allow it (relay.routine).
 */
function pendingPermissions() {
  return liveAsks()
    .filter((p) => !NOT_PERMISSION.has(p.tool))
    .map(({ questions, plan, ...p }) => p);
}

/** Every prompt a live session is blocked on, its questions and plans too, oldest first (the browser Inbox, server/mobile.js). */
function liveAsks() {
  const out = [];
  for (const [runId, j] of running) {
    for (const [askId, e] of j.asks || []) {
      if (!e.ask || e.auto) continue;
      const a = e.ask;
      out.push({ runId, askId, tool: a.tool, display: a.display, detail: a.detail, description: a.description, reason: a.reason, blockedPath: a.blockedPath, command: commandOf(e.input), summary: askSummary(a), askedAt: a.askedAt, always: a.suggestions.length > 0, routine: !!e.routine, questions: a.questions, plan: a.plan });
    }
  }
  return out.sort((x, y) => x.askedAt - y.askedAt);
}

/** The exact thing being allowed: a command, a path, or the raw input. */
function commandOf(input) {
  const i = input || {};
  const v = i.command || i.file_path || i.path || i.url || i.pattern;
  return String(v || JSON.stringify(i)).slice(0, 4000);
}

/**
 * The policy's verdict on a prompted call (policy.check): a protection's
 * deny, or the outward or destructive category relay and Approve All go by,
 * with the session's role, project (auto-merge), folder (the branch a push
 * reaches), relay and full access. null for a routine call.
 */
function policyVerdict(runId, job, tool, input, { project, on, bypass }) {
  const dir = job.workdir || "";
  return require("./policy").check(tool, input, {
    task: runId,
    role: job.role || "",
    project,
    relay: on,
    bypass,
    branchAt: (d, how) => require("./policy").pushBranch((...args) => gitOut(d ? path.resolve(dir, d) : dir, args), how),
  });
}

/** Whether relay covers a chat now (server/relay.js covers): a worker in a project with relay on. */
const covered = (runId, projectId) => !!store.safeId(runId) && relay.covers(tasks.readMeta(runId), projects.get(projectId));

/**
 * The mode a chat builds in once a plan is approved, and a new worker starts
 * in: its agent's working mode where relay covers it (relay.working: Claude's
 * accept-edits, the others' full access), else your default (Claude Code's
 * own "default" when that is plan).
 */
function workingMode(runId, projectId, agent = "claude", config = store.readConfig()) {
  if (covered(runId, projectId)) return relay.working(agent);
  const mode = store.jobOpts(config, null).permissionMode;
  return mode === "plan" ? "manual" : mode;
}

/**
 * A new worker's mode from its options: the one they ask for, unless that is
 * only your default (the app's New task page always sends it), which relay
 * replaces with its agent's working mode. Plan is always kept: relay approves
 * the plan.
 */
function startMode(run, config) {
  const opts = store.jobOpts(config, run);
  const asked = (run.opts || {}).permissionMode;
  if (asked === "plan" || (asked && asked !== store.jobOpts(config, null).permissionMode)) return asked;
  return covered(run.runId, projectOf(run)) ? relay.working(opts.agent) : asked;
}

/** A relay worker handed to another agent moves to that agent's working mode when it was on the old one's; else null. */
function agentMode(run, from, to) {
  const mode = (run.opts || {}).permissionMode;
  return mode && mode === relay.working(from) && mode !== relay.working(to) && covered(run.runId, projectOf(run)) ? relay.working(to) : null;
}

/** A git command's trimmed output in a folder, or "". */
function gitOut(dir, args) {
  if (!dir) return "";
  try {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** The Inbox lists live prompts; harness is required late (it requires this module). */
const inboxChanged = () => setImmediate(() => bus.broadcast("inbox", require("./harness").inbox()));

/**
 * Where a job is rooted: the chat's own pick, else Default's folder. `run` is
 * optional: omit it for the global default, which is Default's folder, never
 * a project.
 *
 * The candidate is checked for existence rather than trusted, because a job
 * rooted at a path that isn't there is a session rooted at `/`.
 */
function resolveWorkdir(run) {
  const own = run && run.opts && run.opts.workdir;
  if (own && path.isAbsolute(own) && fs.existsSync(own)) return own;
  return projects.rootDir();
}

/**
 * The permission modes, as command line.
 *
 * `--dangerously-skip-permissions` is not a peer of the other modes, it
 * outranks them: passing it alongside `--permission-mode plan` produces a
 * session that happily edits files. So full access is the *absence* of
 * `--permission-mode`, and the narrower modes are the absence of the skip
 * flag. Never both.
 *
 *   plan        reads and reasons, writes nothing — and ends by asking you to
 *               approve a plan, which switches the session to its working
 *               mode (workingMode) to build the thing it just described; one
 *               approved into full access needs that on offer from the start
 *   manual      asks you before every tool call it isn't already allowed
 *   acceptEdits edits files freely; Bash still asks
 *   bypass...   full access, the default: the guard holds no write back, only
 *               its rails and Bridge's own API and data folder still refuse
 *
 * Every prompt the narrower modes raise reaches you through
 * --permission-prompt-tool (see launch()).
 */
function permissionArgs(mode, after = "") {
  if (mode === "plan" && after === "bypassPermissions") return ["--permission-mode", mode, "--allow-dangerously-skip-permissions"];
  if (["plan", "manual", "acceptEdits"].includes(mode)) return ["--permission-mode", mode];
  return ["--dangerously-skip-permissions"];
}

/** Claude's model, effort, fast mode and window for a chat's options
 *  (agents.tune): its 1M window is a suffix on the model id, `opus[1m]`. Both
 *  the spawned job and the "open in terminal" command go through here, or the
 *  terminal you hand the session to is a different session. */
const claudeTune = (opts) => agents.tune("claude", { model: opts.model || "opus", effort: opts.effort, fast: opts.fast, window: opts.window });
/** The model, effort, fast mode and window `agent` runs for a chat's options (agents.tune). */
const tuneOf = (agent, opts) => (agent === "claude" ? claudeTune(opts) : agents.tune(agent, { model: opts.agentModel || "", effort: opts.effort, fast: opts.fast, window: opts.window }));

/** Who answers the session, in the second person: whatever its agent's own
 *  mode asks goes to you at the dashboard. It adds no rule of its own: the
 *  mode itself (agents.command, permissionArgs) decides what runs. With relay
 *  on (`on`) Bridge decides every prompt as it comes: nothing to wait for, so
 *  only plan mode and Bypass are said (the Common rules' drafts step aside on
 *  Bypass). Cursor asks nobody headless, so its narrower modes say nothing. */
function permissionRule(mode, on = false, agent = "claude") {
  if (mode === "bypassPermissions") return `You are on BYPASS PERMISSIONS: nothing waits for ${env.slackUserName}'s OK, outward writes included; your own judgment decides.`;
  if (mode === "plan") {
    return `You are in PLAN MODE: read and investigate, but change nothing (no edits, nothing with effects) until a plan is approved. Present a concrete plan (ExitPlanMode where you have it, else your final message). ${on ? "Relay is on, so Bridge approves it" : `${env.slackUserName} approves or rejects it at the dashboard`}: once approved you build it straight away, so write the plan as something you are about to do.`;
  }
  if (on || agent === "cursor") return "";
  if (mode === "manual") return `You are in MANUAL MODE: whatever your mode doesn't already allow is put to ${env.slackUserName} at the dashboard before it runs. Expect to wait between steps; a denial's message usually says what to do instead.`;
  if (mode === "acceptEdits") return `You are in EDIT MODE: file edits are pre-approved; whatever else your mode doesn't already allow is put to ${env.slackUserName} at the dashboard before it runs.`;
  return "";
}

/** A chat's permission rule (relay covers it or not, its agent). */
const ruleFor = (run, opts) => permissionRule(opts.permissionMode, covered(run.runId, projectOf(run)), opts.agent || "claude");

/**
 * The mode line a turn carries: the narrower modes' rules every turn (a
 * resumed session keeps the last turn's), Bypass's when the session hasn't
 * heard it: a new session (first turn, cleared, rewound, compacted), a change
 * of mode or agent (`run.modeSaid`, which compact() also drops).
 */
function modeLine(run, opts) {
  const agent = opts.agent || "claude";
  const now = `${agent} ${opts.permissionMode}`;
  const said = run.modeSaid;
  run.modeSaid = now;
  const session = agent === "claude" ? run.sessionId : (run.agentSessions || {})[agent];
  return opts.permissionMode === "bypassPermissions" && said === now && session ? "" : ruleFor(run, opts);
}

/* ------------------------------------------------------------------- roles */

/** The harness settings a call was handed, else config.json's. */
const harnessOf = (config) => (config && config.harness) || store.readConfig().harness || {};

/**
 * What a chat is, for the harness:
 *   orchestrator  the pinned chat you talk to; delegates, never builds
 *   task          a worker — spawned from a brief, or a Slack thread started
 *                 from the dashboard: the same machine, in its own worktree
 */
const roleOf = (run) => (run && run.kind === "orchestrator" ? "orchestrator" : "task");

/** Which of your MCP servers a role's sessions load (harness `mcp`, Settings ›
 *  MCP servers): "all", "none" or a list of names. Workers are task and Slack chats. */
/** A role's MCP servers: its project's own pick (Settings › Projects), else Settings › Servers'. */
function mcpPolicy(role, config, project = "") {
  const key = role === "orchestrator" ? "orchestrator" : "worker";
  const own = ((project && projects.get(project)) || {}).mcp || {};
  return own[key] || (harnessOf(config).mcp || {})[key] || "all";
}

/** A policy as Claude settings: "all" leaves your own config alone; anything
 *  else is an allowlist, which also covers claude.ai connectors, and stops
 *  Claude fetching those when none is listed. */
function mcpSettings(policy) {
  if (policy === "all" || !Array.isArray(policy) && policy !== "none") return {};
  const names = policy === "none" ? [] : policy;
  return { allowedMcpServers: names.map((serverName) => ({ serverName })), ...(names.some((n) => /^claude\.ai /.test(n)) ? {} : { disableClaudeAiConnectors: true }) };
}

/**
 * A session's inline settings for `--settings`: its role's MCP servers, where
 * a chat on its standard window compacts (`compact`, agents.tune), fast mode
 * and the guard hook. Loaded per session so it never touches
 * ~/.claude/settings.json, and so a session the harness didn't start is never
 * affected by it. See server/policy.js for what the guard decides.
 */
function sessionSettings(role, config, project = "", { fast = false, compact = 0 } = {}) {
  const cmd = `${shellQuote(process.execPath)} ${shellQuote(path.join(ROOT, "hooks", "guard.js"))}`;
  // Fast mode: headless Claude turns it on only when the settings passed in ask for it.
  return JSON.stringify({ ...mcpSettings(mcpPolicy(role, config, project)), ...(compact ? { autoCompactWindow: compact } : {}), ...(fast ? { fastMode: true } : {}), hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 10 }] }] } });
}

function fill(text, values) {
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (w, k) => (values[k] != null ? String(values[k]) : w));
}

/** The project a session belongs to (its pin, else its folder). */
function projectOf(run) {
  try {
    return projects.of(run, tasks.readMeta(run.runId) || {});
  } catch {
    return projects.DEFAULT;
  }
}

/**
 * A project's automation settings as a few lines for the worker prompt: only
 * what differs from the house rules, nothing at all when everything is default.
 */
function automationBlock(project) {
  const a = projects.automation(project && project.auto);
  const lines = [
    a.review && "- Review: after opening the PR, run the repo's review flow (the `/review` skill where installed, else a careful self-review of the diff), fix what it finds and push.",
    a.resolve && "- Resolve: work every review thread on your PR: fix the real ones, reply briefly to all (like the `/resolve` skill).",
    a.merge && "- Merge: when CI on the PR's latest head is green and it is mergeable, merge it yourself with `gh pr merge <n>` and a method the repo allows. Never `--admin`, never with a red or pending check.",
    a.decide && "- Small decisions: take your recommended option and list it under Open questions instead of asking; still ask for anything costly to reverse.",
    !a.rebase && "- Rebase: optional in this project; rebase onto `origin/main` only to resolve conflicts.",
    (a.review || a.resolve || a.merge) && "- Waiting: never sleep or poll for CI or a review. After pushing, update your report and end the turn: Bridge starts your next one when the PR's checks finish or a review lands.",
    project && project.relay === true && "- Relay: what's left of your PR's follow-through (CI to watch or re-run, a rebase, a merge) is the orchestrator's: list it under Notes, never For you.",
  ].filter(Boolean);
  if (!lines.length) return "";
  const outward = project && project.linear === "none" ? "Slack or new threads" : "Slack, Linear or new threads";
  return `## This project's automation\n\n${lines.join("\n")}\n- Outside Bypass, none of this extends to ${outward} anywhere: those stay drafts for {{USER}}.\n`;
}

/** One line for a project's GitHub account and Linear team, or "". A "none"
 *  pick adds the no-Linear line instead of the team clause; an account gh is
 *  signed out of says that its GitHub work fails (accounts.sessionEnv). */
function identityLine(project) {
  const g = project && project.github;
  const li = project && project.linear;
  if (!g && !li) return "";
  const parts = [
    g && (env.demo || accounts.token(g.login, g.host || "github.com")
      ? `commits, \`gh\` and pushes already run as GitHub \`${g.login}\` (don't switch gh accounts or set git user)`
      : `commits run as GitHub \`${g.login}\`, but gh isn't signed in to it, so gh and pushes fail until ${env.slackUserName} runs \`gh auth login\` (say so under For you; never use another account)`),
    li && li !== "none" && `its Linear team is \`${li}\` (issues, keys and branch names)`,
  ].filter(Boolean);
  return [
    parts.length ? `- This project: ${parts.join("; ")}.` : "",
    li === "none" ? "- This project has no Linear tickets: skip every Linear step (no issue, key or branch name)." : "",
  ].filter(Boolean).join("\n");
}

/** The appended system prompt for a session: worker contract or orchestrator. */
function systemPrompt(run, config) {
  const USER = env.slackUserName;
  const role = roleOf(run);
  const read = (f) => fs.readFileSync(path.join(ROOT, "prompts", f), "utf8");
  const house = commonRules.inHome() ? "" : fill(commonRules.block(), { USER, BRIDGE });
  if (role === "orchestrator") {
    const project = run.project && projects.get(run.project);
    const base = fill(read("orchestrator.md"), {
      USER,
      BRIDGE,
      DATA: env.dataDir,
      REPO: project ? project.path : resolveWorkdir(),
    });
    const mcp = mcpPolicy("orchestrator", config, run.project) === "none" ? `${MCP_OFF}\n\n` : "";
    const ident = project && project.linear === "none" ? `${identityLine(project)}\n\n` : "";
    return `${base}\n\n${ident}${relayLine(relayOf(run))}\n\n${mcp}${house}${orchestratorRoster(run)}\n`;
  }
  const p = tasks.paths(run.runId);
  const meta = tasks.readMeta(run.runId) || {};
  const project = projects.get(projectOf(run));
  const ident = identityLine(project);
  const where = [
    `- Main checkout (read-only for you): ${meta.repo || "(unknown)"}`,
    `- Your worktree (you're in it): ${meta.worktree || "(none)"}, branch ${meta.branch || "(none)"} from ${meta.from || "the default branch"}`,
    "- A fresh worktree may need setup (dependencies, env files): follow the repo's AGENTS.md or CLAUDE.md; copy env files by name, never print them.",
    ...(ident ? [ident] : []),
    "",
    memory.block(projects.of(run, meta)),
  ].join("\n");
  const auto = fill(automationBlock(project), { USER });
  return `${fill(read("worker.md"), { USER, BRIDGE, TASK_ID: run.runId, REPORT: p.report, BRIEF: p.brief, ARTIFACTS: path.join(p.dir, "artifacts"), WHERE: where }).trimEnd()}\n\n${auto ? `${auto}\n` : ""}${house}`;
}

/** The orchestrator's relay line (server/relay.js) and its project's switch. */
const relayLine = (on) => relay.line(on, { user: env.slackUserName });
const relayOf = (run) => !!(projects.get(run.project || projects.DEFAULT) || {}).relay;

/* ------------------------------------------------------- orchestrator roster */

/** The sessions an orchestrator sees, compact, for its system prompt; the
 *  full list (TL;DRs too) goes next to it, `data/tasks/<id>.sessions.md`. */
function orchestratorRoster(run) {
  const { sessions, scope } = roster.forOrchestrator(run, { isRunning });
  try {
    fs.mkdirSync(tasks.DIR, { recursive: true });
    fs.writeFileSync(rosterFile(run.runId), roster.markdown(sessions, { scope, bridge: BRIDGE }) + "\n");
  } catch {}
  return roster.markdown(sessions, { scope, bridge: BRIDGE, compact: true });
}
const rosterFile = (runId) => path.join(tasks.DIR, `${runId}.sessions.md`);

/** The prompt rows of every session the orchestrator sees, to diff turn to turn. */
function rosterRows(run) {
  const { sessions, scope } = roster.forOrchestrator(run, { isRunning });
  return roster.rows(sessions, { scope });
}

/** A note Bridge adds to a message: before it, or after a slash command,
 *  which only runs when it opens the message. */
const lead = (prompt, note) => (!note ? prompt : /^\/[\w:.-]+/.test(prompt) ? `${prompt}\n\n${note}` : `${note}\n\n${prompt}`);

/** The orchestrator's line for MCP servers it doesn't load. */
const MCP_OFF = "MCP tools are off in this chat (Settings › Servers): hand anything that needs one (Slack, Linear, Datadog, a browser) to a worker.";
const mcpLabel = (p) => (p === "none" ? "none" : p === "all" || !Array.isArray(p) ? "all of yours" : p.join(", ") || "none");

/* ------------------------------------------------------------------ launch */

// Compaction can drop the opening instructions. Remind the orchestrator on
// user turns only, including those delivered to an already open process.
const routingLine = (role, sender) =>
  role === "orchestrator" && sender === "user"
    ? `(Bridge: Handle quick questions and decisions here. Code edits, tests, long jobs: ${BRIDGE} spawn, never subagents. Use followup for existing owners.)`
    : "";

/** A worker whose worktree is still being made, or couldn't be (harness.spawnTask), runs nothing. */
function ready(run) {
  if (run.setup === "pending") throw new Error("its worktree is still being set up");
  if (run.setup) throw new Error("its worktree couldn't be set up: start the task again");
}

function launch(run, { prompt: ask, kind, config, label, sender }) {
  ready(run);
  // A turn that starts before Cursor's questions or plan are answered moves
  // the chat on: they're settled, never brought back (asks.js).
  const left = kind !== "compact" && asks.group(run);
  if (left) {
    asks.close(left, "cancelled", "Moved on: the chat carried on before an answer");
    delete run.pendingAsk;
  }
  const role = roleOf(run);
  const opts = store.jobOpts(config, run);
  const workdir = resolveWorkdir(run);
  const model = opts.model || "opus";

  // Mint the chat's Claude session id on Claude's first turn here; reuse it
  // after. Turns other agents ran never made a Claude session to resume.
  const agentHere = opts.agent || "claude";
  const claudeBefore = (run.messages || []).some((m) => m.role === "assistant" && m.agent === "claude" && (m.state === "done" || m.state === "stopped" || m.turns > 0));
  // A retry or a fork carries on from a reply partway through: a copy of the
  // session that produced it, cut there (harness.rewindSession).
  // Each try gets its own copy: one that failed before answering may exist.
  const fork = agentHere === "claude" && run.resumeAt ? run.resumeAt : null;
  const fresh = !fork && agentHere === "claude" && (!run.sessionId || !claudeBefore);
  if (fresh || fork) run.sessionId = crypto.randomUUID();

  const agent = opts.agent || "claude";
  // The model, effort, fast mode and window as this agent runs them (agents.tune).
  const tuned = tuneOf(agent, opts);
  // Another agent worked here since this one last did: brief it first.
  // A session compacted without a native /compact restarts its agent with
  // the summary taken at compaction instead.
  const compacted = kind !== "compact" && run.compactBrief && run.compactBrief.agent === agent ? run.compactBrief.text : "";
  if (compacted) delete run.compactBrief;
  const report = role === "orchestrator" ? null : tasks.readReport(run.runId);
  const brief = kind === "compact" ? "" : compacted || agents.handoff(run, agent, { meta: tasks.readMeta(run.runId) || {}, report });
  if (brief && !compacted) store.appendMessage(run, { role: "event", phase: "handoff", text: `Handed over to **${agents.AGENTS[agent].label}** with a briefing of the session so far` });
  let prompt = lead(lead(ask, brief), fork && kind !== "compact" ? fork.note : "");
  // A chat imported from an agent's own history resumes a session Bridge
  // never set up, and a resumed session keeps the system prompt it started
  // with: its first turn here carries Bridge's instructions inline.
  // Recorded only once that turn completes (wire's finish), so a launch that
  // fails brings the instructions again next time.
  if (run.imported && !run.imported.briefed && kind !== "compact") {
    try {
      prompt = `<instructions>\n${systemPrompt(run, config)}\n</instructions>\n\n${prompt}`;
      briefingImport.add(run.runId);
    } catch {}
  }
  // The orchestrator's system prompt (relay line, MCP line, roster) is kept
  // for the whole chat: a later turn carries what changed since, once.
  if (role === "orchestrator") {
    const firstTurn = agent === "claude" ? fresh : !(run.agentSessions || {})[agent];
    const now = rosterRows(run);
    if (kind !== "compact") {
      const on = relayOf(run);
      const mcp = mcpPolicy("orchestrator", config, projectOf(run));
      const notes = [];
      if (!firstTurn && !run.imported && run.relaySeen !== on) notes.push(`(Bridge: relay changed. ${relayLine(on)})`);
      if (!firstTurn && JSON.stringify(run.mcpSeen || "all") !== JSON.stringify(mcp)) notes.push(mcp === "none" ? `(Bridge: ${MCP_OFF})` : `(Bridge: this chat's MCP servers are now ${mcpLabel(mcp)}.)`);
      if (!firstTurn) notes.push(run.rosterSeen ? roster.diff(run.rosterSeen, now, { bridge: BRIDGE }) : `(Bridge: where every chat stands now.\n${orchestratorRoster(run)})`);
      if (!firstTurn) notes.push(routingLine(role, sender));
      prompt = lead(prompt, notes.filter(Boolean).join("\n\n"));
      run.relaySeen = on;
      run.mcpSeen = mcp;
    }
    run.rosterSeen = now;
  }
  const reply = store.appendMessage(run, {
    role: "assistant",
    reportBefore: versions.snapshot(report),
    kind,
    label,
    text: "",
    steps: [],
    state: "running",
    agent,
    model: agent === "claude" ? model : tuned.model || "default",
    // The Claude session this turn runs in: a later retry or fork cuts a copy of it.
    ...(agent === "claude" ? { session: run.sessionId } : {}),
    // The window Claude runs in, from the catalog, until its result says: the meter fills against it mid-turn.
    ...(agent === "claude" && (tuned.compact || tuned.window) ? { contextWindow: tuned.compact || tuned.window } : {}),
    workdir,
    // Stamped so the turn footer can say what this particular job ran with —
    // the chat's settings may well have moved on by the time you read it back.
    permissionMode: opts.permissionMode,
    effort: tuned.effort,
    ...(tuned.fast ? { fast: true } : {}),
    cost: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 },
  });
  if (run.retryVersions && (label === "retry" || kind === "task")) {
    reply.versions = run.retryVersions;
    delete run.retryVersions;
  }
  store.saveRun(run);
  bus.broadcast("message", { runId: run.runId, message: reply });

  const args = [
    "-p",
    "--model",
    tuned.model,
    ...permissionArgs(opts.permissionMode, opts.permissionMode === "plan" ? workingMode(run.runId, projectOf(run), "claude", config) : ""),
    // The prompt travels on stdin as a stream-json message rather than in argv,
    // because stdin has to stay open anyway: it is the channel a permission
    // answer goes back down. See wire()'s control_request handling.
    "--input-format",
    "stream-json",
    // What makes a prompt reach the dashboard instead of being auto-refused,
    // and what puts AskUserQuestion / ExitPlanMode in the session's toolset at
    // all. Passed in every mode — under full access it only routes the tools
    // that genuinely cannot proceed without a human.
    "--permission-prompt-tool",
    "stdio",
    "--output-format",
    "stream-json",
    "--verbose",
    // Without this the CLI only emits a content block once it is *finished*, so
    // a two-minute think lands as one lump and "streaming" means a spinner. With
    // it, thinking and prose arrive as deltas — which is the whole point of
    // watching a run rather than reading it afterwards. It also brings the
    // `thinking_tokens` counters, which is where the live token meter comes from.
    "--include-partial-messages",
    // Echoes each user message once the session has read it: how a message
    // steered into the running turn is known to have landed (see steer()).
    "--replay-user-messages",
    ...(fork ? ["--resume", fork.from, "--fork-session", "--session-id", run.sessionId, "--resume-session-at", fork.at] : [fresh ? "--session-id" : "--resume", run.sessionId]),
  ];
  if (tuned.effort) args.push("--effort", tuned.effort);
  // The session needs to reach this folder too — bin/bridge lives here.
  if (workdir !== ROOT) args.push("--add-dir", ROOT);
  // The task folder (report.md) lives under data/, which tests move elsewhere.
  if (!env.dataDir.startsWith(ROOT + path.sep)) args.push("--add-dir", env.dataDir);
  // Every harness session gets the guard hook, its role's MCP servers and instructions.
  args.push("--settings", sessionSettings(role, config, projectOf(run), { fast: tuned.fast, compact: tuned.compact }));
  let sysFile = "";
  try {
    // By file rather than argv: the memory block can run to tens of KB, and on
    // this machine a node process with a long argv is SIGKILLed outright. The
    // file is also the place to look when asking "what was this worker told?".
    sysFile = role === "orchestrator" ? path.join(tasks.DIR, `${run.runId}.system.md`) : path.join(tasks.paths(run.runId).dir, "system.md");
    fs.mkdirSync(path.dirname(sysFile), { recursive: true });
    fs.writeFileSync(sysFile, systemPrompt(run, config));
    args.push("--append-system-prompt-file", sysFile);
  } catch (e) {
    // A missing instructions file must not stop a run; say so in the transcript.
    store.appendMessage(run, { role: "event", phase: "harness", text: `instructions not loaded: ${e.message}` });
  }
  if (role !== "orchestrator" && kind !== "compact") tasks.writeMeta(run.runId, { status: "working", lastStartAt: Math.floor(Date.now() / 1000) });
  // A worker's files as this turn finds them, for a retry or a fork. Taken
  // while the agent boots: its prompt waits for it (a few hundred ms at most).
  const gate = role === "orchestrator" || kind === "compact" ? Promise.resolve(null) : checkpointTurn(run.runId, reply.id, workdir);

  if (agent !== "claude") return launchAgent(run, { agent, opts, tuned, workdir, reply, prompt, kind, role, sysFile, gate });

  // A .js agent (the test stub) runs under this node directly: going through
  // `#!/usr/bin/env node` can land on a version-manager shim (mise), and the
  // mise shim is SIGKILLed on a long argv like the appended system prompt.
  const [bin, argv] = env.claudeBin.endsWith(".js") ? [process.execPath, [env.claudeBin, ...args]] : [env.claudeBin, args];
  const wait = !fresh && kind !== "compact" ? mcpWaitMs(role, config, projectOf(run)) : 0;
  // On, Claude makes them even near a usage limit and after unused ones (its own back-off); paused off screen.
  const suggests = suggest.on(config);
  const child = spawn(bin, argv, { cwd: workdir, stdio: ["pipe", "pipe", "pipe"], env: { ...sessionEnv(run, role), ...(wait ? { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: String(wait) } : {}), ...(suggests ? { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "true" } : {}) } });

  running.set(run.runId, {
    child,
    msgId: reply.id,
    kind,
    role,
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    openTool: "",
    asks: new Map(),
    reportHashBefore: reply.reportBefore,
    // Claude's stdin stays open for the turn, so a message can be steered in.
    live: kind !== "compact",
    steers: [],
    // What Bridge answering a prompt itself needs (onAsk): where the session
    // works, its project and its mode (full access; plan, until approved).
    workdir,
    project: projectOf(run),
    permissionMode: opts.permissionMode,
    gate,
    // Where its standard window compacts: the window the meter reads.
    compact: tuned.compact || 0,
    // What it was launched with: a chat tuned otherwise since can't take a turn in it.
    tuning: JSON.stringify(tuned),
    suggests,
    // A further turn into this process (jobs.wire deliver), and an interrupt
    // that ends only the turn: its background tasks run on (perTaskStopAffordance).
    sendTurn: (text) => writeLine(child, { type: "user", message: { role: "user", content: text } }),
    interruptTurn: () => writeLine(child, { type: "control_request", request_id: `interrupt-${Date.now().toString(36)}`, request: { subtype: "interrupt", spare_background_tasks: true } }),
  });
  events.emit("start", { runId: run.runId, kind, role });
  announceStart();
  wire(child, run.runId, reply.id, kind, gate);

  // A broken pipe here is the child having died before it read anything — the
  // 'error'/'close' handlers in wire() own that, and an unhandled EPIPE on the
  // stream would take the whole dashboard down with it.
  child.stdin.on("error", () => {});
  // The handshake the CLI expects from a stream-json client. It is also what
  // it answers with the session's command list, which we don't need — but
  // skipping the handshake is not a documented option, so send it. Bridge
  // stops each background task on its own (stop_task), so an interrupt spares them.
  writeLine(child, { type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {}, perTaskStopAffordance: true, ...(suggests ? { promptSuggestions: true } : {}) } });
  pauseSuggestions(run.runId);
  gate.then(() => writeLine(child, { type: "user", message: { role: "user", content: prompt } }));
  return reply;
}

/** A turn's checkpoint (server/checkpoint.js), or null; never slower than 15s. */
function checkpointTurn(runId, msgId, dir) {
  if (!dir || !fs.existsSync(dir)) return Promise.resolve(null);
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, 15000, null)));
  return Promise.race([checkpoint.take(dir, runId, msgId), late]).finally(() => clearTimeout(timer));
}

/**
 * How long a resumed Claude turn waits for its MCP servers before its first
 * request (CLAUDE_CODE_MCP_STARTUP_WAIT_MS; harness `mcpWaitSec`). A headless
 * stream-json session otherwise sends it before they connect: their tools are
 * dropped, then re-added with their schemas and instructions, and both notices
 * stay in the context for good, every turn. Fresh sessions have nothing to drop.
 */
function mcpWaitMs(role, config, project = "") {
  const policy = mcpPolicy(role, config, project);
  if (policy === "none" || (Array.isArray(policy) && !policy.length)) return 0;
  return Math.max(0, Math.round(Number(harnessOf(config).mcpWaitSec) || 0)) * 1000;
}

/** The environment every session runs in, whichever agent it is. */
function sessionEnv(run, role) {
  const project = projects.get(projectOf(run));
  // `claude` and uvx (which some MCP servers are spawned through) live outside
  // launchd's default PATH: see EXTRA_PATH in .env.
  return env.childEnv({
    // The project's GitHub account: commit identity, gh and https pushes on its token.
    ...accounts.sessionEnv(project && project.github),
    // What bin/bridge and the guard hook key on. BRIDGE_GUARD marks the
    // session as one Bridge launched, under its guard.
    BRIDGE_ROLE: role,
    BRIDGE_TASK_ID: run.runId,
    BRIDGE_PROJECT: projectOf(run),
    BRIDGE_REPORT: role === "orchestrator" ? "" : tasks.paths(run.runId).report,
    BRIDGE_GUARD: "1",
    BRIDGE_URL: `http://127.0.0.1:${env.port}`,
    BRIDGE_DATA_DIR: env.dataDir,
  });
}

/**
 * One turn on Codex, Cursor or Devin. Their output is translated into
 * Claude's stream-json (server/agents.js) and handed to the same wire(), so the
 * transcript, the watcher and the report contract don't care which ran.
 *
 * Claude's instructions arrive by --append-system-prompt-file; these agents
 * get them at the top of their first prompt instead, followed by a handoff
 * briefing when another agent worked on the session before.
 */
function launchAgent(run, { agent, opts, tuned, workdir, reply, prompt, kind, role, sysFile, gate }) {
  const sessions = run.agentSessions || {};
  const sessionId = sessions[agent] || "";
  let instructions = "";
  if (!sessionId && sysFile) {
    try {
      instructions = fs.readFileSync(sysFile, "utf8");
    } catch {}
  }
  const text = [instructions && `<instructions>\n${instructions}\n</instructions>`, prompt].filter(Boolean).join("\n\n");
  const dir = tasks.paths(run.runId).dir;
  fs.mkdirSync(dir, { recursive: true });
  let memoryDir = "";
  try {
    memoryDir = memory.dirOf(projects.of(run, tasks.readMeta(run.runId) || {}));
    fs.mkdirSync(path.join(memoryDir, ".proposed"), { recursive: true });
  } catch {}
  const turn = { workdir, sessionId, permissionMode: opts.permissionMode, model: tuned.model, effort: agent === "codex" ? tuned.effort : "", tier: tuned.tier, window: agent === "codex" ? tuned.window : 0, memoryDir, taskDir: dir, compact: kind === "compact" };
  const cmd = agents.command(agent, turn);
  const child = spawn(cmd.bin, cmd.args, { cwd: workdir, stdio: ["pipe", "pipe", "pipe"], env: { ...sessionEnv(run, role), ...cmd.env } });

  // The translated stream wire() reads, and a `close` that waits for it: the
  // child can exit before the last translated line has been consumed.
  const { PassThrough } = require("stream");
  const out = new PassThrough();
  const ad = agents.adapter(agent, { send: (m) => writeLine(child, m), ...turn });
  const emit = (evs) => evs.forEach((ev) => out.write(JSON.stringify(ev) + "\n"));
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      emit(ad.line(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  let drained;
  const done = new Promise((r) => (drained = r));
  // The turn closes once stdout and stderr are both read: an agent that dies
  // without its answer says why on stderr, and the reply fails in those words.
  let said = "";
  let open = 2;
  const close = () => {
    if (--open) return;
    if (buf) emit(ad.line(buf));
    // A turn you stopped ends as stopped, not as one that died without an answer.
    if (!(running.get(run.runId) || {}).stopped) emit(ad.end(said));
    out.end();
  };
  child.stdout.on("end", close);
  out.on("end", drained);
  child.on("error", () => out.end());
  // The protocol servers log every step to stderr (Devin to its log file
  // too): only their warnings and errors say anything about a turn that failed.
  const errors = new PassThrough();
  let rest = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => {
    const lines = (rest + c).split("\n");
    rest = lines.pop();
    for (const l of lines) {
      if (cmd.rpc && /^\S+\s+(TRACE|DEBUG|INFO)\s/.test(l)) continue;
      errors.write(`${l}\n`);
      said = `${said}${l}\n`.slice(-4000);
    }
  });
  child.stderr.on("end", () => {
    if (rest) {
      errors.write(rest);
      said += rest;
    }
    errors.end();
    close();
  });
  const proxy = {
    stdout: out,
    stderr: errors,
    stdin: child.stdin,
    pid: child.pid,
    kill: (...a) => child.kill(...a),
    on(event, fn) {
      if (event === "close") child.on("close", (code) => done.then(() => setImmediate(() => fn(code))));
      else child.on(event, fn);
      return proxy;
    },
  };

  // Codex's app server takes a steer into the running turn (turn/steer), an
  // interrupt that ends only the turn, and a further turn while a background
  // terminal keeps its process (jobs.wire deliver). Devin's ACP server takes a
  // steer (a further session/prompt mid-turn).
  // A compaction takes none: what you send meanwhile waits for it, as Claude's does.
  const codex = agent === "codex" && !!ad.steer && kind !== "compact";
  const devin = agent === "devin" && !!ad.steer && kind !== "compact";
  running.set(run.runId, {
    child,
    msgId: reply.id,
    kind,
    role,
    agent,
    // This turn opens the agent's session (a failed one that never got a word in is forgotten).
    fresh: !sessionId,
    // The agent's session id, once known (a new one's comes with its init): Devin's store is read by it (server/stuck.js).
    session: sessionId,
    tuning: JSON.stringify(tuned),
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    openTool: "",
    asks: new Map(),
    reportHashBefore: reply.reportBefore,
    permissionMode: opts.permissionMode,
    gate,
    workdir,
    // Where relay and an approved plan's working mode look for its project (onAsk, settle).
    project: projectOf(run),
    ...(codex ? { live: true, steers: [], sendSteer: (t) => emit(ad.steer(t)), sendTurn: (t) => emit(ad.prompt(t) || []), interruptTurn: () => ad.interrupt() } : {}),
    ...(devin ? { live: true, steers: [], sendSteer: (t) => emit(ad.steer(t)) } : {}),
    // What it asks comes as a can_use_tool control request; the answer goes back in its protocol (settle).
    ...(ad.answer ? { answer: (id, response, to) => emit(ad.answer(id, response, to) || []) } : {}),
  });
  events.emit("start", { runId: run.runId, kind, role });
  announceStart();
  wire(proxy, run.runId, reply.id, kind, gate);
  child.stdin.on("error", () => {});
  // The prompt goes once the turn's checkpoint is taken: all of stdin, or over the protocol.
  gate.then(() => (cmd.rpc ? ad.prompt(text) : child.stdin.end(text)));
  return reply;
}

/** One NDJSON frame to a child's stdin. Silent on a closed pipe: every caller
 *  is answering something, and a session that has already gone is not an error
 *  worth surfacing to whoever pressed the button. */
function writeLine(child, obj) {
  try {
    child.stdin.write(`${json(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * A follow-up: typed by you, or sent by the harness (`role: "relay"` for an
 * outcome relayed to the orchestrator, "harness" for a nudge or an answered
 * decision). `queue: true` waits for a running job to end instead of failing,
 * and behind what is already queued: the queue goes out in order, one turn
 * after another, and a message never jumps it. `schedule` is the id of the
 * schedule that sent it (server/schedules.js), kept on the queued item, the
 * message and the running turn, so its next run can tell this one still goes.
 * `by`: the orchestrator that sent it, kept on the queued item so it can
 * replace or withdraw its own (editQueued) and the turn says who it's from.
 */
function startFollowup(runId, text, { config, label = "follow-up", role = "user", queue = false, schedule = "", by = "" }) {
  if (!queue) retrying.delete(runId);
  const job = running.get(runId);
  const wait = waits(runId, config);
  if (job && job.deliver && !wait && !retrying.has(runId) && !(queue && pending.has(runId))) {
    const reply = job.deliver({ text, role, label, schedule, config });
    if (reply) return reply;
  }
  if (wait || running.has(runId) || reserved.has(runId) || retrying.has(runId) || (queue && pending.has(runId))) {
    if (!queue && !wait) throw new Error("a job is already running in this chat");
    const q = pending.get(runId) || [];
    const item = { id: crypto.randomUUID().slice(0, 8), text, label, role, at: Date.now(), ...(schedule ? { schedule } : {}), ...(by ? { by } : {}) };
    if (label === "retry") q.unshift(item);
    else q.push(item);
    pending.set(runId, q);
    queueChanged(runId);
    // Nothing running (a turn that just ended and isn't drained yet, or one
    // that hit a usage limit): the oldest goes now.
    drain(runId, config);
    const at = (pending.get(runId) || []).indexOf(item);
    return { queued: at >= 0, held: holding, id: item.id, position: at + 1 };
  }
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  ready(run);

  const userMsg = store.appendMessage(run, { role, text, ...(schedule ? { schedule } : {}) });
  bus.broadcast("message", { runId, message: userMsg });

  // The mode can change between turns of the same chat, and a resumed session
  // carries the previous turn's instructions (modeLine).
  const reply = launch(run, { kind: "followup", label, config, sender: role, prompt: lead(text, modeLine(run, store.jobOpts(config, run))) });
  if (schedule && running.has(runId)) running.get(runId).schedule = schedule;
  return reply;
}

/**
 * Compact a session's context, natively where the agent can headless: Claude's
 * `/compact` on the resumed session (the `compact_boundary` event says by how
 * much), Codex's thread/compact/start and Devin's `/compact` over ACP (the
 * adapters, `compact`). Their own commands take no focus, and Cursor's
 * Summarize is only in its terminal UI: for those it is a handoff to itself,
 * the session's briefing taken now, its session dropped, and its next turn
 * opening a fresh one with the briefing in front.
 */
function compact(runId, { config, instructions = "" }) {
  if (running.has(runId)) throw new Error("a job is already running in this chat");
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  const opts = store.jobOpts(config, run);
  const agent = opts.agent || "claude";
  const done = (run.messages || []).filter((m) => m.role === "assistant" && m.kind !== "compact" && (m.state === "done" || m.state === "stopped"));
  if (!done.length) throw new Error("nothing to compact yet");
  const last = done[done.length - 1].agent;
  const extra = String(instructions || "").replace(/\s+/g, " ").trim().slice(0, 500);
  // What the session was told goes with its context: the next turn says the mode again.
  delete run.modeSaid;
  const session = agent === "claude" ? run.sessionId : (run.agentSessions || {})[agent];
  if (last === agent && session && (agent === "claude" || (!extra && (agent === "codex" || agent === "devin")))) {
    if (holding) throw new Error("Bridge's server restarts once no turn is running: compact after that");
    if (paused.has(agent)) throw new Error(`${agents.AGENTS[agent].label} is updating: compact once it's done`);
    const userMsg = store.appendMessage(run, { role: "user", text: `/compact${extra ? ` ${extra}` : ""}` });
    bus.broadcast("message", { runId, message: userMsg });
    return { native: true, message: launch(run, { kind: "compact", label: "compact", config, prompt: `/compact${extra ? ` ${extra}` : ""}` }) };
  }
  const meta = tasks.exists(runId) ? tasks.readMeta(runId) || {} : {};
  const text = agents.briefing(run, {
    meta,
    report: tasks.exists(runId) ? tasks.readReport(runId) : null,
    title: "# Compacted session: carry on from this summary",
    intro: `The conversation so far was compacted to free up context, so this is all you have of it. Check it against the repo (\`git status\`, \`git log -5\`) and carry on.${extra ? `\n\nFocus: ${extra}` : ""}`,
    transcript: path.join(store.PATHS.runs, `${runId}.json`),
  });
  run.compactBrief = { agent, text, at: Date.now() };
  if (agent === "claude") run.sessionId = "";
  else run.agentSessions = { ...(run.agentSessions || {}), [agent]: "" };
  const msg = store.appendMessage(run, { role: "event", phase: "compact", text: `Compacted: ${agents.AGENTS[agent].label}'s next turn starts a fresh session from a summary of this one` });
  store.saveRun(run);
  bus.broadcast("message", { runId, message: msg });
  bus.broadcast("run-updated", { runId });
  return { native: false };
}

/** Forget an agent's session it no longer has (Devin's "Session not found"):
 *  its next turn opens a fresh one from a briefing, as after a compaction. */
function lostSession(run, agent) {
  const meta = tasks.exists(run.runId) ? tasks.readMeta(run.runId) || {} : {};
  const text = agents.briefing(run, {
    meta,
    report: tasks.exists(run.runId) ? tasks.readReport(run.runId) : null,
    title: "# Your earlier session is gone: carry on from this summary",
    intro: `${agents.AGENTS[agent].label} no longer has this chat's session, so this summary is all you have of it. Check it against the repo (\`git status\`, \`git log -5\`) and carry on.`,
    transcript: path.join(store.PATHS.runs, `${run.runId}.json`),
  });
  run.agentSessions = { ...(run.agentSessions || {}), [agent]: "" };
  run.compactBrief = { agent, text, at: Date.now() };
}

/**
 * Clear a chat: its transcript, every agent's session and the queue, so the
 * next turn starts from nothing. The run itself (id, kind, project, options)
 * stays, which is what an orchestrator needs: it can't be deleted.
 */
function clear(runId) {
  if (running.has(runId)) throw new Error("stop the running job first");
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  run.messages = [];
  run.sessionId = null;
  run.agentSessions = {};
  delete run.compactBrief;
  delete run.pendingAsk;
  gathering.delete(runId);
  if (pending.delete(runId)) queueChanged(runId);
  // A fresh session can start in the project's checkout (harness.ensureOrchestrator).
  const p = run.kind === "orchestrator" && projects.get(run.project);
  if (p && p.path && fs.existsSync(p.path)) run.opts = { ...run.opts, workdir: p.path };
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  return run;
}

/** A queued item that must open a turn of its own: a retry, a slash command (it runs
 *  only as a turn's first words) or a schedule's run (scheduleBusy tracks one per turn). */
const alone = (m) => m.label === "retry" || !!m.schedule || /^\/[\w:.-]+/.test(m.text);
/** Who a queued part is from, said only when a turn carries several: the harness's own start with `[harness]`. */
const fromLine = (m) => (m.role !== "user" ? "" : m.by ? "[from the orchestrator]\n" : `[from ${env.slackUserName}]\n`);

/** Take what's queued for a chat as its next turn: everything, in order, as
 *  Claude Code and Codex send input queued mid-turn, each part saying who
 *  sent it. A slash command or a schedule's run goes alone. */
function takePending(runId) {
  const q = pending.get(runId);
  if (!q || !q.length) return null;
  const cut = alone(q[0]) ? 1 : q.findIndex(alone);
  // Notes that only ride along never make a turn of their own: one that must go alone goes first, and they wait for the next.
  if (cut > 0 && q.slice(0, cut).every((m) => m.quiet)) return takeOne(runId, cut);
  const all = q.splice(0, cut < 0 ? q.length : cut);
  if (!q.length) pending.delete(runId);
  queueChanged(runId);
  const lead = all.find((m) => m.role === "user") || all[0];
  return { text: together(all), label: lead.label, role: lead.role, schedule: all[0].schedule || "", items: all };
}

/** Several messages as one: in order, joined by `---`, each saying who sent it; one alone as it is. */
const together = (all) => (all.length === 1 ? all[0].text : all.map((m) => `${fromLine(m)}${m.text}`).join("\n\n---\n\n"));

function takeOne(runId, at) {
  const q = pending.get(runId);
  const [m] = q.splice(at, 1);
  queueChanged(runId);
  return { text: m.text, label: m.label, role: m.role, schedule: m.schedule || "", items: [m] };
}

/**
 * Start the oldest queued follow-up when nothing runs in the chat (a turn's
 * end, server/harness.js; or a message queued while none runs). True when a
 * turn runs now: started here, or already running, whose end drains next.
 * Never takes one while a turn runs: it couldn't start, and would be lost.
 */
function drain(runId, config = store.readConfig()) {
  // A turn runs: its end drains next. A process only waiting on its background
  // work (jobs.wire, idle) takes the next message as a turn of its own.
  const job = running.get(runId);
  if (job && !(job.canTake && job.canTake(config))) return true;
  if (reserved.has(runId) || retrying.has(runId)) return pending.has(runId);
  // Held for a restart or its agent's update: the queue's next turn runs after it.
  if (waits(runId, config)) return pending.has(runId);
  // Only notes that ride along (ride): no turn of their own.
  if (!pendingCount(runId)) return false;
  const next = takePending(runId);
  if (!next) return false;
  try {
    startFollowup(runId, next.text, { config, role: next.role, label: next.label, schedule: next.schedule });
    return true;
  } catch (e) {
    tasks.appendEvent({ taskId: runId, name: "followup-failed", text: e.message });
    // Never lost while its chat is there: it stays first in the queue, for the next drain or for you to edit.
    if (store.runSummary(runId)) {
      // The queued records themselves, ids and all, so Edit, Remove and Send still find them.
      pending.set(runId, [...next.items, ...(pending.get(runId) || [])]);
      queueChanged(runId);
    }
    return false;
  }
}
const pendingCount = (runId) => (pending.get(runId) || []).filter((m) => !m.quiet).length;

/**
 * A note for a chat's next turn that starts none itself (a relay saying
 * nothing new, server/harness.js): it waits in the queue, in place of an older
 * one with the same `key`, and goes with whatever opens the next turn.
 */
function ride(runId, text, key) {
  const q = (pending.get(runId) || []).filter((m) => !(m.quiet && m.key === key));
  q.push({ id: crypto.randomUUID().slice(0, 8), text, label: "relay", role: "relay", at: Date.now(), quiet: true, key });
  pending.set(runId, q);
  queueChanged(runId);
}
/** A schedule's run in this chat still goes: its turn runs, or it waits in the queue. */
const scheduleBusy = (runId, id) => (running.get(runId) || {}).schedule === id || (pending.get(runId) || []).some((m) => m.schedule === id);

/** What you and its orchestrator queued in a chat, for the strip over its
 *  composer. The harness's own relays wait in the same line but aren't yours to edit. */
const queueOf = (runId) => (pending.get(runId) || []).filter((m) => m.role === "user").map(({ id, text, at, by }) => ({ id, text, at, ...(by ? { from: "orchestrator" } : {}) }));
const queueChanged = (runId) => {
  saveHeld();
  bus.broadcast("queue", { runId, queue: queueOf(runId) });
  pauseSuggestions(runId);
};

/**
 * Claude's own prompt suggestion after a turn (server/suggest.js) costs plan
 * usage: paused unless the chat is on screen with an empty composer and
 * nothing waits to go next. Told again whenever that changes mid-turn.
 */
function pauseSuggestions(runId) {
  const j = running.get(runId);
  if (!j || j.agent || !j.suggests || !j.child || j.child.stdin.writableEnded) return;
  // The setting as it is now: turned off mid-turn, the turn stops suggesting.
  const paused = !(suggest.on() && suggest.shown(runId) && !pending.has(runId) && j.kind !== "compact");
  if (paused === j.suggestPaused) return;
  j.suggestPaused = paused;
  writeLine(j.child, { type: "control_request", request_id: `suggest-${Date.now().toString(36)}`, request: { subtype: "set_prompt_suggestions_paused", paused } });
}

/** Edit or drop a queued message: any, from the app; `by` an orchestrator,
 *  only one it sent. False when it has already gone out (or isn't its). */
function editQueued(runId, id, text, { by = "" } = {}) {
  const q = pending.get(runId) || [];
  const i = q.findIndex((m) => m.id === id && m.role === "user" && (!by || m.by === by));
  if (i < 0) return false;
  if (text == null) q.splice(i, 1);
  else q[i].text = text;
  if (!q.length) pending.delete(runId);
  queueChanged(runId);
  return true;
}

/** Steer a message you queued into the running turn now (the strip's Steer): out of the queue, read at the turn's next step.
 *  `turn`: the reply the strip showed running; another turn since is no match. */
function steerItem(runId, id, turn = "") {
  const q = pending.get(runId) || [];
  const i = q.findIndex((m) => m.id === id && m.role === "user");
  if (i < 0) throw new Error("that message has already gone out");
  const job = running.get(runId);
  if (!job || !job.live || !job.steer || job.stopped || job.interrupting || (job.idle && job.idle())) throw new Error("no turn running here takes a steer: send it now instead");
  if (turn && job.msgId !== turn) throw new Error("that turn has ended: the message stays queued for the next");
  if (alone(q[i])) throw new Error("a slash command or a schedule's run only opens a turn: it waits for the next one");
  const [m] = q.splice(i, 1);
  if (!q.length) pending.delete(runId);
  queueChanged(runId);
  job.steer(m.text, [m]);
  return { steered: true };
}

/* -------------------------------------------------------------------- hold */

/**
 * While a restart waits for the running turns (server/restart.js), no new
 * turn starts: every follow-up queues, the harness's too (`pending`, shown
 * in its chat like one sent mid-turn), and a worker's first turn waits in
 * `heldStarts`. Both, with the whole queue, are kept in data/held.json on
 * every change, so the next server starts them (resumeHeld); a restart
 * called off starts them here.
 */
let holding = false;
const heldStarts = new Map(); // runId -> the start's note
const HELD = path.join(env.dataDir, "held.json");
const held = () => holding;
const heldCount = () => heldStarts.size + [...pending.keys()].reduce((n, id) => n + pendingCount(id), 0);

/**
 * An agent whose binary an update is replacing (server/upgrades.js): for
 * those seconds its new turns wait the same way, and go once it's in place.
 * Turns already running keep the binary they started with.
 */
const paused = new Set();
const agentOf = (runId, config) => {
  const run = store.loadRun(runId);
  return run ? store.jobOpts(config || store.readConfig(), run).agent || "claude" : "";
};
/** A new turn in this chat waits: for a restart, or for its agent's update. */
const waits = (runId, config) => holding || (paused.size > 0 && paused.has(agentOf(runId, config)));
/** The agents with a live process here: a turn, or one kept open for its background work. */
const liveAgents = () => [...running.values()].map((j) => j.agent || "claude");
/** `agent`'s live processes: whether each is mid-turn (not only waiting on its background work), and since when. */
const live = (agent) => [...running].filter(([, j]) => (j.agent || "claude") === agent).map(([runId, j]) => ({ runId, inTurn: !(j.idle && j.idle()), startedAt: j.startedAt }));

function pause(agent, on, config) {
  if (on) {
    paused.add(agent);
    return;
  }
  if (!paused.delete(agent) || holding) return;
  config = config || store.readConfig();
  const starts = [...heldStarts].filter(([runId]) => !waits(runId, config)).map(([runId, note]) => ({ runId, note }));
  for (const st of starts) heldStarts.delete(st.runId);
  if (paused.size) saveHeld();
  else fs.rmSync(HELD, { force: true });
  release(starts, [...pending.keys()], config);
}

function saveHeld() {
  if (!holding && !paused.size) return;
  const queues = Object.fromEntries([...pending].filter(([, q]) => q.length));
  writeJson(HELD, { at: Date.now(), queues, starts: [...heldStarts].map(([runId, note]) => ({ runId, note })) });
}

function hold(on, config) {
  if (on === holding) return;
  holding = on;
  if (on) return saveHeld();
  fs.rmSync(HELD, { force: true });
  const starts = [...heldStarts].map(([runId, note]) => ({ runId, note }));
  heldStarts.clear();
  release(starts, [...pending.keys()], config || store.readConfig());
}

function release(starts, chats, config) {
  for (const { runId, note } of starts) {
    try {
      startTask(runId, { config, note });
    } catch (e) {
      tasks.appendEvent({ taskId: runId, name: "start-failed", text: e.message });
    }
  }
  for (const runId of chats) drain(runId, config);
}

/** At boot: what the last server held for its restart, started now. */
function resumeHeld(config = store.readConfig()) {
  const h = readJson(HELD, null);
  fs.rmSync(HELD, { force: true });
  if (!h) return;
  const chats = [];
  for (const [runId, q] of Object.entries(h.queues || {})) {
    if (!store.safeId(runId) || !Array.isArray(q) || !q.length) continue;
    pending.set(runId, q);
    queueChanged(runId);
    chats.push(runId);
    // A chat still retrying a failed turn keeps its queue behind the retry, which harness.recover arms.
    if ((tasks.readMeta(runId) || {}).status === "retrying") retrying.add(runId);
  }
  release(Array.isArray(h.starts) ? h.starts.filter((s) => s && store.safeId(s.runId)) : [], chats, config);
}

/**
 * Steer: hand a message to the turn that's running, without stopping it.
 * Claude reads it at its next step (a message written to the session's live
 * stdin mid-turn), Codex through turn/steer, Devin through a further
 * session/prompt; it shows in the reply as a `steer` step, marked read when
 * the session echoes it back (Devin: with the turn's end). Cursor runs a turn
 * as one process with its prompt closed off, so for it, for a
 * slash command, and once a turn has already finished, it is queued instead
 * (`steered: false`); a session only waiting on its background work takes it
 * as a turn of its own at once.
 */
function steer(runId, text, { config, by = "" }) {
  const job = running.get(runId);
  // Only waiting on its background work: no turn to steer, so this is one.
  if (job && job.idle && job.idle()) {
    const out = startFollowup(runId, text, { config, queue: true, by });
    return out && out.queued ? { steered: false, queued: true, id: out.id } : { steered: false, started: true };
  }
  const slash = /^\/[\w:.-]+/.test(text);
  if (steerable(job) && !slash) {
    // Gathered for a moment: steers sent close together go in as one, in order, each saying who sent it.
    const g = gathering.get(runId) || { items: [], timer: null };
    g.items.push({ id: crypto.randomUUID().slice(0, 8), text, label: "follow-up", role: "user", at: Date.now(), ...(by ? { by } : {}) });
    if (!g.timer) {
      g.timer = setTimeout(() => flushSteers(runId), GATHER);
      g.timer.unref();
    }
    gathering.set(runId, g);
    return { steered: true };
  }
  const out = startFollowup(runId, text, { config, queue: true, by });
  // Why it waits: Cursor's turn is one closed-off process, a slash command only opens a turn.
  const why = slash ? "a slash command only runs at the start of a turn" : job ? `${agents.AGENTS[job.agent || "claude"].label} can't take a message mid-turn` : "";
  return out && out.queued ? { steered: false, queued: true, id: out.id, held: out.held, position: out.position, ...(why ? { why } : {}) } : { steered: false, started: true };
}

/** A turn that takes a steer now. */
const steerable = (job) => !!(job && job.live && job.steer && !job.stopped && !job.interrupting && !(job.idle && job.idle()));
const GATHER = 500;
const gathering = new Map(); // runId -> steers waiting to go in together

/** The gathered steers, into the turn as one; a turn that ended meanwhile takes them first in its queue, as it does a refused steer. */
function flushSteers(runId, { queue = false, drainAfter = true } = {}) {
  const g = gathering.get(runId);
  if (!g) return;
  gathering.delete(runId);
  clearTimeout(g.timer);
  const job = running.get(runId);
  if (!queue && steerable(job)) return job.steer(together(g.items), g.items);
  pending.set(runId, [...g.items, ...(pending.get(runId) || [])]);
  queueChanged(runId);
  if (drainAfter) drain(runId);
}

/**
 * Interrupt and send: stop the running turn, then send this as the next one.
 * It goes to the front of the queue before the stop, so the stop's end
 * starts it (server/harness.js drains on a stop), with the rest of the queue
 * behind it in the same turn. With nothing running it is a plain send.
 */
function interrupt(runId, text, { config, id = "", role = "user", label = "follow-up", by = "" }) {
  const job = running.get(runId);
  // A queued record sent now (the strip's ↑) keeps its id and sender.
  const own = id ? (pending.get(runId) || []).find((m) => m.id === id) : null;
  const sender = own ? own.by || "" : by;
  if (!job) {
    if (id) editQueued(runId, id, null);
    const out = startFollowup(runId, text, { config, role, label, by: sender });
    return out && out.queued ? { interrupted: false, queued: true, id: out.id } : { interrupted: false, started: true };
  }
  // Steers gathered a moment ago go with it, behind it: the turn they were for is ending.
  flushSteers(runId, { queue: true, drainAfter: false });
  const q = (pending.get(runId) || []).filter((m) => m.id !== id);
  q.unshift(own ? { ...own, text } : { id: crypto.randomUUID().slice(0, 8), text, label, role, at: Date.now(), ...(sender ? { by: sender } : {}) });
  pending.set(runId, q);
  queueChanged(runId);
  // Only waiting on its background work: nothing to interrupt.
  if (job.canTake && job.canTake(config)) {
    drain(runId, config);
    return { interrupted: false, started: true };
  }
  // Claude's `interrupt` and Codex's turn/interrupt end the turn and leave its
  // background work running; its result sends this in (jobs.wire). A session
  // that doesn't answer within 10s is stopped as before.
  if (job.interruptTurn && !job.stopped && !job.interrupting && job.interruptTurn()) {
    job.interrupting = true;
    clearTimeout(job.interruptTimer);
    job.interruptTimer = setTimeout(() => {
      if (job.interrupting && running.get(runId) === job) stop(runId, { keepQueue: true });
    }, 10000);
    job.interruptTimer.unref();
    return { interrupted: true };
  }
  stop(runId, { keepQueue: true });
  return { interrupted: true };
}

const LINEAR = /https:\/\/linear\.app\/[^\s)>\]"'`]+\/issue\/[^\s)>\]"'`]+/;

/** A worker's first turn: read the brief and begin. Null while it's held for a restart or its agent's update. */
function startTask(runId, { config, note = "" }) {
  if (running.has(runId) || reserved.has(runId)) throw new Error("a job is already running in this chat");
  retrying.delete(runId);
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  ready(run);
  if (waits(runId, config)) {
    if (!heldStarts.has(runId)) {
      const agent = holding ? "" : agentOf(runId, config);
      const msg = store.appendMessage(run, { role: "event", phase: "restart", text: agent ? `Starts once ${agents.AGENTS[agent].label}'s update is in place` : "Starts once Bridge's server has restarted" });
      store.saveRun(run);
      bus.broadcast("message", { runId, message: msg });
    }
    heldStarts.set(runId, note);
    saveHeld();
    return null;
  }
  run.action = "running";
  const p = tasks.paths(runId);
  let brief = "";
  try {
    brief = fs.readFileSync(p.brief, "utf8");
  } catch {}
  const linear = LINEAR.exec(`${brief}\n${run.text || ""}`);
  if (linear && !run.linearUrl) run.linearUrl = linear[0].replace(/[.,;:]+$/, "");
  const msg = store.appendMessage(run, { role: "event", phase: "spawned", text: note || "Started" });
  bus.broadcast("message", { runId, message: msg });
  // The mode line rides on the first message; later turns restate it (modeLine).
  const rule = modeLine(run, store.jobOpts(config, run));
  return launch(run, {
    kind: "task",
    label: "worker",
    config,
    prompt: `Read ${p.brief} and begin.${rule ? `\n\n## Bridge\n- ${rule}` : ""}`,
  });
}

/* ------------------------------------------------------------------ stream */

/**
 * How much of any one thing is kept.
 *
 * A session can think for pages and a tool can return a megabyte, and every one
 * of those bytes is re-serialised into the run file on the next flush. These
 * are generous enough to read back and small enough that a 40-minute worker
 * run stays a file you can open.
 */
const CAP = { thinking: 40000, text: 80000, toolResult: 900, steps: 800, taskSteps: 300, taskText: 6000 };

/** A tool_result's content as text: its text blocks, the rest named. */
const resultText = (content) => (Array.isArray(content) ? content.map((c) => (c && c.type === "text" ? c.text : `[${(c || {}).type || "block"}]`)).join("\n") : String(content == null ? "" : content));

/**
 * Split one API call's output tokens across the blocks it produced.
 *
 * Anthropic bills per call, not per content block, so there is no exact
 * per-block number to report — but "this tool call cost you 4k output tokens"
 * is the single most useful thing a run can tell you, and refusing to
 * approximate it means showing nothing. Blocks get a share proportional to
 * their size, the rounding remainder goes to the biggest one, and everything
 * derived this way is flagged `approx` so the UI can write it as `~`.
 */
function apportion(sizes, total) {
  const sum = sizes.reduce((a, b) => a + b, 0);
  if (!sum || !total) return sizes.map(() => 0);
  const out = sizes.map((n) => Math.floor((n / sum) * total));
  const big = sizes.indexOf(Math.max(...sizes));
  out[big] += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/** How big a block is, for apportioning. A tool call's weight is its arguments. */
function blockSize(step) {
  if (step.kind === "tool") return (step.raw || step.detail || step.name || "").length + 8;
  return (step.text || "").length;
}

/**
 * Deltas are numbered, one counter for the whole server, and GET
 * /api/runs/:id answers with the number it was taken at (after flushing the
 * live message, so the file is current). The app applies deltas to the chat
 * it holds instead of re-fetching the transcript per token, and replays the
 * ones numbered after a snapshot it fetched mid-stream: nothing is lost or
 * applied twice.
 */
let deltaSeq = 0;
const liveFlush = new Map(); // runId -> flush() of the turn streaming into it
const liveSteps = new Map(); // runId -> addStep() of the turn streaming into it

/** Add a step to the reply streaming in `runId` (a `bridge artifact` card); -1 when no turn is. */
function addLiveStep(runId, step) {
  const f = liveSteps.get(runId);
  return f ? f(step) : -1;
}

/** Write the streaming message to disk now and return the delta number it covers. */
function flushLive(runId) {
  const f = liveFlush.get(runId);
  if (f) f();
  return deltaSeq;
}

/**
 * Read the NDJSON stream and fold it into the assistant message.
 *
 * The parser is a small state machine rather than a switch over event types,
 * because with `--include-partial-messages` a turn arrives as interleaved
 * fragments: a block opens, deltas dribble in, token counters land out of band,
 * the block closes, and only then does the call report what it actually spent.
 * Every fragment is pushed to the app the instant it lands — that is what
 * makes it feel live — while the disk write is debounced, because a chatty
 * session emits dozens of events a second and each one would otherwise rewrite
 * the whole run file.
 */
/** Result subtypes (Claude's, and Devin's stop reasons) in words. */
const FAILURES = {
  error_max_turns: "Stopped at the turn limit",
  error_during_execution: "Failed partway through the turn",
  error_max_budget_usd: "Stopped at the spending limit",
  max_tokens: "Stopped at the output limit",
  max_turn_requests: "Stopped at the turn limit",
  refusal: "The model refused to go on",
};

/** The red line under a failed turn whose result has no `error` of its own
 *  (an adapter names one when its reply holds what the agent said before it
 *  died): what its subtype means; "" leaves the app's own words, as for an
 *  agent's error that is the reply itself. */
const failure = (subtype) => FAILURES[subtype] || "";

function wire(child, runId, msgId, kind, gate = null) {
  let buf = "";
  let pendingWrite = null;
  let stderr = "";

  /**
   * The assistant message, held in memory for the life of the job, never
   * re-read from disk per event: writes are debounced, so a load mid-window
   * hands back the pre-write copy and the next flush would drop every step
   * appended since. Hold one object, flush that object.
   */
  let forking = false;
  let live = (() => {
    const run = store.loadRun(runId);
    const m = (run && run.messages.find((x) => x.id === msgId)) || null;
    forking = !!(run && run.resumeAt && m && m.agent === "claude");
    return m;
  })();

  // The run as this turn last wrote it, with the file's stamp after that
  // write: until something else writes the file, a flush updates it in memory
  // rather than parsing a transcript that can be megabytes every 600ms.
  let held = null;
  const current = () => (held && held.stamp === store.runStamp(runId) ? held.run : store.loadRun(runId));
  const save = (run) => {
    store.saveRun(run);
    held = { run, stamp: store.runStamp(runId) };
  };

  // Replies this process wrote before the one it writes now (it started a
  // turn of its own, or a message went into it): their background tasks run
  // on, patched here in memory and written with the next flush.
  const earlier = new Map(); // msgId -> message
  const applyEarlier = (run) => {
    for (const [id, em] of earlier) {
      const x = run.messages.find((y) => y.id === id);
      if (x && x !== em) Object.assign(x, em);
    }
  };

  const flush = () => {
    clearTimeout(pendingWrite);
    pendingWrite = null;
    if (!live) return;
    const run = current();
    const m = run && run.messages.find((x) => x.id === msgId);
    if (!m) return;
    Object.assign(m, live);
    applyEarlier(run);
    save(run);
  };

  /** Change the message. In memory, flushed on a timer. */
  const patch = (fn) => {
    if (!live) return;
    fn(live);
    if (!pendingWrite) pendingWrite = setTimeout(flush, 600);
  };

  /** Change the message *and* the run around it, on disk, now. For the two
   *  terminal paths, and for asks — all of which must survive a reload rather
   *  than sit in the 600ms debounce window. */
  const commit = (fn) => {
    clearTimeout(pendingWrite);
    pendingWrite = null;
    const run = current();
    const m = run && run.messages.find((x) => x.id === msgId);
    if (!m) return;
    if (live) Object.assign(m, live);
    live = m;
    applyEarlier(run);
    fn(m, run);
    save(run);
  };

  // Only when something waits on the debounce: a read mid-stream must not
  // rewrite a run file that's already current.
  const flushPending = () => {
    if (pendingWrite) flush();
  };
  liveFlush.set(runId, flushPending);
  // The turn's checkpoint lands on its reply, where a retry or a fork finds it.
  if (gate) gate.then((cp) => cp && patch((m) => (m.checkpoint = cp)));
  const push = (patchObj) => bus.broadcast("delta", { runId, msgId, seq: ++deltaSeq, ...patchObj });

  /* -- state --------------------------------------------------------------
   * `openBlock` maps the API's content-block index (which restarts at 0 every
   * call) onto our flat, append-only step list — the index the app patches
   * by. `call` is the step list for the API call in flight, so `message_delta`
   * can spread its usage over exactly the blocks that earned it. */
  let sawPartial = false; // did --include-partial-messages actually take
  const openBlock = new Map(); // content-block index -> step index
  const toolStep = new Map(); // tool_use_id -> step index
  let call = []; // step indices belonging to the API call in flight
  // The other fields sum every API call in the turn (what it cost); `context`
  // is the latest call's prompt size (how full the window is), never summed.
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, context: 0 };
  const PROMPT_KEYS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
  let prompt = {}; // this call's prompt fields: message_start's, overlaid by message_delta's
  const notePrompt = (u) => {
    for (const k of PROMPT_KEYS) if (u[k] != null) prompt[k] = Number(u[k]) || 0;
    const size = PROMPT_KEYS.reduce((n, k) => n + (prompt[k] || 0), 0);
    if (size) usage.context = size;
  };

  const stepAt = (i) => (live && live.steps && i >= 0 ? live.steps[i] : null);

  /** Append a step and tell the app where it landed. -1 means "at the cap,
   *  dropped" — the callers all no-op on it rather than patching step -1. */
  const addStep = (step) => {
    let i = -1;
    patch((m) => {
      m.steps = m.steps || [];
      if (m.steps.length >= CAP.steps) {
        m.stepsTruncated = true;
        return;
      }
      i = m.steps.push(step) - 1;
    });
    if (i >= 0) push({ blockStart: { i, step } });
    return i;
  };
  liveSteps.set(runId, addStep);

  /* -- subagents and background tasks ---------------------------------------
   *
   * Claude reports every subagent (Agent/Task tool) and background command as
   * a task: `task_started`, `task_progress`, `task_updated` and
   * `task_notification` system events, and the subagent's own turns arrive as
   * assistant/user events carrying `parent_tool_use_id`. They're folded into
   * `m.tasks` (one record each, with the subagent's steps) rather than the
   * main step list, so the transcript reads as the parent's work and every
   * task can be opened on its own.
   */
  const taskOf = (m, { id, toolUseId }) => (m.tasks || []).find((x) => (id && x.id === id) || (toolUseId && x.toolUseId === toolUseId));
  const taskFor = (m, { id, toolUseId }) => {
    m.tasks = m.tasks || [];
    let t = taskOf(m, { id, toolUseId });
    if (!t) {
      t = { id: id || toolUseId, toolUseId: toolUseId || "", type: "agent", status: "running", startedAt: Date.now(), steps: [] };
      m.tasks.push(t);
    }
    if (id && t.id !== id) t.id = id;
    if (toolUseId && !t.toolUseId) t.toolUseId = toolUseId;
    return t;
  };
  // The whole record rides along (about a kilobyte): the app swaps its copy
  // by id instead of re-fetching a transcript that can be megabytes. Only a
  // start makes a record (`create`); the rest find it in this reply, in an
  // earlier one of this process, or (Claude, resumed, reports what the last
  // process left unfinished) in the chat's older replies, else nothing.
  const taskPatch = (key, fn, { create = false } = {}) => {
    let task = null;
    if (!(live && taskOf(live, key))) {
      const prev = [...earlier].reverse().find(([, em]) => taskOf(em, key));
      if (prev) {
        task = taskOf(prev[1], key);
        fn(task, prev[1]);
        if (!pendingWrite) pendingWrite = setTimeout(flush, 600);
        bus.broadcast("delta", { runId, msgId: prev[0], seq: ++deltaSeq, task: task.id, record: task });
        return;
      }
      if (!create) {
        flush();
        const run = current();
        const old = run && [...run.messages].reverse().find((x) => x.role === "assistant" && x.id !== msgId && taskOf(x, key));
        if (!old) return;
        fn(taskOf(old, key), old);
        save(run);
        bus.broadcast("run-updated", { runId });
        return;
      }
    }
    patch((m) => {
      task = taskFor(m, key);
      fn(task, m);
    });
    if (task && task.id) push({ task: task.id, record: task });
  };
  const TASK_STATUS = { completed: "completed", failed: "failed", killed: "stopped", stopped: "stopped", cancelled: "stopped" };

  function onTaskEvent(ev) {
    const key = { id: ev.task_id || "", toolUseId: ev.tool_use_id || "" };
    if (ev.subtype === "task_started") {
      taskPatch(key, (t) => {
        t.type = ev.subagent_type ? "agent" : String(ev.task_type || "local_agent").replace(/^local_/, "");
        t.description = clip(ev.description, 300);
        if (ev.subagent_type) t.subagentType = clip(ev.subagent_type, 80);
        if (ev.prompt) t.prompt = clip(ev.prompt, CAP.taskText);
        t.background = !!ev.is_backgrounded;
        t.depth = Number(ev.spawn_depth) || 1;
        t.status = "running";
        // The tool call that started it says what a background command runs.
        const i = key.toolUseId ? toolStep.get(key.toolUseId) : undefined;
        const step = i === undefined ? null : stepAt(i);
        if (step && step.raw) {
          try {
            const input = JSON.parse(step.raw);
            if (input.command) t.command = clip(input.command, 2000);
            if (input.run_in_background) t.background = true;
          } catch {}
        }
      }, { create: true });
    } else if (ev.subtype === "task_progress") {
      taskPatch(key, (t) => {
        const u = ev.usage || {};
        if (ev.description) t.activity = clip(ev.description, 300);
        if (ev.last_tool_name) t.lastTool = clip(ev.last_tool_name, 80);
        if (u.total_tokens) t.tokens = Number(u.total_tokens) || 0;
        if (u.tool_uses != null) t.toolUses = Number(u.tool_uses) || 0;
        if (u.duration_ms) t.durationMs = Number(u.duration_ms) || 0;
      });
    } else if (ev.subtype === "task_updated") {
      const pt = ev.patch || {};
      taskPatch(key, (t) => {
        if (pt.status) t.status = TASK_STATUS[pt.status] || (pt.status === "running" ? "running" : String(pt.status));
        if (pt.end_time) t.endedAt = Number(pt.end_time) || Date.now();
      });
    } else if (ev.subtype === "task_notification") {
      taskPatch(key, (t) => {
        if (ev.status) t.status = TASK_STATUS[ev.status] || String(ev.status);
        if (ev.summary) t.summary = clip(ev.summary, CAP.taskText);
        if (ev.output_file) t.outputFile = clip(ev.output_file, 1000);
        const u = ev.usage || {};
        if (u.total_tokens) t.tokens = Number(u.total_tokens) || t.tokens || 0;
        if (u.tool_uses != null) t.toolUses = Number(u.tool_uses) || t.toolUses || 0;
        if (u.duration_ms) t.durationMs = Number(u.duration_ms) || t.durationMs || 0;
        if (!t.endedAt && t.status !== "running") t.endedAt = Date.now();
      });
    }
  }

  /** A subagent's own turn: its text and tool calls, onto its task. */
  function onSubagentEvent(ev) {
    const key = { toolUseId: ev.parent_tool_use_id };
    const content = (ev.message && Array.isArray(ev.message.content) && ev.message.content) || [];
    if (ev.type === "assistant") {
      taskPatch(key, (t) => {
        for (const b of content) {
          if (t.steps.length >= CAP.taskSteps) {
            t.stepsTruncated = true;
            break;
          }
          if (b.type === "text" && b.text) t.steps.push({ kind: "text", text: clip(b.text, CAP.taskText) });
          else if (b.type === "tool_use") t.steps.push({ kind: "tool", name: b.name, detail: describeTool(b), id: b.id || "", raw: JSON.stringify(b.input || {}).slice(0, 2000) });
        }
      }, { create: true });
    } else if (ev.type === "user") {
      taskPatch(key, (t) => {
        for (const b of content) {
          if (b.type !== "tool_result") continue;
          const step = t.steps.find((x) => x.id === b.tool_use_id);
          if (!step) continue;
          const body = resultText(b.content);
          step.result = body.trim().slice(0, CAP.toolResult);
          step.ok = !b.is_error;
          step.resultLines = body.trim() ? body.trim().split("\n").length : 0;
        }
      }, { create: true });
    }
  }

  // Decoded as a stream: a multi-byte character split across two chunks would
  // otherwise land in the transcript as two replacement characters.
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const j = running.get(runId);
    if (j) j.lastEventAt = Date.now();
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line));
      } catch {
        // A stray non-JSON line is not worth killing the stream over.
      }
    }
  });

  child.stderr.on("data", (c) => {
    stderr = (stderr + c).slice(-4000);
  });

  /* -- the partial-message events: one content block, as it is written ----- */

  function handleStreamEvent(e) {
    sawPartial = true;

    if (e.type === "message_start") {
      openBlock.clear();
      call = [];
      prompt = {};
      notePrompt((e.message && e.message.usage) || {});
      return;
    }

    if (e.type === "content_block_start") {
      const cb = e.content_block || {};
      let step = null;
      if (cb.type === "thinking") step = { kind: "thinking", text: "", tokens: 0, streaming: true };
      else if (cb.type === "text") step = { kind: "text", text: "", streaming: true };
      else if (cb.type === "tool_use") {
        step = { kind: "tool", name: cb.name || "tool", detail: "", id: cb.id || "" };
        const j = running.get(runId);
        if (j) j.openTool = cb.name || "tool";
        if (j && j.calls && cb.id) j.calls.add(cb.id);
      }
      if (!step) return;
      const i = addStep(step);
      if (i >= 0) {
        openBlock.set(e.index, i);
        call.push(i);
        if (step.id) toolStep.set(step.id, i);
      }
      return;
    }

    if (e.type === "content_block_delta") {
      const i = openBlock.get(e.index);
      const step = stepAt(i === undefined ? -1 : i);
      if (!step) return;
      const d = e.delta || {};
      // A tool call's arguments stream as JSON fragments. They are not worth
      // showing half-built — the finished `assistant` event carries the parsed
      // input a line later — but their size is what weights the call's tokens.
      if (d.type === "input_json_delta") {
        patch(() => {
          step.raw = ((step.raw || "") + (d.partial_json || "")).slice(0, TODO_TOOLS.has(step.name) ? 40000 : 4000);
        });
        return;
      }
      const text = d.type === "thinking_delta" ? d.thinking : d.type === "text_delta" ? d.text : "";
      if (!text) return; // signature_delta and friends
      const cap = step.kind === "thinking" ? CAP.thinking : CAP.text;
      patch(() => {
        if ((step.text || "").length < cap) step.text = (step.text || "") + text;
      });
      push({ blockDelta: { i, text } });
      return;
    }

    if (e.type === "content_block_stop") {
      const i = openBlock.get(e.index);
      openBlock.delete(e.index);
      if (i === undefined) return;
      patch(() => {
        const step = stepAt(i);
        if (step) step.streaming = false;
      });
      push({ blockEnd: { i } });
      return;
    }

    if (e.type === "message_delta" && e.usage) {
      // The one authoritative statement of what this call cost. Fold it into
      // the running totals and spread it over the blocks it produced.
      const u = e.usage;
      const out = Number(u.output_tokens) || 0;
      const think = Number((u.output_tokens_details || {}).thinking_tokens) || 0;
      usage.input += Number(u.input_tokens) || 0;
      usage.cacheRead += Number(u.cache_read_input_tokens) || 0;
      usage.cacheWrite += Number(u.cache_creation_input_tokens) || 0;
      usage.output += out;
      usage.thinking += think;
      notePrompt(u);

      const mine = call.map(stepAt).map((s, n) => ({ s, i: call[n] })).filter((x) => x.s);
      const thinks = mine.filter((x) => x.s.kind === "thinking");
      const rest = mine.filter((x) => x.s.kind !== "thinking");
      const spread = (group, total) => {
        const shares = apportion(group.map((x) => blockSize(x.s)), total);
        group.forEach((x, n) => {
          patch(() => {
            x.s.tokens = shares[n];
            x.s.approx = true;
          });
          push({ blockTokens: { i: x.i, tokens: shares[n], approx: true } });
        });
      };
      spread(thinks, think);
      spread(rest, Math.max(0, out - think));
      call = [];
      // An adapter that knows the window says so with every call (Devin's
      // `size`), so the meter fills against it while the turn runs.
      const window = Number(e.context_window) || 0;
      patch((m) => {
        m.usage = { ...usage };
        if (window) m.contextWindow = window;
      });
      push({ usage: { ...usage }, ...(window ? { contextWindow: window } : {}) });
    }
  }

  /* -- the session asking you something ------------------------------------
   *
   * One `can_use_tool` control request, turned into something on screen with
   * buttons under it. The request carries the `tool_use_id`, so it is hung off
   * the step the tool call already opened rather than appended as a card of its
   * own — the question lands exactly where the thing it is about is, and the
   * answer is visible against it forever after.
   */
  function onAsk(ev) {
    const req = ev.request || {};
    const job = running.get(runId);
    if (!job) return; // the child is already gone; nothing to answer

    const input = req.input || {};
    const tool = String(req.tool_name || "tool");
    const detail = describeTool({ name: tool, input });
    // One per tool call, or per request when a call asks more than once (Codex's subcommand approvals).
    const first = `${msgId}-${req.tool_use_id || ev.request_id}`;
    const askId = job.asks.has(first) ? `${first}-${ev.request_id}` : first;

    // The step this belongs to, or a fresh one: the partial stream normally
    // opens the tool block a beat before the request arrives, but a session
    // that never streamed partials (or a tool that skipped the block) must not
    // lose the question.
    let i = req.tool_use_id ? toolStep.get(req.tool_use_id) : undefined;
    if (i === undefined) {
      i = addStep({ kind: "tool", name: tool, detail, id: req.tool_use_id || "" });
      if (i >= 0 && req.tool_use_id) toolStep.set(req.tool_use_id, i);
    }
    // Past the step cap (CAP.steps) it has no transcript row, but it still waits on an answer: the Inbox has it.

    // AskUserQuestion and ExitPlanMode are the two the UI renders as
    // something other than allow/deny, so their payloads are lifted out of
    // the whole input (server/asks.js) rather than left for the app to go
    // looking for in the clipped raw.
    const lifted = asks.lift(tool, input);
    const ask = {
      id: askId,
      requestId: ev.request_id,
      tool,
      display: String(req.display_name || tool),
      detail,
      description: String(req.description || ""),
      questions: lifted && lifted.questions ? lifted.questions : null,
      plan: lifted && lifted.plan ? lifted.plan : "",
      ...(lifted && lifted.title ? { title: lifted.title } : {}),
      ...(lifted && lifted.clipped ? { clipped: true } : {}),
      raw: JSON.stringify(input).slice(0, 4000),
      suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
      blockedPath: String(req.blocked_path || ""),
      reason: String(req.decision_reason || ""),
      requiresUser: !!req.requires_user_interaction,
      state: "pending",
      askedAt: Math.floor(Date.now() / 1000),
    };

    job.asks.set(askId, { requestId: ev.request_id, input, stepIndex: i, tool, ask });

    if (i >= 0) {
      patch(() => {
        const step = stepAt(i);
        if (step) step.ask = ask;
      });
      push({ blockAsk: { i, ask } });
    }

    // Bridge answers what it can itself (server/relay.js live()): a worker
    // relay covers leaves nothing waiting, and a turn on full access gets the
    // agent's own prompts answered. The policy sorts the call with the
    // session's context, so relay holds a Slack post for you and the Inbox's
    // Approve All never takes an outward write.
    const project = job.project ? projects.get(job.project) : null;
    const on = covered(runId, job.project);
    const bypass = job.permissionMode === "bypassPermissions";
    const verdict = NOT_PERMISSION.has(tool) ? null : policyVerdict(runId, job, tool, input, { project, on, bypass });
    job.asks.get(askId).routine = relay.routine({ tool, input, verdict, requiresUser: ask.requiresUser, reason: ask.reason });
    const auto = relay.live(on, { tool, input, verdict, bypass, requiresUser: ask.requiresUser, reason: ask.reason, detail }, { user: env.slackUserName });
    if (auto) {
      // Answered within the tick: nothing for a reload to find, nobody to tell
      // (an accept-edits worker under relay raises one per shell command).
      job.asks.get(askId).auto = true;
      setImmediate(() => {
        try {
          answerAsk(runId, askId, auto);
          // What relay decided for you goes in Activity (harness.log).
          if (on && auto.log) events.emit("auto", { runId, text: auto.log });
        } catch {}
      });
      return;
    }

    // Written through to disk immediately, not on the debounce: this is the
    // one piece of run state a reload has to find, because the app cannot
    // rebuild a question it never saw and the session will wait forever.
    commit((m, run) => {
      run.pendingAsk = { id: askId, msgId, tool, summary: askSummary(ask), askedAt: ask.askedAt, ...(ask.questions ? { questions: ask.questions.length } : {}), ...(asks.isPlan(tool) ? { plan: true } : {}) };
    });

    // Everything the app needs to raise a notification without going back
    // to the server for it: who is waiting, where, and what for. The app turns
    // this into a desktop notification that deep-links to this exact chat.
    const run = store.loadRun(runId);
    bus.broadcast("ask", {
      runId,
      msgId,
      i,
      ask,
      who: (run && run.who) || "",
      channel: (run && run.channel) || "",
      summary: askSummary(ask),
    });
    bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
    bus.broadcast("runs", { runs: store.listRunSummaries() });
    if (!NOT_PERMISSION.has(tool)) inboxChanged();
  }

  /** Resolve one ask. Called from answerAsk() below, which owns the lookup. */
  function settle(askId, entry, decision) {
    const { behavior, message, answers, always } = decision;
    const allow = behavior === "allow";
    const suggestions = (entry.ask && entry.ask.suggestions) || [];
    const response = allow
      ? { behavior: "allow", updatedInput: answers ? { ...entry.input, answers } : entry.input }
      : { behavior: "deny", message: message || `Denied by ${env.slackUserName} from the dashboard.` };
    // "Always allow": the rules the agent itself proposed for this call, applied as it would in a terminal.
    if (allow && always && suggestions.length) response.updatedPermissions = suggestions;
    // A plan approved in a plan-mode chat (by you, or by Bridge with relay on)
    // builds in the chat's working mode, this turn and the next: Claude Code
    // would otherwise drop to its own "default" and ask for every edit.
    const mode = allow && entry.tool === "ExitPlanMode" && owner && owner.permissionMode === "plan" ? workingMode(runId, owner.project, owner.agent || "claude") : "";
    if (mode) response.updatedPermissions = [...(response.updatedPermissions || []), { type: "setMode", mode: mode === "manual" ? "default" : mode, destination: "session" }];

    // Codex and Devin take it in their own protocol (agents.js answer), with
    // the mode an approved plan builds in.
    if (owner && owner.answer) {
      // Their protocols take a refusal without its words: what you wrote goes to the agent as the next message, ahead of the
      // queue, queued first, since the answer can end the turn at once (a plan sent back) and its end looks at the queue.
      if (!allow && message) {
        pending.set(runId, [{ id: crypto.randomUUID().slice(0, 8), text: String(message), label: "follow-up", role: "user", at: Date.now() }, ...(pending.get(runId) || [])]);
        queueChanged(runId);
      }
      owner.answer(entry.requestId, response, mode);
    } else writeLine(child, { type: "control_response", response: { subtype: "success", request_id: entry.requestId, response } });

    const i = entry.stepIndex;
    const state = allow ? "allowed" : "denied";
    const answer = answers ? Object.values(answers).join("; ") : message || "";
    // Codex can ask twice about one call: the step's card is the latest request's, and only its answer settles it.
    const shown = !!(stepAt(i) && stepAt(i).ask && stepAt(i).ask.id === askId);
    patch(() => {
      const step = stepAt(i);
      if (shown && step && step.ask) {
        step.ask.state = state;
        step.ask.answer = answer;
        step.ask.decidedAt = Math.floor(Date.now() / 1000);
      }
    });
    if (!entry.auto || mode) {
      commit((m, run) => {
        if (run.pendingAsk && run.pendingAsk.id === askId) delete run.pendingAsk;
        // The next turn builds in its agent's working mode: the chat may have
        // been handed to another agent while this turn planned.
        if (mode) run.opts = { ...run.opts, permissionMode: workingMode(runId, owner.project, store.jobOpts(store.readConfig(), run).agent) };
      });
    }
    if (mode) {
      owner.permissionMode = mode;
      bus.broadcast("run-updated", { runId });
    }
    if (shown) push({ blockAskState: { i, state, answer } });
    bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
    if (entry.auto) return;
    bus.broadcast("runs", { runs: store.listRunSummaries() });
    if (!NOT_PERMISSION.has(entry.tool)) inboxChanged();
  }

  // Hung off the job record so answerAsk() — which is called from an HTTP route
  // with only a runId — can reach this closure's `patch`/`push`/`child`.
  const owner = running.get(runId);
  if (owner) owner.settle = settle;
  // The tool calls this turn has open (a result closes one), and the last one
  // it made: whether its silence is a tool still running (server/stuck.js).
  if (owner) {
    owner.replyRunning = () => live?.state === "running";
    owner.calls = new Set();
    owner.lastTool = () => {
      const steps = (live && live.steps) || [];
      for (let i = steps.length - 1; i >= 0; i--) if (steps[i].kind === "tool") return { name: steps[i].name, detail: steps[i].detail || "" };
      return null;
    };
  }

  /* -- steering -------------------------------------------------------------
   * A message written to the live stdin mid-turn is read at the session's
   * next step. It's a `steer` step in this reply, where it was sent, until
   * the session echoes it back (--replay-user-messages): then it's `read`.
   * One the session only reads after its `result` runs as a further turn in
   * the same process, so the turn is held open until every steer is read. */
  const steerAt = (s, state) => {
    const step = { kind: "steer", text: s.text, state };
    patch(() => {
      const st = stepAt(s.i);
      if (st) st.state = state;
    });
    push({ blockStart: { i: s.i, step } });
  };
  if (owner && owner.live) {
    // `items`: the records it carries (gathered steers, steerItem), given back as they were if it's never read.
    owner.steer = (text, items = null) => {
      const i = addStep({ kind: "steer", text, state: "sent" });
      owner.steers.push({ text, i, read: false, seq: ++steerSeq, items });
      // Behind the turn's own prompt, which waits for its checkpoint.
      (owner.gate || Promise.resolve()).then(() => (owner.sendSteer ? owner.sendSteer(text) : writeLine(child, { type: "user", message: { role: "user", content: text } })));
    };
  }
  /* Back to the queue, ahead of what's there (among other returns in the order
   * sent): a steer the session refused, or queued records it never read. They
   * keep their ids and sender, so Edit and an orchestrator's correction still
   * find them. */
  const giveBack = (s) => {
    const back = s.items ? s.items.map((m) => ({ ...m, refused: s.seq })) : [{ id: crypto.randomUUID().slice(0, 8), text: s.text, label: "follow-up", role: "user", at: Date.now(), refused: s.seq }];
    const q = pending.get(runId) || [];
    const at = q.findIndex((x) => !x.refused || x.refused > s.seq);
    q.splice(at < 0 ? q.length : at, 0, ...back);
    pending.set(runId, q);
    queueChanged(runId);
  };
  const onEcho = (text) => {
    const s = owner && (owner.steers || []).find((x) => !x.read && x.text === text);
    if (!s) return;
    s.read = true;
    clearTimeout(owner.linger);
    if (s.i >= 0) steerAt(s, "read");
  };
  // Results of a turn held open for a steer, summed into the final one.
  const carry = { text: "", durationMs: 0, turns: 0 };

  /* -- one process, many turns ----------------------------------------------
   * Claude outlives its `result` while a background command, subagent or
   * Monitor runs (`background_tasks_changed` lists them on every change), and
   * starts a turn of its own when one ends: one that ends mid-turn is read in
   * that turn (its notice echoed back) or, too late for it, in a turn right
   * after the result. A /loop's scheduled prompts (CronCreate, ScheduleWakeup)
   * fire turns too, but die with the process, which leaves once stdin ends.
   * Those turns' prompts (a permission, AskUserQuestion, ExitPlanMode: all
   * can_use_tool) travel on stdin, as a stop_task does: once it has ended
   * Claude fails a prompt at once ("Tool permission request failed:
   * AbortError: Stream closed") and a stop never arrives. So stdin is
   * kept open while any of them is pending; a turn's result ends it once none
   * is, or 15s after the last one ended with no turn begun (a stopped task
   * starts none). Meanwhile the process is `idle()`: a message goes into it as
   * a turn of its own (`deliver`), and a turn Claude starts by itself gets a
   * reply of its own (`rebind`). Codex's background terminals do the same
   * through its adapter, which reports them as background commands. */
  let background = new Set();
  const unread = new Set();
  const crons = new Map(); // a /loop's scheduled prompts: id -> { recurring, at }
  let wakeAt = 0; // a dynamic /loop's next wakeup
  let keptOpen = false;
  let inTurn = false;
  let begun = false; // the turn Bridge sent has shown something
  const GRACE = 120000; // a scheduled prompt's time, past which it has fired or never will
  const scheduled = () => {
    const now = Date.now();
    for (const [id, c] of crons) if (!c.recurring && c.at < now - GRACE) crons.delete(id);
    if (wakeAt && wakeAt < now - GRACE) wakeAt = 0;
    return crons.size > 0 || wakeAt > 0;
  };
  const awaitTurn = (ms = 15000) => {
    if (!owner) return;
    clearTimeout(owner.linger);
    owner.linger = setTimeout(() => {
      unread.clear();
      endInput();
    }, ms);
    owner.linger.unref();
  };
  const endInput = () => {
    const timed = scheduled();
    keptOpen = background.size > 0 || unread.size > 0 || timed;
    if (owner) owner.live = keptOpen && !!owner.steer;
    if (keptOpen) {
      if (background.size || [...crons.values()].some((c) => c.recurring)) return;
      if (unread.size) return awaitTurn();
      const next = Math.min(...[...crons.values()].map((c) => c.at), wakeAt || Infinity);
      return awaitTurn(Math.max(1000, next + GRACE - Date.now()));
    }
    try {
      child.stdin.end();
    } catch {
      /* already gone; `close` is on its way */
    }
  };
  const noteSchedule = (tool, r = {}, input = {}) => {
    if (tool === "CronCreate" && r.id) crons.set(String(r.id), { recurring: !!r.recurring, at: Number(r.nextFireAt) || Date.now() });
    else if (tool === "CronDelete") crons.delete(String(r.id || input.id || ""));
    else if (tool === "ScheduleWakeup") wakeAt = input.stop || r.stopped ? 0 : Number(r.scheduledFor) || 0;
  };

  /** Point the stream at another reply of this chat: the turn that starts now is its own. */
  const rebind = (id, cp = null) => {
    flush();
    if (live) earlier.set(msgId, live);
    msgId = id;
    const run = current();
    live = (run && run.messages.find((x) => x.id === id)) || null;
    forking = false;
    begun = false;
    sawPartial = false;
    openBlock.clear();
    toolStep.clear();
    call = [];
    prompt = {};
    Object.assign(usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, context: 0 });
    Object.assign(carry, { text: "", durationMs: 0, turns: 0 });
    compacted = null;
    if (owner) {
      owner.msgId = id;
      owner.reportHashBefore = live?.reportBefore || "";
      owner.openTool = "";
      owner.calls.clear();
      owner.steers = [];
    }
    if (cp)
      cp.then((c) => {
        if (!c) return;
        if (msgId === id) patch((m) => (m.checkpoint = c));
        else if (earlier.has(id)) earlier.get(id).checkpoint = c;
      });
  };
  const newReply = (run, label) => {
    const { agent, model, session, workdir, permissionMode, effort, fast } = live || {};
    const reportBefore = versions.snapshot(tasks.readReport(run.runId));
    return store.appendMessage(run, { role: "assistant", kind: "followup", label, reportBefore, text: "", steps: [], state: "running", agent, model, ...(session ? { session } : {}), workdir, permissionMode, effort, ...(fast ? { fast } : {}), cost: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 } });
  };
  /** A turn Claude starts by itself (a background task ended, a scheduled prompt fired): a reply of its own. */
  const ownTurn = (label) => {
    flush();
    const run = current();
    if (!run || !live) return;
    const reply = newReply(run, label);
    save(run);
    bus.broadcast("message", { runId, message: reply });
    rebind(reply.id);
  };
  let woke = ""; // why Claude's next turn of its own starts
  if (owner) {
    owner.idle = () => keptOpen && !inTurn && !owner.stopped && !child.stdin.writableEnded;
    /** Idle, and the chat still runs as this process started: another agent, mode, model, effort, speed or window needs a new one. */
    owner.canTake = (config) => {
      if (!owner.idle() || !owner.sendTurn || !live) return false;
      const run = current();
      const opts = run ? store.jobOpts(config || store.readConfig(), run) : {};
      return !!run && (opts.agent || "claude") === (owner.agent || "claude") && opts.permissionMode === owner.permissionMode && JSON.stringify(tuneOf(owner.agent || "claude", opts)) === owner.tuning;
    };
    /** A message into this idle process, as a turn of its own: null when it can't take it. */
    owner.deliver = ({ text, role = "user", label = "follow-up", schedule = "", config }) => {
      if (!owner.canTake(config)) return null;
      // Taken now, not at its init: the next message queues behind it, a
      // restart waits for it, and no linger ends stdin before it's sent.
      inTurn = true;
      clearTimeout(owner.linger);
      flush();
      const run = current();
      const opts = store.jobOpts(config || store.readConfig(), run);
      const userMsg = store.appendMessage(run, { role, text, ...(schedule ? { schedule } : {}) });
      const reply = newReply(run, label);
      const rule = modeLine(run, opts);
      save(run);
      bus.broadcast("message", { runId, message: userMsg });
      bus.broadcast("message", { runId, message: reply });
      const cp = owner.role === "orchestrator" ? null : checkpointTurn(runId, reply.id, owner.workdir);
      rebind(reply.id, cp);
      owner.delivered = true;
      owner.fresh = false;
      if (schedule) owner.schedule = schedule;
      if (owner.role !== "orchestrator") tasks.writeMeta(runId, { status: "working", lastStartAt: Math.floor(Date.now() / 1000) });
      const said = lead(lead(text, rule), routingLine(owner.role, role));
      (cp || Promise.resolve()).then(() => owner.sendTurn(said));
      announceStart();
      return reply;
    };
  }

  let compacted = null;
  let resultAt = 0;
  function handle(ev) {
    if (ev.type === "control_request" && (ev.request || {}).subtype === "can_use_tool") {
      onAsk(ev);
      return;
    }
    // Claude's guess at your next prompt, after its result: kept on the reply (server/suggest.js).
    if (ev.type === "prompt_suggestion") {
      const text = suggest.tidy(ev.suggestion);
      if (!text || !live || live.state !== "done") return;
      patch((m) => (m.suggestion = { text, by: { agent: "claude", model: m.model || "", ms: resultAt ? Date.now() - resultAt : 0 } }));
      bus.broadcast("suggestion", { runId, msgId, text });
      return;
    }
    if (ev.type === "assistant" || ev.type === "stream_event" || ev.type === "user") begun = true;

    // A subagent's turn belongs to its task, not the parent's transcript.
    if (ev.parent_tool_use_id && (ev.type === "assistant" || ev.type === "user" || ev.type === "stream_event")) {
      if (ev.type !== "stream_event") onSubagentEvent(ev);
      return;
    }

    if (ev.type === "stream_event" && ev.event) {
      handleStreamEvent(ev.event);
      return;
    }

    if (ev.type === "system" && /^task_(started|progress|updated|notification)$/.test(ev.subtype || "")) {
      onTaskEvent(ev);
      return;
    }

    // A steer Codex refused, its turn over first: not read, so it goes in as the next turn.
    if (ev.type === "system" && ev.subtype === "steer_refused") {
      const s = owner && (owner.steers || []).find((x) => !x.read && x.text === ev.text);
      if (!s) return;
      s.read = true;
      if (s.i >= 0) steerAt(s, "unread");
      giveBack(s);
      return;
    }
    if (ev.type === "system" && ev.subtype === "background_tasks_changed") {
      const now = new Set((Array.isArray(ev.tasks) ? ev.tasks : []).map((t) => t.task_id));
      // One that ends is unread until a turn reads it: this one, or one Claude
      // starts after. Codex starts none: its terminals are polled by its turns.
      for (const id of background)
        if (!now.has(id)) {
          if (!(owner && owner.agent)) unread.add(id);
          if (!inTurn) woke = "background";
        }
      background = now;
      if (!background.size && keptOpen && !inTurn) endInput();
      return;
    }
    // A scheduled prompt fired: a one-shot or a wakeup is used up.
    if (ev.type === "command_lifecycle" && ev.state === "started" && ev.wakeup_source) {
      const soon = Date.now() + 5000;
      for (const [id, c] of crons) if (!c.recurring && c.at <= soon) crons.delete(id);
      if (wakeAt && wakeAt <= soon) wakeAt = 0;
      woke = "scheduled";
      return;
    }
    if (ev.type === "system" && ev.subtype === "init") {
      inTurn = true;
      unread.clear();
      if (owner) {
        if (keptOpen) clearTimeout(owner.linger);
        if (keptOpen && !owner.delivered) ownTurn(woke || "background");
        owner.delivered = false;
        woke = "";
      }
    }
    if (ev.type === "system" && ev.subtype === "init" && ev.bridgeAgent && ev.session_id) {
      if (owner) owner.session = ev.session_id;
      commit((m, run) => {
        run.agentSessions = { ...(run.agentSessions || {}), [ev.bridgeAgent]: ev.session_id };
        // The session this reply ran in, as Claude's are stamped: the meter reads no reading across sessions.
        m.session = ev.session_id;
      });
      return;
    }
    if (ev.type === "system" && ev.subtype === "compact_boundary") {
      const cm = ev.compact_metadata || {};
      compacted = { pre: Number(cm.pre_tokens) || 0, post: Number(cm.post_tokens) || 0 };
      patch((m) => {
        m.compact = compacted;
      });
      return;
    }
    // The CLI's own live estimate of the thinking block in flight. It is the
    // only per-block token number anybody actually publishes, so it beats the
    // apportioned guess — and it ticks *while* the model thinks, which is what
    // makes the counter move instead of jumping at the end.
    if (ev.type === "system" && ev.subtype === "thinking_tokens") {
      const i = [...openBlock.values()].find((n) => (stepAt(n) || {}).kind === "thinking");
      if (i === undefined) return;
      const tokens = Number(ev.estimated_tokens) || 0;
      patch(() => {
        const step = stepAt(i);
        if (step) {
          step.tokens = tokens;
          step.approx = true;
        }
      });
      push({ blockTokens: { i, tokens, approx: true } });
      return;
    }

    if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
      // Claude Code's API error, as a message of its own: the turn's result
      // says it, and the turn did nothing (a retry sends its prompt again).
      if (ev.is_api_error_message) return;
      // Where a later retry or fork can cut the session (--resume-session-at).
      if (ev.uuid) patch((m) => (m.uuid = ev.uuid));
      // A forked session exists once it has answered: later turns resume it.
      if (forking) {
        forking = false;
        commit((m, run) => delete run.resumeAt);
      }
      for (const block of ev.message.content) {
        if (block.type === "tool_use") {
          // Arguments arrive parsed here even when they streamed as fragments,
          // so this is where a tool call gets its one-line description — for a
          // block already opened by the partial stream, or as the whole step
          // when the partial stream never happened.
          const known = block.id ? toolStep.get(block.id) : undefined;
          const detail = describeTool(block);
          const raw = rawInput(block.name, block.input);
          // Cursor's questions and plan, from the whole input: they wait for
          // you once the turn has ended (`defer`), never live.
          const lifted = asks.LATER.has(block.name) ? asks.lift(block.name, block.input) : null;
          const later = lifted && { id: `${msgId}-${block.id || "call"}`, tool: block.name, ...lifted, state: "asked", askedAt: Math.floor(Date.now() / 1000) };
          if (known !== undefined) {
            let ask = null;
            patch(() => {
              const step = stepAt(known);
              if (step) {
                step.detail = detail;
                step.raw = raw;
                if (later && (!step.ask || step.ask.state === "asked")) ask = step.ask = later;
              }
            });
            push({ blockDetail: { i: known, detail, raw, ...(ask ? { ask } : {}) } });
          } else {
            const i = addStep({ kind: "tool", name: block.name, detail, id: block.id || "", raw, ...(later ? { ask: later } : {}) });
            if (i >= 0 && block.id) toolStep.set(block.id, i);
            const j = running.get(runId);
            if (j) j.openTool = block.name || "tool";
            if (j && j.calls && block.id) j.calls.add(block.id);
          }
          continue;
        }
        // Text and thinking already streamed in as deltas; replaying the
        // finished block here would print everything twice.
        if (sawPartial) continue;
        if (block.type === "text" && block.text) {
          patch((m) => {
            m.text = (m.text || "") + block.text;
          });
          addStep({ kind: "text", text: String(block.text).slice(0, CAP.text) });
        } else if (block.type === "thinking" && block.thinking) {
          addStep({ kind: "thinking", text: String(block.thinking).slice(0, CAP.thinking) });
        }
      }
      return;
    }

    // A user message echoed back: the opening prompt, a steer now read, or a
    // background task's notice read mid-turn.
    if (ev.type === "user" && ev.message && typeof ev.message.content === "string") {
      const notice = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>/.exec(ev.message.content);
      if (notice) unread.delete(notice[1]);
      onEcho(ev.message.content);
      return;
    }

    // What a tool actually returned. The call on its own tells you a run ran
    // `git push`; only the result tells you it was rejected.
    if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
      const j = running.get(runId);
      if (j) j.openTool = "";
      for (const block of ev.message.content) {
        if (block.type !== "tool_result") continue;
        if (j && j.calls) j.calls.delete(block.tool_use_id);
        const i = toolStep.get(block.tool_use_id);
        if (i === undefined) continue;
        const body = resultText(block.content);
        const result = body.trim().slice(0, CAP.toolResult);
        const ok = !block.is_error;
        if (ok && /^(CronCreate|CronDelete|ScheduleWakeup)$/.test((stepAt(i) || {}).name || "")) {
          let input = {};
          try {
            input = JSON.parse((stepAt(i) || {}).raw || "{}");
          } catch {}
          noteSchedule(stepAt(i).name, ev.tool_use_result || {}, input);
        }
        // A background command says where its output goes; its task can tail it
        // live. Only from Bash's own answer, and only Claude's `<id>.output` file.
        const bg = (stepAt(i) || {}).name === "Bash" && /^Command running in background with ID: ([A-Za-z0-9_-]+)\.\s[\s\S]*?written to: (\S+)/.exec(body.trim());
        if (bg && path.basename(bg[2].replace(/[.,]$/, "")) === `${bg[1]}.output`) taskPatch({ id: bg[1], toolUseId: block.tool_use_id }, (t) => {
          t.type = "bash";
          t.background = true;
          t.outputFile = t.outputFile || bg[2].replace(/[.,]$/, "");
        }, { create: true });
        patch(() => {
          const step = stepAt(i);
          if (step) {
            step.result = result;
            step.ok = ok;
            step.resultLines = body.trim() ? body.trim().split("\n").length : 0;
          }
        });
        push({ blockResult: { i, result, ok, resultLines: result ? body.trim().split("\n").length : 0 } });
      }
      return;
    }

    if (ev.type === "result") {
      resultAt = Date.now();
      inTurn = false;
      if (owner) owner.calls.clear();
      // Claude, resumed, settles what the last process left unfinished (a
      // stopped background task) in a result of its own before it reads this
      // turn's prompt: no turn ended, and ending stdin here would fail the
      // turn's prompts with "Stream closed".
      if (owner && !owner.agent && !begun && kind !== "compact" && Number(ev.num_turns) === 0 && !ev.is_error && (!ev.subtype || ev.subtype === "success")) return;
      // A steer the session hasn't read yet runs next, in this process: the
      // turn goes on. If it never comes back (a CLI that doesn't echo), the
      // turn ends as usual after a while.
      const jr0 = running.get(runId);
      if (jr0 && jr0 === owner && (owner.steers || []).some((x) => !x.read) && !(ev.subtype && ev.subtype !== "success")) {
        if (ev.result) carry.text = `${carry.text}${carry.text ? "\n\n" : ""}${String(ev.result)}`;
        carry.durationMs += Number(ev.duration_ms) || 0;
        carry.turns += Number(ev.num_turns) || 0;
        // Its turn is this reply's, not one Claude started by itself.
        owner.delivered = true;
        clearTimeout(owner.linger);
        owner.linger = setTimeout(() => {
          owner.live = false;
          endInput();
        }, 15000);
        owner.linger.unref();
        return;
      }
      // The turn is over, but the child is not: with a live stdin it waits for
      // another message forever. Closing stdin (not at spawn: it is how a
      // permission prompt is answered) lets it exit ~1s later, which fires
      // `close` and finish() below; kept open while its background work goes
      // on, and after an interrupt for the message that goes in next.
      const interrupted = !!(owner && owner.interrupting);
      if (owner) {
        owner.interrupting = false;
        clearTimeout(owner.interruptTimer);
        owner.live = false;
        clearTimeout(owner.linger);
      }
      if (interrupted && pendingCount(runId)) {
        keptOpen = true;
        owner.live = !!owner.steer;
      } else endInput();
      // Claude Code ends an API error (offline, signed out, refused) as a
      // "success" with `is_error`, its words in `result`.
      const failed = ((ev.subtype && ev.subtype !== "success") || ev.is_error === true) && !interrupted;
      const jr = running.get(runId);
      // `error`: why it failed, when `text` holds what the agent said before; `retryable`: the agent's own say.
      if (jr) jr.result = { failed: !!failed, text: String(ev.result || "").slice(-2000), error: String(ev.error || "").slice(0, 2000), subtype: ev.subtype || "", ...(typeof ev.retryable === "boolean" ? { retryable: ev.retryable } : {}) };
      // The result event's usage is the whole run's, counted by the CLI rather
      // than summed by us — so it wins over the running total wherever it
      // exists, and the running total covers the case where it doesn't.
      const u = ev.usage || {};
      const final = {
        input: Number(u.input_tokens) || usage.input,
        output: Number(u.output_tokens) || usage.output,
        cacheRead: Number(u.cache_read_input_tokens) || usage.cacheRead,
        cacheWrite: Number(u.cache_creation_input_tokens) || usage.cacheWrite,
        thinking: usage.thinking,
        // The last call's prompt, from the stream; an adapter without one per
        // call names it on the result (Codex's session log, a one-call Cursor turn).
        context: usage.context || Number(ev.context) || 0,
      };
      // Every model the run touched reports its own window; the largest is the
      // one worth measuring "how full is the context" against.
      const windows = Object.values(ev.modelUsage || {}).map((m) => Number(m.contextWindow) || 0);
      // A chat on Claude's standard window compacts before it: that's how far it can fill.
      const contextWindow = Math.min(windows.length ? Math.max(...windows) : 0, (jr && jr.compact) || Infinity) || (jr && jr.compact) || 0;

      commit((m, run) => {
        // `result` is the final text. Prefer it over the accumulated stream:
        // it is the model's actual answer, not every intermediate thought.
        if (ev.result && String(ev.result).trim()) m.text = carry.text ? `${carry.text}\n\n${ev.result}` : String(ev.result);
        // A compaction's footprint is what's left, not the summarising call.
        if (kind === "compact") {
          if (compacted) {
            // Codex and Devin don't say what's left, and a resumed session not what it held: the turn before does.
            const before = run.messages.filter((x) => x.role === "assistant" && x.id !== m.id && x.usage && x.usage.context).pop();
            if (!compacted.pre && before) compacted.pre = before.usage.context;
            m.compact = compacted;
            const k = (n) => `${Math.round(n / 1000)}k`;
            m.text = compacted.post ? `Compacted the conversation: ${k(compacted.pre)} → ${k(compacted.post)} tokens of context` : `Compacted the conversation${compacted.pre ? ` from ${k(compacted.pre)} tokens of context` : ""}`;
          } else if (!failed && !String(m.text || "").trim()) m.text = "Nothing to compact yet.";
        }
        m.state = interrupted ? "stopped" : failed ? "error" : "done";
        m.cost = Number(ev.total_cost_usd) || 0;
        if (ev.acu) m.acu = Number(ev.acu) || 0;
        m.durationMs = (Number(ev.duration_ms) || 0) + carry.durationMs;
        m.turns = (Number(ev.num_turns) || 0) + carry.turns;
        m.usage = kind === "compact" && compacted ? { input: compacted.post, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, context: compacted.post } : final;
        if (contextWindow) m.contextWindow = contextWindow;
        if (failed) m.error = ev.error ? clip(String(ev.error), 600) : failure(ev.subtype);
        // A session this turn opened that failed before a word came back holds
        // nothing (perhaps not even the prompt): the next turn opens a fresh
        // one, with the instructions only a new session gets.
        if (failed && jr && jr.fresh && jr.agent && !(m.steps || []).length) run.agentSessions = { ...(run.agentSessions || {}), [jr.agent]: "" };
        // A session its agent no longer has: the next turn opens a new one from a briefing.
        if (failed && ev.lost && jr && jr.agent) lostSession(run, jr.agent);
        if (kind === "task") run.action = failed ? "error" : "acted";
      });
      push({
        done: true,
        state: interrupted ? "stopped" : failed ? "error" : "done",
        cost: Number(ev.total_cost_usd) || 0,
        // The final answer replaces the streamed text, so hand it over rather
        // than leaving the app showing the last thing that happened to
        // stream past before the model summed up.
        text: live ? live.text || "" : "",
        usage: final,
        contextWindow,
        durationMs: (Number(ev.duration_ms) || 0) + carry.durationMs,
        turns: (Number(ev.num_turns) || 0) + carry.turns,
      });
      bus.broadcast("run-updated", { runId });
      // A queued message goes into this process now, not after its background work.
      if (keptOpen && pendingCount(runId)) setImmediate(() => drain(runId));
      // Kept open with nothing queued, its turns are over: what relay held for an orchestrator can't wait for the process to exit.
      else if (keptOpen && owner && owner.role === "orchestrator") {
        const was = owner;
        const turn = owner.msgId;
        // Still this process and this reply, nothing queued: a turn that started meanwhile (rebind) keeps what relay holds for it.
        setImmediate(() => running.get(runId) === was && was.msgId === turn && !pendingCount(runId) && events.emit("idle", { runId, role: was.role }));
      }
    }
  }

  const finish = (why) => {
    const job = running.get(runId);
    if (!job || job !== owner) return;
    running.delete(runId);
    clearTimeout(job.linger);
    // Steers gathered for this turn and not yet sent: first in its queue, for the next.
    flushSteers(runId, { queue: true, drainAfter: false });
    // A steer the session never got to: say so rather than leave it "sent";
    // queued records it carried go back to the queue for the next turn.
    for (const s of job.steers || []) {
      if (s.read) continue;
      if (s.i >= 0) steerAt(s, "unread");
      if (s.items) giveBack(s);
    }
    if ([...(job.asks || new Map()).values()].some((e) => !NOT_PERMISSION.has(e.tool))) inboxChanged();
    // Told after the run file is settled (below), via setImmediate, so the
    // watcher reads the final state.
    setImmediate(() =>
      events.emit("end", {
        runId,
        msgId: job.msgId,
        kind,
        role: job.role,
        why,
        result: job.result || null,
        stderr: stderr.slice(-2000),
        startedAt: job.startedAt,
        restarting: !!job.restarting,
        reportHashBefore: job.reportHashBefore,
        // The mode the turn ended in: plan, unless its plan was approved mid-turn.
        mode: job.permissionMode || "",
      })
    );
    // Another agent's finished turn, on screen: the small model's suggestion.
    setImmediate(() => suggest.ask(runId));

    // Any question still on screen is now being asked by nobody. Mark it so
    // rather than leaving buttons that post into a dead process — and say why
    // in the transcript, because an unanswered ask is usually the reason the
    // run ended where it did.
    for (const [, entry] of job.asks || []) {
      patch(() => {
        const step = stepAt(entry.stepIndex);
        if (step && step.ask && step.ask.state === "pending") {
          step.ask.state = "cancelled";
          step.ask.answer = why === "stopped" ? "the run was stopped" : "the session ended";
        }
      });
      push({ blockAskState: { i: entry.stepIndex, state: "cancelled", answer: "" } });
    }
    // A clean exit already wrote the terminal state from the `result` event;
    // this only catches the ways a session can die without one — killed,
    // crashed, `claude` not on PATH.
    commit((m, run) => {
      delete run.pendingAsk;
      if (briefingImport.delete(runId) && run.imported && (m.state === "done" || (m.state === "running" && why === "closed"))) run.imported = { ...run.imported, briefed: true };
      // Background work dies with the session process, whichever of its replies started it.
      for (const x of run.messages)
        if (x === m || earlier.has(x.id))
          for (const t of x.tasks || []) {
            if (t.status !== "running") continue;
            t.status = "stopped";
            t.endedAt = Date.now();
          }
      if (m.state === "running") {
        m.state = why === "stopped" ? "stopped" : "error";
        m.usage = { ...usage };
        if (why !== "stopped") {
          m.error = stderr.trim().split("\n").slice(-3).join(" ") || why;
          if (!m.text) m.text = `The session ended without returning a result (${why}).`;
        }
        if (kind === "task" && run.action === "running") run.action = why === "stopped" ? "pending" : "error";
        push({ done: true, state: m.state, cost: m.cost || 0, text: m.text || "", usage: { ...usage } });
      }
    });
    if (liveFlush.get(runId) === flushPending) liveFlush.delete(runId);
    if (liveSteps.get(runId) === addStep) liveSteps.delete(runId);
    bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
    bus.broadcast("run-updated", { runId });
    bus.broadcast("runs", { runs: store.listRunSummaries() });
  };

  // A stop you asked for is "stopped", not a crash with SIGTERM's exit code.
  const end = (code) => finish(owner && owner.stopped ? "stopped" : code === 0 ? "closed" : `exit ${code}`);
  child.on("close", end);
  // A tool's subprocess that inherited the session's stdout keeps the pipe,
  // and so `close`, open after the session itself has exited.
  child.on("exit", (code) => setTimeout(() => running.get(runId) === owner && end(code), 5000).unref());
  child.on("error", (err) => {
    stderr += String(err.message || err);
    finish("spawn failed");
  });
}

/* --------------------------------------------------------------- answering */

/**
 * One line naming what the session wants, for the notification and the sidebar.
 *
 * The tool name alone ("Bash") is useless at a glance; the tool name and its
 * first argument ("Bash: git push --force") is the whole decision. Paths are
 * cut to the last two segments because the interesting part of
 * `/Users/you/Development/repo/src/api/export.js` is `api/export.js`, and the
 * rest is the same for everything the run touches.
 */
function askSummary(ask) {
  if (ask.tool === "AskUserQuestion") {
    const q = (ask.questions || [])[0];
    return q ? asks.oneLine(q.question, 120) : "a question for you";
  }
  if (ask.tool === "ExitPlanMode") return "approve the plan?";
  let detail = String(ask.detail || ask.description || "");
  if (detail.startsWith("/")) detail = `…/${detail.split("/").slice(-2).join("/")}`;
  if (detail.length > 70) detail = `${detail.slice(0, 69)}…`;
  return detail ? `${ask.display}: ${detail}` : `run ${ask.display}?`;
}

/**
 * Answer a pending prompt.
 *
 * `decision` is `{behavior: "allow"|"deny", message?, answers?}` — `answers`
 * being the AskUserQuestion map of question text to the option you picked,
 * which is folded into the tool's input rather than sent alongside it (that is
 * how the CLI expects the answer: as an amended call, not as a reply).
 *
 * Deliberately keyed by askId as well as runId. The app can be a few
 * hundred ms behind — a stale window clicking Allow on the question *before* the
 * one now on screen would otherwise approve something you never looked at.
 */
function answerAsk(runId, askId, decision) {
  const job = running.get(runId);
  const entry = job && job.asks.get(askId);
  if (!entry) return answerLater(runId, askId, decision || {});
  const behavior = decision && decision.behavior === "allow" ? "allow" : "deny";
  const answers =
    behavior === "allow" && decision.answers && typeof decision.answers === "object"
      ? Object.fromEntries(
          Object.entries(decision.answers)
            .slice(0, 8)
            .map(([k, v]) => [String(k).slice(0, 500), String(v).slice(0, 500)])
        )
      : null;

  job.asks.delete(askId);
  job.settle(askId, entry, {
    behavior,
    answers,
    always: behavior === "allow" && decision.always === true,
    message: String((decision && decision.message) || "").slice(0, 2000),
  });
  return { ok: true, behavior };
}

/**
 * Cursor's questions and plan from a finished turn, waiting on you
 * (asks.defer): the harness calls it once the turn has ended and nothing
 * else went on in the chat (no queued message, no relay to decide). The
 * chat reads as needing you until an answer or a later turn settles it.
 * Returns the run's `pendingAsk`, or null when nothing waits.
 */
function defer(runId, msgId, { planning = false } = {}) {
  if (running.has(runId)) return null;
  const run = store.loadRun(runId);
  const m = run && (run.messages || []).find((x) => x.id === msgId);
  if (!m || m.role !== "assistant" || m.state !== "done") return null;
  const p = asks.defer(m, { planning });
  if (!p) return null;
  run.pendingAsk = p;
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  bus.broadcast("runs", { runs: store.listRunSummaries() });
  // The app's notification and the browser Inbox: as a live ask's, marked `later`.
  bus.broadcast("ask", { runId, msgId, ask: { id: p.id, tool: p.tool, later: true }, who: run.who || "", channel: run.channel || "", summary: p.summary, later: true });
  return p;
}

/**
 * Answer what a Cursor turn left waiting (`defer`): your answers, an approved
 * plan or one sent back go to its session as your next message (asks.reply
 * says it), once: the group is settled before the turn starts, so a second
 * click finds nothing. `dismiss` settles it with nothing sent. An approved
 * plan builds in the chat's working mode, as a live approval does. A turn
 * that couldn't start puts it all back as it was.
 */
function answerLater(runId, askId, decision, config = store.readConfig()) {
  const run = store.loadRun(runId);
  const g = asks.group(run);
  if (!g || g.p.id !== askId) throw new Error("that question has already been answered, or the chat moved on");
  if (running.has(runId)) throw new Error("a turn is running in this chat: answer once it ends");
  const behavior = ["allow", "deny", "dismiss"].includes(decision.behavior) ? decision.behavior : "allow";
  const settled = () => {
    bus.broadcast("run-updated", { runId });
    bus.broadcast("runs", { runs: store.listRunSummaries() });
  };
  if (behavior === "dismiss") {
    asks.close(g, "cancelled", "Dismissed");
    delete run.pendingAsk;
    store.saveRun(run);
    settled();
    return { ok: true, behavior };
  }
  const opts = store.jobOpts(config, run);
  const r = asks.reply(g, decision, { planning: opts.permissionMode === "plan" });
  const before = { mode: run.opts && run.opts.permissionMode, asks: g.steps.map(({ step }) => ({ ...step.ask })) };
  const at = Math.floor(Date.now() / 1000);
  for (const [step, state, answer] of r.steps) Object.assign(step.ask, { state, answer, decidedAt: at });
  delete run.pendingAsk;
  const mode = r.approve && opts.permissionMode === "plan" ? workingMode(runId, projectOf(run), opts.agent || "claude", config) : "";
  if (mode) run.opts = { ...run.opts, permissionMode: mode };
  store.saveRun(run);
  try {
    startFollowup(runId, r.text, { config, label: r.label, role: "user" });
  } catch (e) {
    const back = store.loadRun(runId);
    const m = back && back.messages.find((x) => x.id === g.p.msgId);
    if (m) {
      g.steps.forEach(({ i }, k) => m.steps[i] && (m.steps[i].ask = before.asks[k]));
      back.pendingAsk = g.p;
      if (mode) back.opts = { ...back.opts, permissionMode: before.mode };
      store.saveRun(back);
    }
    settled();
    throw e;
  }
  settled();
  return { ok: true, behavior, ...(mode ? { mode } : {}) };
}

/** Imported chats whose current turn carries Bridge's instructions inline. */
const briefingImport = new Set();

/** To-do tools whose whole input the app needs (the task list); every other call keeps 4000 chars. */
const TODO_TOOLS = new Set(["TodoWrite", "todo_write", "update_plan"]);
const rawInput = (name, input) => JSON.stringify(input || {}).slice(0, TODO_TOOLS.has(name) ? 40000 : 4000);

/** A one-line, human-readable version of a tool call for the timeline. */
function describeTool(block) {
  const i = block.input || {};
  switch (block.name) {
    case "Bash":
      return String(i.command || "").slice(0, 200);
    case "Read":
    case "Write":
    case "Edit":
      return String(i.file_path || "");
    case "Grep":
      return `${i.pattern || ""}${i.path ? ` in ${i.path}` : ""}`;
    case "Glob":
      return String(i.pattern || "");
    case "Task":
    case "Agent":
      return String(i.description || i.prompt || "").slice(0, 160);
    case "Skill":
      return String(i.skill || "");
    case "ExitPlanMode":
    case "createPlan":
      return asks.planTitle(i);
    default: {
      const first = Object.values(i)[0];
      return typeof first === "string" ? first.slice(0, 160) : "";
    }
  }
}

/** Stop one subagent or background command, leaving the session running. */
function stopTask(runId, taskId) {
  const job = running.get(runId);
  if (!job || !job.child) return false;
  return writeLine(job.child, { type: "control_request", request_id: `stop-${taskId}-${Date.now().toString(36)}`, request: { subtype: "stop_task", task_id: taskId } });
}

function stop(runId, { keepQueue = false, restart = false } = {}) {
  // Messages queued behind this turn would start the next one the moment it
  // ends; an interrupt keeps them, its own message first.
  if (!keepQueue) {
    const g = gathering.get(runId);
    if (g) clearTimeout(g.timer);
    gathering.delete(runId);
    if (pending.delete(runId)) queueChanged(runId);
  }
  if (heldStarts.delete(runId)) saveHeld();
  const job = running.get(runId);
  if (!job) return settleStopped(runId);
  job.stopped = true;
  // Stopped to restart its agent (server/upgrades.js), which resumes it: no "stopped" outcome.
  job.restarting = restart;
  job.child.kill("SIGTERM");
  // SIGTERM is usually enough; a wedged session gets 3s then the hammer.
  setTimeout(() => {
    try {
      job.child.kill("SIGKILL");
    } catch {}
  }, 3000).unref();
  return true;
}

/** A restart's exit (server/restart.js): every session goes down with this
 *  process, as launchd would take them, its run file still saying `running`
 *  for the next server to settle (store.settleInterrupted). */
function killAll() {
  for (const j of running.values()) {
    try {
      j.child.kill("SIGTERM");
    } catch {}
  }
}

/** Stop with no process behind it: a chat whose file still says "running"
 *  after its process died. Settle it so Stop always ends it. */
function settleStopped(runId) {
  const run = store.loadRun(runId);
  if (!run) return false;
  let changed = false;
  if (run.action === "running") {
    run.action = "pending";
    changed = true;
  }
  for (const m of run.messages || []) {
    if (m.role === "assistant" && m.state === "running") {
      m.state = "stopped";
      changed = true;
    }
  }
  if (!changed) return false;
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  bus.broadcast("runs", { runs: store.listRunSummaries() });
  return true;
}

/* ---------------------------------------------------------------- terminal */

/** POSIX single-quoting, so a path with a space (or worse) in it survives the
 *  trip through `cd`. */
function shellQuote(s) {
  const str = String(s);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(str) ? str : `'${str.replace(/'/g, `'\\''`)}'`;
}

/**
 * Where this chat's session actually lives on disk.
 *
 * Claude Code files a session under the directory it was started in, so
 * `--resume` only finds it again from that same cwd. The chat's *current*
 * repo pick is the wrong answer whenever you changed it after the first job
 * ran — what matters is where the session was minted. Every job stamps its
 * workdir onto the message it wrote, so take the first one and fall back to
 * the current pick for a chat that has never run anything.
 */
function sessionWorkdir(run) {
  const first = (run.messages || []).find((m) => m.role === "assistant" && m.workdir);
  if (first && fs.existsSync(first.workdir)) return first.workdir;
  return resolveWorkdir(run);
}

/**
 * The command that reopens this chat where it left off — as a string you can
 * paste, which is also what gets handed to the terminal.
 *
 * Deliberately *not* `--dangerously-skip-permissions`, even though that is how
 * the chat's own jobs run: in a terminal you are sitting there to answer the
 * prompts, and silently inheriting the skip flag would make a button labelled
 * "open in terminal" more dangerous than it reads. Model, effort, fast mode,
 * context window and the role's MCP servers do carry over — those are what
 * the chat is, rather than what it is allowed to do. The other agents resume
 * their own session as it is.
 */
function terminalCommand(run, config) {
  const opts = store.jobOpts(config, run);
  const agent = opts.agent || "claude";
  if (agent !== "claude") {
    const workdir = resolveWorkdir(run);
    const id = (run.agentSessions || {})[agent] || "";
    const argv = { codex: ["codex", ...(id ? ["resume", id] : [])], cursor: ["cursor-agent", ...(id ? ["--resume", id] : [])], devin: ["devin", "-c"] }[agent];
    return { workdir, resumed: !!id || agent === "devin", command: `cd ${shellQuote(workdir)} && ${argv.map(shellQuote).join(" ")}` };
  }
  const tuned = claudeTune(opts);
  const argv = ["claude", "--model", tuned.model, "--settings", sessionSettings(roleOf(run), config, projectOf(run), { fast: tuned.fast, compact: tuned.compact })];
  if (tuned.effort) argv.push("--effort", tuned.effort);
  // No session yet means no job has ever run here — open a fresh one in the
  // right repo rather than failing on a `--resume` of nothing. A retry or
  // fork whose cut copy hasn't run yet has none either.
  const sid = run.resumeAt ? "" : run.sessionId;
  if (sid) argv.push("--resume", sid);

  const workdir = sessionWorkdir(run);
  // What the guard tells this task's own report from the rest of the data folder by.
  const vars = `BRIDGE_TASK_ID=${shellQuote(run.runId)} BRIDGE_DATA_DIR=${shellQuote(env.dataDir)}`;
  return {
    workdir,
    resumed: !!sid,
    command: `cd ${shellQuote(workdir)} && ${vars} ${argv.map(shellQuote).join(" ")}`,
  };
}

/**
 * The command that resumes this session in a shell: the app's Terminal tab
 * runs it in an embedded terminal. `path` is the PATH
 * jobs get (the app is started by launchd too, so it has the same bare one),
 * and `running` says a headless job holds the session right now; resuming it
 * twice corrupts it, so the tab waits for that job to stop.
 */
function terminalInfo(runId, { config }) {
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  return {
    ...terminalCommand(run, config),
    running: running.has(runId),
    path: env.childPath(),
  };
}

module.exports = {
  sessionPids,
  flushLive,
  addLiveStep,
  stopTask,
  clear,
  compact,
  events,
  activity,
  turns,
  startTask,
  drain,
  startMode,
  workingMode,
  agentMode,
  pendingCount,
  pauseSuggestions,
  scheduleBusy,
  hold,
  held,
  pause,
  liveAgents,
  live,
  killAll,
  heldCount,
  resumeHeld,
  queueOf,
  editQueued,
  steerItem,
  steer,
  interrupt,
  systemPrompt,
  fill,
  get USER() { return env.slackUserName; },
  BRIDGE,
  sessionSettings,
  mcpWaitMs,
  startFollowup,
  ride,
  answerAsk,
  defer,
  stop,
  isRunning,
  reserve,
  awaitAgent,
  runningIds,
  activeTurns,
  awaitingIds,
  waitingIds,
  pendingPermissions,
  liveAsks,
  resolveWorkdir,
  terminalInfo,
};
