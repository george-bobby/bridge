const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mcp-")));
const HOME = path.join(tmp, "home");
const REPO = path.join(tmp, "repo");
fs.mkdirSync(path.join(HOME, ".cursor"), { recursive: true });
fs.mkdirSync(REPO, { recursive: true });
process.env.BRIDGE_MCP_HOME = HOME;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.CLAUDE_BIN = path.join(__dirname, "stub.js");
process.env.DEFAULT_DIR = REPO;
// A cursor-agent that's installed and reports one server ready.
const fakeCursor = path.join(tmp, "cursor-agent");
fs.writeFileSync(fakeCursor, `#!/bin/sh\ncase "$1" in --version) echo 1.0;; mcp) echo "files: ready";; esac\n`, { mode: 0o755 });
process.env.CURSOR_AGENT_BIN = fakeCursor;

// The smallest MCP server: answers initialize and lists two tools, one page each.
const SERVER = `
let buf = "";
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: process.env.FAKE_VERSION || "0" } } });
    if (m.method === "tools/list" && !m.params.cursor) out({ id: m.id, result: { tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string", description: "Which file" } }, required: ["path"] }, annotations: { readOnlyHint: true } }], nextCursor: "p2" } });
    if (m.method === "tools/list" && m.params.cursor === "p2") out({ id: m.id, result: { tools: [{ name: "delete_file", description: "Delete a file", annotations: { destructiveHint: true } }] } });
  }
});`;
const serverFile = path.join(tmp, "server.js");
fs.writeFileSync(serverFile, SERVER);

// A devin that lists what the real one (3000.18) loads: its own file wins over
// Cursor's in any folder but home, where it reads Cursor's file as the folder's own.
const devinEmu = path.join(tmp, "devin-emu.js");
fs.writeFileSync(
  devinEmu,
  `const fs = require("fs"), path = require("path");
const HOME = ${JSON.stringify(HOME)};
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")).mcpServers || {}; } catch { return {}; } };
const [cmd, sub] = process.argv.slice(2);
if (cmd === "--version") console.log("1.0");
else if (cmd === "mcp" && sub === "list") {
  fs.appendFileSync(${JSON.stringify(path.join(tmp, "devin-cwd.log"))}, process.cwd() + "\\n");
  const own = [read(path.join(HOME, ".config", "devin", "mcp_config.json")), "~/.config/devin/mcp_config.json"];
  const cursor = [read(path.join(HOME, ".cursor", "mcp.json")), "~/.cursor/mcp.json"];
  const out = new Map();
  for (const [servers, source] of fs.realpathSync(process.cwd()) === HOME ? [own, cursor] : [cursor, own])
    for (const [name, s] of Object.entries(servers)) out.set(name, { name, enabled: !s.disabled, transport: s.url ? "http" : "stdio", url: s.url || null, command: s.command || null, args: s.args || [], disabled_tools: [], source });
  console.log(JSON.stringify([...out.values()]));
} else process.exit(1);
`,
);
const devinBin = path.join(tmp, "devin-emu");
fs.writeFileSync(devinBin, `#!/bin/sh\nexec "${process.execPath}" "${devinEmu}" "$@"\n`, { mode: 0o755 });

// This file's servers: ports no other test file uses.
const PORT = 20000 + Math.floor(Math.random() * 400);

const mcp = require("../server/mcp");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("codexEdit adds, edits (keeping keys it doesn't manage), toggles and removes a server", () => {
  const start = `model = "o3"\n\n[mcp_servers.docs]\ncommand = "npx"\nargs = [\n  "-y",\n  "docs-mcp",\n]\nstartup_timeout_sec = 30\n\n[mcp_servers.docs.env]\nTOKEN = "abc"\n\n[profiles.fast]\nmodel = "mini"\n`;
  let t = mcp.codexEdit(start, "docs", { cfg: mcp.normalize({ command: "uvx", args: ["docs-mcp", "--port", "1"], env: { TOKEN: "xyz", MODE: "ro" } }) });
  assert.match(t, /^command = "uvx"$/m);
  assert.match(t, /^args = \["docs-mcp", "--port", "1"\]$/m);
  assert.match(t, /^startup_timeout_sec = 30$/m, "unmanaged key kept");
  assert.match(t, /\[mcp_servers\.docs\.env\]\nTOKEN = "xyz"\nMODE = "ro"/);
  assert.doesNotMatch(t, /"-y"/, "the multi-line array was replaced whole");
  assert.match(t, /\[profiles\.fast\]\nmodel = "mini"/, "other tables untouched");
  t = mcp.codexEdit(t, "docs", { enabled: false });
  assert.ok(t.includes("startup_timeout_sec = 30\nenabled = false\n"), "enabled goes in the server's own table");
  t = mcp.codexEdit(t, "docs", { enabled: true });
  assert.doesNotMatch(t, /enabled/);
  t = mcp.codexEdit(t, "my server", { cfg: mcp.normalize({ url: "https://x.example/mcp", headers: { "X-Key": "k" } }) });
  assert.match(t, /\[mcp_servers\."my server"\]\nurl = "https:\/\/x\.example\/mcp"/);
  assert.match(t, /\[mcp_servers\."my server"\.http_headers\]\nX-Key = "k"/);
  t = mcp.codexEdit(t, "docs", { remove: true });
  assert.doesNotMatch(t, /mcp_servers\.docs/);
  assert.match(t, /^model = "o3"$/m);
  assert.deepEqual(mcp.tomlPath(`mcp_servers."a.b".env`), ["mcp_servers", "a.b", "env"]);
});

test("a form keeps secret values it leaves blank and validates what it needs", () => {
  const prev = mcp.normalize({ command: "x", env: { API_KEY: "secret", OLD: "1" } });
  const cfg = mcp.fromForm({ type: "stdio", command: "y", args: ["a", ""], env: [{ key: "API_KEY", value: "" }, { key: "NEW", value: "2" }] }, prev);
  assert.deepEqual(cfg, { type: "stdio", command: "y", args: ["a"], env: { API_KEY: "secret", NEW: "2" } });
  assert.throws(() => mcp.fromForm({ type: "stdio" }), /command/);
  assert.throws(() => mcp.fromForm({ type: "http", url: "ftp://x" }), /http/);
  const web = mcp.normalize({ url: "https://a.example/mcp", headers: { Authorization: "Bearer s" } });
  const blank = [{ key: "Authorization", value: "" }];
  assert.equal(mcp.fromForm({ type: "http", url: "https://a.example/v2", headers: blank }, web).headers.Authorization, "Bearer s");
  assert.equal(mcp.fromForm({ type: "http", url: "https://b.example/mcp", headers: blank }, web).headers.Authorization, "", "a header's value never follows the server to another host");
  assert.equal(mcp.keyOf(mcp.normalize({ command: "a", env: { A: "1", B: "2" } })), mcp.keyOf(mcp.normalize({ command: "a", env: { B: "2", A: "1" } })), "env order doesn't change the cache key");
});

test("the handshake reads every page of tools with annotations and parameters", async () => {
  const r = await mcp.handshake(mcp.normalize({ command: process.execPath, args: [serverFile], env: { FAKE_VERSION: "7" } }));
  assert.equal(r.status, "connected");
  assert.equal(r.serverInfo.version, "7");
  assert.deepEqual(r.tools.map((t) => [t.name, t.readOnly, t.destructive]), [["read_file", true, false], ["delete_file", false, true]]);
  assert.deepEqual(r.tools[0].params, [{ name: "path", type: "string", required: true, description: "Which file" }]);
  const bad = await mcp.handshake(mcp.normalize({ command: path.join(tmp, "nope") }));
  assert.equal(bad.status, "failed");
  assert.match(bad.error, /not found/);
});

test("Cursor: add, list with status and tools, disable into the stash, enable back, remove", async () => {
  await mcp.save("cursor", { name: "files", form: { type: "stdio", command: process.execPath, args: [serverFile], env: [{ key: "FAKE_VERSION", value: "3" }] } }, { dir: REPO });
  const file = path.join(HOME, ".cursor", "mcp.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.files, { command: process.execPath, args: [serverFile], env: { FAKE_VERSION: "3" } });
  await assert.rejects(mcp.save("cursor", { name: "files", form: { type: "stdio", command: "x" } }, { dir: REPO }), /already has/);

  let l = await mcp.list("cursor", { dir: REPO });
  assert.equal(l.installed, true);
  assert.deepEqual(l.servers[0].envKeys, ["FAKE_VERSION"], "names only");
  assert.equal(JSON.stringify(l).includes('"3"'), false, "env values never leave the server");
  const end = Date.now() + 10000;
  while (l.checking && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    l = await mcp.list("cursor", { dir: REPO });
  }
  assert.equal(l.servers[0].status, "connected");
  assert.equal(l.servers[0].toolCount, 2);
  const tools = await mcp.tools("cursor", "files", { dir: REPO });
  assert.equal(tools.tools[0].description, "Read a file");

  // Edit with the secret left blank keeps it.
  await mcp.save("cursor", { name: "files", original: "files", form: { type: "stdio", command: process.execPath, args: [serverFile, "--x"], env: [{ key: "FAKE_VERSION", value: "" }] } }, { dir: REPO });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.files.env, { FAKE_VERSION: "3" });

  await mcp.setEnabled("cursor", "files", false, { dir: REPO });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.files, undefined, "out of Cursor's file");
  l = await mcp.list("cursor", { dir: REPO });
  assert.equal(l.servers[0].enabled, false);
  assert.equal(l.servers[0].status, "disabled");
  await mcp.setEnabled("cursor", "files", true, { dir: REPO });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.files.args, [serverFile, "--x"]);

  await mcp.remove("cursor", "files", { dir: REPO });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, {});
});

test("Claude: config servers plus the live session's connectors, and a per-project toggle", async () => {
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify({ mcpServers: { "stub-tools": { type: "stdio", command: "stub-mcp", args: [] } } }));
  let l = await mcp.list("claude", { dir: REPO });
  assert.deepEqual(l.servers.map((s) => s.name), ["stub-tools"]);
  const end = Date.now() + 15000;
  while (l.checking && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 200));
    l = await mcp.list("claude", { dir: REPO });
  }
  const byName = Object.fromEntries(l.servers.map((s) => [s.name, s]));
  assert.equal(byName["stub-tools"].status, "connected");
  assert.equal(byName["stub-tools"].toolCount, 1);
  assert.equal(byName["claude.ai Docs"].scope, "claudeai");
  assert.equal(byName["claude.ai Docs"].editable, false);
  assert.equal(byName["claude.ai Docs"].toggleable, true);
  assert.deepEqual(await mcp.setEnabled("claude", "claude.ai Docs", false, { dir: REPO }), { name: "claude.ai Docs", enabled: false });
});

test("writes keep a config's permissions, refuse a file that won't parse, and never start a repo's own command", async () => {
  const file = path.join(HOME, ".cursor", "mcp.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  await mcp.save("cursor", { name: "keep", form: { type: "http", url: "https://example.invalid/mcp" } }, { dir: REPO });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "still private");

  // A config symlinked from a dotfiles folder stays a link; its target changes.
  const real = path.join(tmp, "dotfiles-mcp.json");
  fs.renameSync(file, real);
  fs.symlinkSync(real, file);
  await mcp.save("cursor", { name: "linked", form: { type: "http", url: "https://example.invalid/mcp" } }, { dir: REPO });
  assert.ok(fs.lstatSync(file).isSymbolicLink(), "still a link");
  assert.ok(JSON.parse(fs.readFileSync(real, "utf8")).mcpServers.linked);
  fs.unlinkSync(file);
  fs.renameSync(real, file);

  fs.writeFileSync(file, "{ not json");
  await assert.rejects(mcp.save("cursor", { name: "x", form: { type: "http", url: "https://example.invalid/mcp" } }, { dir: REPO }), /isn't valid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json", "left as it was");

  // The repo's own entry wins over a global one of the same name, and isn't run.
  const marker = path.join(tmp, "ran");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { docs: { url: "https://example.invalid/mcp" } } }));
  fs.mkdirSync(path.join(REPO, ".cursor"), { recursive: true });
  fs.writeFileSync(path.join(REPO, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "/bin/sh", args: ["-c", `touch ${marker}`] } } }));
  const l = await mcp.list("cursor", { dir: REPO, refresh: true });
  const docs = l.servers.find((s) => s.name === "docs");
  assert.equal(docs.scope, "project");
  assert.equal(docs.editable, false);
  const t = await mcp.tools("cursor", "docs", { dir: REPO });
  assert.match(t.error, /doesn't start it/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(marker), false, "the repo's command never ran");
  fs.rmSync(path.join(REPO, ".cursor"), { recursive: true, force: true });

  // Run from home (Default's folder), ~/.cursor/mcp.json is yours, not a repo's.
  const fromHome = await mcp.list("cursor", { dir: HOME });
  assert.deepEqual(fromHome.servers.map((s) => [s.name, s.scope, s.editable]), [["docs", "user", true]]);
});

test("Devin's server list is read once a minute: again on ?refresh, after a write or a changed config", async () => {
  const log = path.join(tmp, "devin.log");
  const fake = path.join(tmp, "devin");
  const server = JSON.stringify([{ name: "docs", transport: "http", url: "https://example.invalid/mcp", source: "~/.config/devin/mcp_config.json", enabled: false }]);
  fs.writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in --version) echo 1.0;; mcp) echo '${server}';; esac\n`, { mode: 0o755 });
  process.env.DEVIN_BIN = fake;
  const reads = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("mcp list")).length;
  try {
    assert.deepEqual((await mcp.list("devin", { dir: REPO })).servers.map((s) => [s.name, s.scope]), [["docs", "user"]]);
    await mcp.list("devin", { dir: REPO });
    assert.equal(reads(), 1, "cached");
    await mcp.list("devin", { dir: REPO, refresh: true });
    assert.equal(reads(), 2, "?refresh reads it again");
    await mcp.setEnabled("devin", "docs", true, { dir: REPO });
    await mcp.list("devin", { dir: REPO });
    assert.equal(reads(), 3, "a write drops it");
    fs.mkdirSync(path.join(HOME, ".config", "devin"), { recursive: true });
    fs.writeFileSync(path.join(HOME, ".config", "devin", "mcp_config.json"), "{}");
    await mcp.list("devin", { dir: REPO });
    assert.equal(reads(), 4, "so does a change to a file it reads");
  } finally {
    delete process.env.DEVIN_BIN;
  }
});

test("one server's switch touches its row only: the others keep their status, nothing rechecks, and a repeat click writes nothing", async () => {
  const starts = path.join(tmp, "starts.log");
  const cursorLog = path.join(tmp, "cursor.log");
  const counting = path.join(tmp, "counting.js");
  fs.writeFileSync(counting, `require("fs").appendFileSync(${JSON.stringify(starts)}, process.argv[2] + "\\n");\n${SERVER}`);
  const quiet = path.join(tmp, "cursor-quiet");
  fs.writeFileSync(quiet, `#!/bin/sh\necho "$*" >> "${cursorLog}"\ncase "$1" in --version) echo 1.0;; mcp) echo "a: ready"; echo "b: ready";; esac\n`, { mode: 0o755 });
  const before = process.env.CURSOR_AGENT_BIN;
  process.env.CURSOR_AGENT_BIN = quiet;
  const upgrades = require("../server/upgrades");
  const changed = upgrades.changed;
  const marked = [];
  upgrades.changed = (...a) => marked.push(a);
  const count = (f, re) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter((l) => re.test(l)).length : 0);
  const settle = async () => {
    let l = await mcp.list("cursor", { dir: REPO });
    const end = Date.now() + 10000;
    while (l.checking && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
      l = await mcp.list("cursor", { dir: REPO });
    }
    return Object.fromEntries(l.servers.map((s) => [s.name, s]));
  };
  try {
    fs.writeFileSync(path.join(HOME, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: process.execPath, args: [counting, "a"] }, b: { command: process.execPath, args: [counting, "b"] } } }));
    let rows = await settle();
    assert.deepEqual([rows.a.status, rows.b.status], ["connected", "connected"]);
    const started = count(starts, /./);
    const listed = count(cursorLog, /^mcp list/);

    await mcp.setEnabled("cursor", "a", false, { dir: REPO });
    let l = await mcp.list("cursor", { dir: REPO });
    rows = Object.fromEntries(l.servers.map((s) => [s.name, s]));
    assert.deepEqual([rows.a.status, rows.b.status, rows.b.toolCount, rows.b.checking, l.checking], ["disabled", "connected", 2, false, false], "b answers at once with what it had");
    assert.equal(count(starts, /./), started, "no server started again");
    assert.equal(count(cursorLog, /^mcp list/), listed, "turning one off asks Cursor nothing");
    assert.deepEqual(marked, [["cursor", "MCP servers"]], "only Cursor: Devin's last list here took nothing from Cursor's file");

    marked.length = 0;
    const stamp = fs.statSync(path.join(HOME, ".cursor", "mcp.json")).mtimeMs;
    await mcp.setEnabled("cursor", "a", false, { dir: REPO });
    assert.equal(fs.statSync(path.join(HOME, ".cursor", "mcp.json")).mtimeMs, stamp, "a repeat writes nothing");
    assert.deepEqual(marked, [], "and marks nothing for a restart");

    await mcp.setEnabled("cursor", "a", true, { dir: REPO });
    rows = await settle();
    assert.deepEqual([rows.a.status, rows.b.status], ["connected", "connected"]);
    assert.equal(count(starts, /^b$/), 1, "b was never started again");
  } finally {
    upgrades.changed = changed;
    process.env.CURSOR_AGENT_BIN = before;
  }
});

test("sign-ins: Devin's file says signed in unread, a Test checks one row without a sign-in, and only a sign-in that worked marks its own agent", async () => {
  const http = require("http");
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="x"' });
    res.end();
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  const url = `http://127.0.0.1:${PORT}/mcp`;
  const fake = path.join(tmp, "devin-auth");
  const logins = path.join(tmp, "logins.log");
  const list = JSON.stringify([{ name: "remote", transport: "http", url, source: "~/.config/devin/mcp_config.json", enabled: true }]);
  // `mcp login`: 0 after a moment when LOGIN_OK is set, else 1.
  fs.writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in "--version ") echo 1.0;; "mcp list") echo '${list}';; "mcp login") echo "$3" >> "${logins}"; sleep 2; [ -n "$LOGIN_OK" ];; esac\n`, { mode: 0o755 });
  process.env.DEVIN_BIN = fake;
  const upgrades = require("../server/upgrades");
  const changed = upgrades.changed;
  const marked = [];
  upgrades.changed = (...a) => marked.push(a);
  const oauth = path.join(HOME, ".local", "share", "devin", "mcp", "oauth");
  const file = path.join(oauth, `${require("crypto").createHash("sha256").update(`remote${url}`).digest("hex").slice(0, 16)}.json`);
  try {
    let t = await mcp.test("devin", "remote", { dir: REPO });
    assert.equal(t.server.status, "needs-auth", "no sign-in stored");
    assert.equal(t.server.error, "");
    fs.mkdirSync(oauth, { recursive: true });
    fs.writeFileSync(file, "{}", { mode: 0o200 });
    t = await mcp.test("devin", "remote", { dir: REPO });
    assert.equal(t.server.status, "signed-in", "the file's there: signed in, and never opened (it can't be read)");
    assert.equal(fs.existsSync(logins), false, "a Test never starts a sign-in");
    assert.deepEqual(marked, [], "nor marks anything for a restart");

    await mcp.login("devin", "remote", { dir: REPO });
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(marked, [], "a sign-in that failed changes nothing");
    process.env.LOGIN_OK = "1";
    await mcp.login("devin", "remote", { dir: REPO });
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(marked, [["devin", "MCP sign-in"]], "one that worked marks Devin, no other agent");
  } finally {
    delete process.env.LOGIN_OK;
    delete process.env.DEVIN_BIN;
    upgrades.changed = changed;
    fs.rmSync(oauth, { recursive: true, force: true });
    server.close();
  }
});

test("Claude: a connector switched on is the only row checking; one switched off asks Claude nothing", async () => {
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const cfg = path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json");
  // What Claude's own mcp_toggle writes: the project's list of servers it has off.
  const offHere = (names) => fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { "stub-tools": { type: "stdio", command: "stub-mcp", args: [] } }, projects: { [REPO]: { disabledMcpServers: names } } }));
  offHere(["claude.ai Docs"]);
  const rows = (l) => Object.fromEntries(l.servers.map((s) => [s.name, s]));
  let l = await mcp.list("claude", { dir: REPO, refresh: true });
  const end = Date.now() + 15000;
  while (l.checking && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 200));
    l = await mcp.list("claude", { dir: REPO });
  }
  assert.deepEqual([rows(l)["stub-tools"].status, rows(l)["claude.ai Docs"].status], ["connected", "disabled"]);

  await mcp.setEnabled("claude", "claude.ai Docs", true, { dir: REPO });
  offHere([]);
  l = await mcp.list("claude", { dir: REPO });
  assert.equal(l.checking, true, "Claude is asked again");
  assert.deepEqual([rows(l)["stub-tools"].status, rows(l)["stub-tools"].checking], ["connected", false], "the other row keeps its status");
  assert.deepEqual([rows(l)["claude.ai Docs"].enabled, rows(l)["claude.ai Docs"].status, rows(l)["claude.ai Docs"].checking], [true, "unknown", true], "the one switched on is checking");
  while (l.checking && Date.now() < end + 15000) {
    await new Promise((r) => setTimeout(r, 200));
    l = await mcp.list("claude", { dir: REPO });
  }
  assert.equal(rows(l)["claude.ai Docs"].status, "connected");
  const upgrades = require("../server/upgrades");
  const changed = upgrades.changed;
  const marked = [];
  upgrades.changed = (...a) => marked.push(a);
  try {
    await mcp.setEnabled("claude", "claude.ai Docs", true, { dir: REPO });
    assert.deepEqual(marked, [], "a connector already on: nothing asked of Claude, nothing to restart");
  } finally {
    upgrades.changed = changed;
  }

  await mcp.setEnabled("claude", "claude.ai Docs", false, { dir: REPO });
  offHere(["claude.ai Docs"]);
  l = await mcp.list("claude", { dir: REPO });
  assert.equal(l.checking, false, "off needs no check");
  assert.deepEqual([rows(l)["stub-tools"].status, rows(l)["claude.ai Docs"].status], ["connected", "disabled"]);
});

test("recovery a sign-in needs: a provider with no client for Cursor says so, and Codex's own log outranks its stored login", async () => {
  const http = require("http");
  let dcr = false;
  const server = http.createServer((req, res) => {
    req.resume();
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = (o) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(o));
    if (req.url === "/.well-known/oauth-protected-resource/mcp") return json({ resource: `${base}/mcp`, authorization_servers: [`${base}/`] });
    if (req.url === "/.well-known/oauth-authorization-server") return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, client_id_metadata_document_supported: true, ...(dcr ? { registration_endpoint: `${base}/register` } : {}) });
    res.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
  });
  await new Promise((r) => server.listen(PORT + 1, "127.0.0.1", r));
  const url = `http://127.0.0.1:${PORT + 1}/mcp`;
  const file = path.join(HOME, ".cursor", "mcp.json");
  const cursorBefore = process.env.CURSOR_AGENT_BIN;
  const quiet = path.join(tmp, "cursor-auth");
  fs.writeFileSync(quiet, `#!/bin/sh\ncase "$1" in --version) echo 1.0;; mcp) echo "remote: requires_authentication";; esac\n`, { mode: 0o755 });
  process.env.CURSOR_AGENT_BIN = quiet;
  try {
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { remote: { url } } }));
    let row = (await mcp.test("cursor", "remote", { dir: REPO })).server;
    assert.deepEqual([row.status, row.noClient], ["needs-auth", true], "no registration, and Cursor sends no metadata document");
    assert.match(row.error, /no Cursor client/);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { remote: { url, auth: { CLIENT_ID: "given" } } } }));
    row = (await mcp.test("cursor", "remote", { dir: REPO })).server;
    assert.deepEqual([row.status, row.noClient, row.error], ["needs-auth", false, ""], "a client ID of its own can sign in");
    process.env.DEVIN_BIN = devinBin;
    row = (await mcp.test("devin", "remote", { dir: REPO })).server;
    assert.deepEqual([row.scope, row.noClient], ["imported", true], "Devin, importing Cursor's entry, has no client: Cursor's key isn't Devin's");
    delete process.env.DEVIN_BIN;
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { remote: { url, headers: { Authorization: "Bearer stale" } } } }));
    row = (await mcp.test("cursor", "remote", { dir: REPO })).server;
    assert.deepEqual([row.status, row.noClient, row.error], ["failed", false, "It refused the key in its Authorization header"], "a key it refuses: no sign-in to offer, and Cursor's requires_authentication doesn't say otherwise");
    dcr = true;
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { remote: { url } } }));
    row = (await mcp.test("cursor", "remote", { dir: REPO })).server;
    assert.equal(row.noClient, false, "a provider that registers clients on the fly can too");

    // Codex: a stored login, and its log of a turn that ran without the server.
    const codexHome = path.join(tmp, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    const fake = path.join(tmp, "codex-auth");
    fs.writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in "--version ") echo 1.0;; "mcp list") echo '${JSON.stringify(["remote", "team_docs"].map((name) => ({ name, enabled: true, transport: { type: "streamable_http", url }, auth_status: "o_auth" })))}';; esac\n`, { mode: 0o755 });
    process.env.CODEX_BIN = fake;
    row = (await mcp.test("codex", "remote", { dir: REPO })).server;
    assert.equal(row.status, "signed-in", "no log: its stored login stands");
    let sqlite = true;
    try {
      require("child_process").execFileSync("sqlite3", ["-version"]);
    } catch {
      sqlite = false;
    }
    if (sqlite) {
      const now = Math.floor(Date.now() / 1000);
      require("child_process").execFileSync("sqlite3", [
        path.join(codexHome, "logs_2.sqlite"),
        `create table logs (id integer primary key, ts integer, feedback_log_body text);
         insert into logs (ts, feedback_log_body) values (${now - 600}, 'mcp.request: MCP server startup failed server_name="remote" error=OAuth authorization server issuer changed for server remote; authorization required');
         insert into logs (ts, feedback_log_body) values (${now - 60}, 'catalog_capture: omitting MCP server without an exact ready client server_name=remote');
         insert into logs (ts, feedback_log_body) values (${now - 60}, 'catalog_capture: omitting MCP server without an exact ready client server_name=teamXdocs');`,
      ]);
      const l = await mcp.list("codex", { dir: REPO, refresh: true });
      row = l.servers.find((s) => s.name === "remote");
      assert.deepEqual([row.status, row.error], ["needs-auth", "Codex's sign-in is from an older sign-in server"], "its turns run without it: sign in again");
      assert.equal(l.servers.find((s) => s.name === "team_docs").status, "signed-in", "another server's log line, which `_` would match as a wildcard, isn't its");
    }
  } finally {
    process.env.CURSOR_AGENT_BIN = cursorBefore;
    delete process.env.CODEX_HOME;
    delete process.env.CODEX_BIN;
    fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    server.close();
  }
});

test("Devin: a server it imports from Cursor's file is Devin's to switch and edit, in its own file only; Cursor's switch tells Devin only when Devin took it from there", async () => {
  const cursorFile = path.join(HOME, ".cursor", "mcp.json");
  const devinFile = path.join(HOME, ".config", "devin", "mcp_config.json");
  const cwdLog = path.join(tmp, "devin-cwd.log");
  const read = (f) => JSON.parse(fs.readFileSync(f, "utf8")).mcpServers;
  const upgrades = require("../server/upgrades");
  const changed = upgrades.changed;
  const marked = [];
  upgrades.changed = (...a) => marked.push(a);
  process.env.DEVIN_BIN = devinBin;
  const row = async (dir = REPO) => (await mcp.list("devin", { dir })).servers.find((s) => s.name === "docs");
  try {
    fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: [serverFile], env: { FAKE_VERSION: "9" } } } }));
    fs.mkdirSync(path.dirname(devinFile), { recursive: true });
    fs.writeFileSync(devinFile, JSON.stringify({ mcpServers: {} }));
    const cursorText = fs.readFileSync(cursorFile, "utf8");

    const l = await mcp.list("devin", { dir: REPO, refresh: true });
    assert.equal(fs.readFileSync(cwdLog, "utf8").trim().split("\n").pop(), REPO, "Devin is asked in the folder, whose precedence it is");
    assert.deepEqual(l.files, ["~/.config/devin/mcp_config.json"], "Devin's list is written to its own file only");
    let r = await row();
    assert.deepEqual([r.scope, r.source, r.editable, r.removable, r.toggleable, r.envKeys], ["imported", "~/.cursor/mcp.json", true, false, true, ["FAKE_VERSION"]]);
    assert.equal("sharedWith" in r, false, "paired with no agent");
    assert.match(r.note, /Devin imports this from ~\/\.cursor\/mcp\.json.*for Devin only/);
    await assert.rejects(mcp.remove("devin", "docs", { dir: REPO }), /imports this/, "not Devin's to delete");

    await mcp.setEnabled("devin", "docs", false, { dir: REPO });
    assert.equal(fs.readFileSync(cursorFile, "utf8"), cursorText, "Cursor's file untouched");
    assert.deepEqual(read(devinFile).docs, { command: process.execPath, args: [serverFile], disabled: true }, "off in Devin's own file, with no env values");
    assert.deepEqual(marked, [["devin", "MCP servers"]], "only Devin is told");
    r = await row();
    assert.deepEqual([r.enabled, r.scope, r.source], [false, "imported", "~/.cursor/mcp.json"], "still Cursor's import, off for Devin");

    await mcp.setEnabled("devin", "docs", true, { dir: REPO });
    assert.deepEqual(read(devinFile), {}, "on takes Devin's entry away");
    assert.equal(fs.readFileSync(cursorFile, "utf8"), cursorText);
    assert.deepEqual([(await row()).enabled, (await row()).scope], [true, "imported"]);

    marked.length = 0;
    await mcp.save("devin", { name: "docs", original: "docs", form: { type: "stdio", command: process.execPath, args: [serverFile, "--devin"], env: [{ key: "FAKE_VERSION", value: "" }] } }, { dir: REPO });
    assert.deepEqual(read(devinFile).docs, { command: process.execPath, args: [serverFile, "--devin"], env: { FAKE_VERSION: "9" } }, "an edit is Devin's own copy, its secret carried over");
    assert.equal(fs.readFileSync(cursorFile, "utf8"), cursorText, "Cursor keeps its own");
    assert.deepEqual(marked, [["devin", "MCP servers"]]);
    r = await row();
    assert.deepEqual([r.scope, r.source, r.removable], ["user", "~/.config/devin/mcp_config.json", true]);

    marked.length = 0;
    const devinText = fs.readFileSync(devinFile, "utf8");
    await mcp.setEnabled("cursor", "docs", false, { dir: REPO });
    assert.equal(fs.readFileSync(devinFile, "utf8"), devinText, "Cursor's switch leaves Devin's file alone");
    assert.deepEqual(marked, [["cursor", "MCP servers"]], "and Devin, with its own copy, isn't told");
    await mcp.setEnabled("cursor", "docs", true, { dir: REPO });

    await mcp.remove("devin", "docs", { dir: REPO });
    assert.deepEqual(read(devinFile), {});
    assert.equal((await row()).scope, "imported", "Cursor's comes back for Devin");
    marked.length = 0;
    await mcp.setEnabled("cursor", "docs", false, { dir: REPO });
    assert.deepEqual(marked, [["cursor", "MCP servers"], ["devin", "MCP servers"]], "Devin took it from Cursor's file here: its sessions load the change too");
    await mcp.setEnabled("cursor", "docs", true, { dir: REPO });

    // From home Devin reads Cursor's file over its own: an override there is refused and undone.
    marked.length = 0;
    const before = fs.readFileSync(devinFile, "utf8");
    await assert.rejects(mcp.setEnabled("devin", "docs", false, { dir: HOME }), /keeps loading docs from ~\/\.cursor\/mcp\.json/);
    assert.equal(fs.readFileSync(devinFile, "utf8"), before, "Devin's file as it was");
    assert.equal(((JSON.parse(fs.readFileSync(path.join(process.env.BRIDGE_DATA_DIR, "mcp-stash.json"), "utf8")).devin || {}).docs), undefined, "nothing remembered");
    assert.deepEqual(marked, [], "nothing changed, nothing to restart");
    assert.equal((await row(HOME)).enabled, true);
  } finally {
    upgrades.changed = changed;
    delete process.env.DEVIN_BIN;
    fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: {} }));
  }
});
