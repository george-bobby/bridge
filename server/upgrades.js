/**
 * Agent updates (Settings › Agents): the version of each agent Bridge runs,
 * whether a newer one is out, and putting it in.
 *
 * The binary Bridge runs (agents.AGENTS[id].bin() on the children's PATH),
 * resolved to its real path, says how it was installed and so how it updates:
 *   - vendor: the agent's own channel and updater (Claude's native build,
 *     Codex's standalone install, cursor-agent, Devin's curl-bash install):
 *     `<bin> update`, the newest at once, as the CLI's own background updater
 *     would.
 *   - npm: a global npm install. The npm beside its node installs one exact
 *     version, the newest release at least a week old (a bad publish is
 *     usually pulled within days), through your own npm config and registry.
 *   - brew: Homebrew. Offered, never put in on its own.
 *   - other: an editor's bundled copy, another product's, the test stub:
 *     shown, not updated.
 * The latest version is read without installing anything: npm view, the
 * vendor's release file (Claude's channel, Codex's GitHub release, Devin's
 * manifest), `cursor-agent about`, `brew info`.
 *
 * An update waits until its agent has nothing live in Bridge (no turn, no
 * process kept open for background work); while it installs, that agent's
 * new turns wait (jobs.pause) and then start on the new binary. Bridge's
 * server never restarts for it: every turn starts the agent by path.
 *
 * On its own (only the server on Bridge's own data folder: never a scratch
 * one, a test's or the demo): a check 2 minutes after boot and every 6 hours,
 * then, with the harness's `agentUpdates` on (the default), the updates an
 * agent's own settings don't opt out of (Claude DISABLE_AUTOUPDATER or
 * autoUpdates false, Codex check_for_update_on_startup = false, Devin
 * auto_update false). State lives in data/upgrades.json.
 *
 * Restart (`restart`): every chat on one agent loads again what the agent
 * reads at start (MCP servers, its settings file, plugins, skills), the
 * other agents' chats untouched. Its new turns wait (jobs.pause), its live
 * processes stop (turns, and those kept open for background work), and each
 * interrupted turn is resumed in its own session (harness.resume), as after
 * a server restart. A change Bridge makes to what an agent loads (`changed`:
 * MCP servers, plugins, skills added or removed, its settings file, a token
 * saver) marks it `stale` while a process from before that change still runs.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const env = require("./env");
const bus = require("./bus");
const { readJson, writeJson } = require("./text");

const FILE = path.join(env.dataDir, "upgrades.json");
const DAY = 24 * 3600_000;
const MIN_AGE = 7 * DAY;
const EVERY = 6 * 3600_000;
const FIRST = 2 * 60_000;
const CHECK_MS = 30_000;
const RUN_MS = 5 * 60_000;

const NPM = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex" };
const VENDOR = { claude: /\/share\/claude\/versions\//, codex: /\/packages\/standalone\//, cursor: /\/cursor-agent\/versions\//, devin: /\/_versions\/[^/]+\/bin\/devin$/ };
const URLS = {
  claude: (channel) => `https://downloads.claude.ai/claude-code-releases/${channel}`,
  codex: "https://api.github.com/repos/openai/codex/releases/latest",
  devin: "https://static.devin.ai/cli/current/manifest.json",
};
const VERSION = /^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.]+)?$/;

const agents = () => require("./agents");
const jobs = () => require("./jobs");
const tilde = (p) => (p.startsWith(os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);

/* ------------------------------------------------------------- versions */

const parts = (v) => String(v).split("-")[0].split(".").map(Number);
/** Version order: the numbers before any "-" (Cursor's 2026.12.23-045d656 by its date). */
function cmp(a, b) {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The version in a `--version` line: "2.1.332 (Claude Code)", "codex-cli 0.172.0", "devin 3000.18.13 (ff41…)". */
const versionIn = (text) => (String(text || "").match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?/) || [""])[0];

/**
 * What an npm install updates to: the newest release (no prerelease, not
 * past `latest`) published at least a week before `now`. `waits` is a newer
 * one still too young, with when it may go in.
 */
function pickNpm(info, now = Date.now()) {
  const latest = String((info["dist-tags"] || {}).latest || "");
  const time = info.time || {};
  const ok = Object.keys(time).filter((v) => /^\d+\.\d+\.\d+$/.test(v) && (!latest || cmp(v, latest) <= 0));
  const old = ok.filter((v) => now - Date.parse(time[v]) >= MIN_AGE).sort(cmp);
  const target = old[old.length - 1] || "";
  const waits = latest && cmp(latest, target) > 0 ? { version: latest, at: Date.parse(time[latest]) + MIN_AGE } : null;
  return { latest, target, waits };
}

/* -------------------------------------------------------------- installs */

const runs = (p) => {
  try {
    return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true);
  } catch {
    return false;
  }
};
/** A bare command name as the children's PATH finds it. */
const which = (bin) => (bin.includes("/") ? (runs(bin) ? bin : "") : env.childPath().split(":").filter((d) => path.isAbsolute(d)).map((d) => path.join(d, bin)).find(runs) || "");

/** How `id` is installed here: { kind, bin, real, via, note, … } (header comment). */
function install(id) {
  const bin = which(agents().AGENTS[id].bin());
  if (!bin) return { kind: "none" };
  let real = bin;
  try {
    real = fs.realpathSync(bin);
  } catch {}
  const at = { bin, real };
  const pkg = NPM[id];
  const m = pkg && real.indexOf(`/lib/node_modules/${pkg}/`);
  if (pkg && m > 0) {
    const prefix = real.slice(0, m);
    const npm = path.join(prefix, "bin", "npm");
    if (!runs(npm)) return { ...at, kind: "other", note: `No npm beside the Node it was installed with (${tilde(prefix)}), so Bridge can't update it` };
    return { ...at, kind: "npm", via: "npm", prefix, npm, pkg };
  }
  const brew = real.match(/\/(Caskroom|Cellar)\/([^/]+)\//);
  if (brew) return { ...at, kind: "brew", via: "Homebrew", cask: brew[1] === "Caskroom", name: brew[2] };
  if (/\/extensions\/[^/]+\//.test(real)) return { ...at, kind: "other", note: "Updates with the editor extension it came with" };
  if (VENDOR[id].test(real)) {
    if (id === "devin") {
      let dist = "curl-bash";
      try {
        dist = fs.readFileSync(path.join(path.dirname(path.dirname(real)), "distribution"), "utf8").trim() || dist;
      } catch {}
      if (dist !== "curl-bash") return { ...at, kind: "other", note: "Updates through the app it came with" };
    }
    return { ...at, kind: "vendor", via: "" };
  }
  return { ...at, kind: "other", note: "Installed in a way Bridge doesn't update: update it where it came from" };
}

/** A command's answer, never thrown; stdin is closed, so a question can't hang it. */
function sh(bin, args, { timeout = CHECK_MS, extra = {} } = {}) {
  return new Promise((resolve) => {
    let hard = null;
    let settled = false;
    const end = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      resolve(r);
    };
    try {
      const child = execFile(bin, args, { timeout, maxBuffer: 16e6, cwd: os.homedir(), env: env.childEnv(extra) }, (err, stdout, stderr) =>
        end({ ok: !err, timedOut: !!(err && err.killed), stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? err.message : "" }),
      );
      child.stdin.end();
      // The timeout only sends SIGTERM: one that ignores it is killed, so an update never holds its agent's turns for good.
      hard = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        end({ ok: false, timedOut: true, stdout: "", stderr: "", error: "killed: it ignored its timeout" });
      }, timeout + 5000);
      hard.unref();
    } catch (e) {
      end({ ok: false, stdout: "", stderr: "", error: e.message });
    }
  });
}

/** The words a failed command left, its log prefixes cut: what the row says. */
function words(r, what) {
  if (r.timedOut) return `${what} didn't finish in ${Math.round(RUN_MS / 60_000)} minutes`;
  const out = `${r.stderr}\n${r.stdout}`;
  if (/\bE403\b|403 Forbidden/.test(out)) return "npm's registry refused it (403)";
  if (/\bE404\b|404 Not Found/.test(out)) return "npm's registry doesn't have it (404)";
  if (/\bEACCES\b|permission denied/i.test(out)) return "no permission to write where it's installed";
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network/i.test(out)) return "no connection: is this Mac online?";
  const last = out.split("\n").map((l) => l.replace(/^\s*(npm (error|ERR!)|error:?|Error:?)\s*/i, "").trim()).filter(Boolean).pop();
  return (last || r.error || `${what} failed`).slice(0, 200);
}

async function fetchText(url) {
  const host = new URL(url).host;
  let r;
  try {
    r = await fetch(url, { headers: { accept: "application/json, text/plain", "user-agent": "bridge" }, signal: AbortSignal.timeout(CHECK_MS) });
  } catch {
    throw new Error(`${host} didn't answer: is this Mac online?`);
  }
  if (!r.ok) throw new Error(`${host} answered ${r.status}`);
  return r.text();
}

const json = (text, what) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} didn't answer in JSON`);
  }
};

/** An agent's own config file, parsed; {} when missing or unreadable. */
function ownConfig(agent) {
  const customize = require("./customize");
  try {
    const { file, format } = customize.configFile(agent);
    const text = fs.readFileSync(file, "utf8");
    if (format === "toml") return require("./toml").parse(text);
    return JSON.parse(format === "jsonc" ? customize.blankComments(text) : text) || {};
  } catch {
    return {};
  }
}

/** Why an agent's own settings say no: { off } updates at all, { manual } only on request. */
function optOut(id) {
  const c = ownConfig(id);
  if (id === "claude") {
    const e = { ...(c.env || {}), ...process.env };
    if (e.DISABLE_UPDATES) return { off: "Updates are turned off by your administrator (DISABLE_UPDATES)" };
    if (e.DISABLE_AUTOUPDATER || c.autoUpdates === false) return { manual: "Claude's own auto-update is off, so Bridge only offers it" };
  }
  if (id === "codex" && c.check_for_update_on_startup === false) return { manual: "Codex's update check is off (check_for_update_on_startup), so Bridge only offers it" };
  if (id === "devin" && c.auto_update === false) return { manual: "Devin's auto_update is off, so Bridge only offers it" };
  return {};
}

/** The newest version for `inst`: { latest, target, waits }; `target` is what Update puts in. */
async function latest(id, inst) {
  if (inst.kind === "npm") {
    const r = await sh(inst.npm, ["view", inst.pkg, "dist-tags", "time", "--json"], { extra: { PATH: `${path.join(inst.prefix, "bin")}:${env.childPath()}` } });
    if (!r.ok) throw new Error(`npm view ${inst.pkg}: ${words(r, "npm view")}`);
    return pickNpm(json(r.stdout, "npm view"));
  }
  if (inst.kind === "brew") {
    const brew = which("brew");
    if (!brew) throw new Error("brew isn't on Bridge's PATH");
    const r = await sh(brew, ["info", "--json=v2", inst.cask ? "--cask" : "--formula", inst.name]);
    if (!r.ok) throw new Error(`brew info ${inst.name}: ${words(r, "brew info")}`);
    const j = json(r.stdout, "brew info");
    const v = inst.cask ? String(((j.casks || [])[0] || {}).version || "").split(",")[0] : String((((j.formulae || [])[0] || {}).versions || {}).stable || "");
    return { latest: v, target: v, waits: null };
  }
  if (id === "claude") {
    const channel = ownConfig("claude").autoUpdatesChannel === "stable" ? "stable" : "latest";
    const v = (await fetchText(URLS.claude(channel))).trim();
    return { latest: v, target: v, waits: null };
  }
  if (id === "codex") {
    const v = String(json(await fetchText(URLS.codex), "GitHub").tag_name || "").replace(/^[^\d]*/, "");
    return { latest: v, target: v, waits: null };
  }
  if (id === "devin") {
    const v = String(json(await fetchText(URLS.devin), "Devin's release manifest").version || "");
    return { latest: v, target: v, waits: null };
  }
  // Cursor says it itself, through its own login.
  const r = await sh(inst.bin, ["about", "--format", "json"]);
  if (!r.ok) throw new Error(`cursor-agent about: ${words(r, "cursor-agent about")}`);
  const j = json(r.stdout, "cursor-agent about");
  if (j.latestStatus === "disabled") return { latest: "", target: "", waits: null, off: "Cursor's updates are turned off for this install" };
  if (j.latestStatus === "unavailable") throw new Error("Cursor couldn't say what its latest version is");
  const v = String(j.latestVersion || "");
  return { latest: v, target: j.latestStatus === "update_available" ? v : String(j.cliVersion || v), waits: null };
}

/** The command that puts `target` in, as [bin, args, extra env]. */
function command(id, inst, target) {
  if (inst.kind === "npm") {
    if (!/^\d+\.\d+\.\d+$/.test(target)) throw new Error(`"${target}" isn't a version npm can install`);
    return [inst.npm, ["install", "-g", `${inst.pkg}@${target}`], { PATH: `${path.join(inst.prefix, "bin")}:${env.childPath()}` }];
  }
  if (inst.kind === "brew") return [which("brew") || "brew", ["upgrade", inst.cask ? "--cask" : "--formula", inst.name], {}];
  // So the update never starts Devin's daemon.
  if (id === "devin") return [inst.bin, ["update", "--process-model", "in-process"], {}];
  return [inst.bin, ["update"], {}];
}

/* ------------------------------------------------------------------ state */

const NAMES = ["claude", "codex", "cursor", "devin"];
const saved = readJson(FILE, {}) || {};
let checkedAt = Number(saved.checkedAt) || 0;
const rows = new Map(NAMES.map((id) => [id, { id, ...((saved.agents || {})[id] || {}), state: "" }]));
const want = new Map(); // id -> asked automatically: put in once nothing of the agent's is live
const changes = new Map(); // id -> { at, what: Set } since its live processes started
let timer = null;
let pumping = null;
let watching = false;

const KEEP = ["installed", "version", "kind", "via", "note", "manual", "latest", "target", "waits", "checkedAt", "error", "failed", "updated", "daemon", "restarted"];
function save() {
  const agentsOut = Object.fromEntries([...rows].map(([id, r]) => [id, Object.fromEntries(KEEP.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]))]));
  writeJson(FILE, { checkedAt, agents: agentsOut });
}

const autoOn = () => require("./store").readConfig().harness.agentUpdates !== false;

/** A row as the app shows it. */
function shown(r) {
  const label = agents().AGENTS[r.id].label;
  const newer = !!(r.installed && r.target && r.version && cmp(r.target, r.version) > 0) || (r.id === "cursor" && !!r.target && r.target !== r.version && !!r.installed);
  const live = r.state === "waiting" ? jobs().liveAgents().filter((a) => a === r.id).length : 0;
  return { id: r.id, label, installed: !!r.installed, version: r.version || "", via: r.via || "", kind: r.kind || "", note: r.note || "", manual: r.manual || "", latest: r.latest || "", target: r.target || "", newer: newer && r.kind !== "other", waits: r.waits && r.version && cmp(r.waits.version, r.version) > 0 ? r.waits : null, checkedAt: r.checkedAt || 0, state: r.state || "", live, error: r.error || "", failed: r.failed || "", updated: r.updated || null, daemon: r.daemon || "", restarted: r.restarted || null, stale: stale(r.id) };
}

/** What changed since `id`'s oldest live process started, and how many chats run from before it; null once none does. */
function stale(id) {
  const c = changes.get(id);
  if (!c) return null;
  const old = jobs().live(id).filter((j) => j.startedAt < c.at).length;
  if (!old) {
    changes.delete(id);
    return null;
  }
  return { what: [...c.what], chats: old };
}

const SHARED = { shared: ["codex", "cursor", "devin"] };
/**
 * Bridge changed what `agent` loads at start ("MCP servers", "plugins",
 * "skills", "settings file", "token savers"): its processes from before
 * then run the old setup until they end or it restarts. "shared" is the
 * folder Codex, Cursor and Devin all read.
 */
function changed(agent, what) {
  if (env.demo) return;
  const marked = (SHARED[agent] || [agent]).filter((id) => NAMES.includes(id) && jobs().live(id).length);
  if (!marked.length) return;
  for (const id of marked) {
    const c = changes.get(id) || { at: 0, what: new Set() };
    c.at = Date.now();
    c.what.add(what);
    changes.set(id, c);
  }
  // A process ending may be the last from before: the row says so then.
  if (!watching) {
    watching = true;
    jobs().events.on("end", () => changes.size && setImmediate(announce));
  }
  announce();
}

function view() {
  if (env.demo) return require("./demo").upgrades();
  return { on: autoOn(), checkedAt, agents: NAMES.map((id) => shown(rows.get(id))) };
}

const announce = () => bus.broadcast("upgrades", view());

/** Read one agent's installed and latest versions; nothing is installed. */
async function checkOne(id) {
  const r = rows.get(id);
  if (["updating", "checking", "restarting"].includes(r.state)) return;
  r.state = "checking";
  announce();
  const inst = install(id);
  try {
    if (inst.kind === "none") Object.assign(r, { installed: false, version: "", kind: "", via: "", note: "", latest: "", target: "", waits: null });
    else {
      const v = versionIn((await sh(inst.bin, ["--version"], { timeout: 10_000 })).stdout);
      const no = optOut(id);
      Object.assign(r, { installed: !!v, version: v, kind: inst.kind, via: inst.via || "", note: inst.note || no.off || "", manual: inst.kind === "brew" ? "Homebrew installs are only offered, never put in on their own" : no.manual || "" });
      if (no.off) Object.assign(r, { kind: "other" });
      if (v && r.kind !== "other") {
        const l = await latest(id, inst);
        if (l.off) Object.assign(r, { kind: "other", note: l.off });
        if (l.target && !VERSION.test(l.target)) throw new Error(`the latest version reads "${String(l.target).slice(0, 40)}", which isn't a version`);
        Object.assign(r, { latest: l.latest, target: l.target, waits: l.waits });
      } else Object.assign(r, { latest: "", target: "", waits: null });
    }
    if (r.failed === "check") Object.assign(r, { error: "", failed: "" });
  } catch (e) {
    Object.assign(r, { error: String(e.message || e).slice(0, 240), failed: "check" });
  }
  r.checkedAt = Date.now();
  // A restart that started meanwhile keeps its own state.
  if (r.state === "checking") r.state = want.has(id) ? "waiting" : "";
  save();
  announce();
}

/** Check `id`, or every agent. */
async function check(id) {
  if (env.demo) return view();
  await Promise.all((id ? [id] : NAMES).map(checkOne));
  if (!id) checkedAt = Date.now();
  save();
  announce();
  return view();
}

/** Ask for `id`'s update, or every agent's that has one: it goes in once the agent has nothing live. */
function request(id, { auto = false } = {}) {
  if (env.demo) return require("./demo").upgrades("install", id);
  for (const a of id ? [id] : NAMES) {
    const s = shown(rows.get(a));
    if (!s.newer || (auto && s.manual) || s.state === "updating" || s.state === "restarting") continue;
    want.set(a, auto && (want.has(a) ? want.get(a) : true));
    rows.get(a).state = "waiting";
  }
  announce();
  pump();
  return view();
}

/** Look every few seconds while an update waits for its agent's turns. */
function pump() {
  tick();
  if (!want.size) {
    clearInterval(pumping);
    pumping = null;
  } else if (!pumping) {
    pumping = setInterval(pump, 5000);
    pumping.unref();
  }
}

/** Put in what was asked for, for each agent with nothing live now. */
function tick() {
  const live = new Set(jobs().liveAgents());
  for (const [id, auto] of [...want]) {
    // An automatic one goes only while Bridge's switch and the agent's own settings still allow it.
    const no = auto ? optOut(id) : {};
    if (auto && (!autoOn() || no.off || no.manual)) {
      want.delete(id);
      // Only the request's own state: a check or a restart under way keeps its own.
      if (rows.get(id).state === "waiting") rows.get(id).state = "";
      announce();
      continue;
    }
    if (!live.has(id) && !["updating", "checking", "restarting"].includes(rows.get(id).state)) put(id, auto);
  }
}

async function put(id, auto) {
  const r = rows.get(id);
  want.delete(id);
  const inst = install(id);
  const from = r.version;
  const target = r.target;
  let cmd;
  try {
    cmd = command(id, inst, target);
  } catch (e) {
    Object.assign(r, { error: e.message, failed: "update", state: "" });
    return announce();
  }
  r.state = "updating";
  announce();
  // No new turn of this agent starts until the new binary is in place.
  jobs().pause(id, true);
  let res;
  try {
    res = await sh(cmd[0], cmd[1], { timeout: RUN_MS, extra: cmd[2] });
  } finally {
    jobs().pause(id, false);
  }
  const now = versionIn((await sh(inst.bin, ["--version"], { timeout: 10_000 })).stdout);
  const label = agents().AGENTS[id].label;
  if (!res.ok || !now || now === from) {
    const why = res.ok ? `it ran, but ${label} is still ${now || from}` : words(res, path.basename(cmd[0]) + " " + cmd[1][0]);
    Object.assign(r, { error: why, failed: "update", state: "" });
    console.log(`[upgrades] ${label} ${from} → ${target} failed: ${why}`);
  } else {
    Object.assign(r, { version: now, error: "", failed: "", state: "", updated: { from, to: now, at: Date.now(), auto: !!auto }, daemon: id === "devin" ? await devinDaemon(inst, now) : "" });
    console.log(`[upgrades] ${label} ${from} → ${now}${auto ? " (automatic)" : ""}`);
    agents().catalog({ refresh: true }).catch(() => {});
  }
  save();
  announce();
}

/**
 * Restart `id` for every chat on it: hold its new turns, stop its live
 * processes, and once they're gone resume each interrupted turn in its own
 * session; turns of other agents never wait. Its catalog (models, slash
 * commands, skills) is read again too.
 */
async function restart(id) {
  if (env.demo) return require("./demo").upgrades("restart", id);
  const r = rows.get(id);
  const label = agents().AGENTS[id].label;
  if (r.state === "updating" || r.state === "restarting") throw new Error(`${label} is ${r.state} already`);
  r.state = "restarting";
  announce();
  const j = jobs();
  const store = require("./store");
  j.pause(id, true);
  const live = j.live(id);
  let resumed = 0;
  try {
    for (const x of live) {
      j.stop(x.runId, { keepQueue: true, restart: true });
      const run = store.loadRun(x.runId);
      if (!run) continue;
      const msg = store.appendMessage(run, { role: "event", phase: "restart", text: x.inTurn ? `Stopped to restart ${label}: it picks up in the same session` : `${label} restarted: its background work stopped` });
      store.saveRun(run);
      bus.broadcast("message", { runId: x.runId, message: msg });
    }
    for (let i = 0; i < 150 && j.live(id).length; i++) await new Promise((ok) => setTimeout(ok, 100));
    agents().forgetProbes();
    agents().catalog({ refresh: true }).catch(() => {});
    // Each turn carries on in its own session: queued while held, it goes with the rest once let go.
    // A chat with a message already waiting carries on with that instead.
    for (const x of live.filter((y) => y.inTurn && !j.isRunning(y.runId) && !j.pendingCount(y.runId))) {
      try {
        await require("./harness").resume(x.runId, { note: `${label} was restarted` });
        resumed++;
      } catch (e) {
        console.log(`[upgrades] ${label} restart: ${x.runId} not resumed: ${e.message}`);
        // Said in its chat too: the restart's count says how many went on, this says which didn't.
        const run = store.loadRun(x.runId);
        if (run) {
          const msg = store.appendMessage(run, { role: "event", phase: "restart", text: `Not resumed after restarting ${label} (${e.message}): resume it from here` });
          store.saveRun(run);
          bus.broadcast("message", { runId: x.runId, message: msg });
        }
      }
    }
  } finally {
    j.pause(id, false);
    changes.delete(id);
    Object.assign(r, { state: want.has(id) ? "waiting" : "", restarted: { at: Date.now(), stopped: live.length, resumed } });
    console.log(`[upgrades] ${label} restarted: ${live.length} stopped, ${resumed} resumed`);
    save();
    announce();
    // An update that waited for this agent's turns can go now.
    pump();
  }
  return view();
}

/** Devin's own daemon (your terminal's `devin`, never Bridge's turns) keeps the old version
 *  until it restarts: restarted only when it holds no sessions. "" when none runs or it's on
 *  `now` already. Its status reads "devin daemon 3000.18.2+b22f… running (pid 52662), 0 sessions loaded". */
async function devinDaemon(inst, now) {
  const st = await sh(inst.bin, ["daemon", "status"]);
  const out = `${st.stdout}\n${st.stderr}`;
  const on = out.match(/devin daemon (\S+?)(?:\+\S*)? running/i);
  if (!on || on[1] === now) return "";
  const n = out.match(/(\d+)\s+sessions?\b/i);
  if (n && Number(n[1]) === 0 && (await sh(inst.bin, ["daemon", "restart"])).ok) return "restarted";
  return "keeps";
}

/** The automatic check and updates, on the server that runs on Bridge's own data folder only. */
function start() {
  if (timer || env.demo || env.dataDir !== path.resolve(__dirname, "..", "data")) return;
  const due = () => {
    if (Date.now() - checkedAt < EVERY) return;
    checkedAt = Date.now();
    check().then(() => autoOn() && request("", { auto: true }), () => {});
  };
  setTimeout(() => {
    checkedAt = Math.min(checkedAt, Date.now() - EVERY);
    due();
    timer = setInterval(due, 60_000);
    timer.unref();
  }, FIRST).unref();
}

module.exports = { view, check, request, restart, changed, tick, start, install, latest, command, pickNpm, cmp, versionIn, MIN_AGE };
