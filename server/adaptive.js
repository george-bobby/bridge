/**
 * Adaptive agent, model and effort choices. The pure `pick` (an adaptive
 * role's agent, model and effort) and `effortPick` (every other new worker's
 * effort) take normalized catalog and usage data; `choose` and `effort` use
 * their last cached snapshots, never making a task wait on provider APIs
 * (`choose` warms the next one).
 */

const agents = require("./agents");
const usage = require("./usage");

const ORDER = ["claude", "codex", "cursor", "devin"];
const MODES = ["adaptive-model", "adaptive-agent"];
const LEVELS = agents.EFFORTS;
let snapshots = { catalog: null, usage: null };
let warming = null;

const oneLine = (s) => String(s || "").replace(/\s+/g, " ").trim();
const title = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");

function difficultyOf(text, mode = "") {
  const s = oneLine(text).toLowerCase();
  if (
    mode === "plan" ||
    s.length > 3000 ||
    /\b(architecture|architect|migration|security review|root cause|redesign|refactor|race condition|data loss|breaking change|multi[- ](?:repo|step)|system design)\b/.test(s)
  )
    return 2;
  if (
    s.length <= 500 &&
    /\b(where|which file|what did|status|summary|explain|rename|archive|stop|copy|typo|wording|one line|small|quick)\b/.test(s) &&
    !/\b(build|implement|investigate|debug|fix|test suite|review)\b/.test(s)
  )
    return 0;
  return 1;
}

function tierOf(row) {
  const s = `${row.id || ""} ${row.label || ""} ${row.hint || ""}`.toLowerCase();
  if (/\b(low cost|fastest|simpler tasks)\b|haiku|flash|nano|mini|luna|kimi|glm/.test(s)) return 0;
  if (/\b(high cost|complex work|complex tasks)\b|opus|fable|codex|swe[- .]|composer|ultra/.test(s)) return 2;
  return 1;
}

function relevantWindows(provider, agent, model) {
  const all = (provider && provider.windows) || [];
  if (agent === "claude") {
    const scoped = /opus/i.test(model) ? "weekly-opus" : /sonnet/i.test(model) ? "weekly-sonnet" : "";
    const rows = all.filter((w) => ["session", "weekly", "spend", scoped].includes(w.id));
    return rows.length ? rows : all;
  }
  if (agent === "cursor") {
    const native = /^(auto|composer|cursor)/i.test(model);
    const ids = native ? ["auto", "total", "spend"] : ["api", "total", "spend"];
    const rows = all.filter((w) => ids.includes(w.id));
    return rows.length ? rows : all;
  }
  return all;
}

function capacityOf(provider, agent, model, now) {
  if (!provider || provider.status !== "ok") return { known: false, adjusted: 50, usedPct: null, reset: null, window: null, stale: !!(provider && provider.stale) };
  const rows = relevantWindows(provider, agent, model).filter((w) => w.usedPct != null && Number.isFinite(Number(w.usedPct)));
  if (!rows.length) return { known: false, adjusted: 50, usedPct: null, reset: null, window: null, stale: !!provider.stale };
  const capacity = (window) => {
    const usedPct = Math.max(0, Math.min(100, Number(window.usedPct)));
    const reset = Number(window.resetsAt) || null;
    const left = reset ? reset - now : Infinity;
    const soon = left > 0 && left <= Math.max(6 * 3600_000, Number(window.duration || 0) * 100);
    return { window, usedPct, reset, soon, adjusted: Math.min(100, 100 - usedPct + (soon ? 25 : 0)) };
  };
  // The quota with the least usable headroom constrains the pick. A nearly
  // spent session that resets soon must not hide a tight weekly limit.
  const tight = rows.map(capacity).sort((a, b) => a.adjusted - b.adjusted || b.usedPct - a.usedPct)[0];
  return {
    known: true,
    ...tight,
    stale: !!provider.stale,
  };
}

function targetFor(difficulty, cap) {
  if (!cap.known || cap.soon) return difficulty;
  if (cap.usedPct >= 85) return Math.max(0, difficulty - 2);
  if (cap.usedPct >= 70) return Math.max(0, difficulty - 1);
  return difficulty;
}

function effortFor(target, row, cap) {
  const asked = target === 0 ? "low" : target === 1 ? "medium" : cap.known && cap.adjusted >= 75 ? "max" : "high";
  const offered = (row.efforts || []).filter((e) => LEVELS.includes(e)).sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b));
  if (!offered.length) return "";
  if (offered.includes(asked)) return asked;
  const lighter = offered.filter((e) => LEVELS.indexOf(e) < LEVELS.indexOf(asked));
  return lighter.length ? lighter[lighter.length - 1] : offered[0];
}

function resetWords(at, now) {
  if (!at || at <= now) return "";
  const mins = Math.ceil((at - now) / 60_000);
  if (mins < 60) return `, resets in ${mins}m`;
  const hours = Math.ceil(mins / 60);
  if (hours < 48) return `, resets in ${hours}h`;
  return `, resets in ${Math.ceil(hours / 24)}d`;
}

function capacityWords(cap, now) {
  if (!cap.known) return "capacity unknown";
  const short = cap.window.short || String(cap.window.label || "plan").toLowerCase();
  return `${Math.round(100 - cap.usedPct)}% ${short} left${resetWords(cap.reset, now)}${cap.stale ? ", stale reading" : ""}`;
}

function fallbackPick({ role, fallback, difficulty, providers, now }) {
  const agent = role.mode === "adaptive-model" ? role.agent : fallback.agent || "claude";
  const key = agent === "claude" ? "model" : "agentModel";
  const model = agent === fallback.agent || (!fallback.agent && agent === "claude") ? fallback[key] || "" : "";
  const cap = capacityOf(providers.get(agent), agent, model, now);
  const effort = difficulty === 0 ? "low" : difficulty === 1 ? "medium" : cap.known && cap.adjusted >= 75 ? "max" : "high";
  return { agent, model, effort, fast: false, label: agents.AGENTS[agent].label, modelLabel: model || "Default", capacity: cap };
}

/**
 * Pick from injected snapshots. Usage changes the target model within a locked
 * agent, or the agent too in adaptive-agent mode. A missing reading is neutral.
 */
function pick({ text = "", permissionMode = "", role, fallback = {}, catalog = null, usage: usageData = null, now = Date.now() }) {
  if (!role || !MODES.includes(role.mode)) return null;
  const difficulty = difficultyOf(text, permissionMode);
  const providers = new Map((((usageData || {}).providers) || []).map((p) => [p.id, p]));
  const rows = ((catalog || {}).agents || []).filter((a) => a && a.installed && (role.mode === "adaptive-agent" || a.id === role.agent));
  const choices = [];
  for (const a of rows) {
    for (let i = 0; i < (a.models || []).length; i++) {
      const row = a.models[i];
      if (!row || !row.id || row.id === "auto" || row.deprecated) continue;
      const cap = capacityOf(providers.get(a.id), a.id, row.id, now);
      const target = targetFor(difficulty, cap);
      const tier = tierOf(row);
      const score = 100 - Math.abs(tier - target) * 42 + cap.adjusted * 0.65 + (row.alias || row.group === "Latest" ? 6 : 0) - i * 0.01;
      choices.push({
        agent: a.id,
        model: row.id,
        effort: effortFor(target, row, cap),
        fast: role.allowFast === true && row.fast === true && cap.adjusted >= 70,
        label: a.label || agents.AGENTS[a.id].label,
        modelLabel: row.label || row.id,
        capacity: cap,
        score,
      });
    }
  }
  choices.sort((a, b) => b.score - a.score || ORDER.indexOf(a.agent) - ORDER.indexOf(b.agent) || a.model.localeCompare(b.model));
  const chosen = choices[0] || fallbackPick({ role, fallback, difficulty, providers, now });
  const why = `${["Simple", "Standard", "Complex"][difficulty]} task; ${capacityWords(chosen.capacity, now)}`;
  return { ...chosen, difficulty, why };
}

/**
 * A fixed agent and model's effort for this task, from injected snapshots: the
 * level its difficulty and the agent's plan usage call for, among those the
 * model offers. Null when the model offers none Bridge knows.
 */
function effortPick({ text = "", permissionMode = "", agent = "claude", model = "", catalog = null, usage: usageData = null, now = Date.now() }) {
  const difficulty = difficultyOf(text, permissionMode);
  const provider = (((usageData || {}).providers) || []).find((p) => p.id === agent);
  const cap = capacityOf(provider, agent, model, now);
  const rows = ((((catalog || {}).agents) || []).find((a) => a.id === agent) || {}).models || [];
  // A variant named by its own id (`swe-2-1-max`) runs at the effort it encodes.
  if (model && !rows.some((m) => m.id === model) && rows.some((m) => (m.variants || []).some((v) => v.id === model))) return null;
  const row = model ? rows.find((m) => m.id === model) : null;
  // No row: Claude's `--effort` levels; for Codex's default, what all its models
  // offer (the levels every one has before the catalog is in). Cursor and Devin
  // name effort in the model id, so a model they don't list gets none.
  const shared = rows.length ? LEVELS.filter((e) => rows.every((m) => (m.efforts || []).includes(e))) : ["low", "medium", "high"];
  // A Claude alias listed without levels (the probe failed): what `--effort` takes.
  const efforts = row ? row.efforts || (agent === "claude" ? agents.CLAUDE_EFFORTS : []) : agent === "claude" ? agents.CLAUDE_EFFORTS : agent === "codex" ? shared : [];
  const effort = effortFor(targetFor(difficulty, cap), { efforts }, cap);
  if (!effort) return null;
  const why = `${["Simple", "Standard", "Complex"][difficulty]} task; ${capacityWords(cap, now)}`;
  return { agent, model, effort, label: agents.AGENTS[agent].label, modelLabel: (row && row.label) || model || "Default", capacity: cap, difficulty, why };
}

function setting(run) {
  const projects = require("./projects");
  const project = projects.get(projects.of(run));
  const role = run.kind === "orchestrator" || projects.isOrchestrator(run.runId) ? "orchestrator" : "worker";
  return project && project.agents && project.agents[role];
}

function choose(run, text, { permissionMode = "", fallback = {} } = {}) {
  const role = setting(run);
  if (!role || !MODES.includes(role.mode)) return null;
  const catalog = agents.cachedCatalog() || snapshots.catalog;
  const usageData = usage.cached() || snapshots.usage;
  void warm();
  return pick({ text, permissionMode, role, fallback, catalog, usage: usageData });
}

/** A new worker's effort on its fixed agent and model, from the snapshots the
 *  app's model picker and plan usage already fetched (none: neutral). */
function effort(text, { permissionMode = "", agent = "claude", model = "" } = {}) {
  const catalog = agents.cachedCatalog() || snapshots.catalog;
  const usageData = usage.cached() || snapshots.usage;
  return effortPick({ text, permissionMode, agent, model, catalog, usage: usageData });
}

function opts(chosen, own = {}) {
  if (!chosen) return {};
  const key = chosen.agent === "claude" ? "model" : "agentModel";
  return {
    agent: chosen.agent,
    [key]: chosen.model,
    ...(own.effort === undefined ? { effort: chosen.effort } : {}),
    ...(own.fast === undefined && chosen.fast !== undefined ? { fast: chosen.fast } : {}),
  };
}

function event(chosen) {
  if (!chosen) return "";
  const effort = chosen.effort ? ` · ${title(chosen.effort)}` : "";
  const fast = chosen.fast ? " · Fast" : "";
  return `Adaptive: **${chosen.label} · ${chosen.modelLabel}${effort}${fast}** — ${chosen.why}`;
}

async function warm() {
  if (warming) return warming;
  warming = Promise.allSettled([agents.catalog(), usage.all()])
    .then(([catalog, usageResult]) => {
      if (catalog.status === "fulfilled") snapshots.catalog = catalog.value;
      if (usageResult.status === "fulfilled") snapshots.usage = usageResult.value;
    })
    .finally(() => {
      warming = null;
    });
  return warming;
}

module.exports = { MODES, difficultyOf, relevantWindows, pick, effortPick, choose, effort, opts, event, setting, warm };
