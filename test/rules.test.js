/**
 * Common rules (server/rules.js): the shipped default, an edited copy that
 * wins until reset, written into every agent's home (a scratch one here),
 * and the block every worker and orchestrator prompt ends with otherwise.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rules-")));
const HOME = path.join(tmp, "home");
process.env.BRIDGE_MCP_HOME = HOME;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
process.env.SLACK_USER_NAME = "Ada";

const rules = require("../server/rules");
const jobs = require("../server/jobs");
const memory = require("../server/memory");
const store = require("../server/store");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const CLAUDE = path.join(HOME, ".claude", "CLAUDE.md");
const CLAUDE_RULES = path.join(HOME, ".claude", "bridge-rules.md");
const CODEX = path.join(HOME, ".codex", "AGENTS.md");
const CURSOR = path.join(HOME, ".cursor", "rules", "bridge-rules.mdc");
const readOr = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

const prompts = () => {
  const config = store.readConfig();
  return [jobs.systemPrompt({ runId: "t-rules", kind: "task" }, config), jobs.systemPrompt({ runId: "orchestrator", kind: "orchestrator" }, config)];
};

test("until the home carries them, the default rules ship in every prompt, with the user's name filled in", () => {
  const r = rules.get();
  assert.equal(r.custom, false);
  assert.equal(r.text, fs.readFileSync(rules.DEFAULT, "utf8").trim());
  assert.match(r.text, /origin\/main/);
  assert.equal(rules.inHome(), false);
  assert.deepEqual(r.home, []);
  for (const p of prompts()) {
    assert.match(p, /## Common rules\n\nThese hold in every repo/);
    assert.match(p, /unless Ada says to use the current one/);
    assert.doesNotMatch(p, /\{\{USER\}\}/);
  }
});

test("connect writes them into every agent's home, and then no prompt carries them", () => {
  fs.mkdirSync(path.dirname(CODEX), { recursive: true });
  fs.writeFileSync(CODEX, "# Mine\n\nKeep this.\n");
  memory.connect();
  rules.connect();
  rules.connect();
  const codex = readOr(CODEX);
  assert.match(codex, /^# Mine\n\nKeep this\.\n\n<!-- bridge:memory -->[\s\S]*<!-- \/bridge:memory -->\n\n<!-- bridge:rules -->\n## Common rules\n\nThese hold in every repo/);
  assert.equal(codex.match(/bridge:rules -->/g).length, 2, "one block, however often it runs");
  assert.match(codex, /unless Ada says to use the current one/);
  assert.doesNotMatch(codex, /\{\{USER\}\}/);
  assert.match(readOr(CLAUDE), /<!-- bridge:rules -->\n@bridge-rules\.md\n<!-- \/bridge:rules -->/);
  assert.match(readOr(CLAUDE_RULES), /^## Common rules\n\nThese hold/);
  assert.match(readOr(CURSOR), /^---\ndescription: Common rules from Bridge\nalwaysApply: true\n---\n\n## Common rules\n\nThese hold/);

  assert.equal(rules.inHome(), true);
  assert.deepEqual(rules.get().home, [
    { path: "~/.claude/bridge-rules.md", agents: "Claude Code" },
    { path: "~/.codex/AGENTS.md", agents: "Codex" },
    { path: "~/.cursor/rules/bridge-rules.mdc", agents: "Cursor, Devin" },
  ]);
  for (const p of prompts()) assert.doesNotMatch(p, /## Common rules/);

  // Edited behind the server's back: the home no longer has the rules in force.
  fs.writeFileSync(rules.FILE, "1. By hand.\n");
  assert.equal(rules.inHome(), false);
  for (const p of prompts()) assert.match(p, /## Common rules\n\n1\. By hand\./);
  fs.rmSync(rules.FILE);
  assert.equal(rules.inHome(), true);
});

test("each agent reads the Common rules and the memory pointer once", () => {
  // What each reads from your home: Claude Code CLAUDE.md with its imports,
  // Codex its AGENTS.md, Cursor its rules; Devin CLAUDE.md without its imports
  // and Cursor's rules (`devin rules list`).
  const cursor = () => fs.readdirSync(path.dirname(CURSOR)).map((f) => readOr(path.join(path.dirname(CURSOR), f))).join("\n");
  const claude = () => readOr(CLAUDE).replace(/^@(\S+)$/gm, (_, f) => readOr(path.join(path.dirname(CLAUDE), f)) || "");
  const reads = { claude: claude(), codex: readOr(CODEX), cursor: cursor(), devin: `${readOr(CLAUDE)}\n${cursor()}` };
  for (const [agent, text] of Object.entries(reads)) {
    assert.equal(text.split("## Common rules").length - 1, 1, `${agent}: the Common rules once`);
    assert.equal(text.split("## Shared memory").length - 1, 1, `${agent}: the memory pointer once`);
  }
  assert.ok(readOr(CLAUDE).length < 200, "CLAUDE.md carries only the imports");
});

test("an edit replaces the block in place; blank removes all three; reset writes the default", () => {
  const before = readOr(CODEX);
  rules.save("1. Always rebase from main.\r\n");
  assert.equal(fs.readFileSync(rules.FILE, "utf8"), "1. Always rebase from main.\n");
  assert.deepEqual([rules.get().custom, rules.get().text], [true, "1. Always rebase from main."]);
  const codex = readOr(CODEX);
  assert.equal(codex, before.replace(/(<!-- bridge:rules -->\n)[\s\S]*(\n<!-- \/bridge:rules -->)/, "$1## Common rules\n\n1. Always rebase from main.$2"));
  assert.equal(readOr(CLAUDE_RULES), "## Common rules\n\n1. Always rebase from main.\n");
  assert.match(readOr(CURSOR), /## Common rules\n\n1\. Always rebase from main\.\n$/);
  for (const p of prompts()) assert.doesNotMatch(p, /Always rebase/);

  rules.save(rules.get().default);
  assert.equal(fs.existsSync(rules.FILE), false);

  rules.save("   ");
  assert.equal(rules.get().custom, true);
  assert.match(readOr(CODEX), /^# Mine\n\nKeep this\.\n\n<!-- bridge:memory -->[\s\S]*<!-- \/bridge:memory -->\n$/, "the user's text and the memory block stay");
  assert.doesNotMatch(readOr(CLAUDE), /bridge:rules|Common rules/);
  assert.equal(readOr(CLAUDE_RULES), null);
  assert.equal(readOr(CURSOR), null);
  for (const p of prompts()) assert.doesNotMatch(p, /## Common rules/);

  const r = rules.reset();
  assert.equal(r.custom, false);
  assert.equal(r.home.length, 3);
  for (const f of [CLAUDE_RULES, CODEX, CURSOR]) assert.match(readOr(f), /## Common rules\n\nThese hold in every repo/);
  assert.throws(() => rules.save("x".repeat(20001)), /limited/);
});

test("a home it can't write to leaves the rules in every prompt", () => {
  fs.rmSync(path.dirname(CODEX), { recursive: true });
  fs.writeFileSync(path.dirname(CODEX), "a file where the folder goes");
  const error = console.error;
  console.error = () => {};
  try {
    rules.connect();
  } finally {
    console.error = error;
  }
  assert.equal(rules.inHome(), false);
  assert.deepEqual(rules.get().home, []);
  assert.deepEqual(rules.get().failed.map((f) => f.split(":")[0]), [CODEX.replace(HOME, "~")], "said, file by file");
  for (const p of prompts()) assert.match(p, /## Common rules\n\nThese hold in every repo/);
  // The others are still updated: blank rules leave Claude's and Cursor's files.
  console.error = () => {};
  try {
    rules.save("");
  } finally {
    console.error = error;
  }
  assert.doesNotMatch(readOr(CLAUDE), /bridge:rules/);
  assert.equal(fs.existsSync(CURSOR), false);
});

test("a file it can't read is never written over", () => {
  fs.writeFileSync(CLAUDE, "# Mine\n");
  fs.chmodSync(CLAUDE, 0o000);
  const error = console.error;
  console.error = () => {};
  try {
    rules.save("Rule one.");
  } finally {
    console.error = error;
    fs.chmodSync(CLAUDE, 0o644);
  }
  assert.equal(fs.readFileSync(CLAUDE, "utf8"), "# Mine\n");
  assert.ok(rules.get().failed.some((f) => f.startsWith(CLAUDE.replace(HOME, "~"))));
});
