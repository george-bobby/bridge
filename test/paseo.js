#!/usr/bin/env node
/**
 * A fake `paseo` CLI for the Connect tests (BRIDGE_PASEO): a running daemon,
 * its relay and one plugin slot, kept in $FAKE_PASEO_STATE. Every call is
 * appended to $FAKE_PASEO_LOG; a PASEO_* variable reaching it is an error.
 */
const fs = require("fs");

const a = process.argv.slice(2);
const has = (...w) => w.every((x, i) => a[i] === x);
const file = process.env.FAKE_PASEO_STATE;
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { relay: false, plugin: null };
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const out = (o) => process.stdout.write(JSON.stringify(o));
fs.appendFileSync(process.env.FAKE_PASEO_LOG, JSON.stringify(a) + "\n");

if (Object.keys(process.env).some((k) => k.startsWith("PASEO_"))) {
  process.stderr.write("PASEO_ environment leaked\n");
  process.exit(2);
}

if (has("daemon", "status", "--json")) {
  out({ localDaemon: "running", daemonVersion: "0.17.5", desktopManaged: true, relay: { enabled: state.relay } });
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
  if (a[1] === "remove") state.plugin = null;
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
