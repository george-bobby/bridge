/**
 * Settings › Remote (the phone remote): Bridge on your phone through Paseo.
 * Bridge runs a Paseo daemon of its own (home `data/paseo`, port 6768), so
 * the Paseo app lists Bridge as a host beside your own Paseo; its plugin
 * (paseo/) shows every chat there, and phones pair with it over Paseo's
 * end-to-end encrypted relay. Everything goes through Paseo's CLI (Paseo
 * Desktop's copy first, so the daemon keeps the desktop app's version).
 *
 * The phone remote can be switched off (harness `paseoEnabled`, default on):
 * `setEnabled(false)` stops Bridge's daemon (and with it the plugin's
 * polling, listeners and timers), persists the flag, and `boot()` leaves it
 * stopped at every server start until it's switched back on.
 *
 * The pairing link is a single-use invitation to this Mac: it is only ever
 * returned to a POST (which sessions can't send, see hooks/guard.js) and
 * never logged. `BRIDGE_PASEO` points at another paseo binary (the tests' fake).
 */

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const env = require("./env");
const store = require("./store");
const { readJson } = require("./text");

const ID = "bridge";
const PLUGIN = path.join(__dirname, "..", "paseo");
const PORT = 6768;
const DEFAULT_PORT = 4319;
/** Paseo Desktop's own copy of the CLI: it updates with the app. */
const BUNDLED = "/Applications/Paseo.app/Contents/Resources/bin/paseo";

const home = () => path.join(env.dataDir, "paseo");
const configured = () => fs.existsSync(path.join(home(), "config.json"));
const modelsDir = (config) => String((((config || {}).providers || {}).local || {}).modelsDir || "");

function cli() {
  if (process.env.BRIDGE_PASEO) return fs.existsSync(process.env.BRIDGE_PASEO) ? process.env.BRIDGE_PASEO : "";
  if (fs.existsSync(BUNDLED)) return BUNDLED;
  const dirs = env.childPath().split(":").filter(Boolean);
  return dirs.map((d) => path.join(d, "paseo")).find((p) => fs.existsSync(p)) || "";
}

/** Bridge's own environment minus Paseo's: a server started from a Paseo terminal mustn't act as that agent. */
function shellEnv() {
  const out = env.childEnv();
  for (const key of Object.keys(out)) if (key.startsWith("PASEO_")) delete out[key];
  return out;
}

/** One paseo command, against Bridge's own home unless `own: false` (your own Paseo's). */
function run(args, { timeout = 15000, own = true } = {}) {
  const bin = cli();
  if (!bin) return Promise.resolve({ ok: false, out: "", err: "Paseo isn't installed" });
  return new Promise((resolve) =>
    execFile(bin, [...args, ...(own ? ["--home", home()] : [])], { timeout, env: shellEnv(), maxBuffer: 4 * 1024 * 1024 }, (e, out, err) =>
      resolve({ ok: !e, out: String(out || ""), err: String(err || (e && e.message) || "").trim() }),
    ),
  );
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function must(args, what, opts) {
  const out = await run(args, opts);
  if (!out.ok) throw new Error(out.err || `Paseo couldn't ${what}`);
  return out;
}

const DEMO = {
  cli: true,
  host: { setUp: true, running: true, version: "0.17.5", port: PORT },
  relay: true,
  plugin: { state: "running", error: "", here: true },
};

/** The phone remote's own switch (Settings › Remote), on by default; off until turned back on, across restarts. */
function enabled() {
  return store.readConfig().harness.paseoEnabled !== false;
}

/** What the Connect page shows: Paseo, Bridge's host and its relay, and the plugin in it. */
async function status() {
  const base = { download: "https://paseo.sh/download", enabled: enabled() };
  if (env.demo) return { ...base, ...DEMO, host: { ...DEMO.host, running: base.enabled }, plugin: { ...DEMO.plugin, state: base.enabled ? DEMO.plugin.state : "disabled" } };
  const off = { setUp: configured(), running: false, version: "", port: PORT };
  if (!cli()) return { ...base, cli: false, host: off, relay: false, plugin: { state: "missing", error: "", here: false } };
  if (!off.setUp) return { ...base, cli: true, host: off, relay: false, plugin: { state: "missing", error: "", here: false } };
  const [daemon, plugins] = await Promise.all([run(["daemon", "status", "--json"]), run(["plugin", "ls", "--json"])]);
  const d = parse(daemon.out) || {};
  const list = parse(plugins.out);
  const p = Array.isArray(list) ? list.find((x) => x && x.id === ID) : null;
  return {
    ...base,
    cli: true,
    host: { ...off, running: d.localDaemon === "running", version: String(d.daemonVersion || "") },
    relay: !!(d.relay && d.relay.enabled),
    plugin: p
      ? { state: p.enabled === false ? "disabled" : String(p.status || "unknown"), error: String(p.error || ""), here: path.resolve(String(p.path || "")) === PLUGIN }
      : { state: "missing", error: "", here: false },
  };
}

/** Bridge's host on your own Paseo's speech models (~/.paseo's), not a download of its own (over 600 MB); without your own Paseo it keeps its own. */
async function shareModels() {
  const own = path.join(os.homedir(), ".paseo");
  const config = readJson(path.join(own, "config.json"));
  const dir = config && (modelsDir(config) || path.join(own, "models", "local-speech"));
  if (dir && dir !== modelsDir(readJson(path.join(home(), "config.json")))) await must(["daemon", "config", "set", "providers.local.modelsDir", dir, "--string"], "point its speech models at your own Paseo's");
}

/**
 * Set up (or repair) Bridge's host: its config (port 6768, relay and plugins
 * on, your own Paseo's speech models), Bridge's address for the plugin, the
 * daemon started, and the plugin installed from this checkout (reloaded when
 * it already is; one installed from another folder is swapped). The plugin
 * leaves your own Paseo, with the agents it made there.
 */
async function setup() {
  if (env.demo) return status();
  if (!cli()) throw new Error("Paseo isn't installed on this Mac");
  fs.mkdirSync(home(), { recursive: true });
  if (!configured()) {
    await must(["daemon", "config", "set", "daemon.listen", `127.0.0.1:${PORT}`], "configure its daemon");
    await must(["daemon", "config", "set", "daemon.relay.enabled", "true"], "turn the relay on");
    await must(["daemon", "config", "set", "pluginsEnabled", "true"], "turn plugins on");
  }
  await shareModels();
  if (env.port !== DEFAULT_PORT) {
    const dir = path.join(home(), "plugin-settings", ID);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "connection.json"), JSON.stringify({ version: 1, values: { url: `http://127.0.0.1:${env.port}` } }));
  }
  await must(["daemon", "start", "--json"], "start Bridge's host", { timeout: 120000 });
  const now = await status();
  if (now.plugin.state !== "missing" && now.plugin.here) await must(["plugin", "reload", ID], "reload the plugin", { timeout: 60000 });
  else {
    if (now.plugin.state !== "missing") await must(["plugin", "remove", ID], "remove the old plugin", { timeout: 60000 });
    await must(["plugin", "install", PLUGIN, "--id", ID], "install the plugin", { timeout: 120000 });
  }
  await leave();
  return status();
}

/** Bridge's plugin out of your own Paseo (where it lived before Bridge had a host), with the agents it made there. */
async function leave() {
  const own = parse((await run(["plugin", "ls", "--json"], { own: false })).out);
  if (!Array.isArray(own) || !own.some((p) => p && p.id === ID)) return;
  const agents = parse((await run(["ls", "-a", "--json"], { own: false })).out);
  for (const a of Array.isArray(agents) ? agents : []) {
    if (a && String(a.provider || "").split("/")[0] === ID && a.id) await run(["archive", String(a.id)], { own: false });
  }
  await run(["plugin", "remove", ID], { own: false, timeout: 60000 });
}

/** The pairing link a phone's Paseo app scans; `relay` turns the relay on first. */
async function pair({ relay = false } = {}) {
  if (env.demo) return { relay: true, url: "https://app.paseo.sh/#offer=demo-pairing-offer" };
  if (!configured()) throw new Error("Set up Bridge's host first");
  const out = await run(["daemon", "pair", "--json", ...(relay ? ["--relay"] : [])], { timeout: 30000 });
  if (!out.ok && /RELAY_DISABLED/.test(out.err)) return { relay: false, url: "" };
  const offer = parse(out.out);
  if (!out.ok || !offer) throw new Error(out.err || "Paseo didn't make a pairing link");
  return { relay: !!offer.relayEnabled, url: String(offer.url || "") };
}

/**
 * Turns the phone remote on or off (Settings › Remote): off stops Bridge's
 * daemon, which stops the plugin's polling, listeners and timers with it;
 * on brings it back the same way `setup` does. Persists either way, so a
 * restart leaves it as you left it (`boot`).
 */
async function setEnabled(on) {
  store.writeConfig({ harness: { paseoEnabled: !!on } });
  if (env.demo) return status();
  if (!on) {
    if (cli() && configured()) await run(["daemon", "stop", "--json"], { timeout: 30000 });
    return status();
  }
  return cli() ? setup() : status();
}

/** At server start: bring Bridge's host up once it's set up, unless the phone remote is off. */
function boot() {
  if (env.demo || !configured() || !cli() || !enabled()) return;
  shareModels()
    // Not fatal at boot: the host still starts, on its own models folder.
    .catch((e) => console.error(`paseo: ${e.message}`))
    .then(() => run(["daemon", "start", "--json"], { timeout: 120000 }))
    .then((out) => {
      if (!out.ok) console.error(`paseo: Bridge's host didn't start: ${out.err.split("\n")[0]}`);
    });
}

module.exports = { status, setup, pair, setEnabled, boot, PLUGIN, PORT };
