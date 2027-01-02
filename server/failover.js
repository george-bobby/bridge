/**
 * Failover: a chat whose agent's plan is nearly or fully spent moves to the
 * next agent in Settings' order (harness `failoverOrder`) that is installed,
 * signed in, not near its own limit and hasn't hit one here in the last hour.
 * Orchestrators always do; every other chat when its project's `failover`,
 * else Settings' (harness `failover`), is on.
 *
 * The switch is made as a turn starts (`before`, from jobs.launch), so never
 * mid-turn: on a nearly spent agent, or one that just hit its limit (`after`,
 * from the failed turn's end, marks it and says whether anyone can take over;
 * the caller resumes the turn, whose launch switches).
 */

const agents = require("./agents");
const usage = require("./usage");
const adaptive = require("./adaptive");
const projects = require("./projects");
const store = require("./store");
const tasks = require("./tasks");
const relay = require("./relay");
const bus = require("./bus");
const { agentMode, modeMove } = require("./session");

const ORDER = ["claude", "cursor", "codex", "devin"];
const NEAR_PCT = 95;
const NEAR_MS = 30 * 60_000;
const LIMITED_MS = 60 * 60_000;
const limited = new Map(); // agent -> when it last hit a usage limit here

const label = (a) => agents.AGENTS[a].label;

/** When a window runs out at its current pace, if before it resets (the app's UsageWindow.runsOut). */
function runsOut(w, now) {
  const used = Number(w.usedPct);
  const reset = Number(w.resetsAt);
  const duration = Number(w.duration) * 1000;
  if (!(used > 0 && used < 100) || !reset || !duration) return null;
  const elapsed = duration - (reset - now);
  if (elapsed <= 600_000) return null;
  const eta = now + (100 - used) / (used / elapsed);
  return eta < reset ? eta : null;
}

const minutes = (ms) => (ms < 3600_000 ? `${Math.max(1, Math.ceil(ms / 60_000))}m` : `${Math.ceil(ms / 3600_000)}h`);

/** A usage window of `agent`'s plan that is nearly spent for `model`, in words; null when none is (or nothing is known). */
function nearly(provider, agent, model = "", now = Date.now()) {
  if (!provider || provider.status !== "ok") return null;
  const rows = adaptive.relevantWindows(provider, agent, model).filter((w) => w.usedPct != null && Number.isFinite(Number(w.usedPct)));
  let out = null;
  for (const w of rows) {
    const used = Number(w.usedPct);
    if (used >= NEAR_PCT) {
      if (!out || out.used < used) out = { window: w, used, words: `${label(agent)}'s ${w.label} limit is ${Math.floor(used)}% used` };
      continue;
    }
    const eta = runsOut(w, now);
    if (eta && eta - now <= NEAR_MS && !out) out = { window: w, used, words: `${label(agent)}'s ${w.label} limit runs out in ${minutes(eta - now)} at this pace` };
  }
  return out && { window: out.window, words: out.words };
}

const SIGNED_OUT = /not signed in|login rejected|login has expired|sign in again/i;
const signedOut = (provider) => !!provider && provider.status === "unavailable" && SIGNED_OUT.test(provider.reason || "");
const recent = (marks, agent, now) => now - (marks.get(agent) || 0) < LIMITED_MS;

/** Why `agent` should hand over now (it hit a limit here lately, or is nearly spent), or null. */
function trigger({ agent, model = "", usage: u = null, limited: marks = limited, now = Date.now() }) {
  if (recent(marks, agent, now)) return { why: `${label(agent)} hit its usage limit` };
  const hit = nearly(((u || {}).providers || []).find((p) => p.id === agent), agent, model, now);
  return hit && { why: hit.words };
}

/**
 * The first agent in `order` after `from` that can take over: installed (when
 * the catalog is known), not signed out, not nearly spent and not limited here
 * lately. Unknown usage is neutral. Null when none can.
 */
function next({ from, order = ORDER, catalog = null, usage: u = null, limited: marks = limited, now = Date.now() }) {
  const providers = new Map((((u || {}).providers) || []).map((p) => [p.id, p]));
  for (const a of normalize(order)) {
    if (a === from) continue;
    const row = catalog && (catalog.agents || []).find((x) => x.id === a);
    if (catalog && !(row && row.installed)) continue;
    const p = providers.get(a);
    if (signedOut(p) || nearly(p, a, "", now) || recent(marks, a, now)) continue;
    return { agent: a };
  }
  return null;
}

/** An order as every agent once: the ones named first, in their order, then the rest. */
function normalize(order) {
  const named = (Array.isArray(order) ? order : []).map(String).filter((a, i, all) => ORDER.includes(a) && all.indexOf(a) === i);
  return [...named, ...ORDER.filter((a) => !named.includes(a))];
}

const isOrchestrator = (run) => run.kind === "orchestrator" || projects.isOrchestrator(run.runId);

/** Whether a chat fails over: an orchestrator always; any other when its project says so, else Settings. */
function applies(run, config = store.readConfig()) {
  if (isOrchestrator(run)) return true;
  const p = projects.get(projects.of(run));
  if (p && typeof p.failover === "boolean") return p.failover;
  return !!((config && config.harness) || {}).failover;
}

/** Pin a chat (not an orchestrator) to `to` with its own default model, as the agent route does. Returns the agent it was on and the event line's words for its mode's move (session.modeMove). */
function pin(run, to, model = "", config = store.readConfig()) {
  const before = store.jobOpts(config, run).agent || "claude";
  const mode = agentMode(run, before, to);
  const move = modeMove(run, before, to, mode);
  run.opts = { ...run.opts, agent: to, ...(mode ? { permissionMode: mode } : {}) };
  if (to === "claude") {
    delete run.opts.agentModel;
    if (model) run.opts.model = model;
  } else run.opts.agentModel = model || "";
  return { before, move };
}

/** The agent's own reading and the catalog for the next launch, when they're missing or stale (only the agent in use: no other plan's API is asked). */
function warm(agent) {
  void usage.provider(agent).catch(() => null);
  if (!agents.cachedCatalog()) void agents.catalog().catch(() => null);
}

/**
 * As a turn starts (jobs.launch, `opts` its resolved options): the agent to
 * switch to, or null. Made on `run` in place (the launch saves it): a worker's
 * pin, a fixed orchestrator's project pick (an adaptive one only for this
 * turn), the chat's event line, Activity, and a ride-along note for the
 * orchestrator when relay covers the worker. From cached readings only.
 */
function before(run, opts, config = store.readConfig()) {
  if (!applies(run, config)) return null;
  const from = opts.agent || "claude";
  const u = usage.cached();
  warm(from);
  const hit = trigger({ agent: from, model: from === "claude" ? opts.model : opts.agentModel, usage: u });
  if (!hit) return null;
  const to = next({ from, order: ((config || {}).harness || {}).failoverOrder, catalog: agents.cachedCatalog(), usage: u });
  if (!to) return null;
  let text = `Switched from ${label(from)} to ${label(to.agent)}: ${hit.why}`;
  let adaptiveTurn = false;
  if (isOrchestrator(run)) {
    const id = run.project || projects.of(run);
    const project = projects.get(id);
    adaptiveTurn = !!(project && project.agents.orchestrator.mode);
    if (!adaptiveTurn) {
      projects.update(id, { agents: { orchestrator: { agent: to.agent } } });
      bus.broadcast("projects", { projects: projects.withRoot() });
    }
    const mode = agentMode(run, from, to.agent);
    text += modeMove(run, from, to.agent, mode);
    if (mode) run.opts = { ...run.opts, permissionMode: mode };
  } else text += pin(run, to.agent, "", config).move;
  store.appendMessage(run, { role: "event", phase: "agent", text });
  tasks.appendEvent({ taskId: run.runId, name: "failover", text, agent: from, to: to.agent });
  if (!isOrchestrator(run)) tell(run, text);
  return { agent: to.agent, text, adaptive: adaptiveTurn };
}

/** Relay on, the worker's orchestrator hears of it with its next turn (none of its own). */
function tell(run, text) {
  const id = projects.of(run);
  if (!relay.covers(tasks.readMeta(run.runId), projects.get(id))) return;
  const title = (tasks.readMeta(run.runId) || {}).title || run.runId;
  require("./jobs").ride(projects.orchestratorId(id), `[harness] FAILOVER ${run.runId} (${title}): ${text}. Nothing to do.`, `failover:${run.runId}`);
}

/**
 * A turn on `agent` ended on its usage limit: marked, so no chat fails over
 * to it for an hour and the next launch here switches. The agent that can
 * take over (catalog and usage read fresh for the candidates), or null, when
 * the chat fails over at all.
 */
async function after(run, agent, config = store.readConfig()) {
  limited.set(agent, Date.now());
  if (!applies(run, config)) return null;
  const catalog = await agents.catalog().catch(() => null);
  for (const a of normalize(((config || {}).harness || {}).failoverOrder)) {
    if (a === agent) continue;
    const p = await usage.provider(a, { refresh: true }).catch(() => null);
    const found = next({ from: agent, order: [a], catalog, usage: usage.cached(), now: Date.now() });
    if (found && found.agent === a) return { agent: a, provider: p };
  }
  return null;
}

module.exports = { ORDER, NEAR_PCT, nearly, trigger, next, normalize, applies, pin, before, after, limited, label };
