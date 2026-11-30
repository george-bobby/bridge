/**
 * Persistence for the dashboard.
 *
 *   config.json     the pipeline gates and the job defaults (Settings writes it)
 *   runs/<id>.json  the chat record — one file per Slack thread you handed the
 *                   bridge, holding the whole conversation: the Slack message,
 *                   every phase the pipeline reported, the outcome, and every
 *                   follow-up you typed plus what Claude did about it.
 *
 * Nothing here is written by a background process. A chat exists because you
 * pasted its Slack link (or a run you started from a terminal narrated itself
 * through scripts/emit.sh).
 *
 * Per-run files rather than one big log because a follow-up streams for
 * minutes: appending a token to a 5MB JSON array means rewriting 5MB.
 */

const fs = require("fs");
const path = require("path");

const env = require("./env");
const { json, wellFormed } = require("./text");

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

// The toggles the pipeline is gated on, passed through to slack-fetch-pipeline
// as `toggles`.
const TOGGLE_KEYS = ["createLinearIssue", "botReview", "saveToMemory", "reply"];

/* --------------------------------------------------------------- job opts */

/**
 * How a job runs: which repo, which model, how much rope, how hard it thinks.
 * Per chat (the composer writes them into the run file; Settings supplies the
 * defaults), validated here for all three callers: the defaults in
 * config.json, a chat's overrides and the argv server/jobs.js builds.
 */
const PERMISSION_MODES = ["plan", "manual", "acceptEdits", "bypassPermissions"];
const EFFORT_LEVELS = ["", "low", "medium", "high", "xhigh", "max"];

const DEFAULT_JOB_OPTS = {
  model: env.pipelineModel,
  // How much the session may do unattended: plan, manual and acceptEdits hand
  // it less rope, and their prompts reach you (the ask lifecycle in jobs.js).
  permissionMode: "bypassPermissions",
  // "" leaves --effort off the command line: the agent's own default.
  effort: "",
  // The 1M-context variant, requested by suffixing the model id: `opus[1m]`.
  // Off by default — it prices differently, so it should be a choice.
  context1m: false,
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
  if (patch.permissionMode != null && PERMISSION_MODES.includes(String(patch.permissionMode))) {
    out.permissionMode = String(patch.permissionMode);
  }
  if (patch.effort != null && EFFORT_LEVELS.includes(String(patch.effort))) {
    out.effort = String(patch.effort);
  }
  if (patch.context1m != null) out.context1m = Boolean(patch.context1m);
  if (patch.agent != null && ["claude", "codex", "cursor", "devin"].includes(String(patch.agent))) out.agent = String(patch.agent);
  if (patch.agentModel != null) {
    const v = String(patch.agentModel).trim();
    if (v === "" || /^[A-Za-z0-9._:\[\]-]{1,80}$/.test(v)) out.agentModel = v;
  }
  return out;
}

/** What a job in this chat actually runs with: chat picks over its project's
 *  agent over Settings defaults over the built-ins. An orchestrator always runs
 *  on its project's agent, so it and the workers it spawns match. */
function jobOpts(config, run) {
  const base = { ...DEFAULT_JOB_OPTS, ...((config && config.followup) || {}) };
  if (!run) return base;
  const projects = require("./projects");
  const p = projects.get(projects.of(run));
  // Another agent's model must not follow it here: the CLI's own default instead.
  if (p && p.agent) {
    if (p.agent !== (base.agent || "claude")) base.agentModel = "";
    base.agent = p.agent;
  }
  const own = { ...(run.opts || {}) };
  if (run.kind === "orchestrator" || projects.isOrchestrator(run.runId)) delete own.agent;
  return { ...base, ...own };
}

/**
 * autoArchiveDays  archive a chat once its PR has been merged this many days (0 = off)
 * policy       per-category overrides of server/policy.js (ask | allow)
 * mcp          which of your MCP servers each role's Claude sessions load:
 *              "all", "none" or a list of server names (Settings › Tokens).
 *              Every loaded server's tool names ride along on each API call,
 *              so the orchestrator, which delegates, loads none by default
 *
 * config.json stores only what differs from these (packHarness), so a default
 * changed in a later version reaches everyone who never picked that setting.
 * mcpWaitSec   how long a resumed Claude turn that loads MCP servers waits for
 *              them before its first request (0 = don't): connecting after it
 *              drops and re-adds their tools, which stays in the context
 * orchestratorCompactK  the orchestrator's auto-compact window in thousands of
 *              tokens (0 = Claude's own): a long-lived chat re-reads its whole
 *              context on every call, so it is summarized well before 1M
 * githubAccount  the gh account the GitHub feed is read as ("" = gh's active one)
 */
// slackWatch: "off" | "watch" (file mentions in the Inbox) | "triage" (and let
// the orchestrator decide which ones to start); server/watch.js.
const DEFAULT_HARNESS = {
  autoArchiveDays: 1, policy: {},
  slackWatch: "watch", slackPollSec: 120, slackChannels: [],
  mcp: { orchestrator: "none", worker: "all" }, mcpWaitSec: 30, orchestratorCompactK: 200,
  githubAccount: "",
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
  // Up to two weeks: the merged search covers 14 days (a chat's own PR is looked up by URL).
  if (Number.isFinite(Number(patch.autoArchiveDays)) && patch.autoArchiveDays !== "") out.autoArchiveDays = int(patch.autoArchiveDays, 0, 14);
  if (["off", "watch", "triage"].includes(patch.slackWatch)) out.slackWatch = patch.slackWatch;
  // Granola: list only the notes you own (Settings › Sources › Granola).
  if (patch.granolaMine != null) out.granolaMine = Boolean(patch.granolaMine);
  // Picked in Settings instead of typed into .env (server/identity.js): the
  // project Slack threads are worked in, the Linear team tickets go to, and the
  // Slack pipeline's model. "" falls back to .env.
  if (patch.pipelineProject != null && /^[a-z0-9-]{0,40}$/.test(String(patch.pipelineProject))) out.pipelineProject = String(patch.pipelineProject);
  if (patch.linearTeam != null && /^[A-Za-z0-9]{0,12}$/.test(String(patch.linearTeam))) out.linearTeam = String(patch.linearTeam).toUpperCase();
  if (patch.pipelineModel != null && /^[\w.:\[\]-]{0,64}$/.test(String(patch.pipelineModel))) out.pipelineModel = String(patch.pipelineModel);
  // The GitHub feed's default account (Settings › Sources): a login gh holds, checked by the route; "" is gh's active one.
  if (patch.githubAccount != null && /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))?$/.test(String(patch.githubAccount))) out.githubAccount = String(patch.githubAccount);
  if (Number.isFinite(Number(patch.slackPollSec)) && patch.slackPollSec !== "") out.slackPollSec = int(patch.slackPollSec, 30, 3600);
  if (Number.isFinite(Number(patch.mcpWaitSec)) && patch.mcpWaitSec !== "") out.mcpWaitSec = int(patch.mcpWaitSec, 0, 120);
  // Claude takes a window of at least 100k tokens.
  if (Number.isFinite(Number(patch.orchestratorCompactK)) && patch.orchestratorCompactK !== "") out.orchestratorCompactK = Number(patch.orchestratorCompactK) <= 0 ? 0 : int(patch.orchestratorCompactK, 100, 1000);
  if (Array.isArray(patch.slackChannels)) out.slackChannels = [...new Set(patch.slackChannels.map(String).filter((c) => /^[CG][A-Z0-9]{4,}$/.test(c)))].slice(0, 20);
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
  // Offer to file a Linear ticket once the verdict is in. The run drafts it and
  // asks you before creating anything.
  createLinearIssue: true,
  // After the PR opens, wait for the review bots that run on every push to a
  // ready PR, then run /resolve.
  botReview: true,
  // Let a pipeline run propose a memory (server/memory.js); nothing is kept
  // until you approve it on the Memory page.
  saveToMemory: true,
  reply: true,
  // The harness: how outcomes reach you.
  harness: { ...DEFAULT_HARNESS },
  // The starting point for every new chat's job options. A chat that has been
  // tuned in the composer keeps its own values; changing these only affects
  // chats you haven't touched.
  followup: { ...DEFAULT_JOB_OPTS },
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// Atomic write so a reader (a job, the app, us) never sees a
// half-written file. The mkdir is here rather than at boot because a fresh
// clone has no data/ at all, and the first thing to touch it may as well be
// whichever writer got there first.
function writeJsonAtomic(file, value, { compact = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, json(value, compact ? undefined : 2) + "\n");
  fs.renameSync(tmp, file);
}

/** Run files are rewritten every 600ms while a turn streams and can run to
 *  megabytes: written compact, which is a third smaller and quicker to
 *  serialise than the indented form config.json keeps for hand-editing. */
const writeRun = (run) => writeJsonAtomic(runPath(run.runId), run, { compact: true });

/* ------------------------------------------------------------------ config */

function readConfig() {
  const raw = readJson(PATHS.config, {});
  const config = {
    ...DEFAULT_CONFIG,
    followup: { ...DEFAULT_CONFIG.followup, ...raw.followup },
    harness: sanitizeHarness(raw.harness, DEFAULT_HARNESS),
  };
  for (const key of TOGGLE_KEYS) if (key in raw) config[key] = Boolean(raw[key]);
  return config;
}

// Only ever merge known keys, so a stray field or a bad POST cannot end up
// steering a run. A workdir is a chat's own (run.opts), never a default: a
// chat with none runs in Default's folder (jobs.resolveWorkdir).
function writeConfig(patch) {
  const next = readConfig();
  for (const key of TOGGLE_KEYS) {
    if (key in patch) next[key] = Boolean(patch[key]);
  }
  if (patch.followup && typeof patch.followup === "object") {
    const { workdir, ...opts } = sanitizeJobOpts(patch.followup);
    Object.assign(next.followup, opts);
  }
  if (patch.harness && typeof patch.harness === "object") next.harness = sanitizeHarness(patch.harness, next.harness);
  const { harness, ...rest } = next;
  const packed = packHarness(harness);
  writeJsonAtomic(PATHS.config, Object.keys(packed).length ? { ...rest, harness: packed } : rest);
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

// runId is a Slack ts ("1784560120.179279"). Never trust it as a filename —
// it arrives over HTTP from emit.sh and the app.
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
    // The ts of the message that *opened* this chat. Everything after it is a
    // later message in the same thread, and must not be allowed to rewrite who
    // asked or what they asked for — see upsertMention.
    rootTs: seed.rootTs || "",
    userId: seed.userId || "",
    text: seed.text || "",
    permalink: seed.permalink || "",
    // pending  added from a Slack link, no job has touched it yet
    // running  a pipeline or a follow-up is in flight
    // acted / skipped / error  terminal, as reported by the pipeline
    action: seed.action || "pending",
    outcome: seed.outcome || "",
    prUrl: seed.prUrl || "",
    linearUrl: seed.linearUrl || "",
    phase: seed.phase || "queued",
    // The uuid the follow-up sessions resume. Minted on the first follow-up so
    // the second one continues the same conversation instead of re-reading the
    // whole thread from scratch.
    sessionId: null,
    // This chat's overrides of the Settings job defaults, written by the
    // composer. Sparse on purpose: a key that isn't here follows the default,
    // so changing a default still moves chats you never tuned.
    opts: {},
    seenAt: 0, // when you last opened this chat — drives the unread dot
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

const BOARD_COLUMNS = ["backlog", "doing", "needs", "review", "done"];

/** Pin a chat to a board column ("" hands it back to automatic placement).
 *  Written without saveRun's updatedAt bump: moving a card isn't activity,
 *  and must not light the unread dot or reorder the sidebar. */
function setBoard(id, column) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  const col = String(column || "");
  if (col && !BOARD_COLUMNS.includes(col)) throw new Error(`unknown column: ${col}`);
  if (col) run.board = { column: col, at: Date.now() };
  else delete run.board;
  writeRun(run);
  return run.board || null;
}

/** Pin a chat to the top of its project, or unpin it. Not activity either. */
function setPinned(id, pinned) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  if (pinned) run.pinned = true;
  else delete run.pinned;
  writeRun(run);
  return !!run.pinned;
}

/** Archive a chat (out of the sidebar, board and roster) or bring it back. Not activity. */
function setArchived(id, archived) {
  const run = loadRun(id);
  if (!run) throw new Error("no such run");
  if (archived) run.archivedAt = run.archivedAt || Math.floor(Date.now() / 1000);
  else if (run.archivedAt) {
    delete run.archivedAt;
    // Brought back by hand: auto-archive leaves it alone from now on.
    run.unarchivedAt = Math.floor(Date.now() / 1000);
  }
  writeRun(run);
  return !!run.archivedAt;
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
  const all = [run.prUrl, ...String((meta && meta.prUrl) || "").match(/https?:\/\/[^\s<>"'`)\],]+/g) || [], ...(links.prs || [])].map(prLink).filter(Boolean);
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
 * session resumes on the next message), with its steers unread; every
 * subagent or background command still marked running is stopped and every
 * ask cancelled (kept, since it did happen); a pipeline still marked running
 * is interrupted. Written without saveRun's updatedAt bump, so a restart marks
 * nothing unread.
 */
function settleInterrupted() {
  ensureRunsDir();
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
    const run = readJson(path.join(RUNS_DIR, f), null);
    if (!run || !run.runId) continue;
    let dirty = !!run.pendingAsk;
    delete run.pendingAsk;
    if (run.action === "running") {
      run.action = "error";
      run.phase = "interrupted";
      dirty = true;
    }
    for (const m of Array.isArray(run.messages) ? run.messages : []) {
      const cut = m.role === "assistant" && m.state === "running";
      if (cut) {
        m.state = "stopped";
        dirty = true;
      }
      // Subagents and background commands died with their session, even under
      // a turn that had already finished.
      for (const t of Array.isArray(m.tasks) ? m.tasks : []) {
        if (t.status !== "running") continue;
        Object.assign(t, { status: "stopped", endedAt: Date.now() });
        dirty = true;
      }
      for (const st of Array.isArray(m.steps) ? m.steps : []) {
        if (st.ask && st.ask.state === "pending") {
          st.ask.state = "cancelled";
          dirty = true;
        }
        if (!cut) continue;
        delete st.streaming;
        if (st.kind === "steer" && st.state === "sent") st.state = "unread";
      }
    }
    if (dirty) writeRun(run);
  }
}

/**
 * Every chat, newest first, as the sidebar needs them.
 *
 * Summarised rather than whole: a thread carrying a 40-minute pipeline run is
 * megabytes of transcript, and the sidebar draws one line from it. The two
 * halves are never wanted apart — every caller (the SSE seed, GET /api/runs,
 * and the four `runs` broadcasts) wants exactly this — so they are one call.
 */
function listRunSummaries() {
  ensureRunsDir();
  const out = [];
  const seen = new Set();
  const projectsStamp = stampOf(require("./projects").FILE);
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
    seen.add(f);
    const summary = cachedSummary(f, projectsStamp);
    if (summary) out.push(summary);
  }
  for (const f of summaryCache.keys()) if (!seen.has(f)) summaryCache.delete(f);
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * Summaries, cached by what's on disk. A `runs` broadcast goes out a dozen
 * times a turn and must never parse every transcript (megabytes each) on the
 * event loop. A summary changes only when its run file, its task's meta.json
 * or the project list does, so a stat of each says whether to re-read; any
 * writer (this module, imports, a hand edit) changes the stamp.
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

function cachedSummary(f, projectsStamp = stampOf(require("./projects").FILE)) {
  const file = path.join(RUNS_DIR, f);
  const runStamp = stampOf(file);
  if (!runStamp) return null;
  const id = f.slice(0, -5);
  const stamp = `${runStamp}|${stampOf(path.join(DATA_DIR, "tasks", id, "meta.json"))}|${projectsStamp}`;
  const hit = summaryCache.get(f);
  if (hit && hit.stamp === stamp) return hit.summary;
  const run = readJson(file, null);
  const summary = run && run.runId ? summariseRun(run) : null;
  summaryCache.set(f, { stamp, summary });
  return summary;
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
  let task = null;
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "tasks", run.runId, "meta.json"), "utf8"));
    task = { status: meta.status || "", phase: meta.phase || "", branch: meta.branch || "", declared: meta.declared || null, prUrl: require("./tasks").firstUrl(meta.prUrl), title: meta.title || "", worktree: meta.worktree || "", plan: Array.isArray(meta.plan) ? meta.plan : [] };
  } catch {}
  return {
    runId: run.runId,
    kind: run.kind || "slack",
    task,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    who: run.who,
    channel: run.channel,
    channelId: run.channelId, // server/watch.js syncs the chats on a Slack thread
    text: run.text,
    action: run.action,
    // Has a job actually *run* against this thread? Drives the sidebar's Start
    // button.
    worked: hasWorked(run),
    phase: run.phase,
    // One URL per PR, however it was linked: the sidebar and auto-archive match it against the feed.
    prUrl: prLinks(run, meta)[0] || "",
    prUrls: prLinks(run, meta),
    linearUrl: run.links && typeof run.links.linear === "string" ? run.links.linear : run.linearUrl,
    links: run.links || {},
    board: run.board ? run.board.column : "",
    pinned: !!run.pinned,
    archived: !!run.archivedAt,
    archivedAt: run.archivedAt || 0,
    project: require("./projects").of(run, meta),
    workdir: (run.opts && run.opts.workdir) || "",
    agent: (run.opts && run.opts.agent) || "",
    permalink: run.permalink,
    messages: messages.length,
    unread: (run.updatedAt || 0) > (run.seenAt || 0),
    // A job blocked on you, rather than merely working. Deliberately louder
    // than `unread` in the sidebar: an unread chat is something to read when
    // you get to it, an awaiting one is a session sitting idle burning nothing
    // until you answer. Cleared by server/jobs.js the moment it is answered, and
    // at boot by settleInterrupted().
    awaiting: !!(run.pendingAsk && run.pendingAsk.id),
    askedFor: (run.pendingAsk && run.pendingAsk.summary) || "",
    live: run.action === "running" || (last && last.state === "running") || false,
    lastText: last ? String(last.text || "").slice(0, 160) : "",
  };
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

/** Has a pipeline or a job actually run against this thread? */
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

/**
 * Open (or create) the chat for a pasted Slack link.
 *
 * Nothing is fetched here — this process holds no Slack credentials. The chat
 * starts as just the link; the pipeline reads the thread through the Slack
 * connector inside its Claude session and narrates who asked and what they
 * said back into the chat (see emit.sh's `who=`/`message=` fields).
 */
function createFromLink(link) {
  const parsed = parseSlackLink(link);
  const id = safeId(parsed.threadTs);
  if (!id) throw new Error("bad thread id in that link");
  const existing = loadRun(id);
  if (existing) return { run: existing, created: false };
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

/** Forget a chat, for good. The Slack thread, PR and Linear issue stay. */
function deleteRun(id) {
  const safe = safeId(id);
  if (!safe) return false;
  try {
    fs.unlinkSync(runPath(safe));
  } catch {
    // Already gone.
  }
  return true;
}

module.exports = {
  PATHS,
  sanitizeJobOpts,
  jobOpts,
  readConfig,
  writeConfig,
  summariseUsage,
  safeId,
  blankRun,
  loadRun,
  runBytes,
  saveRun,
  setBoard,
  setPinned,
  setLinks,
  prLinks,
  setArchived,
  setProject,
  hasSession,
  settleInterrupted,
  listRunSummaries,
  runSummary,
  runStamp: (id) => (safeId(id) ? stampOf(runPath(safeId(id))) : ""),
  listRunSessions,
  searchRuns,
  appendMessage,
  parseSlackLink,
  createFromLink,
  deleteRun,
};
