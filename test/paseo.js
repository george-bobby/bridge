#!/usr/bin/env node
/**
 * A fake `paseo` CLI for the Connect tests (BRIDGE_PASEO): a daemon per home
 * (`--home`, else your own), each with a config, a relay, one plugin slot,
 * its agents and the version it started on, kept in $FAKE_PASEO_STATE (the
 * CLI's own version is its `cli`, 0.17.5 unless set; `failReload` makes a
 * reload fail as a plugin that never initializes does). Every call is
 * appended to $FAKE_PASEO_LOG; a PASEO_* variable reaching it is an error.
 * While $FAKE_PASEO_GATE names a missing file, a plugin reload waits for it.
 */
const fs = require("fs");
const path = require("path");

let a = process.argv.slice(2);
const at = a.indexOf("--home");
const homeDir = at >= 0 ? a[at + 1] : "";
if (at >= 0) a = [...a.slice(0, at), ...a.slice(at + 2)];
const has = (...w) => w.every((x, i) => a[i] === x);
const file = process.env.FAKE_PASEO_STATE;
const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
const key = homeDir || "own";
const state = (all[key] ||= { running: !homeDir, relay: false, plugin: null, agents: [] });
const cliVersion = all.cli || "0.17.5";
const save = () => fs.writeFileSync(file, JSON.stringify(all));
const out = (o) => process.stdout.write(JSON.stringify(o));
fs.appendFileSync(process.env.FAKE_PASEO_LOG, JSON.stringify({ home: homeDir ? "bridge" : "own", args: a }) + "\n");

if (Object.keys(process.env).some((k) => k.startsWith("PASEO_"))) {
  process.stderr.write("PASEO_ environment leaked\n");
  process.exit(2);
}

if (has("--version")) {
  process.stdout.write(`${cliVersion}\n`);
} else if (has("daemon", "config", "set")) {
  fs.mkdirSync(homeDir, { recursive: true });
  const cfg = path.join(homeDir, "config.json");
  const c = fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, "utf8")) : {};
  const keys = a[3].split(".");
  const parent = keys.slice(0, -1).reduce((o, k) => (o[k] ||= {}), c);
  let value = a[4];
  try {
    if (!a.includes("--string")) value = JSON.parse(a[4]);
  } catch {}
  parent[keys.at(-1)] = value;
  fs.writeFileSync(cfg, JSON.stringify(c));
  if (a[3] === "daemon.relay.enabled") state.relay = a[4] === "true";
  save();
} else if (has("daemon", "start", "--json")) {
  if (!state.running) state.version = cliVersion;
  state.running = true;
  save();
  out({ action: "started" });
} else if (has("daemon", "stop", "--json")) {
  state.running = false;
  save();
  out({ action: "stopped" });
} else if (has("daemon", "status", "--json")) {
  out({ localDaemon: state.running ? "running" : "stopped", daemonVersion: state.running ? state.version || cliVersion : undefined, relay: { enabled: state.relay } });
} else if (has("plugin", "ls", "--json")) {
  out(state.plugin ? [{ id: "bridge", path: state.plugin, enabled: true, status: "running", error: null }] : []);
} else if (has("plugin", "install")) {
  if (state.plugin) {
    process.stderr.write("Plugin bridge is already installed\n");
    process.exit(1);
  }
  state.plugin = a[2];
  save();
} else if (has("plugin", "reload", "bridge") || has("plugin", "remove", "bridge")) {
  if (!state.plugin) process.exit(1);
  const gate = process.env.FAKE_PASEO_GATE;
  while (a[1] === "reload" && gate && !fs.existsSync(gate)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  if (a[1] === "reload" && all.failReload) {
    process.stderr.write("Error: Request failed: Plugin bridge did not initialize\n");
    process.exit(1);
  }
  if (a[1] === "remove") state.plugin = null;
  save();
} else if (has("ls", "-a", "--json")) {
  out(state.agents);
} else if (has("archive")) {
  const agent = state.agents.find((x) => x.id === a[1]);
  if (agent) agent.archived = true;
  save();
} else if (has("daemon", "pair", "--json")) {
  if (a.includes("--relay")) state.relay = true;
  save();
  if (!state.relay) {
    process.stderr.write(JSON.stringify({ code: "RELAY_DISABLED", message: "Relay pairing is disabled for this daemon." }) + "\n");
    process.exit(1);
  }
  out({ relayEnabled: true, url: "https://app.paseo.sh/#offer=fake", qr: "▀▄", connectionUri: "relay://fake" });
} else {
  process.stderr.write(`unknown: ${a.join(" ")}\n`);
  process.exit(1);
}
