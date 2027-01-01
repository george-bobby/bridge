// Where worktrees live: one git-ignored `worktrees/` folder in Bridge's
// checkout (the folder holding the data folder), a subfolder per project,
// every way Bridge maps a folder to its project reading it, and the checkout's
// own AGENTS.md kept out of the sessions working there.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-layout-")));
const HOME = path.join(tmp, "home");
Object.assign(process.env, { BRIDGE_MCP_HOME: HOME, BRIDGE_DATA_DIR: path.join(tmp, "bridge", "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env") });
const repo = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
};
const bridge = repo("bridge");
const studio = repo("studio");
const WT = path.join(bridge, "worktrees");
const projects = require("../server/projects");
const memory = require("../server/memory");
const rules = require("../server/rules");
const jobs = require("../server/jobs");
const store = require("../server/store");
const B = projects.add({ path: bridge, name: "bridge" });
const S = projects.add({ path: studio, name: "studio" });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("worktrees sit in one folder inside Bridge's checkout, one subfolder per project", () => {
  assert.equal(projects.WORKTREES, WT);
  assert.equal(projects.worktrees(S), path.join(WT, "studio"));
  assert.equal(projects.get(S.id).worktrees, path.join(WT, "studio"), "the API carries it");
  assert.equal(projects.withRoot().find((p) => p.id === B.id).worktrees, path.join(WT, "bridge"));
  assert.equal(projects.withRoot()[0].worktrees, undefined, "Default makes none");
});

test("git leaves the folder and the .cursorignore alone in Bridge's repo", () => {
  const root = path.join(__dirname, "..");
  for (const f of ["worktrees/studio/fix-login/server/x.js", ".cursorignore"]) {
    assert.equal(spawnSync("git", ["check-ignore", "-q", "--no-index", f], { cwd: root }).status, 0, `${f} is ignored`);
  }
  assert.notEqual(spawnSync("git", ["check-ignore", "-q", "--no-index", "server/worktrees/x.js"], { cwd: root }).status, 0, "anchored at the root");
});

test("a worktree belongs to its project, though it sits inside Bridge's checkout", () => {
  const of = (dir) => projects.of({ opts: { workdir: dir } });
  assert.equal(of(path.join(WT, "studio", "fix-login")), S.id);
  assert.equal(of(path.join(WT, "studio", "fix-login", "app")), S.id);
  assert.equal(of(path.join(WT, "bridge", "sidebar")), B.id);
  assert.equal(of(path.join(bridge, "server")), B.id);
  assert.equal(of(studio), S.id);
  assert.equal(of(`${studio}-worktrees/old`), projects.DEFAULT, "the old sibling layout isn't read");
  assert.equal(of(`${bridge}-worktrees/studio/old`), projects.DEFAULT, "nor the old folder beside the checkout");
});

test("the memory pointer and the Common rules name the folder", () => {
  const p = memory.pointer();
  assert.ok(p.includes(`- ${studio} (and its worktrees in ${path.join(WT, "studio")}/)`), p);
  assert.match(p, /longest matching path wins/);
  assert.ok(!p.includes("-worktrees"), "not an old layout");
  assert.match(rules.defaults(), /\{\{WORKTREES\}\}\/<project>\/<branch>/);
  assert.equal(jobs.fill("at {{WORKTREES}}/x", { WORKTREES: jobs.WORKTREES }), `at ${WT}/x`);
});

test("Claude sessions in a worktree leave out the checkout's AGENTS.md and CLAUDE.md; the checkout's own keep them", () => {
  const settings = (workdir) => JSON.parse(jobs.sessionSettings("worker", store.readConfig(), "", { workdir }));
  assert.deepEqual(settings(path.join(WT, "studio", "fix-login")).claudeMdExcludes, [path.join(bridge, "AGENTS.md"), path.join(bridge, "CLAUDE.md")]);
  assert.equal(settings(bridge).claudeMdExcludes, undefined);
  assert.equal(settings(path.join(bridge, "server")).claudeMdExcludes, undefined);
  assert.equal(settings(studio).claudeMdExcludes, undefined);
  assert.equal(settings("").claudeMdExcludes, undefined);
});

test("the checkout's .cursorignore hides its own AGENTS.md from Cursor, anchored, kept beside what's there", () => {
  const file = path.join(bridge, ".cursorignore");
  assert.equal(projects.shield(), false, "no AGENTS.md, nothing to hide");
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(path.join(bridge, "AGENTS.md"), "# rules\n");
  fs.writeFileSync(file, "secrets/");
  assert.equal(projects.shield(), true);
  assert.equal(fs.readFileSync(file, "utf8"), "secrets/\n/AGENTS.md\n");
  assert.equal(projects.shield(), false, "once");
  assert.equal(fs.readFileSync(file, "utf8"), "secrets/\n/AGENTS.md\n");
});
