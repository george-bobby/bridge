// Where worktrees live: one folder beside Bridge's checkout (the folder
// holding the data folder), a subfolder per project, and every way Bridge
// maps a folder to its project reading it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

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
const projects = require("../server/projects");
const memory = require("../server/memory");
const rules = require("../server/rules");
const jobs = require("../server/jobs");
const B = projects.add({ path: bridge, name: "bridge" });
const S = projects.add({ path: studio, name: "studio" });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("worktrees sit in one folder beside Bridge's checkout, one subfolder per project", () => {
  assert.equal(projects.WORKTREES, `${bridge}-worktrees`);
  assert.equal(projects.worktrees(S), path.join(`${bridge}-worktrees`, "studio"));
  assert.equal(projects.get(S.id).worktrees, path.join(`${bridge}-worktrees`, "studio"), "the API carries it");
  assert.equal(projects.withRoot().find((p) => p.id === B.id).worktrees, path.join(`${bridge}-worktrees`, "bridge"));
  assert.equal(projects.withRoot()[0].worktrees, undefined, "Default makes none");
});

test("a worktree belongs to its project, Bridge's own included", () => {
  const of = (dir) => projects.of({ opts: { workdir: dir } });
  assert.equal(of(path.join(`${bridge}-worktrees`, "studio", "fix-login")), S.id);
  assert.equal(of(path.join(`${bridge}-worktrees`, "studio", "fix-login", "app")), S.id);
  assert.equal(of(path.join(`${bridge}-worktrees`, "bridge", "sidebar")), B.id);
  assert.equal(of(path.join(bridge, "server")), B.id);
  assert.equal(of(studio), S.id);
  assert.equal(of(`${studio}-worktrees/old`), projects.DEFAULT, "the old sibling layout isn't read");
  assert.equal(of(`${bridge}-worktrees/old-bridge-worktree`), projects.DEFAULT, "nor the old flat one in the same folder");
});

test("the memory pointer and the Common rules name the folder", () => {
  const p = memory.pointer();
  assert.ok(p.includes(`- ${studio} (and its worktrees in ${path.join(`${bridge}-worktrees`, "studio")}/)`), p);
  assert.match(p, /longest matching path wins/);
  assert.ok(!p.includes(`${studio}-worktrees`), "not the old layout");
  assert.match(rules.defaults(), /\{\{WORKTREES\}\}\/<project>\/<branch>/);
  assert.equal(jobs.fill("at {{WORKTREES}}/x", { WORKTREES: jobs.WORKTREES }), `at ${bridge}-worktrees/x`);
});
