// scripts/move.js: the old layouts (`<bridge>-worktrees/<project>/<name>` and
// `<repo>-worktrees/<name>`) moved into Bridge's `worktrees/` folder, with the
// chats and agent histories pointing into them, on scratch repos, data folder
// and home.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-move-")));
const HOME = path.join(tmp, "home");
const DATA = path.join(tmp, "bridge", "data");
const REPO = path.join(tmp, "studio");
const FLAT = `${REPO}-worktrees`;
const BRIDGE = path.join(tmp, "bridge");
const BESIDE = `${BRIDGE}-worktrees`;
const ROOT = path.join(BRIDGE, "worktrees");
const NEW = path.join(ROOT, "studio");
const TOOLS = path.join(tmp, "tools");
const RULE = (at) => `3. Work in your worktree; another goes at \`${at}\`, one level deep.\n`;
const RULES = `${RULE("<repo>-worktrees/<branch>")}${RULE(`${BESIDE}/<project>/<branch>`)}`;
const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text));
};
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const claude = (dir) => path.join(HOME, ".claude", "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
const cursor = (dir) => path.join(HOME, ".cursor", "chats", crypto.createHash("md5").update(dir).digest("hex"));
const env = { ...process.env, HOME, BRIDGE_DATA_DIR: DATA, BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_PORT: "31991" };
delete env.CLAUDE_CONFIG_DIR;
const move = (...args) => execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "move.js"), ...args], { env, encoding: "utf8" });
const init = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
};

const fix = path.join(FLAT, "fix");
const busy = path.join(FLAT, "busy");
const login = path.join(BESIDE, "studio", "login");
let sleeper = null;
test.before(() => {
  init(REPO);
  write(path.join(DATA, "projects.json"), [{ id: "studio", name: "studio", path: REPO }, { id: "bridge", name: "bridge", path: BRIDGE }, { id: "tools", name: "tools", path: TOOLS }]);
  // A checkout moved after its worktree was made: their links point at where it was.
  const was = path.join(tmp, "tools-was");
  init(was);
  git(["worktree", "add", "-q", "-b", "old", path.join(BESIDE, "tools", "old")], was);
  fs.renameSync(was, TOOLS);
  init(BRIDGE);
  write(path.join(BRIDGE, "AGENTS.md"), "# rules\n");
  // Bridge's flat folder beside its checkout, which also holds the per-project one.
  git(["worktree", "add", "-q", "-b", "sidebar", path.join(BESIDE, "sidebar")], BRIDGE);
  git(["worktree", "add", "-q", "-b", "inbox", path.join(BESIDE, "bridge", "inbox")], BRIDGE);
  git(["worktree", "add", "-q", "-b", "login", login]);
  git(["worktree", "add", "-q", "-b", "fix", fix]);
  git(["worktree", "add", "-q", "-b", "busy", busy]);
  write(path.join(fix, "wip.txt"), "not committed\n");
  fs.mkdirSync(path.join(FLAT, "notes"));
  fs.mkdirSync(path.join(BESIDE, "gone", "x"), { recursive: true });
  write(path.join(DATA, "tasks", "t-1", "meta.json"), { id: "t-1", worktree: fix, repo: REPO });
  write(path.join(DATA, "runs", "t-1.json"), { runId: "t-1", opts: { workdir: fix }, messages: [{ role: "assistant", workdir: path.join(fix, "app"), text: `ran in ${fix}` }] });
  write(path.join(DATA, "tasks", "t-2", "meta.json"), { id: "t-2", worktree: login, repo: REPO });
  write(path.join(DATA, "runs", "t-2.json"), { runId: "t-2", opts: { workdir: login }, messages: [] });
  write(path.join(claude(fix), "s-1.jsonl"), `${JSON.stringify({ type: "user", cwd: fix, text: `in ${fix}` })}\n${JSON.stringify({ cwd: path.join(fix, "app") })}\n`);
  write(path.join(claude(`${fix}-2`), "s-2.jsonl"), `${JSON.stringify({ cwd: `${fix}-2` })}\n`);
  write(path.join(cursor(fix), "c-1", "meta.json"), "{}");
  write(path.join(DATA, "rules.md"), RULES);
  sleeper = spawn("sleep", ["60"], { cwd: busy, stdio: "ignore" });
});
test.after(() => {
  if (sleeper) sleeper.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a dry run says what it would do and changes nothing", () => {
  const out = move();
  assert.match(out, /move +sidebar/);
  assert.match(out, /move +inbox/);
  assert.match(out, /move +login · chats t-2/);
  assert.match(out, /move +fix · chats t-1/);
  assert.match(out, /move +old \(repairs git's links first/);
  assert.match(out, /held +busy: processes working in it/);
  assert.match(out, /skip +notes: not a linked worktree/);
  assert.match(out, /skip +gone: not a linked worktree/, "a folder beside Bridge no project claims");
  assert.match(out, /would rewrite the worktree sentence/);
  assert.match(out, new RegExp(`t-1 +${fix} → ${path.join(NEW, "fix")}`), "the chats to tell");
  assert.ok(fs.existsSync(path.join(fix, "wip.txt")));
  assert.ok(!fs.existsSync(ROOT), "nothing moved");
  assert.equal(read(path.join(DATA, "tasks", "t-1", "meta.json")).worktree, fix);
  assert.ok(fs.existsSync(claude(fix)) && fs.existsSync(cursor(fix)));
  assert.equal(fs.readFileSync(path.join(DATA, "rules.md"), "utf8"), RULES);
  assert.ok(!fs.existsSync(path.join(BRIDGE, ".cursorignore")));
});

test("apply moves the idle worktrees of both layouts with their work, chats and histories; a busy one waits", () => {
  const out = move("--apply");
  const to = path.join(NEW, "fix");
  assert.match(out, /moved +fix/);
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], path.join(ROOT, "bridge", "sidebar")), "sidebar", "Bridge's flat one");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], path.join(ROOT, "bridge", "inbox")), "inbox", "Bridge's per-project one");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], path.join(NEW, "login")), "login", "another project's per-project one");
  assert.equal(read(path.join(DATA, "tasks", "t-2", "meta.json")).worktree, path.join(NEW, "login"));
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], path.join(ROOT, "tools", "old")), "old", "the moved checkout's worktree was mended, then moved");
  assert.ok(git(["worktree", "list"], TOOLS).includes(path.join(ROOT, "tools", "old")));
  assert.equal(fs.readFileSync(path.join(to, "wip.txt"), "utf8"), "not committed\n", "uncommitted work came along");
  assert.ok(git(["worktree", "list"]).includes(to));
  assert.equal(git(["status", "--porcelain"], to), "?? wip.txt");
  assert.equal(read(path.join(DATA, "tasks", "t-1", "meta.json")).worktree, to);
  const run = read(path.join(DATA, "runs", "t-1.json"));
  assert.equal(run.opts.workdir, to);
  assert.equal(run.messages[0].workdir, path.join(to, "app"));
  assert.equal(run.messages[0].text, `ran in ${fix}`, "what the transcript says stays history");
  assert.ok(!fs.existsSync(claude(fix)));
  const lines = fs.readFileSync(path.join(claude(to), "s-1.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.cwd), [to, path.join(to, "app")]);
  assert.equal(lines[0].text, `in ${fix}`);
  assert.ok(fs.existsSync(claude(`${fix}-2`)), "a neighbour's history isn't this worktree's");
  assert.ok(fs.existsSync(path.join(cursor(to), "c-1", "meta.json")) && !fs.existsSync(cursor(fix)));
  assert.ok(fs.existsSync(busy), "held while a process works in it");
  assert.match(out, /kept .*studio-worktrees: 2 left/);
  assert.ok(!fs.existsSync(path.join(BESIDE, "studio")) && !fs.existsSync(path.join(BESIDE, "bridge")), "emptied project folders go");
  assert.equal(fs.readFileSync(path.join(DATA, "rules.md"), "utf8"), RULE("{{WORKTREES}}/<project>/<branch>").repeat(2));
  assert.equal(fs.readFileSync(path.join(BRIDGE, ".cursorignore"), "utf8"), "/AGENTS.md\n");
});

test("a rerun moves what was held, and the emptied folders go", () => {
  sleeper.kill();
  sleeper = null;
  fs.rmdirSync(path.join(FLAT, "notes"));
  fs.rmSync(path.join(BESIDE, "gone"), { recursive: true });
  let out = "";
  for (let i = 0; i < 50 && !/moved +busy/.test(out); i++) out = move("--apply"); // until lsof no longer sees the sleep
  assert.match(out, /moved +busy/);
  assert.ok(!fs.existsSync(FLAT), "the old folder beside the project is gone");
  assert.ok(!fs.existsSync(BESIDE), "and the one beside Bridge");
  assert.deepEqual(fs.readdirSync(ROOT).sort(), ["bridge", "studio", "tools"], "the new one holds a folder per project");
  assert.match(move("--apply"), /0 moved, 0 held, 0 skipped/);
});
