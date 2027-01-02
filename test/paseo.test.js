/**
 * Settings › Remote (server/paseo.js) through the fake paseo (test/paseo.js,
 * BRIDGE_PASEO): Bridge's own host set up in data/paseo with the plugin from
 * this checkout, the plugin moved out of your own Paseo with its agents, a
 * second setup only reloading, pairing against Bridge's host, the switch
 * answering before its setup ends, and a daemon Paseo updated under restarted.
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
  BRIDGE_PORT: "4400",
  BRIDGE_DEMO: "",
  HOME: path.join(tmp, "home"),
  FAKE_PASEO_STATE: path.join(tmp, "state.json"),
  FAKE_PASEO_LOG: path.join(tmp, "log"),
  PASEO_AGENT_ID: "the-agent-this-server-was-started-from",
});

const paseo = require("../server/paseo");
const HOME = path.join(tmp, "data", "paseo");
const calls = () => fs.readFileSync(process.env.FAKE_PASEO_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => !(c.args[1] === "ls" || c.args[0] === "ls" || c.args[1] === "status" || c.args[0] === "--version"));

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("before setup: Paseo found, Bridge's host not set up, nothing to pair with", async () => {
  const s = await paseo.status();
  assert.deepEqual([s.cli, s.host, s.plugin.state], [true, { setUp: false, running: false, version: "", stale: false, port: 6768 }, "missing"]);
  await assert.rejects(paseo.pair(), /Set up Bridge's host first/);
});

test("setup makes Bridge's host, installs the plugin there and takes it out of your own Paseo", async () => {
  // Where the plugin lived before Bridge had a host: your own Paseo, with an agent it made.
  fs.writeFileSync(process.env.FAKE_PASEO_STATE, JSON.stringify({ own: { running: true, relay: true, plugin: "/somewhere/paseo", agents: [{ id: "a1", provider: "bridge/claude" }, { id: "a2", provider: "claude/opus" }] } }));
  const s = await paseo.setup();
  assert.deepEqual([s.host.running, s.relay, s.plugin], [true, true, { state: "running", error: "", here: true }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(HOME, "config.json"), "utf8")), { daemon: { listen: "127.0.0.1:6768", relay: { enabled: true } }, pluginsEnabled: true }, "no Paseo of your own: the host keeps its own speech models");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(HOME, "plugin-settings", "bridge", "connection.json"), "utf8")).values, { url: "http://127.0.0.1:4400" }, "the plugin is told Bridge's port");
  assert.deepEqual(calls().map((c) => `${c.home}: ${c.args.join(" ")}`).filter((c) => !c.includes("config set")), [
    "bridge: daemon start --json",
    `bridge: plugin install ${paseo.PLUGIN} --id bridge`,
    "own: archive a1",
    "own: plugin remove bridge",
  ]);
  const own = JSON.parse(fs.readFileSync(process.env.FAKE_PASEO_STATE, "utf8")).own;
  assert.deepEqual([own.plugin, own.agents.map((x) => !!x.archived)], [null, [true, false]]);
});

test("a second setup only starts the host and reloads the plugin", async () => {
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  await paseo.setup();
  assert.deepEqual(calls().map((c) => `${c.home}: ${c.args.join(" ")}`), ["bridge: daemon start --json", "bridge: plugin reload bridge"]);
});

test("with your own Paseo, Bridge's host reads its speech models instead of downloading its own", async () => {
  const own = path.join(process.env.HOME, ".paseo");
  const models = () => (JSON.parse(fs.readFileSync(path.join(HOME, "config.json"), "utf8")).providers || {}).local;
  const sets = () => calls().filter((c) => c.args[1] === "config").map((c) => `${c.home}: ${c.args.join(" ")}`);
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, "config.json"), JSON.stringify({ version: 1 }));
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  await paseo.setup();
  assert.deepEqual(sets(), [`bridge: daemon config set providers.local.modelsDir ${path.join(own, "models", "local-speech")} --string`]);
  assert.deepEqual(models(), { modelsDir: path.join(own, "models", "local-speech") });
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  await paseo.setup();
  assert.deepEqual(sets(), [], "set once");
  fs.writeFileSync(path.join(own, "config.json"), JSON.stringify({ version: 1, providers: { local: { modelsDir: "/Volumes/Models/speech" } } }));
  await paseo.setup();
  assert.deepEqual(models(), { modelsDir: "/Volumes/Models/speech" }, "wherever your own Paseo keeps them");
  fs.rmSync(own, { recursive: true, force: true });
});

test("pairing goes through Bridge's host", async () => {
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  assert.deepEqual(await paseo.pair(), { relay: true, url: "https://app.paseo.sh/#offer=fake" });
  assert.deepEqual(calls().map((c) => c.home), ["bridge"]);
});

test("the phone remote is on by default; turning it off stops the daemon and persists across a restart", async () => {
  const store = require("../server/store");
  assert.equal((await paseo.status()).enabled, true);
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  const s = await paseo.setEnabled(false);
  assert.deepEqual([s.enabled, s.host.running], [false, false]);
  assert.deepEqual(calls().map((c) => `${c.home}: ${c.args.join(" ")}`), ["bridge: daemon stop --json"]);
  assert.equal(store.readConfig().harness.paseoEnabled, false, "persisted, so a restart leaves it off");
  // Off: boot() doesn't start it again.
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  paseo.boot();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readFileSync(process.env.FAKE_PASEO_LOG, "utf8"), "", "boot leaves it off");
  assert.equal((await paseo.status()).host.running, false);
});

test("turning the phone remote back on answers at once, then starts the daemon and reloads the plugin", async () => {
  const store = require("../server/store");
  const gate = path.join(tmp, "gate");
  process.env.FAKE_PASEO_GATE = gate;
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  try {
    // The reload is held until the gate opens, so the switch's answer can't have waited for it.
    const s = await paseo.setEnabled(true);
    assert.deepEqual([s.enabled, s.working, s.failed], [true, true, ""]);
    assert.equal(store.readConfig().harness.paseoEnabled, true, "back to the default");
    assert.equal((await paseo.begin()).working, true, "a second press joins the setup under way");
    fs.writeFileSync(gate, "");
    await paseo.idle();
  } finally {
    delete process.env.FAKE_PASEO_GATE;
  }
  const s = await paseo.status();
  assert.deepEqual([s.working, s.failed, s.host.running, s.plugin.state], [false, "", true, "running"]);
  assert.deepEqual(calls().map((c) => `${c.home}: ${c.args.join(" ")}`), ["bridge: daemon start --json", "bridge: plugin reload bridge"], "one setup, not two");
});

test("a plugin that doesn't start is said in plain words until the next try", async () => {
  const state = () => JSON.parse(fs.readFileSync(process.env.FAKE_PASEO_STATE, "utf8"));
  fs.writeFileSync(process.env.FAKE_PASEO_STATE, JSON.stringify({ ...state(), failReload: true }));
  await paseo.begin();
  await paseo.idle();
  assert.deepEqual([(await paseo.status()).working, (await paseo.status()).failed], [false, "Plugin bridge did not initialize"]);
  fs.writeFileSync(process.env.FAKE_PASEO_STATE, JSON.stringify({ ...state(), failReload: false }));
  await paseo.begin();
  await paseo.idle();
  assert.equal((await paseo.status()).failed, "", "a setup that works clears it");
});

test("a daemon Paseo was updated under is restarted on the new version", async () => {
  const state = () => JSON.parse(fs.readFileSync(process.env.FAKE_PASEO_STATE, "utf8"));
  fs.writeFileSync(process.env.FAKE_PASEO_STATE, JSON.stringify({ ...state(), cli: "0.18.0" }));
  const before = await paseo.status();
  assert.deepEqual([before.host.version, before.host.stale], ["0.17.5", true]);
  fs.writeFileSync(process.env.FAKE_PASEO_LOG, "");
  const s = await paseo.setup();
  assert.deepEqual([s.host.version, s.host.stale, s.plugin.state], ["0.18.0", false, "running"]);
  assert.deepEqual(calls().map((c) => `${c.home}: ${c.args.join(" ")}`), ["bridge: daemon start --json", "bridge: daemon stop --json", "bridge: daemon start --json", "bridge: plugin reload bridge"]);
  fs.writeFileSync(process.env.FAKE_PASEO_STATE, JSON.stringify({ ...state(), cli: "0.17.5" }));
  await paseo.setup();
  assert.equal((await paseo.status()).host.version, "0.17.5", "any other version than the CLI's, not only an older one");
});

test("without Paseo it says so and refuses to set up", async () => {
  process.env.BRIDGE_PASEO = path.join(tmp, "missing");
  try {
    const s = await paseo.status();
    assert.deepEqual([s.cli, s.host.running, s.plugin.state], [false, false, "missing"]);
    await assert.rejects(paseo.setup(), /Paseo isn't installed/);
  } finally {
    process.env.BRIDGE_PASEO = BIN;
  }
});
