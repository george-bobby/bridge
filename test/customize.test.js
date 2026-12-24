// Settings › Skills: skills are listed from every agent's folders, edited,
// created and deleted (to the Trash), and nothing outside a skills folder can
// be read or written through it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-customize-")));
const HOME = path.join(tmp, "home");
process.env.BRIDGE_MCP_HOME = HOME;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const c = require("../server/customize");

const skill = (dir, name, desc) => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\nBody of ${name}.\n`);
};

const REPO = path.join(tmp, "repo");
fs.mkdirSync(REPO);
execFileSync("git", ["init", "-q", REPO]);
skill(path.join(HOME, ".claude", "skills"), "fetch", "Fetch a ticket");
skill(path.join(HOME, ".agents", "skills"), "shared-one", "Read by several agents");
skill(path.join(HOME, ".codex", "skills"), "triage", "Sort bugs");
skill(path.join(REPO, ".claude", "skills"), "repo-rules", "This repo's rules");
// A skill linked in from elsewhere: deleting it only removes the link.
skill(path.join(tmp, "elsewhere"), "linked", "Lives outside");
fs.symlinkSync(path.join(tmp, "elsewhere", "linked"), path.join(HOME, ".claude", "skills", "linked"));

test("lists every agent's skills; project ones only with a repo", () => {
  const user = c.listSkills().skills;
  assert.deepEqual(user.map((s) => `${s.agent}/${s.scope}/${s.name}`).sort(), ["claude/user/fetch", "claude/user/linked", "codex/user/triage", "shared/user/shared-one"]);
  assert.equal(user.find((s) => s.name === "fetch").description, "Fetch a ticket");
  assert.match(user.find((s) => s.name === "linked").link, /elsewhere\/linked$/);
  const withRepo = c.listSkills(REPO).skills;
  assert.ok(withRepo.some((s) => s.scope === "project" && s.name === "repo-rules"));
});

test("edit, create and delete, all inside the skills folders", () => {
  const fetch = c.listSkills().skills.find((s) => s.name === "fetch");
  assert.match(c.readSkill(fetch.file).text, /Body of fetch/);
  c.writeSkill(fetch.file, "---\nname: fetch\ndescription: Changed\n---\n");
  assert.equal(c.listSkills().skills.find((s) => s.name === "fetch").description, "Changed");
  // A folded description reads as its lines, never as ">" (the commands list parses it the same way).
  c.writeSkill(fetch.file, "---\nname: fetch\ndescription: >\n  Gather a ticket's context,\n  then plan it.\nargument-hint: \"[url]\"\n---\n");
  assert.equal(c.listSkills().skills.find((s) => s.name === "fetch").description, "Gather a ticket's context, then plan it.");
  assert.equal(c.frontmatter(c.readSkill(fetch.file).text)["argument-hint"], "[url]");
  assert.equal(c.frontmatter("---\ndescription: >\n  One.\n\n  Two.\nname: x\n---\n").description, "One. Two.", "a blank line inside the block is a paragraph, not its end");

  const made = c.createSkill({ agent: "cursor", scope: "user", name: "Figma to Code", description: "Frames to components" });
  assert.equal(made.dir, path.join(HOME, ".cursor", "skills", "figma-to-code"));
  assert.match(fs.readFileSync(made.file, "utf8"), /^---\nname: figma-to-code\ndescription: Frames to components\n---/);
  assert.throws(() => c.createSkill({ agent: "cursor", scope: "user", name: "figma to code" }), /already exists/);
  assert.throws(() => c.createSkill({ agent: "claude", scope: "project", name: "x" }), /project/);

  const out = c.deleteSkill(made.dir);
  assert.ok(!fs.existsSync(made.dir) && fs.existsSync(out.trashed), "moved to the Trash, recoverable");
  const linked = c.listSkills().skills.find((s) => s.name === "linked");
  assert.equal(c.deleteSkill(linked.dir).link, true);
  assert.ok(fs.existsSync(path.join(tmp, "elsewhere", "linked", "SKILL.md")), "the linked skill itself stays");
});

test("refuses anything outside a skills folder", () => {
  fs.writeFileSync(path.join(tmp, "secret.md"), "x");
  assert.throws(() => c.readSkill(path.join(tmp, "secret.md")), /SKILL\.md/);
  assert.throws(() => c.readSkill(path.join(tmp, "elsewhere", "linked", "SKILL.md")), /not a skill folder/);
  assert.throws(() => c.writeSkill(path.join(HOME, ".claude", "skills", "..", "..", "x", "SKILL.md"), "hi"), /not a skill folder/);
  assert.throws(() => c.deleteSkill(path.join(HOME, ".claude", "skills")), /not a skill folder/);
  assert.throws(() => c.deleteSkill(HOME), /not a skill folder/);
});

test("a plugin id can't pass for a flag", async () => {
  await assert.rejects(c.claudePlugin("install", "--plugin-dir=/tmp"), /bad plugin id/);
});

test("Codex plugins come from config.toml, described by the cached manifest", () => {
  const codex = path.join(HOME, ".codex");
  const cached = path.join(codex, "plugins", "cache", "openai-bundled", "browser", "1.0.0", ".codex-plugin");
  fs.mkdirSync(cached, { recursive: true });
  fs.writeFileSync(path.join(cached, "plugin.json"), JSON.stringify({ name: "browser", version: "1.0.0", interface: { displayName: "Browser", shortDescription: "Drive a browser" } }));
  fs.writeFileSync(
    path.join(codex, "config.toml"),
    ['model = "gpt-5"', "", '[plugins."browser@openai-bundled"]', "enabled = true", "", '[plugins."pdf@openai-primary-runtime"]', "enabled = false", "", "[mcp_servers.x]", 'command = "x"', ""].join("\n"),
  );
  const prev = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    const out = c.codexPlugins().plugins;
    assert.deepEqual(out.map((p) => [p.id, p.name, p.enabled, p.version]), [
      ["browser@openai-bundled", "Browser", true, "1.0.0"],
      ["pdf@openai-primary-runtime", "pdf", false, ""],
    ]);
    assert.equal(out[0].description, "Drive a browser");
  } finally {
    if (prev != null) process.env.CODEX_HOME = prev;
  }
});

test("Devin's plugin list parses, same-named installs kept apart", () => {
  const out = c.parseDevinPlugins("Installed plugins\n\n  • slack v1.1.0\n  • linear (claude-plugins-official#external_plugins/linear) unversioned\n  • linear (devin-marketplace#plugins/linear) unversioned\n  • old v0.1.0 (blocked)\n");
  assert.deepEqual(out.map((p) => [p.id, p.name, p.version, p.blocked]), [
    ["slack", "slack", "1.1.0", false],
    ["linear@claude-plugins-official#external_plugins/linear", "linear", "", false],
    ["linear@devin-marketplace#plugins/linear", "linear", "", false],
    ["old", "old", "0.1.0", true],
  ]);
});

test("Devin's plugin list is read once a minute: again on ?refresh, after a remove or a change to installed.json", async () => {
  const log = path.join(tmp, "devin.log");
  const fake = path.join(tmp, "devin");
  fs.writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${log}"\necho "  • slack v1.1.0"\n`, { mode: 0o755 });
  process.env.DEVIN_BIN = fake;
  const lists = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("plugins list")).length;
  try {
    assert.deepEqual((await c.devinPlugins()).plugins.map((p) => p.id), ["slack"]);
    await c.devinPlugins();
    assert.equal(lists(), 1, "cached");
    await c.devinPlugins({ refresh: true });
    assert.equal(lists(), 2);
    await c.agentPlugin("devin", "remove", "slack");
    await c.devinPlugins();
    assert.equal(lists(), 3, "a remove drops it");
    const installed = path.join(HOME, ".local", "share", "devin", "cli", "plugins_cache", "installed.json");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, "{}");
    await c.devinPlugins();
    assert.equal(lists(), 4, "an install from elsewhere shows");
  } finally {
    delete process.env.DEVIN_BIN;
  }
});

test("Codex and Devin plugins only take remove, and no flags", async () => {
  await assert.rejects(c.agentPlugin("codex", "remove", "--force"), /bad plugin id/);
  await assert.rejects(c.agentPlugin("devin", "install", "acme/x"), /unknown action/);
  await assert.rejects(c.agentPlugin("cursor", "remove", "x"), /can't be changed/);
});

test("each agent's config file, in the scratch home", () => {
  assert.equal(c.configFile("claude").file, path.join(HOME, ".claude", "settings.json"));
  assert.equal(c.configFile("codex").file, path.join(HOME, ".codex", "config.toml"));
  assert.equal(c.configFile("cursor").file, path.join(HOME, ".cursor", "cli-config.json"));
  assert.deepEqual(c.configFile("devin"), { file: path.join(HOME, ".config", "devin", "config.json"), format: "jsonc" });
  assert.throws(() => c.configFile("shared"), /no config file/);
});

test("a config saves only when it parses, in one rename, keeping the copy it replaces", () => {
  const file = c.configFile("claude").file;
  const fresh = c.readConfig("claude");
  assert.deepEqual([fresh.exists, fresh.text, fresh.version], [false, "{}\n", ""], "not there yet: an empty object to start from");
  const first = c.writeConfig("claude", { text: '{\n  "model": "opus"\n}\n', version: fresh.version });
  assert.equal(first.saved, true);
  assert.equal(fs.readFileSync(file, "utf8"), '{\n  "model": "opus"\n}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "a new one is yours alone: it can hold keys");
  assert.equal(first.backup, "", "nothing to keep the first time");

  fs.chmodSync(file, 0o644);
  const read = c.readConfig("claude");
  assert.equal(read.version, first.version);
  const second = c.writeConfig("claude", { text: '{ "model": "sonnet" }\n', version: read.version });
  assert.equal(second.saved, true);
  assert.equal(fs.readFileSync(`${file}.bridge.bak`, "utf8"), '{\n  "model": "opus"\n}\n', "the copy it replaced");
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, "permissions kept");
  assert.equal(fs.statSync(`${file}.bridge.bak`).mode & 0o777, 0o644);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp-")), [], "no temp file left behind");

  // What won't parse is refused where it breaks, without quoting the file, and nothing is written.
  assert.throws(() => c.writeConfig("claude", { text: '{\n  "token": "sk-live-9",\n}', version: second.version }), (e) => /line 3, column 1/.test(e.message) && !e.message.includes("sk-live"));
  assert.throws(() => c.writeConfig("claude", { text: '{"token": sk-live-9}', version: second.version }), (e) => /Not valid JSON/.test(e.message) && !e.message.includes("sk-live"));
  assert.throws(() => c.writeConfig("claude", { text: "[1]", version: second.version }), /one JSON object/);
  assert.throws(() => c.writeConfig("claude", { text: '// note\n{"a": 1}', version: second.version }), /Not valid JSON/, "Claude's file takes no comments");
  assert.equal(fs.readFileSync(file, "utf8"), '{ "model": "sonnet" }\n');
});

test("a config changed outside since it was read isn't overwritten; saving on what's there now is", () => {
  const file = c.configFile("cursor").file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ "version": 1 }\n');
  const read = c.readConfig("cursor");
  fs.writeFileSync(file, '{ "version": 2 }\n'); // cursor-agent wrote it meanwhile
  const out = c.writeConfig("cursor", { text: '{ "version": 3 }\n', version: read.version });
  assert.deepEqual([out.saved, out.conflict], [false, true]);
  assert.equal(fs.readFileSync(file, "utf8"), '{ "version": 2 }\n', "theirs kept");
  assert.equal(out.version, c.readConfig("cursor").version, "says what's there now");
  assert.equal(c.writeConfig("cursor", { text: '{ "version": 3 }\n', version: out.version }).saved, true, "Keep mine: yours, over theirs");
  assert.equal(fs.readFileSync(file, "utf8"), '{ "version": 3 }\n');
});

test("Codex's TOML and Devin's commented JSON are checked as those agents read them", () => {
  const codex = c.readConfig("codex");
  assert.equal(codex.format, "toml");
  assert.throws(() => c.writeConfig("codex", { text: 'model = "a"\nmodel = "b"\n', version: codex.version }), /Not valid TOML, line 2: duplicate key model/);
  assert.equal(c.writeConfig("codex", { text: 'model = "gpt-6.1"\n[mcp_servers.docs]\nurl = "https://docs.acme.dev/mcp"\n', version: codex.version }).saved, true);
  const devin = '// Devin CLI\n{\n  /* the model */ "agent": { "model": "sonnet" },\n  "theme_mode": "dark" // or light\n}\n';
  assert.equal(c.writeConfig("devin", { text: devin, version: "" }).saved, true);
  assert.equal(c.readConfig("devin").text, devin, "comments kept as written");
  assert.throws(() => c.writeConfig("devin", { text: '{\n  // ok\n  "a": \n}', version: c.readConfig("devin").version }), /line 4, column 1/);
});

test("a linked config is saved where the link points; the link stays", () => {
  const target = path.join(tmp, "dotfiles", "settings.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "{}\n");
  const file = c.configFile("claude").file;
  fs.rmSync(file);
  fs.symlinkSync(target, file);
  c.writeConfig("claude", { text: '{ "model": "haiku" }\n', version: c.readConfig("claude").version });
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.equal(fs.readFileSync(target, "utf8"), '{ "model": "haiku" }\n');
  assert.equal(fs.readFileSync(`${target}.bridge.bak`, "utf8"), "{}\n");
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
