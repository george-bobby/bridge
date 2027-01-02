/**
 * What a session starts with, whichever agent runs it: its permission mode
 * as command line and as the line its turn carries, the appended system
 * prompt (worker contract or orchestrator, with its roster), its MCP servers
 * and inline settings, its environment, and the command that reopens it in a
 * terminal. Read by server/jobs.js at launch and server/stream.js mid-turn.
 */

const { execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const projects = require("./projects");
const accounts = require("./accounts");
const agents = require("./agents");
const env = require("./env");
const store = require("./store");
const tasks = require("./tasks");
const memory = require("./memory");
const roster = require("./roster");
const commonRules = require("./rules");
const relay = require("./relay");
const modes = require("./modes");
const { isRunning } = require("./live");

const ROOT = path.join(__dirname, "..");
const BRIDGE = path.join(ROOT, "bin", "bridge");
const WORKTREES = projects.WORKTREES;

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
 * accept-edits, the others' full access), else your default for that agent
 * (when that is plan, its reads rung, or its edits one where that can't edit:
 * Cursor's and Devin's Ask).
 */
function workingMode(runId, projectId, agent = "claude", config = store.readConfig()) {
  if (covered(runId, projectId)) return relay.working(agent);
  const mode = store.defaultMode(config, agent);
  if (mode !== "plan") return mode;
  const reads = modes.native(agent, "reads");
  return reads === "ask" ? modes.native(agent, "edits") : reads;
}

/**
 * A new worker's mode from its options: the one they ask for, unless that is
 * only your default (or none: the app's New task page sends only one you picked, or Plan), which relay
 * replaces with its agent's working mode. Plan is always kept: relay approves
 * the plan.
 */
function startMode(run, config) {
  const agent = store.jobOpts(config, run).agent || "claude";
  const asked = (run.opts || {}).permissionMode;
  const own = asked && modes.native(agent, asked);
  if (own === "plan" || (own && own !== store.defaultMode(config, agent))) return own;
  return covered(run.runId, projectOf(run)) ? relay.working(agent) : own;
}

/**
 * The mode a chat named its own takes on `to` when it moves off `from`: the
 * same rung (server/modes.js), or a relay worker's working mode when it was on
 * the old one's; null when nothing changes.
 */
function agentMode(run, from, to) {
  const asked = (run.opts || {}).permissionMode;
  const was = asked && modes.native(from, asked);
  if (!was) return null;
  const next = was === relay.working(from) && covered(run.runId, projectOf(run)) ? relay.working(to) : modes.native(to, was);
  return next && next !== asked ? next : null;
}

/** An agent event line's words for the mode agentMode moved it to, read before it's applied: "; mode Run Everything → Bypass permissions". */
const modeMove = (run, from, to, next) => (next ? `; mode ${modes.nameOf(from, modes.native(from, (run.opts || {}).permissionMode))} → ${modes.nameOf(to, next)}` : "");

/** A git command's trimmed output in a folder, or "". */
function gitOut(dir, args) {
  if (!dir) return "";
  try {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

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
 *   dontAsk     only pre-approved tools run; anything that would ask is
 *               denied, so nothing reaches you
 *   acceptEdits edits files freely; Bash still asks
 *   auto        Claude Code's auto mode: its classifier runs routine calls
 *               unasked and denies risky ones back to the model; what it
 *               still asks comes here like any other prompt
 *   bypass...   full access, the default: the guard holds no write back, only
 *               its rails and Bridge's own API and data folder still refuse
 *
 * Every prompt the narrower modes raise reaches you through
 * --permission-prompt-tool (see launch() in server/jobs.js).
 */
function permissionArgs(mode, after = "") {
  if (mode === "plan" && after === "bypassPermissions") return ["--permission-mode", mode, "--allow-dangerously-skip-permissions"];
  if (["plan", "manual", "dontAsk", "acceptEdits", "auto"].includes(mode)) return ["--permission-mode", mode];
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
  const rung = modes.rungOf(mode);
  if (rung === "full") return `You are on BYPASS PERMISSIONS: nothing waits for ${env.slackUserName}'s OK, outward writes included; your own judgment decides.`;
  if (rung === "plan") {
    return `You are in PLAN MODE: read and investigate, but change nothing (no edits, nothing with effects) until a plan is approved. Present a concrete plan (ExitPlanMode where you have it, else your final message). ${on ? "Relay is on, so Bridge approves it" : `${env.slackUserName} approves or rejects it at the dashboard`}: once approved you build it straight away, so write the plan as something you are about to do.`;
  }
  if (on || agent === "cursor") return "";
  if (mode === "dontAsk") return "You are in DON'T ASK MODE: only what your mode pre-approves runs; anything else is refused, not asked about.";
  if (mode === "ask") return "You are in a READ-ONLY MODE: what your mode doesn't already allow is refused, not asked about; answer and investigate without changing anything.";
  if (rung === "reads") return `You are in MANUAL MODE: whatever your mode doesn't already allow is put to ${env.slackUserName} at the dashboard before it runs. Expect to wait between steps; a denial's message usually says what to do instead.`;
  if (rung === "edits") return `You are in EDIT MODE: file edits are pre-approved; whatever else your mode doesn't already allow is put to ${env.slackUserName} at the dashboard before it runs.`;
  if (rung === "auto") return `You are in AUTO MODE: your agent's safety check runs routine calls unasked; what it holds is refused (its reason says what to do instead) or put to ${env.slackUserName} at the dashboard.`;
  return "";
}

/** Cursor's askQuestion returns "skipped" at once headless; read as you
 *  skipping it, the session decides the question itself in the same turn.
 *  Where its questions wait for you (asks.defer: not under relay), it's told. */
const cursorAsks = () => `askQuestion returns "skipped" at once here, but ${env.slackUserName} answers it after your turn ends, as your next message: don't decide or act on what you asked; do only what doesn't depend on it, then end the turn.`;

/**
 * The mode line a turn carries: the narrower modes' rules every turn (a
 * resumed session keeps the last turn's), Bypass's and Cursor's askQuestion
 * line when the session hasn't heard them: a new session (first turn,
 * cleared, rewound, compacted), a change of mode, agent or relay cover for
 * Cursor (`run.modeSaid`, which compact() also drops).
 */
function modeLine(run, opts) {
  const agent = opts.agent || "claude";
  const on = covered(run.runId, projectOf(run));
  const asks = agent === "cursor" && (roleOf(run) === "orchestrator" || !on);
  const now = `${agent} ${opts.permissionMode}${asks ? " asks" : ""}`;
  const said = run.modeSaid;
  run.modeSaid = now;
  const session = agent === "claude" ? run.sessionId : (run.agentSessions || {})[agent];
  const heard = said === now && !!session;
  const rule = modes.full(opts.permissionMode) && heard ? "" : permissionRule(opts.permissionMode, on, agent);
  return [rule, asks && !heard ? cursorAsks() : ""].filter(Boolean).join(" ");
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
/** A role's MCP servers: its project's own pick (Overview › Projects), else Settings › Servers'. */
function mcpPolicy(role, config, project = "") {
  const key = role === "orchestrator" ? "orchestrator" : "worker";
  const own = ((project && projects.get(project)) || {}).mcp || {};
  return own[key] || (harnessOf(config).mcp || {})[key] || "all";
}

/** The Codex servers a policy turns off for a session in `dir`: none for "all"; a
 *  name `-c` can't say as one key (a dot, a quote) stays on (agents.command). */
function codexMcpOff(policy, dir) {
  if (policy === "all" || (!Array.isArray(policy) && policy !== "none")) return [];
  const keep = new Set(policy === "none" ? [] : policy);
  return require("./mcp").codexNames(dir).filter((n) => !keep.has(n) && /^[A-Za-z0-9_-]+$/.test(n));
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
 * a chat on its standard window compacts (`compact`, agents.tune), fast mode,
 * the guard hook and, for a `workdir` in the worktrees folder, the instruction
 * files of the checkout holding it (projects.js). Loaded per session so it never touches
 * ~/.claude/settings.json, and so a session the harness didn't start is never
 * affected by it. See server/policy.js for what the guard decides.
 */
/** The guard hook's command line: Claude's bare, another agent's naming it (hooks/guard.js). */
const guardCommand = (agent = "") => [process.execPath, path.join(ROOT, "hooks", "guard.js"), ...(agent ? [agent] : [])].map(shellQuote).join(" ");

function sessionSettings(role, config, project = "", { fast = false, compact = 0, workdir = "" } = {}) {
  const cmd = guardCommand();
  const holder = path.dirname(WORKTREES);
  const nested = !!workdir && path.resolve(workdir).startsWith(WORKTREES + path.sep);
  const excludes = nested ? { claudeMdExcludes: ["AGENTS.md", "CLAUDE.md"].map((f) => path.join(holder, f)) } : {};
  // Fast mode: headless Claude turns it on only when the settings passed in ask for it.
  return JSON.stringify({ ...mcpSettings(mcpPolicy(role, config, project)), ...(compact ? { autoCompactWindow: compact } : {}), ...(fast ? { fastMode: true } : {}), ...excludes, hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 10 }] }] } });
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
  const relay = !!project && project.relay === true;
  const lines = [
    a.review && "- Review: after opening the PR, run the repo's review flow (the `/review` skill where installed, else a careful self-review of the diff), fix what it finds and push.",
    a.resolve && "- Resolve: work every review thread on your PR: fix the real ones, reply briefly to all (like the `/resolve` skill).",
    a.merge && !relay && "- Merge: when CI on the PR's latest head is green and it is mergeable, merge it yourself with `gh pr merge <n>` and a method the repo allows. Never `--admin`, never with a red or pending check.",
    a.decide && "- Small decisions: take your recommended option and list it under Open questions instead of asking; still ask for anything costly to reverse.",
    !a.rebase && "- Rebase: optional in this project; rebase onto `origin/main` only to resolve conflicts.",
    (a.review || a.resolve || a.merge) && "- Waiting: never sleep or poll for CI or a review. After pushing, update your report and end the turn: Bridge starts your next one when the PR's checks finish (a draft's only if they fail) or a review lands.",
    relay && "- Relay: your report goes to the orchestrator, which merges your PR once CI is green: never merge it or tell {{USER}} to. What's left of its follow-through (CI to watch or re-run, a rebase, the merge) goes under Notes, never For you.",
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

/** How this orchestrator delegates when its project's worker role is adaptive. */
function adaptiveLine(project) {
  const pick = project && project.agents && project.agents.worker;
  if (!pick || !pick.mode) return "";
  const scope = pick.mode === "adaptive-model" ? `${agents.AGENTS[pick.agent].label}'s model and effort` : "the agent, model and effort";
  return `This project's workers are adaptive: omit agent/model/effort flags to let Bridge pick ${scope} from the brief and plan usage. Override with \`--agent\`, \`--agent-model\` and \`--effort\` only when the task needs it; \`bridge usage\` shows the limits.`;
}

/** The appended system prompt for a session: worker contract or orchestrator. */
function systemPrompt(run, config) {
  const USER = env.slackUserName;
  const role = roleOf(run);
  const read = (f) => fs.readFileSync(path.join(ROOT, "prompts", f), "utf8");
  const house = commonRules.inHome() ? "" : fill(commonRules.block(), { USER, BRIDGE, WORKTREES });
  if (role === "orchestrator") {
    const project = run.project && projects.get(run.project);
    const base = fill(read("orchestrator.md"), {
      USER,
      BRIDGE,
      DATA: env.dataDir,
      REPO: project ? project.path : resolveWorkdir(),
      ADAPTIVE: adaptiveLine(project),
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
    ...(project && project.heavy && project.heavy.length ? [`- Heavy commands (${project.heavy.map((c) => `\`${c}\``).join(", ")}) run only in the Mac's lane: \`${BRIDGE} lane -- <command>\` waits for a free slot, then runs it.`] : []),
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


// Compaction can drop the opening instructions. Remind the orchestrator on
// user turns only, including those delivered to an already open process.
const routingLine = (role, sender) =>
  role === "orchestrator" && sender === "user"
    ? `(Bridge: Handle quick questions and decisions here. Code edits, tests, long jobs: ${BRIDGE} spawn, never subagents. Use followup for existing owners.)`
    : "";

// A long message (dictated, it's often several asks in one): each goes on the chat's task list (server/plan.js).
const ASKS_LINE = "(Bridge: list each separate ask in this message as a task-list item first.)";
// The orchestrator's message says whose it is, alone as among others (jobs.js `together`): unmarked, the agent takes it for yours.
const FROM_ORCHESTRATOR = "[from the orchestrator]\n";
const fromOrchestrator = (text, by) => (by && !String(text).startsWith(FROM_ORCHESTRATOR) ? FROM_ORCHESTRATOR + text : text);
// Queued messages sent together (jobs.js `together`) are judged each on its own, without their `[from …]` lines; the orchestrator's among them aren't yours.
const asksLine = (sender, text) => {
  const s = String(text || "");
  if (sender !== "user" || /^\/[\w:.-]+/.test(s)) return "";
  const long = (part) => part.length > 280 || part.split("\n").filter((l) => l.trim()).length >= 3;
  const parts = s.split("\n\n---\n\n").filter((part) => !part.startsWith(FROM_ORCHESTRATOR));
  return parts.some((part) => long(part.replace(/^\[from [^\]\n]+\]\n/, ""))) ? ASKS_LINE : "";
};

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

const MISE_FILES = ["mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml", "mise/config.toml", ".mise/config.toml", ".config/mise.toml", ".config/mise/config.toml", ".tool-versions"];
// Only the repo's own pins: a global one would replace nvm's node in a repo
// whose mise config never named node.
const MISE_NO_FILE = path.join(os.devNull, "mise.toml");

/** The folders of the node, pnpm and yarn a mise config pins for `dir`, or []
 *  where no mise config sits between it and your home. Ahead of PATH, they beat
 *  nvm's node, whose corepack shims fetch a pnpm of their own (a shell that
 *  never runs mise's activate hook, like Claude Code's, keeps nvm's). */
function misePaths(dir) {
  const home = os.homedir();
  for (let d = path.resolve(dir); d !== home && d !== path.dirname(d); d = path.dirname(d)) {
    if (!MISE_FILES.some((f) => fs.existsSync(path.join(d, f)))) continue;
    try {
      const out = execFileSync("mise", ["bin-paths", "node", "pnpm", "yarn"], { cwd: dir, env: env.childEnv({ MISE_GLOBAL_CONFIG_FILE: MISE_NO_FILE, MISE_SYSTEM_CONFIG_FILE: MISE_NO_FILE }), encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      return out.split("\n").filter((p) => path.isAbsolute(p));
    } catch {
      return [];
    }
  }
  return [];
}

/** The environment every session runs in, whichever agent it is. */
function sessionEnv(run, role, workdir = resolveWorkdir(run)) {
  const project = projects.get(projectOf(run));
  // `claude` and uvx (which some MCP servers are spawned through) live outside
  // launchd's default PATH: see EXTRA_PATH in .env.
  return env.childEnv({
    PATH: [...misePaths(workdir), env.childPath()].join(":"),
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
 * their own session as it is. Every one runs as its project's GitHub account,
 * as its jobs do.
 */
function terminalCommand(run, config) {
  const opts = store.jobOpts(config, run);
  const agent = opts.agent || "claude";
  const project = projects.get(projectOf(run));
  const as = accounts.shellEnv(project && project.github, shellQuote);
  if (agent !== "claude") {
    const workdir = resolveWorkdir(run);
    const id = (run.agentSessions || {})[agent] || "";
    const argv = { codex: ["codex", ...(id ? ["resume", id] : [])], cursor: ["cursor-agent", ...(id ? ["--resume", id] : [])], devin: ["devin", "-c"] }[agent];
    return { workdir, resumed: !!id || agent === "devin", command: `cd ${shellQuote(workdir)} && ${as ? `${as} ` : ""}${argv.map(shellQuote).join(" ")}` };
  }
  const tuned = claudeTune(opts);
  const workdir = sessionWorkdir(run);
  const argv = ["claude", "--model", tuned.model, "--settings", sessionSettings(roleOf(run), config, projectOf(run), { fast: tuned.fast, compact: tuned.compact, workdir })];
  if (tuned.effort) argv.push("--effort", tuned.effort);
  // No session yet means no job has ever run here — open a fresh one in the
  // right repo rather than failing on a `--resume` of nothing. A retry or
  // fork whose cut copy hasn't run yet has none either.
  const sid = run.resumeAt ? "" : run.sessionId;
  if (sid) argv.push("--resume", sid);

  // What the guard tells this task's own report from the rest of the data folder by.
  const vars = `BRIDGE_TASK_ID=${shellQuote(run.runId)} BRIDGE_DATA_DIR=${shellQuote(env.dataDir)}${as ? ` ${as}` : ""}`;
  return {
    workdir,
    resumed: !!sid,
    command: `cd ${shellQuote(workdir)} && ${vars} ${argv.map(shellQuote).join(" ")}`,
  };
}

module.exports = {
  ROOT,
  BRIDGE,
  WORKTREES,
  policyVerdict,
  permissionRule,
  covered,
  workingMode,
  startMode,
  agentMode,
  modeMove,
  resolveWorkdir,
  permissionArgs,
  tuneOf,
  modeLine,
  roleOf,
  mcpPolicy,
  guardCommand,
  codexMcpOff,
  sessionSettings,
  fill,
  projectOf,
  systemPrompt,
  relayLine,
  relayOf,
  orchestratorRoster,
  rosterRows,
  lead,
  MCP_OFF,
  mcpLabel,
  routingLine,
  asksLine,
  FROM_ORCHESTRATOR,
  fromOrchestrator,
  mcpWaitMs,
  sessionEnv,
  terminalCommand,
};
