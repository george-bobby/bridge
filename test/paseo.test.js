/**
 * Settings › Connect (server/paseo.js) through the fake paseo (test/paseo.js,
 * BRIDGE_PASEO): its status, the plugin installed from this checkout (and a
 * worktree's swapped for it), and pairing, relay off then on.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-paseo-")));
const BIN = path.join(tmp, "paseo");
fs.writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "paseo.js")}" "$@"\n`, { mode: 0o755 });
Object.assign(process.env, {
  BRIDGE_PASEO: BIN,
  BRIDGE_DATA_DIR: path.join(tmp, "data"),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  BRIDGE_DEMO: "",
  FAKE_PASEO_STATE: path.join(tmp, "state.json"),
  FAKE_PASEO_LOG: path.join(tmp, "log"),
  PASEO_AGENT_ID: "the-agent-this-server-was-started-from",
});

const paseo = require("../server/paseo");
const calls = () => fs.readFileSync(process.env.FAKE_PASEO_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("status, then the plugin installed from this checkout and reloaded on a second click", async () => {
  const before = await paseo.status();
  assert.deepEqual([before.cli, before.daemon, before.relay, before.plugin], [true, { running: true, version: "0.17.5", desktop: true }, false, { state: "missing", error: "", here: false }]);

  const installed = await paseo.install();
  assert.deepEqual(installed.plugin, { state: "running", error: "", here: true });
  await paseo.install();
  assert.deepEqual(calls().filter((c) => c[0] === "plugin" && c[1] !== "ls"), [
    ["plugin", "install", paseo.PLUGIN, "--id", "bridge"],
    ["plugin", "reload", "bridge"],
  ]);
});

test("a plugin installed from another folder is swapped for this checkout's", async () => {
  fs.writeFileSync(process.env.FAKE_PASEO_STATE, JSON.stringify({ relay: false, plugin: "/somewhere/else/paseo" }));
  assert.equal((await paseo.status()).plugin.here, false);
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  assert.equal((await paseo.install()).plugin.here, true);
  assert.deepEqual(calls().filter((c) => c[0] === "plugin" && c[1] !== "ls"), [
    ["plugin", "remove", "bridge"],
    ["plugin", "install", paseo.PLUGIN, "--id", "bridge"],
  ]);
});

test("pairing: with the relay off it says so, and turns it on only when asked", async () => {
  assert.deepEqual(await paseo.pair(), { relay: false, url: "" });
  assert.deepEqual(await paseo.pair({ relay: true }), { relay: true, url: "https://app.paseo.sh/#offer=fake" });
  assert.equal((await paseo.status()).relay, true);
  assert.deepEqual(await paseo.pair(), { relay: true, url: "https://app.paseo.sh/#offer=fake" });
});

test("without Paseo it says so and refuses to install", async () => {
  process.env.BRIDGE_PASEO = path.join(tmp, "missing");
  try {
    const s = await paseo.status();
    assert.deepEqual([s.cli, s.daemon.running, s.plugin.state], [false, false, "missing"]);
    await assert.rejects(paseo.install(), /Paseo isn't installed/);
    await assert.rejects(paseo.pair(), /Paseo isn't installed/);
  } finally {
    process.env.BRIDGE_PASEO = BIN;
  }
});
