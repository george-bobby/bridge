/**
 * Projects: the repos you work in, side by side in the sidebar.
 *
 * A project is a name and a git checkout. Every session belongs to one: the
 * one you dragged it to, else the one whose checkout (or worktree folder) it
 * runs in. Every worktree Bridge makes lives in Bridge's own checkout, a
 * subfolder per project: `<bridge>/worktrees/<project id>/<branch>`
 * (git-ignored). Claude Code and Cursor read AGENTS.md in a folder's parents,
 * so Bridge's would ride along: Claude sessions there exclude it
 * (session.js `sessionSettings`), Cursor through `shield()`'s .cursorignore.
 * Anything else is "Default": not a repo, just a folder (set in the
 * app, else DEFAULT_DIR, else your home) for general questions and one-off
 * work. Default is listed first; it can be renamed and pointed at another
 * folder but not moved or removed, and its orchestrator keeps the original
 * `orchestrator` id; every real project gets `orchestrator-<id>`.
 *
 * Stored in data/projects.json, in sidebar order (Default isn't stored).
 *
 * `relay` is each project's one switch for its orchestrator (server/relay.js):
 * always in what the API returns, stored only when on. `reports` (on by
 * default, stored only when off) says whether relay sends its workers'
 * routine reports to the orchestrator too (harness.js `routine`). `agents` is
 * the agent and model its orchestrator and its new workers run on, per role;
 * a role can instead adapt its model, or its agent and model, to each task.
 * An agent "" = Settings' default, a model "" = that agent's own
 * (store.jobOpts). `failover` (stored only when set) overrides Settings'
 * failover for its chats other than the orchestrator (server/failover.js):
 * null in what the API returns when it follows Settings. `heavy` (stored only
 * when set) is the commands its sessions run only through the heavy lane
 * (`bridge lane`, server/lane.js; the guard refuses them outside it): [] by default.
 */

const fs = require("fs");
const path = require("path");
const env = require("./env");
const { readJson, writeJson } = require("./text");

const os = require("os");

const FILE = path.join(env.dataDir, "projects.json");
const DEFAULT = "default";

// Default's name and folder, as you set them in the app (data/default.json);
// the folder falls back to DEFAULT_DIR in .env, then your home folder.
const ROOT_FILE = path.join(env.dataDir, "default.json");
const rootPrefs = () => readJson(ROOT_FILE, {}) || {};

/** The folder holding the data folder: normally Bridge's checkout. */
const HOLDER = path.dirname(env.dataDir);
/** Where worktrees go: `worktrees/` beside the data folder, so a scratch data dir gets scratch worktrees. */
const WORKTREES = path.join(HOLDER, "worktrees");
/** A project's worktree folder (`repo`: a checkout that is no project goes by its folder name). */
const worktrees = (p) => path.join(WORKTREES, p.id || path.basename(String(p.path || p)));

/**
 * Keep the checkout's own AGENTS.md out of Cursor sessions in its worktrees:
 * Cursor loads every AGENTS.md from its workspace up to `/` and skips only a
 * file a .cursorignore above it names. Anchored, so each worktree's own copy
 * stays; Cursor in the checkout itself loses it too. Nothing without an AGENTS.md.
 */
function shield(dir = HOLDER) {
  if (!fs.existsSync(path.join(dir, "AGENTS.md"))) return false;
  const file = path.join(dir, ".cursorignore");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (text.split("\n").some((l) => l.trim() === "/AGENTS.md")) return false;
  fs.writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}/AGENTS.md\n`);
  return true;
}

const expand = (d) => path.resolve(String(d).replace(/^~(?=$|\/)/, os.homedir()));

/** The folder Default sessions and its orchestrator work in. */
function rootDir() {
  for (const d of [rootPrefs().path, env.defaultDir]) {
    if (d && fs.existsSync(expand(d))) return expand(d);
  }
  return os.homedir();
}
const rootProject = () => {
  const r = rootPrefs();
  // The demo's fictional team shows a fictional folder until one is picked, never this Mac's home.
  return { id: DEFAULT, name: r.name || "Default", path: env.demo && !r.path ? "/Users/you/Development" : rootDir(), root: true, auto: automation(r.auto), relay: r.relay === true, reports: r.reports !== false, failover: failoverOf(r), agents: agentsOf(r.agents), mcp: r.mcp || {}, heavy: r.heavy || [], ...(r.github ? { github: r.github } : {}), ...(r.linear ? { linear: r.linear } : {}) };
};

const AGENTS = ["claude", "codex", "cursor", "devin"];
const ROLES = ["orchestrator", "worker"];
const ADAPTIVE = ["adaptive-model", "adaptive-agent"];

/** Each role's fixed or adaptive pick, {agent:"", model:""} where it follows Settings. */
const agentsOf = (raw) =>
  Object.fromEntries(
    ROLES.map((r) => {
      const pick = ((raw || {})[r] || {});
      const mode = ADAPTIVE.includes(pick.mode) ? pick.mode : "";
      return [r, { agent: pick.agent || "", model: pick.model || "", ...(mode ? { mode, allowFast: pick.allowFast === true } : {}) }];
    })
  );

/**
 * The fixed or adaptive choice its orchestrator and its new workers use
 * (`agents: {orchestrator, worker}`), applied in place: a role's pick replaces
 * its last, and null or no fixed agent goes back to Settings' default.
 */
function applyAgents(target, patch) {
  if (patch.agents === undefined) return;
  const next = { ...(target.agents || {}), ...checkAgents(patch.agents) };
  for (const role of Object.keys(next)) if (next[role] === null) delete next[role];
  if (Object.keys(next).length) target.agents = next;
  else delete target.agents;
}

/** `agents` as a patch: each role it names mapped to its pick, or null to go back. Throws on anything else. */
function checkAgents(agents) {
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) throw new Error("agents is {orchestrator, worker}");
  const out = {};
  for (const role of ROLES) {
    if (!(role in agents)) continue;
    const raw = agents[role] || {};
    const agent = String(raw.agent || "");
    const model = String(raw.model || "");
    const mode = String(raw.mode || "");
    if (mode && !ADAPTIVE.includes(mode)) throw new Error("mode is adaptive-model or adaptive-agent");
    if (mode === "adaptive-model" && !agent) throw new Error("adaptive-model needs its agent");
    if (mode === "adaptive-agent" && agent) throw new Error("adaptive-agent chooses its agent");
    if (mode && model) throw new Error("an adaptive role chooses its model");
    if (!mode && raw.allowFast !== undefined) throw new Error("allowFast is for an adaptive role");
    if (raw.allowFast !== undefined && typeof raw.allowFast !== "boolean") throw new Error("allowFast is true or false");
    if (!agent && model) throw new Error("a model goes with its agent");
    if (agent && !AGENTS.includes(agent)) throw new Error("agent is claude, codex, cursor, devin or \"\" for the default");
    const key = agent === "claude" ? "model" : "agentModel";
    if (model && require("./store").sanitizeJobOpts({ [key]: model })[key] !== model) throw new Error(`not a model id: ${model}`);
    if (mode) out[role] = { mode, ...(agent ? { agent } : {}), ...(raw.allowFast === true ? { allowFast: true } : {}) };
    else out[role] = !agent ? null : model ? { agent, model } : { agent };
  }
  return out;
}

/**
 * The project's own MCP servers per role, over Settings › Servers' (`mcp`:
 * {orchestrator, worker}, each "all", "none" or server names), applied in
 * place: null or "" for a role goes back to Settings › Servers.
 */
function applyMcp(target, patch) {
  if (patch.mcp === undefined) return;
  const picks = checkMcp(patch.mcp);
  const next = { ...(target.mcp || {}), ...picks };
  for (const role of Object.keys(next)) if (next[role] === null) delete next[role];
  if (Object.keys(next).length) target.mcp = next;
  else delete target.mcp;
}

/** `mcp` as a patch: each role it names mapped to its pick, or null to go back. Throws on anything else. */
function checkMcp(mcp) {
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) throw new Error("mcp is {orchestrator, worker}");
  const { mcpPick } = require("./store");
  const out = {};
  for (const role of ["orchestrator", "worker"]) {
    if (!(role in mcp)) continue;
    const raw = mcp[role];
    if (raw == null || raw === "") out[role] = null;
    else if (!(out[role] = mcpPick(raw))) throw new Error("mcp is all, none or a list of server names, per role");
  }
  return out;
}

/** Relay on or off (kept only when on) and its completion reports (kept only when off), applied in place to the stored object. */
function applyRelay(target, patch) {
  if (patch.relay !== undefined) {
    if (typeof patch.relay !== "boolean") throw new Error("relay is true or false");
    if (patch.relay) target.relay = true;
    else delete target.relay;
  }
  if (patch.reports === undefined) return;
  if (typeof patch.reports !== "boolean") throw new Error("reports is true or false");
  if (patch.reports) delete target.reports;
  else target.reports = false;
}

const failoverOf = (p) => (typeof p.failover === "boolean" ? p.failover : null);

/** Failover on or off for the project's chats, or null to follow Settings, applied in place to the stored object. */
function applyFailover(target, patch) {
  if (patch.failover === undefined) return;
  if (patch.failover !== null && typeof patch.failover !== "boolean") throw new Error("failover is true, false or null to follow Settings");
  if (patch.failover === null) delete target.failover;
  else target.failover = patch.failover;
}

/**
 * The project's heavy commands, one per line or as a list: each is words a
 * command must match (a last `*` takes any arguments after them), at most 20
 * of 200 characters. Empty clears it. Applied in place to the stored object.
 */
function applyHeavy(target, patch) {
  if (patch.heavy === undefined) return;
  const raw = Array.isArray(patch.heavy) ? patch.heavy : String(patch.heavy || "").split("\n");
  const list = [...new Set(raw.map((x) => String(x).trim().replace(/\s+/g, " ")).filter(Boolean))];
  if (list.length > 20 || list.some((x) => x.length > 200)) throw new Error("heavy is at most 20 commands of 200 characters");
  if (list.length) target.heavy = list;
  else delete target.heavy;
}

/**
 * A project's GitHub account ({login, host, name, email}: the route checks it
 * with gh and fills the commit identity) and Linear team key ("WEB"). Empty
 * clears either; "none" takes the project off Linear entirely (no tickets).
 * Applied in place to the stored object.
 */
function applyIdentity(target, patch) {
  if (patch.github !== undefined) {
    const g = patch.github;
    if (g && g.login) target.github = { login: String(g.login), host: String(g.host || "github.com"), name: String(g.name || g.login), email: String(g.email || "") };
    else delete target.github;
  }
  if (patch.linear !== undefined) {
    const key = String(patch.linear || "").trim().toUpperCase();
    if (key && !/^[A-Z][A-Z0-9]{0,9}$/.test(key) && key !== "NONE") throw new Error(`not a Linear team key: ${patch.linear}`);
    if (key === "NONE") target.linear = "none";
    else if (key) target.linear = key;
    else delete target.linear;
  }
}

/**
 * How autonomous workers are in a project (Overview › Projects › Automation). Only
 * "rebase" is on by default: it is already a house rule. Hard limits (no
 * Slack, Linear or new threads; no admin merge) hold whatever these say.
 */
const AUTO = { merge: false, review: false, resolve: false, rebase: true, decide: false };
function automation(raw) {
  const out = { ...AUTO };
  for (const k of Object.keys(AUTO)) if (raw && typeof raw[k] === "boolean") out[k] = raw[k];
  return out;
}
/** Stored form: only what differs from the defaults (undefined when nothing does). */
function packAuto(prev, patch) {
  const next = automation({ ...automation(prev), ...(patch || {}) });
  const diff = Object.fromEntries(Object.keys(AUTO).filter((k) => next[k] !== AUTO[k]).map((k) => [k, next[k]]));
  return Object.keys(diff).length ? diff : undefined;
}

/** Rename Default or point it at another folder (any folder: it needn't be a repo). */
function updateRoot(patch) {
  if (patch.index !== undefined) throw new Error("Default stays first");
  const next = { ...rootPrefs() };
  if (patch.name !== undefined) next.name = String(patch.name).trim().slice(0, 60) || undefined;
  if (patch.auto !== undefined) next.auto = packAuto(next.auto, patch.auto);
  applyRelay(next, patch);
  applyFailover(next, patch);
  applyAgents(next, patch);
  applyMcp(next, patch);
  applyIdentity(next, patch);
  applyHeavy(next, patch);
  if (patch.path !== undefined) {
    const dir = expand(patch.path);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`not a folder: ${dir}`);
    next.path = dir;
  }
  writeJson(ROOT_FILE, next);
  return rootProject();
}

const slug = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "project";

/** Real projects (git checkouts), in sidebar order. */
function read() {
  const all = readJson(FILE, []);
  return Array.isArray(all) ? all.filter((p) => p && p.id && p.path) : [];
}

const write = (all) => writeJson(FILE, all);

const folders = () => read().map((p) => `${p.id}\t${p.path}\t${p.linear === "none" ? "off" : ""}`).join("\n");

const withAuto = (p) => ({ ...p, worktrees: worktrees(p), auto: automation(p.auto), relay: p.relay === true, reports: p.reports !== false, failover: failoverOf(p), agents: agentsOf(p.agents), mcp: p.mcp || {}, heavy: p.heavy || [] });

/** Default first, then every project: what the sidebar and pickers show. */
const withRoot = () => [rootProject(), ...read().map(withAuto)];

function get(id) {
  if (id === DEFAULT) return rootProject();
  const p = read().find((x) => x.id === id);
  return p ? withAuto(p) : null;
}

function add({ path: repo, name }) {
  const dir = path.resolve(String(repo || ""));
  if (!path.isAbsolute(dir) || !fs.existsSync(path.join(dir, ".git"))) throw new Error(`not a git checkout: ${dir}`);
  const all = read();
  const existing = all.find((p) => p.path === dir);
  if (existing) return withAuto(existing);
  let id = slug(name || path.basename(dir));
  while (id === DEFAULT || all.some((p) => p.id === id)) id = `${id}-2`;
  const p = { id, name: String(name || path.basename(dir)).slice(0, 60), path: dir, createdAt: Date.now() };
  write([...all, p]);
  return withAuto(p);
}

function update(id, patch) {
  if (id === DEFAULT) return updateRoot(patch);
  const all = read();
  const p = all.find((x) => x.id === id);
  if (!p) throw new Error(`no such project: ${id}`);
  if (patch.name) p.name = String(patch.name).slice(0, 60);
  applyRelay(p, patch);
  applyFailover(p, patch);
  applyAgents(p, patch);
  applyMcp(p, patch);
  applyIdentity(p, patch);
  applyHeavy(p, patch);
  if (patch.auto !== undefined) {
    const packed = packAuto(p.auto, patch.auto);
    if (packed) p.auto = packed;
    else delete p.auto;
  }
  if (patch.index !== undefined) {
    // An index among the real projects (Default is always first, outside them).
    const to = Math.max(0, Math.min(all.length - 1, Math.floor(Number(patch.index)) || 0));
    all.splice(all.indexOf(p), 1);
    all.splice(to, 0, p);
  }
  write(all);
  return withAuto(p);
}

function remove(id) {
  if (id === DEFAULT) throw new Error("Default can't be removed");
  write(read().filter((p) => p.id !== id));
}

const inside = (dir, root) => !!dir && (dir === root || dir.startsWith(root + path.sep));

/** The project a run belongs to. `meta` is its task meta, when it has one. */
function of(run, meta = {}) {
  const all = read();
  if (run.project === DEFAULT || (run.project && all.some((p) => p.id === run.project))) return run.project;
  const dirs = [meta.repo, meta.worktree, run.opts && run.opts.workdir, ...(run.messages || []).filter((m) => m.workdir).slice(0, 1).map((m) => m.workdir)].filter(Boolean);
  // Worktree folders first: one may sit inside another project's path.
  for (const dir of dirs) {
    const at = path.resolve(dir);
    const hit = all.find((p) => inside(at, worktrees(p))) || all.find((p) => inside(at, p.path));
    if (hit) return hit.id;
  }
  return DEFAULT;
}

/** Run id of a project's orchestrator chat: Default keeps the original id. */
const orchestratorId = (projectId) => (!projectId || projectId === DEFAULT ? "orchestrator" : `orchestrator-${projectId}`);
const isOrchestrator = (runId) => runId === "orchestrator" || String(runId || "").startsWith("orchestrator-");

module.exports = { WORKTREES, worktrees, shield, withRoot, get, add, update, remove, of, folders, rootDir, automation, DEFAULT, orchestratorId, isOrchestrator, FILE, checkMcp, checkAgents };
