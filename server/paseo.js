/**
 * Settings › Connect: Bridge on your phone through Paseo. Its daemon on this
 * Mac runs Bridge's plugin (paseo/), which shows every chat as a Paseo chat,
 * and pairs phones over Paseo's end-to-end encrypted relay. Everything here
 * goes through Paseo's own CLI; Bridge never touches Paseo's files.
 *
 * The pairing link is a single-use invitation to this Mac: it is only ever
 * returned to a POST (which sessions can't send, see hooks/guard.js) and
 * never logged. `BRIDGE_PASEO` points at another paseo binary (the tests' fake).
 */

const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const env = require("./env");

const ID = "bridge";
const PLUGIN = path.join(__dirname, "..", "paseo");
const DEFAULT_PORT = 4319;
/** Paseo Desktop's own copy of the CLI, for when it isn't on PATH. */
const BUNDLED = "/Applications/Paseo.app/Contents/Resources/bin/paseo";

function cli() {
  if (process.env.BRIDGE_PASEO) return fs.existsSync(process.env.BRIDGE_PASEO) ? process.env.BRIDGE_PASEO : "";
  const dirs = `${env.extraPath}:${process.env.PATH || ""}`.split(":").filter(Boolean);
  const found = dirs.map((d) => path.join(d, "paseo")).find((p) => fs.existsSync(p));
  return found || (fs.existsSync(BUNDLED) ? BUNDLED : "");
}

/** Bridge's own environment minus Paseo's: a server started from a Paseo terminal mustn't act as that agent. */
function shellEnv() {
  const out = { ...process.env, PATH: `${env.extraPath}:${process.env.PATH || "/usr/bin:/bin"}` };
  for (const key of Object.keys(out)) if (key.startsWith("PASEO_")) delete out[key];
  return out;
}

function run(args, { timeout = 15000 } = {}) {
  const bin = cli();
  if (!bin) return Promise.resolve({ ok: false, out: "", err: "Paseo isn't installed" });
  return new Promise((resolve) =>
    execFile(bin, args, { timeout, env: shellEnv(), maxBuffer: 4 * 1024 * 1024 }, (e, out, err) =>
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

const DEMO = {
  cli: true,
  daemon: { running: true, version: "0.17.5", desktop: true },
  relay: true,
  plugin: { state: "running", error: "", here: true },
};

/** What the Connect page shows: Paseo, its daemon and relay, and Bridge's plugin in it. */
async function status() {
  const base = { port: env.port, defaultPort: DEFAULT_PORT, download: "https://paseo.sh/download" };
  if (env.demo) return { ...base, defaultPort: env.port, ...DEMO };
  if (!cli()) return { ...base, cli: false, daemon: { running: false, version: "", desktop: false }, relay: false, plugin: { state: "missing", error: "", here: false } };
  const [daemon, plugins] = await Promise.all([run(["daemon", "status", "--json"]), run(["plugin", "ls", "--json"])]);
  const d = parse(daemon.out) || {};
  const list = parse(plugins.out);
  const p = Array.isArray(list) ? list.find((x) => x && x.id === ID) : null;
  return {
    ...base,
    cli: true,
    daemon: { running: d.localDaemon === "running", version: String(d.daemonVersion || ""), desktop: !!d.desktopManaged },
    relay: !!(d.relay && d.relay.enabled),
    plugin: p
      ? { state: p.enabled === false ? "disabled" : String(p.status || "unknown"), error: String(p.error || ""), here: path.resolve(String(p.path || "")) === PLUGIN }
      : { state: "missing", error: plugins.ok || !plugins.err ? "" : plugins.err, here: false },
  };
}

/**
 * Install the plugin from this checkout, or reload it when it's already
 * installed from here. One installed from another folder (a worktree) is
 * swapped for this checkout's.
 */
async function install() {
  if (env.demo) return status();
  const now = await status();
  if (!now.cli) throw new Error("Paseo isn't installed on this Mac");
  if (!now.daemon.running) throw new Error("Paseo isn't running: open Paseo, then try again");
  let out;
  if (now.plugin.state !== "missing" && now.plugin.here) out = await run(["plugin", "reload", ID], { timeout: 60000 });
  else {
    if (now.plugin.state !== "missing") {
      const removed = await run(["plugin", "remove", ID], { timeout: 60000 });
      if (!removed.ok) throw new Error(removed.err || "Paseo didn't remove the plugin");
    }
    out = await run(["plugin", "install", PLUGIN, "--id", ID], { timeout: 120000 });
  }
  if (!out.ok) throw new Error(out.err || "Paseo didn't install the plugin");
  return status();
}

/** The pairing link a phone's Paseo app scans; `relay` turns the relay on first. */
async function pair({ relay = false } = {}) {
  if (env.demo) return { relay: true, url: "https://app.paseo.sh/#offer=demo-pairing-offer" };
  const out = await run(["daemon", "pair", "--json", ...(relay ? ["--relay"] : [])], { timeout: 30000 });
  if (!out.ok && /RELAY_DISABLED/.test(out.err)) return { relay: false, url: "" };
  const offer = parse(out.out);
  if (!out.ok || !offer) throw new Error(out.err || "Paseo didn't make a pairing link");
  return { relay: !!offer.relayEnabled, url: String(offer.url || "") };
}

module.exports = { status, install, pair, PLUGIN };
