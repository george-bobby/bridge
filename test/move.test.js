// scripts/move.js: the old `<repo>-worktrees` layout moved into Bridge's
// worktrees folder, with the chats and agent histories pointing into it, on
// scratch repos, data folder and home. Bridge's own old folder is the new one.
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
const OLD = `${REPO}-worktrees`;
const BRIDGE = path.join(tmp, "bridge");
const ROOT = `${BRIDGE}-worktrees`;
const NEW = path.join(ROOT, "studio");
const TOOLS = path.join(tmp, "tools");
const RULE = "3. Work in your worktree; another goes at `<repo>-worktrees/<branch>`, one level deep.\n";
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

const fix = path.join(OLD, "fix");
const busy = path.join(OLD, "busy");
let sleeper = null;
test.before(() => {
  fs.mkdirSync(REPO, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  write(path.join(DATA, "projects.json"), [{ id: "studio", name: "studio", path: REPO }, { id: "bridge", name: "bridge", path: BRIDGE }, { id: "tools", name: "tools", path: TOOLS }]);
  // A checkout moved after its worktree was made: their links point at where it was.
  const was = path.join(tmp, "tools-was");
  fs.mkdirSync(was);
  git(["init", "-q", "-b", "main"], was);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], was);
  git(["worktree", "add", "-q", "-b", "old", path.join(`${TOOLS}-worktrees`, "old")], was);
  fs.renameSync(was, TOOLS);
  git(["init", "-q", "-b", "main"], BRIDGE);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], BRIDGE);
  // Bridge's old flat folder: one of its worktrees stands where studio's folder goes.
  git(["worktree", "add", "-q", "-b", "sidebar", path.join(ROOT, "sidebar")], BRIDGE);
  git(["worktree", "add", "-q", "-b", "studio", path.join(ROOT, "studio")], BRIDGE);
  git(["worktree", "add", "-q", "-b", "fix", fix]);
  git(["worktree", "add", "-q", "-b", "busy", busy]);
  write(path.join(fix, "wip.txt"), "not committed\n");
  fs.mkdirSync(path.join(OLD, "notes"));
  write(path.join(DATA, "tasks", "t-1", "meta.json"), { id: "t-1", worktree: fix, repo: REPO });
  write(path.join(DATA, "runs", "t-1.json"), { runId: "t-1", opts: { workdir: fix }, messages: [{ role: "assistant", workdir: path.join(fix, "app"), text: `ran in ${fix}` }] });
  write(path.join(claude(fix), "s-1.jsonl"), `${JSON.stringify({ type: "user", cwd: fix, text: `in ${fix}` })}\n${JSON.stringify({ cwd: path.join(fix, "app") })}\n`);
  write(path.join(claude(`${fix}-2`), "s-2.jsonl"), `${JSON.stringify({ cwd: `${fix}-2` })}\n`);
  write(path.join(cursor(fix), "c-1", "meta.json"), "{}");
  write(path.join(DATA, "rules.md"), RULE);
  sleeper = spawn("sleep", ["60"], { cwd: busy, stdio: "ignore" });
});
test.after(() => {
  if (sleeper) sleeper.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a dry run says what it would do and changes nothing", () => {
  const out = move();
  assert.ok(out.indexOf("bridge:") < out.indexOf("studio:"), "Bridge's own first");
  assert.match(out, /move +sidebar/);
  assert.match(out, /move +studio\n/);
  assert.match(out, /move +fix · chats t-1/);
  assert.match(out, /move +old \(repairs git's links first/);
  assert.match(out, /held +busy: processes working in it/);
  assert.match(out, /skip +notes: not a linked worktree/);
  assert.match(out, /would rewrite the worktree sentence/);
  assert.ok(fs.existsSync(path.join(fix, "wip.txt")));
  assert.ok(git(["rev-parse", "--abbrev-ref", "HEAD"], NEW) === "studio", "nothing moved");
  assert.equal(read(path.join(DATA, "tasks", "t-1", "meta.json")).worktree, fix);
  assert.ok(fs.existsSync(claude(fix)) && fs.existsSync(cursor(fix)));
  assert.equal(fs.readFileSync(path.join(DATA, "rules.md"), "utf8"), RULE);
});

test("apply moves the idle worktree with its work, chats and histories; a busy one waits", () => {
  const out = move("--apply");
  const to = path.join(NEW, "fix");
  assert.match(out, /moved +fix/);
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], path.join(ROOT, "bridge", "studio")), "studio", "Bridge's worktree went one level down first");
  assert.ok(fs.existsSync(path.join(ROOT, "bridge", "sidebar")));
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
  assert.equal(fs.readFileSync(path.join(DATA, "rules.md"), "utf8"), `3. Work in your worktree; another goes at \`${ROOT}/<project>/<branch>\`, one level deep.\n`);
});

test("a rerun moves what was held, and the emptied folder goes", () => {
  sleeper.kill();
  sleeper = null;
  fs.rmdirSync(path.join(OLD, "notes"));
  let out = "";
  for (let i = 0; i < 50 && !/moved +busy/.test(out); i++) out = move("--apply"); // until lsof no longer sees the sleep
  assert.match(out, /moved +busy/);
  assert.ok(!fs.existsSync(OLD), "the old folder is gone");
  assert.deepEqual(fs.readdirSync(ROOT).sort(), ["bridge", "studio", "tools"], "the new one holds a folder per project");
  assert.match(move("--apply"), /0 moved, 0 held, 0 skipped/);
});
