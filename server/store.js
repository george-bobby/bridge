/**
 * Persistence for the dashboard.
 *
 *   config.json     the harness settings and the job defaults (Settings writes it)
 *   runs/<id>.json  the chat record — one file per chat: a task you spawned, a
 *                   Slack thread you handed the bridge, an orchestrator. It
 *                   holds the whole conversation: what was asked, every turn
 *                   and follow-up, and what came back.
 *
 * A Slack chat exists because you pasted its link (or `bridge slack`); it
 * starts as an ordinary worker.
 *
 * Per-run files rather than one big log because a follow-up streams for
 * minutes: appending a token to a 5MB JSON array means rewriting 5MB.
 */

const fs = require("fs");
const path = require("path");

const env = require("./env");
const { wellFormed, readJson, writeJson } = require("./text");
const { EFFORTS } = require("./agents");
const modes = require("./modes");

// Everything mutable lives under data/, which is gitignored wholesale (bar the
// committed config.example.json). Keeping it in one directory is what makes
// "what is state and what is source" answerable at a glance — and what lets
// the ignore rule be one line instead of five that drift.
const DATA_DIR = env.dataDir;
const RUNS_DIR = path.join(DATA_DIR, "runs");

const PATHS = {
  data: DATA_DIR,
  config: path.join(DATA_DIR, "config.json"),
  runs: RUNS_DIR,
};

/* --------------------------------------------------------------- job opts */

/**
 * How a job runs: which repo, which model, how much rope, how hard it thinks.
 * Per chat (the composer writes them into the run file; Settings supplies the
 * defaults), validated here for all three callers: the defaults in
 * config.json, a chat's overrides and the argv server/jobs.js builds.
 */
const EFFORT_LEVELS = ["", ...EFFORTS];

const DEFAULT_JOB_OPTS = {
  model: "opus",
  // "" is the model's own default; anything else, the level the model offers
  // nearest to it (agents.tune).
  effort: "",
  // Fast mode, where the model has it: Claude's fastMode, Codex's fast
  // service tier, Cursor's and Devin's fast variants.
  fast: false,
  // The context window: "" the largest the model offers (Claude's 1M,
  // Codex's long context, Devin's 1M variant), "standard" its standard one
  // (agents.tune).
  window: "",
};

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Keep only the keys we recognise, and only when the value is usable. Anything
 * rejected is dropped silently so the caller keeps whatever it had — a bad
 * value must never widen what a job can do.
 */
function sanitizeJobOpts(patch) {
  const out = {};
  if (!patch || typeof patch !== "object") return out;
  if (patch.model != null) {
    const v = String(patch.model).trim();
    if (/^[a-z0-9._-]{1,60}$/i.test(v)) out.model = v;
  }
  if (patch.workdir != null) {
    const v = String(patch.workdir).trim();
    // A job spawns a session that can write; pointing it at a path that isn't
    // there is how you get one rooted at /.
    if (v === "" || (path.isAbsolute(v) && isDir(v))) out.workdir = v;
  }
  // Any agent's mode id or a rung's name (server/modes.js): jobOpts makes it the chat's agent's own.
  if (patch.permissionMode != null && modes.rungOf(String(patch.permissionMode))) out.permissionMode = String(patch.permissionMode);
  if (patch.effort != null && EFFORT_LEVELS.includes(String(patch.effort))) {
    out.effort = String(patch.effort);
  }
  if (patch.window != null && ["", "standard"].includes(String(patch.window))) out.window = String(patch.window);
  if (typeof patch.fast === "boolean") out.fast = patch.fast;
  if (patch.agent != null && ["claude", "codex", "cursor", "devin"].includes(String(patch.agent))) out.agent = String(patch.agent);
  if (patch.agentModel != null) {
    const v = String(patch.agentModel).trim();
    if (v === "" || /^[A-Za-z0-9._:\[\]-]{1,80}$/.test(v)) out.agentModel = v;
  }
  return out;
}

/** What a job in this chat actually runs with: chat picks over its project's
 *  agent and model for its role (orchestrator or worker) over Settings
 *  defaults over the built-ins. An orchestrator's agent and model are always
 *  its project's, so its composer and Overview › Projects show one pick. */
function jobOpts(config, run, { fresh = false } = {}) {
  const { modes: _defaults, permissionMode: _old, ...followup } = (config && config.followup) || {};
  const base = { ...DEFAULT_JOB_OPTS, ...followup };
  if (!run) return base;
  const projects = require("./projects");
  const orchestrator = run.kind === "orchestrator" || projects.isOrchestrator(run.runId);
  const p = projects.get(projects.of(run));
  const pick = p ? p.agents[orchestrator ? "orchestrator" : "worker"] : {};
  const own = { ...(run.opts || {}) };
  if (orchestrator) for (const k of ["agent", "model", "agentModel"]) delete own[k];
  const keyOf = (agent) => ((agent || "claude") === "claude" ? "model" : "agentModel");
  // A chat that names its agent but no model for it (a worker from before
  // projects picked models) keeps what it ran, never its project's model; one
  // being made now (`fresh`: `spawn.pinWorker`) takes it. An agent picked
  // with no model runs its own default, as its Default row says; Claude has
  // none, so Settings'.
  const legacy = !fresh && own.agent && own[keyOf(own.agent)] === undefined;
  const role = pick.agent && !legacy ? { agent: pick.agent, ...(pick.model || pick.agent !== "claude" ? { [keyOf(pick.agent)]: pick.model || "" } : {}) } : {};
  // Another agent's model must not follow it here: the CLI's own default instead.
  const onto = (under, over) => {
    const out = { ...under, ...over };
    if ((out.agent || "claude") !== (under.agent || "claude") && over.agentModel === undefined) out.agentModel = "";
    return out;
  };
  const out = onto(onto(base, role), own);
  const agent = out.agent || "claude";
  // A mode another agent named (a switch, failover, a rung from `bridge spawn`) is this agent's on the same rung.
  out.permissionMode = modes.native(agent, own.permissionMode || "") || defaultMode(config, agent);
  return out;
}

/** The mode a chat of `agent` starts in when it names none: Settings' pick for that agent, else its full access. */
function defaultMode(config, agent = "claude") {
  const picked = (((config && config.followup) || {}).modes || {})[agent];
  return modes.native(agent, picked || "") || modes.native(agent, "full");
}

/** A chat's settled `opts` once an adaptive pick or failover moved its agent: the chat's own mode on its rung, else your default for that agent. */
function modeAfter(config, run, opts) {
  const agent = opts.agent || "claude";
  return ((run && run.opts) || {}).permissionMode ? modes.native(agent, opts.permissionMode) : defaultMode(config, agent);
}

/** Settings' default mode per agent (`followup.modes`): only an agent's own mode ids. */
function sanitizeModes(m) {
  const out = {};
  if (!m || typeof m !== "object") return out;
  for (const agent of Object.keys(modes.MODES)) if (m[agent] != null && modes.list(agent).some((r) => r.id === String(m[agent]))) out[agent] = String(m[agent]);
  return out;
}

/**
 * autoArchiveDays  archive a finished Done chat this many days after it finished (0 = off; status.js `finished`)
 * autoArchiveCleanup  and remove its worktree when that's safe (harness.safeCleanup)
 * policy       per-category overrides of server/policy.js (ask | allow)
 * mcp          which of your MCP servers each role's Claude sessions load:
 *              "all", "none" or a list of server names (Settings › Servers).
 *              Every loaded server's tool names ride along on each API call,
 *              so the orchestrator, which delegates, loads none by default
 *
 * config.json stores only what differs from these (packHarness), so a default
 * changed in a later version reaches everyone who never picked that setting.
 * mcpWaitSec   how long a resumed Claude turn that loads MCP servers waits for
 *              them before its first request (0 = don't): connecting after it
 *              drops and re-adds their tools, which stays in the context
 * githubAccount  the gh account the GitHub feed is read as ("" = gh's active one)
 * vercelHidden   Vercel teams the Vercel feed leaves out (team ids; all read by default)
 * awsHidden      AWS profiles the AWS feed leaves out (all read by default)
 * awsRegions     regions the AWS feed reads ([] = each profile's own)
 * artifactTeam   the Vercel team Share starts on for an artifact not shared yet ("" = your own)
 * agentUpdates   install the agents' updates without asking (server/upgrades.js)
 * suggest        the composer's next-prompt suggestions (server/suggest.js)
 * paseoEnabled   the phone remote (Settings › Remote, server/paseo.js): off stops
 *                Bridge's Paseo daemon and plugin, and keeps them stopped across restarts
 * failover       chats other than orchestrators move to another agent when theirs
 *                runs out of usage (server/failover.js; a project can say otherwise)
 * failoverOrder  the agents a chat fails over to, in order (every agent once)
 * strainHold     while the Mac is strained by workers, their orchestrator's,
 *                relay's and the harness's new turns wait (server/jobs.js `strainWaits`)
 * laneSlots      how many heavy commands (`bridge lane`, server/lane.js) run at once, 1 to 8
 */
const DEFAULT_HARNESS = {
  autoArchiveDays: 1, autoArchiveCleanup: false, policy: {},
  mcp: { orchestrator: "none", worker: "all" }, mcpWaitSec: 30,
  githubAccount: "", vercelHidden: [], awsHidden: [], awsRegions: [],
  artifactTeam: "", agentUpdates: true,
  suggest: true, paseoEnabled: true,
  failover: false, failoverOrder: ["claude", "cursor", "codex", "devin"],
  strainHold: true,
  laneSlots: 2,
};
const MCP_ROLES = ["orchestrator", "worker"];

/** "all", "none" or up to 50 server names. */
function mcpPick(v) {
  if (v === "all" || v === "none") return v;
  if (!Array.isArray(v)) return null;
  return [...new Set(v.map((n) => String(n).trim()).filter((n) => n && n.length <= 80))].slice(0, 50);
}
const POLICY_KEYS = ["chat", "tickets", "docs", "prComments", "prMerge", "otherWrites", "destructiveGit"];

function sanitizeHarness(patch, base) {
  const out = { ...base, policy: { ...(base.policy || {}) }, mcp: { ...DEFAULT_HARNESS.mcp, ...(base.mcp || {}) } };
  if (!patch || typeof patch !== "object") return out;
  if (patch.mcp && typeof patch.mcp === "object") {
    for (const role of MCP_ROLES) {
      const v = mcpPick(patch.mcp[role]);
      if (v) out.mcp[role] = v;
    }
  }
  const int = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v))));
  if (Number.isFinite(Number(patch.autoArchiveDays)) && patch.autoArchiveDays !== "") out.autoArchiveDays = int(patch.autoArchiveDays, 0, 30);
  if (patch.autoArchiveCleanup != null) out.autoArchiveCleanup = Boolean(patch.autoArchiveCleanup);
  // Granola: list only the notes you own (Settings › Feeds › Granola).
  if (patch.granolaMine != null) out.granolaMine = Boolean(patch.granolaMine);
  // The GitHub feed's default account (Settings › Feeds): a login gh holds, checked by the route; "" is gh's active one.
  if (patch.githubAccount != null && /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))?$/.test(String(patch.githubAccount))) out.githubAccount = String(patch.githubAccount);
  // Settings › Feeds: the Vercel teams and AWS profiles left out, the AWS regions read.
  const ids = (v, re, max) => [...new Set(v.map(String).filter((x) => re.test(x)))].slice(0, max);
  if (Array.isArray(patch.vercelHidden)) out.vercelHidden = ids(patch.vercelHidden, /^[\w-]{1,64}$/, 50);
  if (Array.isArray(patch.awsHidden)) out.awsHidden = ids(patch.awsHidden, /^[\w.+@-]{1,64}$/, 50);
  if (Array.isArray(patch.awsRegions)) out.awsRegions = ids(patch.awsRegions, /^[a-z]{2}(-gov)?-[a-z]+-\d$/, 6);
  // The team Share starts on for an artifact not shared yet (Settings › Feeds › Vercel): a Vercel team's slug, "" for your own.
  if (patch.artifactTeam != null && /^([a-z0-9][a-z0-9-]{0,63})?$/.test(String(patch.artifactTeam))) out.artifactTeam = String(patch.artifactTeam);
  if (Number.isFinite(Number(patch.mcpWaitSec)) && patch.mcpWaitSec !== "") out.mcpWaitSec = int(patch.mcpWaitSec, 0, 120);
  // Settings › General › Heavy commands: how many run at once (server/lane.js).
  if (Number.isFinite(Number(patch.laneSlots)) && patch.laneSlots !== "") out.laneSlots = int(patch.laneSlots, 1, 8);
  // Settings › Agents › Update automatically (server/upgrades.js).
  if (patch.agentUpdates != null) out.agentUpdates = Boolean(patch.agentUpdates);
  // Settings › General › Prompt suggestions.
  if (patch.suggest != null) out.suggest = Boolean(patch.suggest);
  // Settings › Remote: the phone remote (Paseo), off like the browser remote can be.
  if (patch.paseoEnabled != null) out.paseoEnabled = Boolean(patch.paseoEnabled);
  // Settings › Agents › Fail over when usage runs out, and the order it tries.
  if (patch.failover != null) out.failover = Boolean(patch.failover);
  if (Array.isArray(patch.failoverOrder)) out.failoverOrder = require("./failover").normalize(patch.failoverOrder);
  // Settings › Health › Hold workers while the Mac is strained.
  if (patch.strainHold != null) out.strainHold = Boolean(patch.strainHold);
  if (patch.policy && typeof patch.policy === "object") {
    for (const k of POLICY_KEYS) if (patch.policy[k] === "ask" || patch.policy[k] === "allow") out.policy[k] = patch.policy[k];
  }
  return out;
}

/** The stored form of the harness settings: only what differs from the defaults. */
function packHarness(h) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (k !== "mcp") {
      if (!same(v, DEFAULT_HARNESS[k])) out[k] = v;
      continue;
    }
    const mcp = Object.fromEntries(MCP_ROLES.filter((r) => !same(v[r], DEFAULT_HARNESS.mcp[r])).map((r) => [r, v[r]]));
    if (Object.keys(mcp).length) out.mcp = mcp;
  }
  return out;
}

const DEFAULT_CONFIG = {
  // The harness: how outcomes reach you.
  harness: { ...DEFAULT_HARNESS },
  // The starting point for every new chat's job options. A chat that has been
  // tuned in the composer keeps its own values; changing these only affects
  // chats you haven't touched.
  followup: { ...DEFAULT_JOB_OPTS },
};

/** Run files are rewritten every 0.6-5s while a turn streams and can run to
 *  megabytes: written compact, which is a third smaller and quicker to
 *  serialise than the indented form config.json keeps for hand-editing. */
const writeRun = (run) => {
  writeJson(runPath(run.runId), run, { compact: true });
  // The run just written is the summary's source: no parsing it back.
  const f = `${run.runId}.json`;
  const stamp = summaryStamp(f);
  if (stamp) remember(f, stamp, run);
};

/* ------------------------------------------------------------------ config */

function readConfig() {
  const raw = readJson(PATHS.config, {});
  const config = {
    ...DEFAULT_CONFIG,
    followup: { ...DEFAULT_CONFIG.followup, ...raw.followup },
    harness: sanitizeHarness(raw.harness, DEFAULT_HARNESS),
  };
  return config;
}

// Only ever merge known keys, so a stray field or a bad POST cannot end up
// steering a run. A workdir is a chat's own (run.opts), never a default: a
// chat with none runs in Default's folder (jobs.resolveWorkdir).
function writeConfig(patch) {
  const next = readConfig();
  if (patch.followup && typeof patch.followup === "object") {
    const { workdir, permissionMode, ...opts } = sanitizeJobOpts(patch.followup);
    Object.assign(next.followup, opts);
    const picked = sanitizeModes(patch.followup.modes);
    if (Object.keys(picked).length) next.followup.modes = { ...sanitizeModes(next.followup.modes), ...picked };
  }
  // The default mode is per agent (`modes`): there is no single one.
  delete next.followup.permissionMode;
  if (patch.harness && typeof patch.harness === "object") next.harness = sanitizeHarness(patch.harness, next.harness);
  const { harness, ...rest } = next;
  const packed = packHarness(harness);
  writeJson(PATHS.config, Object.keys(packed).length ? { ...rest, harness: packed } : rest);
  return next;
}

/** A GitHub PR link as the PR's own URL (its files tab or a comment is the same PR); anything else as it is. */
function prLink(u) {
  const s = String(u || "").trim();
  const m = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?=$|[/?#\s])/i.exec(s);
  return m ? m[1] : s;
}

/* ------------------------------------------------------------- run index */

/**
 * What usage and search need from each run, re-read only when its file
 * changes: Usage totals turns per agent and the ⌘K palette searches on every
 * keystroke, which must never parse every transcript on the event loop.
 */
const indexCache = new Map();
function runIndex(f) {
  const file = path.join(RUNS_DIR, f);
  const stamp = stampOf(file);
  const hit = indexCache.get(f);
  if (hit && hit.stamp === stamp) return hit.index;
  const run = readJson(file, null);
  const messages = (run && Array.isArray(run.messages) && run.messages) || [];
  const index = {
    runId: (run && run.runId) || "",
    who: run ? run.who : "",
    kind: (run && run.kind) || "slack",
    updatedAt: (run && run.updatedAt) || 0,
    sessionId: (run && run.sessionId) || "",
    agentSessions: (run && run.agentSessions) || {},
    imported: (run && run.imported) || null,
    turns: [],
    fields: run && run.runId && run.text ? [{ text: String(run.text), lower: String(run.text).toLowerCase(), role: "thread", ts: run.createdAt }] : [],
  };
  for (const m of messages) {
    if (!m) continue;
    if (m.role === "assistant" && m.ts) {
      const u = m.usage || {};
      index.turns.push({ ts: m.ts, agent: m.agent, tokens: (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0), acu: Number(m.acu) || 0 });
    }
    if (m.text) index.fields.push({ text: String(m.text), lower: String(m.text).toLowerCase(), role: m.role, ts: m.ts || m.at });
  }
  indexCache.set(f, { stamp, index });
  return index;
}

/** Every run's index, dropping the cache entries of deleted runs. */
function runIndexes() {
  ensureRunsDir();
  const seen = new Set();
  const out = [];
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
    seen.add(f);
    out.push(runIndex(f));
  }
  for (const f of indexCache.keys()) if (!seen.has(f)) indexCache.delete(f);
  return out;
}

/** Turns, tokens and ACUs per agent over the last week and month (Usage's local counts). */
function summariseUsage() {
  const now = Date.now() / 1000;
  const out = {};
  const bucket = () => ({ turns: 0, tokens: 0, acu: 0 });
  for (const idx of runIndexes()) {
    for (const t of idx.turns) {
      out[t.agent] = out[t.agent] || { week: bucket(), month: bucket() };
      for (const [k, days] of [["week", 7], ["month", 30]]) {
        if (now - t.ts > days * 86400) continue;
        const b = out[t.agent][k];
        b.turns++;
        b.tokens += t.tokens;
        b.acu += t.acu;
      }
    }
  }
  return out;
}

/* -------------------------------------------------------------------- runs */

// runId is a Slack ts ("1784560120.179279") or a task id ("t-260101-...").
// Never trust it as a filename — it arrives over HTTP.
function safeId(runId) {
  const id = String(runId || "").trim();
  return /^[A-Za-z0-9._-]{1,80}$/.test(id) && !id.startsWith(".") ? id : null;
}

function runPath(id) {
  return path.join(RUNS_DIR, `${id}.json`);
}

function ensureRunsDir() {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
}

function blankRun(id, seed = {}) {
  return {
    runId: id,
    createdAt: seed.createdAt || Math.floor(Date.now() / 1000),
    updatedAt: Math.floor(Date.now() / 1000),
    who: seed.who || "someone",
    channel: seed.channel || "",
    channelId: seed.channelId || "",
    threadTs: seed.threadTs || id,
    // The ts of the message whose link opened this chat.
    rootTs: seed.rootTs || "",
    userId: seed.userId || "",
    text: seed.text || "",
    permalink: seed.permalink || "",
    // pending  no worker turn has run (or the last one was stopped)
    // running  a worker's turn is in flight
    // acted / error  how its last turn ended
    action: seed.action || "pending",
    prUrl: seed.prUrl || "",
    linearUrl: seed.linearUrl || "",
    // The Claude session every turn resumes, minted on Claude's first turn.
    sessionId: null,
    // This chat's overrides of the Settings job defaults, written by the
    // composer. Sparse on purpose: a key that isn't here follows the default,
    // so changing a default still moves chats you never tuned.
    opts: {},
    messages: [],
  };
}

function loadRun(id) {
  const safe = safeId(id);
  if (!safe) return null;
  const run = readJson(runPath(safe), null);
  if (!run) return null;
  run.messages = Array.isArray(run.messages) ? run.messages : [];
  return run;
}

/** A run file's bytes for GET /api/runs/:id, not parsed and re-serialised
 *  (a transcript can be megabytes; writes are atomic, so the file is whole),
 *  only made well-formed if it holds a lone surrogate escape (server/text.js).
 *  null when there is none, or it doesn't hold a JSON object. */
function runBytes(id) {
  const safe = safeId(id);
  if (!safe) return null;
  let buf;
  try {
    buf = fs.readFileSync(runPath(safe));
  } catch {
    return null;
  }
  let a = 0;
  let b = buf.length - 1;
  while (a <= b && buf[a] <= 32) a++;
  while (b >= a && buf[b] <= 32) b--;
  if (!(a < b && buf[a] === 0x7b && buf[b] === 0x7d)) return null;
  const body = buf.subarray(a, b + 1);
  return body.includes("\\ud") || body.includes("\\uD") ? Buffer.from(wellFormed(body.toString("utf8"))) : body;
}

/** Pick a chat's status by hand (status.js STATUSES; "" hands it back to
 *  Automatic): a drag on the board, Properties › Status, `bridge move`.
 *  Written without saveRun's updatedAt bump: it isn't activity, and must not
 *  light the unread dot or reorder the sidebar. */
function setStatus(id, status) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  const pick = String(status || "");
  if (pick && !require("./status").STATUSES.includes(pick)) throw new Error(`unknown status: ${pick}`);
  if (pick) run.pick = { status: pick, at: Date.now() };
  else delete run.pick;
  writeRun(run);
  return pick;
}

/**
 * When you last looked at each chat, by run id: the unread dot's other half.
 * Opening and leaving a chat writes these few bytes, never the chat's run
 * file, which is megabytes to parse and serialise on the event loop on every
 * switch. A chat with no time here was never looked at.
 */
const SEEN_FILE = path.join(DATA_DIR, "seen.json");
let seenTimes = null;
const seenMap = () => (seenTimes = seenTimes || readJson(SEEN_FILE, {}) || {});

/** You've seen this chat up to now: clears its unread dot. Not activity: it
 *  must not reorder the sidebar, and it fires on every chat open and leave.
 *  True when its dot went out; nothing is written when nothing is new. */
function markSeen(id) {
  const safe = safeId(id);
  const hit = safe && summaryEntry(`${safe}.json`);
  if (!hit || !hit.summary) return false;
  const s = hit.summary;
  const was = unreadOf(hit);
  if (!s.live && seenAtOf(hit) >= (s.updatedAt || 0)) return false;
  const map = seenMap();
  map[safe] = Math.floor(Date.now() / 1000);
  writeJson(SEEN_FILE, map, { compact: true });
  return was;
}

/** Pin a chat (the sidebar's Pinned and the board's), or unpin it. Not activity either. */
function setPinned(id, pinned) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  if (pinned) run.pinned = true;
  else delete run.pinned;
  writeRun(run);
  return !!run.pinned;
}

/** Archive a chat (out of the sidebar, board and roster) or bring it back. Not activity.
 *  `undo` puts back an archive that failed: not an unarchive by hand. */
function setArchived(id, archived, { undo = false } = {}) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  if (archived) run.archivedAt = run.archivedAt || Math.floor(Date.now() / 1000);
  else if (run.archivedAt) {
    delete run.archivedAt;
    // Brought back by hand: auto-archive leaves it alone from now on.
    if (!undo) run.unarchivedAt = Math.floor(Date.now() / 1000);
  }
  writeRun(run);
  return !!run.archivedAt;
}

function setTitle(id, title) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  run.title = title;
  writeRun(run);
  return title;
}

/** Whether any agent has a session for this chat: Claude's id, or another agent's. */
const hasSession = (run) => !!(run.sessionId || Object.values(run.agentSessions || {}).some(Boolean));

/** Move a chat to another project. A chat that has never run also takes the
 *  project's checkout as its workdir; one that has keeps its session's. */
function setProject(id, project) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  const p = require("./projects").get(project);
  if (!p) throw new Error(`no such project: ${project}`);
  run.project = p.id;
  if (!hasSession(run)) run.opts = { ...run.opts, workdir: p.path };
  writeRun(run);
  return p.id;
}

/**
 * The links you set by hand in the Details panel: PRs added, PRs hidden (an
 * automatic one that's wrong) and the Linear issue (`linear`: "" removes it,
 * absent follows the work). Each call replaces the whole set.
 */
function setLinks(id, links) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  const urls = (v) => [...new Set((Array.isArray(v) ? v : []).map((u) => prLink(u)).filter((u) => /^https?:\/\//.test(u)))];
  const next = { prs: urls(links && links.prs), hidden: urls(links && links.hidden) };
  if (links && typeof links.linear === "string") {
    const l = links.linear.trim();
    if (l && !/^https?:\/\//.test(l)) throw new Error("the Linear link must be a URL");
    next.linear = l;
  }
  if (!next.prs.length) delete next.prs;
  if (!next.hidden.length) delete next.hidden;
  if (Object.keys(next).length) run.links = next;
  else delete run.links;
  writeRun(run);
  return run.links || {};
}

/** Every PR a chat links, in order: its own, its task's (a report may name several), then the ones you added; minus the ones you hid. */
function prLinks(run, meta) {
  const links = run.links || {};
  const all = [run.prUrl, ...String((meta && meta.prUrl) || "").match(/https?:\/\/[^\s<>"'`)\],]+/g) || [], ...(meta?.prUrls || []), ...(links.prs || [])].map(prLink).filter(Boolean);
  const hidden = new Set((links.hidden || []).map((u) => u.toLowerCase()));
  return [...new Set(all)].filter((u) => !hidden.has(u.toLowerCase()));
}

function saveRun(run) {
  ensureRunsDir();
  run.updatedAt = Math.floor(Date.now() / 1000);
  writeRun(run);
  return run;
}

/**
 * At boot. Every session was a child of the last server process and died
 * with it, so nothing on disk is still running or waiting for an answer: a
 * turn cut off mid-stream ends as stopped, keeping what it streamed (its
 * session resumes on the next message), with its steers unread and a line
 * saying the restart stopped it, so it doesn't read as a crash; every
 * subagent or background command still marked running is stopped and every
 * ask cancelled (kept, since it did happen); a run still marked running is
 * interrupted; an imported transcript is made what an import makes now
 * (history.tidy); a file left in its artifacts folder without a card gets one
 * (artifacts.adopt: a turn the restart cut never ended to find it). Written
 * without saveRun's updatedAt bump, so a restart marks nothing unread.
 * Returns what the restart cut off, for jobs.resumeHeld to pick up: each chat
 * whose turn or background work it stopped, with the question it cancelled,
 * the background work it stopped and the steers never read.
 */
function settleInterrupted() {
  ensureRunsDir();
  // The first boot with seen times takes each chat's from the run file's own
  // `seenAt` (0 for one never opened), so what was unread stays unread.
  const seed = fs.existsSync(SEEN_FILE) ? null : {};
  const cut = [];
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
    const run = readJson(path.join(RUNS_DIR, f), null);
    if (!run || !run.runId) continue;
    if (seed) seed[f.slice(0, -5)] = run.seenAt || 0;
    // A live ask died with its session; Cursor's questions and plan (asks.js `later`) wait on you, not on a process.
    const later = run.pendingAsk && run.pendingAsk.later ? run.pendingAsk : null;
    let dirty = !!run.pendingAsk && !later;
    let stopped = false;
    const lost = { runId: run.runId, asked: run.pendingAsk && !later ? String(run.pendingAsk.summary || "") : "", background: [], steers: [] };
    if (!later) delete run.pendingAsk;
    if (run.imported && Array.isArray(run.messages) && require("./history").tidy(run.messages)) dirty = true;
    if (run.action === "running") {
      run.action = "error";
      dirty = true;
    }
    // The server went down while it made the worker's worktree (harness.spawnTask).
    if (run.setup === "pending") {
      run.setup = "failed";
      run.action = "error";
      appendMessage(run, { role: "event", phase: "setup", text: "Couldn't set up its worktree: Bridge's server restarted meanwhile" });
      dirty = true;
    }
    for (const m of Array.isArray(run.messages) ? run.messages : []) {
      const cut = m.role === "assistant" && m.state === "running";
      if (cut) {
        m.state = "stopped";
        dirty = stopped = true;
      }
      // Subagents and background commands died with their session, even under
      // a turn that had already finished.
      for (const t of Array.isArray(m.tasks) ? m.tasks : []) {
        if (t.status !== "running") continue;
        Object.assign(t, { status: "stopped", cut: true, endedAt: Date.now() });
        lost.background.push(String(t.description || t.command || t.summary || t.type || "a background task").replace(/\s+/g, " ").slice(0, 200));
        dirty = true;
      }
      for (const st of Array.isArray(m.steps) ? m.steps : []) {
        if (st.ask && st.ask.state === "pending" && !(later && st.ask.id === later.id)) {
          st.ask.state = "cancelled";
          dirty = true;
        }
        if (!cut) continue;
        delete st.streaming;
        if (st.kind === "steer" && st.state === "sent") {
          st.state = "unread";
          lost.steers.push({ text: String(st.text || ""), by: st.by || "" });
        }
      }
    }
    if (stopped) appendMessage(run, { role: "event", phase: "restart", text: "Stopped by a server restart (the session didn't crash)" });
    else if (lost.background.length) appendMessage(run, { role: "event", phase: "restart", text: "Its background work was stopped by a server restart" });
    if ((stopped || lost.background.length) && run.setup !== "failed") cut.push(lost);
    if (require("./artifacts").adopt(run)) dirty = true;
    if (dirty) writeRun(run);
  }
  if (seed) {
    seenTimes = seed;
    writeJson(SEEN_FILE, seed, { compact: true });
  }
  return cut;
}

/**
 * Every chat, newest first, as the sidebar needs them.
 *
 * Summarised rather than whole: a thread carrying a 40-minute worker run is
 * megabytes of transcript, and the sidebar draws one line from it. The two
 * halves are never wanted apart — every caller (the SSE seed, GET /api/runs,
 * and the four `runs` broadcasts) wants exactly this — so they are one call.
 */
function listRunSummaries() {
  ensureRunsDir();
  const out = [];
  const seen = new Set();
  const projectsStamp = require("./projects").folders();
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
    seen.add(f);
    const summary = cachedSummary(f, projectsStamp);
    if (summary) out.push(summary);
  }
  for (const f of summaryCache.keys()) if (!seen.has(f)) summaryCache.delete(f);
  // A deleted chat's seen time goes with it (written with the next one).
  for (const id of Object.keys(seenMap())) if (!seen.has(`${id}.json`)) delete seenTimes[id];
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * Summaries, cached by what's on disk. A `runs` broadcast goes out a dozen
 * times a turn and must never parse every transcript (megabytes each) on the
 * event loop. A summary changes only when its run file, its task's meta.json
 * or a project's folder or Linear switch does (its issue key; a project's other
 * settings move no chat), so a stat of each and the project folders say whether to re-read; any writer (this module,
 * imports, a hand edit) changes the stamp.
 */
const summaryCache = new Map();

function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "";
  }
}

function summaryStamp(f, projectsStamp = require("./projects").folders()) {
  const runStamp = stampOf(path.join(RUNS_DIR, f));
  const dir = path.join(DATA_DIR, "tasks", f.slice(0, -5));
  return runStamp && `${runStamp}|${stampOf(path.join(dir, "meta.json"))}|${stampOf(path.join(dir, "plan.json"))}|${projectsStamp}`;
}

/** The cache entry for a run file, read again only when its stamp moved. */
function summaryEntry(f, projectsStamp) {
  const stamp = summaryStamp(f, projectsStamp);
  if (!stamp) return null;
  const hit = summaryCache.get(f);
  if (hit && hit.stamp === stamp) return hit;
  return remember(f, stamp, readJson(path.join(RUNS_DIR, f), null));
}

/** The cache keeps the chat's own PRs apart: status.js adds its issue's on every read. */
function remember(f, stamp, run) {
  const summary = run && run.runId ? summariseRun(run) : null;
  if (summary) summary.issueKey = require("./status").issueKey(summary);
  const entry = { stamp, summary, own: summary ? summary.prUrls : [] };
  summaryCache.set(f, entry);
  return entry;
}

const seenAtOf = (hit) => seenMap()[hit.summary.runId] || 0;

// Something new since you last looked, once the turn has ended: every
// streamed event bumps updatedAt, so a working chat would light it after
// each tool call.
const unreadOf = (hit) => !hit.summary.live && (hit.summary.updatedAt || 0) > seenAtOf(hit);

function cachedSummary(f, projectsStamp) {
  const hit = summaryEntry(f, projectsStamp);
  if (!hit || !hit.summary) return null;
  hit.summary.unread = unreadOf(hit);
  const out = require("./status").apply(hit.summary, hit.own);
  if (out.plan.some((x) => x.worker)) out.plan = require("./plan").view(out.runId, out.plan);
  return out;
}

/** One chat's summary (its title, who and text) without parsing its transcript again. */
function runSummary(id) {
  const safe = safeId(id);
  return safe ? cachedSummary(`${safe}.json`) : null;
}

/** Which agent sessions each chat holds (server/history.js: what's already imported). */
function listRunSessions() {
  return runIndexes()
    .filter((i) => i.runId)
    .map(({ runId, sessionId, agentSessions, imported }) => ({ runId, sessionId, agentSessions, imported }));
}

function summariseRun(run) {
  // Straight off disk, not through loadRun(): a file without `messages` must
  // not take the sidebar down.
  const messages = Array.isArray(run.messages) ? run.messages : [];
  const last = messages[messages.length - 1] || null;
  // The last words said in it, not Bridge's own notes ("Imported from…", "Started").
  const said = messages.findLast((m) => m && m.role !== "event" && m.text);
  const live = run.action === "running" || (last && last.state === "running") || false;
  let task = null;
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "tasks", run.runId, "meta.json"), "utf8"));
    task = { status: meta.status || "", branch: meta.branch || "", prUrl: require("./tasks").firstUrl(meta.prUrl), title: meta.title || "", worktree: meta.worktree || "" };
  } catch {}
  return {
    runId: run.runId,
    kind: run.kind || "slack",
    task,
    // Its task list (server/plan.js), a worker's items as stored: cachedSummary reads them as their workers stand.
    plan: require("./plan").read(run.runId).items,
    title: run.title || "",
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    who: run.who,
    channel: run.channel,
    channelId: run.channelId,
    text: run.text,
    action: run.action,
    // Its worktree still being made, or failed to be (harness.spawnTask).
    setup: run.setup || "",
    // Has a job actually *run* against this thread? Drives the sidebar's Start
    // button.
    worked: hasWorked(run),
    // Its own PRs, one URL each however it was linked; status.js adds its issue's.
    prUrl: prLinks(run, meta)[0] || "",
    prUrls: prLinks(run, meta),
    linearUrl: run.links && typeof run.links.linear === "string" ? run.links.linear : run.linearUrl,
    links: run.links || {},
    // The status you picked by hand; status.js turns it into `status`.
    pick: (run.pick && run.pick.status) || "",
    pickedAt: (run.pick && run.pick.at) || 0,
    pinned: !!run.pinned,
    archived: !!run.archivedAt,
    archivedAt: run.archivedAt || 0,
    // Brought back from the archive by hand: Hide Done chats and auto-archive leave it alone.
    restored: !!run.unarchivedAt,
    project: require("./projects").of(run, meta),
    workdir: (run.opts && run.opts.workdir) || "",
    agent: (run.opts && run.opts.agent) || "",
    permalink: run.permalink,
    messages: messages.length,
    unread: false,
    // A job blocked on you, rather than merely working. Deliberately louder
    // than `unread` in the sidebar: an unread chat is something to read when
    // you get to it, an awaiting one is a session sitting idle burning nothing
    // until you answer. Cleared by server/stream.js the moment it is answered, and
    // at boot by settleInterrupted().
    awaiting: !!(run.pendingAsk && run.pendingAsk.id),
    askedFor: (run.pendingAsk && run.pendingAsk.summary) || "",
    // What it waits on, for the Inbox's row: a permission, questions (how many), a plan; `later`: Cursor's, after its turn.
    ask: run.pendingAsk && run.pendingAsk.id ? askOf(run.pendingAsk) : null,
    live,
    lastText: said ? String(said.text).slice(0, 160) : "",
    // Every artifact it showed (`bridge artifact`), once each with its latest card's title: the Artifacts page.
    artifacts: artifactsOf(messages),
  };
}

function askOf(p) {
  return { id: p.id, tool: p.tool || "", questions: Number(p.questions) || 0, plan: !!p.plan, later: !!p.later, askedAt: p.askedAt || 0 };
}

function artifactsOf(messages) {
  const byId = new Map();
  for (const m of messages) for (const s of (m && m.steps) || []) if (s && s.kind === "artifact" && s.id) byId.set(s.id, { id: s.id, path: s.path, format: s.format, title: s.title, ts: s.ts || 0 });
  return [...byId.values()];
}

/** Every chat whose transcript mentions `q`, newest first, with the line it
 *  matched. A linear scan of data/runs: fine at hundreds of chats. */
function searchRuns(q, limit = 30) {
  const needle = String(q || "").trim().toLowerCase();
  if (needle.length < 2) return [];
  const hits = [];
  for (const run of runIndexes()) {
    if (!run.runId) continue;
    const fields = run.fields;
    let hit = null;
    for (let i = fields.length - 1; i >= 0 && !hit; i--) if (fields[i].lower.includes(needle)) hit = fields[i];
    if (!hit) continue;
    const text = String(hit.text);
    const i = text.toLowerCase().indexOf(needle);
    const snippet = (i > 40 ? "…" : "") + text.slice(Math.max(0, i - 40), i + needle.length + 80).replace(/\s+/g, " ");
    hits.push({ runId: run.runId, who: run.who, kind: run.kind || "slack", role: hit.role, snippet, updatedAt: run.updatedAt || 0 });
  }
  return hits.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

let seq = 0;
function newMessageId() {
  seq = (seq + 1) % 1e6;
  return `${Date.now().toString(36)}${seq.toString(36)}`;
}

/** A turn's prompt as stored. One that carries several queued parts keeps
 *  them apart, in order (`parts`, each its role and who sent it), for the app
 *  to show each for what it is; its `text` is what you said in it (else its
 *  lead part), which search, previews and briefings read. */
function promptMessage({ role, text, parts = null, schedule = "", by = "", from = "" }) {
  const sched = schedule ? { schedule } : {};
  if (!parts || parts.length < 2) return { role, text, ...sched, ...(by ? { by } : {}), ...(from ? { from } : {}) };
  const mine = parts.filter((p) => p.role === "user" && !p.by);
  return { role, text: (mine.length ? mine : [parts.find((p) => p.role === role) || parts[0]]).map((p) => p.text).join("\n\n"), parts, ...sched };
}

function appendMessage(run, msg) {
  const full = {
    id: newMessageId(),
    ts: Math.floor(Date.now() / 1000),
    ...msg,
  };
  run.messages.push(full);
  return full;
}

/* ------------------------------------------------------- one thread, one chat */

/**
 * A run id is a Slack **thread** ts, not the ts of whichever message you
 * copied the link of. One conversation is one chat: pasting a link to a later
 * reply in a thread that already has a chat opens that chat instead of
 * starting a second, half-informed run against the same request.
 */

/** Has a worker actually run against this chat? */
function hasWorked(run) {
  return (
    hasSession(run) ||
    ["acted", "running", "error"].includes(run.action) ||
    !!run.prUrl ||
    !!run.linearUrl
  );
}

/**
 * Pull the channel and thread out of a Slack link.
 *
 * Accepts what "Copy link" gives you for a top-level message
 * (`…/archives/C0B34/p1784615086259089`) and for a reply in a thread
 * (`…/archives/C0B34/p1784615099123456?thread_ts=1784615086.259089&cid=C0B34`).
 * A Slack permalink carries the message's own ts with the dot stripped; the
 * `thread_ts` query parameter, when present, is the thread it lives in.
 */
function parseSlackLink(link) {
  let url;
  try {
    url = new URL(String(link || "").trim());
  } catch {
    throw new Error("that isn't a link — paste the Slack message's \"Copy link\" URL");
  }
  if (url.protocol !== "https:" || !/(^|\.)slack\.com$/i.test(url.hostname)) {
    throw new Error("not a slack.com link");
  }
  const m = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\/|$)/.exec(url.pathname);
  if (!m) throw new Error("couldn't find a channel and message in that Slack link");
  const channelId = m[1];
  const messageTs = `${m[2]}.${m[3]}`;
  const thread = url.searchParams.get("thread_ts");
  const threadTs = thread && /^\d{10}\.\d{6}$/.test(thread) ? thread : messageTs;
  return {
    channelId,
    messageTs,
    threadTs,
    permalink: `${url.origin}${url.pathname}${thread ? `?thread_ts=${threadTs}&cid=${channelId}` : ""}`,
  };
}

// A message's "Copy link", top-level or a reply; a channel's link (no `/p…`) is no thread.
const SLACK_THREAD = /https:\/\/[\w.-]*slack\.com\/archives\/[A-Z0-9]+\/p\d{16}(?:\?[^\s<>|()[\]"'`]*)?/;
// An issue's link, with or without its title's slug, a comment's anchor or a query.
const LINEAR_ISSUE = /https:\/\/linear\.app\/[\w-]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/([\w-]*))?[^\s<>|()[\]"'`]*/;

/**
 * What New task starts a worker on: the first Linear issue link in the text,
 * else its first Slack thread link (an issue wins: it is the ticket, and
 * Linear names its branch; the thread is still in the words). `words` is the
 * whole text when it holds more than the link, as written; `title` its first
 * line that isn't a link or a file. Null with neither link.
 */
function linkIn(text) {
  const t = String(text || "").trim();
  const issue = LINEAR_ISSUE.exec(t);
  const hit = issue || SLACK_THREAD.exec(t);
  if (!hit) return null;
  const url = hit[0].replace(/[.,;:!?]+$/, "");
  const rest = t.replace(url, "").trim();
  return {
    kind: issue ? "linear" : "slack",
    url,
    ...(issue ? { key: issue[1].toUpperCase(), slug: issue[2] || "" } : {}),
    words: rest ? t : "",
    title: require("./tasks").firstLine(rest.replace(/https?:\/\/\S+/g, " ")).replace(/\s+/g, " ").replace(/^[\s.,;:!?()<>|-]+|[\s.,;:!?()<>|-]+$/g, ""),
  };
}

/**
 * Open (or create) the chat for a pasted Slack link: the thread's chat, or a
 * new one beside it (`<ts>-2`, …) once that one is archived.
 *
 * Nothing is fetched here — this process holds no Slack credentials beyond
 * the user's token. The chat starts as just the link; the caller fills in who
 * asked and what they said from the Slack connector when it has one.
 */
function createFromLink(link) {
  const parsed = parseSlackLink(link);
  const base = safeId(parsed.threadTs);
  if (!base) throw new Error("bad thread id in that link");
  let id = base;
  for (let n = 2, existing; (existing = loadRun(id)); n++) {
    if (!existing.archivedAt) return { run: existing, created: false };
    id = `${base}-${n}`;
  }
  const run = blankRun(id, {
    channelId: parsed.channelId,
    threadTs: parsed.threadTs,
    rootTs: parsed.messageTs,
    permalink: parsed.permalink,
    who: "Slack thread",
    text: parsed.permalink,
    action: "pending",
  });
  saveRun(run);
  return { run, created: true };
}

module.exports = {
  PATHS,
  mcpPick,
  sanitizeJobOpts,
  jobOpts,
  defaultMode,
  modeAfter,
  readConfig,
  writeConfig,
  summariseUsage,
  safeId,
  blankRun,
  loadRun,
  runBytes,
  saveRun,
  setStatus,
  markSeen,
  setPinned,
  setLinks,
  prLinks,
  setArchived,
  setTitle,
  setProject,
  hasSession,
  settleInterrupted,
  listRunSummaries,
  runSummary,
  runStamp: (id) => (safeId(id) ? stampOf(runPath(safeId(id))) : ""),
  runFile: (id) => (safeId(id) ? runPath(safeId(id)) : null),
  listRunSessions,
  searchRuns,
  appendMessage,
  promptMessage,
  parseSlackLink,
  linkIn,
  linearIssues: (text) => text.matchAll(new RegExp(LINEAR_ISSUE, "g")),
  createFromLink,
};
