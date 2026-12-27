// The shared memory: proposals, approval, the index kept in step, and the
// pointers written into each agent's home (a scratch one here).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-memory-")));
const HOME = path.join(tmp, "home");
process.env.BRIDGE_MCP_HOME = HOME;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const repo = path.join(tmp, "repo");
fs.mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: repo });
const projects = require("../server/projects");
const memory = require("../server/memory");
const id = projects.add({ path: repo, name: "repo" }).id;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const topic = (name, desc, body) => `---\nname: ${name}\ndescription: "${desc}"\nmetadata:\n  type: feedback\n---\n${body}\n`;
const propose = (name, text) => {
  const dir = path.join(memory.dirOf(id), ".proposed");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};

test("an index entry stays one line, whatever the title or hook hold", () => {
  const text = memory.addToIndex("# Code\n", { name: "a.md", title: "Two\nlines [x]", hook: "a\n# Injected" });
  assert.equal(text, "# Code\n\n- [Two lines x](a.md) — a # Injected\n");
  assert.equal(memory.addToIndex(text, { name: "a.md", title: "Again", hook: "a # Injected" }), text, "a file is listed once");
  assert.equal(
    memory.addToIndex("# Code\n- [Tabs](a.md) — old\n\n# Other\n", { name: "a.md", title: "a", hook: "new" }),
    "# Code\n- [Tabs](a.md) — new\n\n# Other\n",
    "an amended file keeps its place and title and takes the new hook",
  );
  assert.equal(memory.addToIndex("# Code\n\n- [A](a.md) — x\n\n", { name: "b.md", title: "B", hook: "y" }), "# Code\n\n- [A](a.md) — x\n- [B](b.md) — y\n", "a new entry goes right under the last one");
});

test("a proposal is used only once approved, and approving lists it in the index", () => {
  propose("feedback-tabs.md", topic("feedback-tabs", "Indent with tabs", "Tabs, always."));
  let l = memory.list(id);
  assert.deepEqual(l.files.map((f) => f.name), []);
  assert.deepEqual(l.proposals.map((p) => [p.name, p.updates]), [["feedback-tabs.md", false]]);
  assert.doesNotMatch(memory.block(id), /Indent with tabs/);

  memory.approve(id, "feedback-tabs.md", topic("feedback-tabs", "Indent with tabs", "Tabs, edited."));
  l = memory.list(id);
  assert.deepEqual(l.files.map((f) => f.name), ["MEMORY.md", "feedback-tabs.md"]);
  assert.equal(l.proposals.length, 0);
  assert.match(memory.read(id, "feedback-tabs.md").text, /Tabs, edited/);
  assert.match(memory.read(id, "MEMORY.md").text, /\[Tabs\]\(feedback-tabs\.md\) — Indent with tabs/, "titled by its name in words, without the type");
  assert.match(memory.block(id), /^- feedback-tabs\.md: Indent with tabs$/m, "a session gets the file and its hook, not the title that restates it");
  assert.match(memory.block(id), /\.proposed/);
  propose("ci-cache.md", topic("ci-cache", "The cache restores main's build", "# Swift build cache\n\nRestores main's."));
  memory.approve(id, "ci-cache.md");
  assert.match(memory.read(id, "MEMORY.md").text, /— Indent with tabs\n- \[Swift build cache\]\(ci-cache\.md\) — The cache restores main's build\n$/, "a heading wins, and the line goes under the last");
  memory.remove(id, "ci-cache.md");
});

test("a proposal with an existing name amends that memory without a second index line", () => {
  propose("feedback-tabs.md", topic("feedback-tabs", "Indent with tabs", "Tabs, except YAML."));
  assert.equal(memory.list(id).proposals[0].updates, true);
  memory.approve(id, "feedback-tabs.md");
  assert.match(memory.read(id, "feedback-tabs.md").text, /except YAML/);
  propose("feedback-tabs.md", topic("feedback-tabs", "Indent with tabs, except YAML", "Tabs, except YAML."));
  memory.approve(id, "feedback-tabs.md");
  assert.equal(memory.read(id, "MEMORY.md").text.match(/feedback-tabs\.md/g).length, 1);
  assert.match(memory.read(id, "MEMORY.md").text, /— Indent with tabs, except YAML$/m);
});

test("a proposal without frontmatter is refused; discarding drops it", () => {
  propose("loose.md", "just a thought\n");
  assert.throws(() => memory.approve(id, "loose.md"), /description/);
  memory.discard(id, "loose.md");
  assert.equal(memory.list(id).proposals.length, 0);
});

test("the Inbox lists pending proposals, flags the ones not worth approving, and announces each once", () => {
  memory.scan(); // the first scan only seeds, so a restart doesn't re-announce
  propose("project-deploy.md", topic("project-deploy", "Deploys go through the release workflow", "Body here."));
  propose("loose.md", "just a thought\n");
  propose("feedback-tabs.md", fs.readFileSync(path.join(memory.dirOf(id), "feedback-tabs.md"), "utf8"));
  let s = memory.scan();
  assert.equal(s.changed, true);
  assert.deepEqual(s.added.map((a) => a.name).sort(), ["feedback-tabs.md", "loose.md", "project-deploy.md"]);
  assert.deepEqual(memory.scan(), { changed: false, added: [] });

  const byName = Object.fromEntries(memory.pending().map((p) => [p.name, p]));
  assert.equal(byName["project-deploy.md"].problem, "");
  assert.equal(byName["project-deploy.md"].body, "Body here.");
  assert.equal(byName["project-deploy.md"].project, id);
  assert.match(byName["loose.md"].problem, /No description/);
  assert.match(byName["feedback-tabs.md"].problem, /^Unchanged: same as the memory/);
  assert.equal(byName["feedback-tabs.md"].updates, true);

  for (const n of Object.keys(byName)) memory.discard(id, n);
  s = memory.scan();
  assert.deepEqual(s, { changed: true, added: [] });
  assert.deepEqual(memory.pending(), []);
});

test("a proposal's type is set in its file: rewritten in place, or added under metadata", () => {
  const read = (n) => fs.readFileSync(path.join(memory.dirOf(id), ".proposed", n), "utf8");
  propose("odd.md", "---\nname: odd\ndescription: Something odd\nmetadata:\n  type: gotcha\n  source: codex\n---\nBody.\n");
  propose("flat.md", "---\nname: flat\ndescription: Flat\ntype: note\n---\nBody.\n");
  propose("bare.md", "---\nname: bare\ndescription: No type\n---\nBody.\n");
  propose("loose.md", "just a thought\n");
  const byName = () => Object.fromEntries(memory.pending().map((p) => [p.name, p.problem]));
  assert.equal(byName()["odd.md"], `"gotcha" isn't a memory type: pick user, feedback, project or reference`);
  assert.equal(byName()["bare.md"], "No type: pick user, feedback, project or reference");
  assert.throws(() => memory.approve(id, "odd.md"), /metadata\.type of user \| feedback \| project \| reference/);
  assert.throws(() => memory.setType(id, "odd.md", "gotcha"), /one of user \| feedback \| project \| reference/);
  assert.throws(() => memory.setType(id, "gone.md", "project"), /no such proposal/);

  ["odd.md", "flat.md", "bare.md", "loose.md"].forEach((n, i) => fs.utimesSync(path.join(memory.dirOf(id), ".proposed", n), 1700000000 - i * 60, 1700000000 - i * 60));
  const before = memory.pending().map((p) => [p.name, p.mtime]);
  memory.setType(id, "odd.md", "project");
  memory.setType(id, "flat.md", "reference");
  memory.setType(id, "bare.md", "user");
  memory.setType(id, "loose.md", "feedback");
  assert.equal(read("odd.md"), "---\nname: odd\ndescription: Something odd\nmetadata:\n  type: project\n  source: codex\n---\nBody.\n", "the rest of the file untouched");
  assert.equal(read("flat.md"), "---\nname: flat\ndescription: Flat\ntype: reference\n---\nBody.\n");
  assert.equal(read("bare.md"), "---\nname: bare\ndescription: No type\nmetadata:\n  type: user\n---\nBody.\n");
  assert.equal(read("loose.md"), "---\nmetadata:\n  type: feedback\n---\njust a thought\n");
  assert.deepEqual(byName(), { "odd.md": "", "flat.md": "", "bare.md": "", "loose.md": "No description: add one before approving, it is the index line" });
  assert.deepEqual(memory.pending().map((p) => [p.name, p.mtime]), before, "each keeps its time and its place");
  for (const n of ["odd.md", "flat.md", "bare.md", "loose.md"]) memory.discard(id, n);
});

test("Approve All and Discard All act on what was counted, skip what has a problem and count what's gone", () => {
  propose("project-a.md", topic("project-a", "A", "Body a."));
  propose("project-b.md", topic("project-b", "B", "Body b."));
  propose("loose.md", "just a thought\n");
  propose("project-later.md", topic("project-later", "Later", "Arrived after the count."));
  const items = ["project-a.md", "project-b.md", "loose.md", "gone.md", "project-a.md"].map((name) => ({ project: id, name }));
  assert.throws(() => memory.bulk("keep", items), /approve or discard/);

  const out = memory.bulk("approve", items);
  assert.equal(out.done, 2);
  assert.equal(out.gone, 2, "one never there, one listed twice");
  assert.deepEqual(out.skipped.map((s) => [s.name, s.problem.split(":")[0]]), [["loose.md", "No description"]]);
  assert.deepEqual(memory.pending().map((p) => p.name).sort(), ["loose.md", "project-later.md"]);
  assert.match(memory.read(id, "MEMORY.md").text, /- \[A\]\(project-a\.md\) — A\n- \[B\]\(project-b\.md\) — B\n$/);

  assert.deepEqual(memory.bulk("discard", items), { done: 1, skipped: [], gone: 4, trashed: [] }, "discard drops one with a problem too");
  assert.deepEqual(memory.pending().map((p) => p.name), ["project-later.md"], "one that came after the count stays");
  memory.discard(id, "project-later.md");
  memory.remove(id, "project-a.md");
  memory.remove(id, "project-b.md");
});

test("deleting a memory removes its index line; names can't leave the folder", () => {
  memory.remove(id, "feedback-tabs.md");
  assert.deepEqual(memory.list(id).files.map((f) => f.name), ["MEMORY.md"]);
  assert.doesNotMatch(memory.read(id, "MEMORY.md").text, /feedback-tabs/);
  assert.throws(() => memory.read(id, "../../x.md"), /named like/);
  assert.throws(() => memory.list("nope"), /no such project/);
});

test("connect points every agent at the shared memory and keeps what was already there", () => {
  fs.mkdirSync(path.join(HOME, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".codex", "AGENTS.md"), "# Mine\n\nKeep this.\n");
  fs.mkdirSync(path.join(HOME, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".claude", "settings.json"), JSON.stringify({ theme: "dark" }));
  memory.connect();
  memory.connect();
  const codex = fs.readFileSync(path.join(HOME, ".codex", "AGENTS.md"), "utf8");
  assert.match(codex, /^# Mine\n\nKeep this\.\n\n<!-- bridge:memory -->/);
  assert.equal(codex.match(/bridge:memory -->/g).length, 2, "one block, however often it runs");
  assert.ok(codex.includes(path.join(memory.ROOT, id, "MEMORY.md")));
  assert.match(fs.readFileSync(path.join(HOME, ".claude", "CLAUDE.md"), "utf8"), /<!-- bridge:memory -->\n@bridge-memory\.md\n<!-- \/bridge:memory -->/, "Claude imports it: Devin, which skips imports, reads it once from Cursor's rule");
  assert.match(fs.readFileSync(path.join(HOME, ".claude", "bridge-memory.md"), "utf8"), /Shared memory[\s\S]*`metadata\.type` user \| feedback \| project \| reference\)/, "the pointer names the types too");
  assert.match(fs.readFileSync(path.join(HOME, ".cursor", "rules", "bridge-memory.mdc"), "utf8"), /alwaysApply: true/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(HOME, ".claude", "settings.json"), "utf8")), { theme: "dark", autoMemoryEnabled: false });
  // The pointer says how to propose: a session's block only says where.
  assert.match(memory.block(id), /see your shared-memory instructions\) go to `[^`]+\.proposed\/<kebab-name>\.md`/);
  assert.doesNotMatch(memory.block(id), /Propose a memory only/);
});

test("a server on a scratch data dir never writes the pointers into your real home", () => {
  const home = path.join(tmp, "real-home");
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, BRIDGE_DATA_DIR: path.join(tmp, "blank-data") };
  for (const k of ["BRIDGE_MCP_HOME", "BRIDGE_WRITE_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete env[k];
  const run = (extra) => execFileSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(__dirname, "..", "server", "memory"))}).connect()`], { env: { ...env, ...extra } });
  run({});
  run({ BRIDGE_DEMO: "1" });
  run({ BRIDGE_WRITE_HOME: "1" }); // opted in, but on a scratch data dir
  run({ BRIDGE_DATA_DIR: "" }); // this checkout's own data/, not opted in
  assert.deepEqual(fs.readdirSync(home), []);
  // Opted in on this checkout's data/: only a main checkout writes (a worktree's .git is a file).
  run({ BRIDGE_WRITE_HOME: "1", BRIDGE_DATA_DIR: "" });
  const main = fs.statSync(path.join(__dirname, "..", ".git")).isDirectory();
  assert.equal(fs.existsSync(path.join(home, ".codex", "AGENTS.md")), main);
});

test("Clean up's proposals: delete, merge and a new index approve and discard with the index in step", () => {
  const live = (n) => fs.existsSync(path.join(memory.dirOf(id), n));
  const index = () => memory.read(id, "MEMORY.md").text;
  for (const n of ["project-stash.md", "project-stash-race.md", "project-demo.md", "project-old.md"]) {
    propose(n, topic(n.slice(0, -3), `About ${n}`, "Body."));
    memory.approve(id, n);
  }
  const del = "---\nname: project-old\ndescription: The repo no longer has this\naction: delete\n---\n";
  propose("project-old.md", del);
  propose("project-stash.md", `---\nname: project-stash\ndescription: "Never git stash with parallel workers"\nmerges: [project-stash-race.md, MEMORY.md, project-stash.md]\nmetadata:\n  type: feedback\n---\nCommit work in progress instead.\n`);
  propose("project-gone.md", "---\nname: project-gone\ndescription: x\naction: delete\n---\n");
  let byName = Object.fromEntries(memory.pending().map((p) => [p.name, p]));
  assert.deepEqual([byName["project-old.md"].action, byName["project-old.md"].problem, byName["project-old.md"].body], ["delete", "", "Body."], "a delete shows what goes");
  assert.deepEqual([byName["project-stash.md"].action, byName["project-stash.md"].merges, byName["project-stash.md"].problem], ["merge", ["project-stash-race.md"], ""]);
  assert.equal(byName["project-gone.md"].problem, "Nothing to delete: no memory has this name");
  assert.equal(memory.list(id).proposals.find((p) => p.name === "project-old.md").action, "delete");

  // The index names a file the merge removes and one nobody proposed.
  propose("MEMORY.md", "# Git\n- [Stash](project-stash.md) — no stash\n- [Race](project-stash-race.md) — x\n- [Ghost](project-ghost.md) — x\n");
  assert.equal(memory.pending().find((p) => p.name === "MEMORY.md").problem, "Lists project-stash-race.md, project-ghost.md, which aren't memories");
  propose("MEMORY.md", "---\ncleanup: true\n---\n# Git\n- [Stash](project-stash.md) — Never git stash with parallel workers\n");
  byName = Object.fromEntries(memory.pending().map((p) => [p.name, p]));
  assert.deepEqual([byName["MEMORY.md"].action, byName["MEMORY.md"].title, byName["MEMORY.md"].problem], ["index", "MEMORY.md", ""]);
  assert.throws(() => memory.approve(id, "MEMORY.md", "- [Ghost](project-ghost.md) — x\n"), /lists project-ghost\.md, which isn't a memory/);

  memory.discard(id, "project-gone.md");
  // Approve All: the index last, whatever order the app counted them in.
  const out = memory.bulk("approve", ["MEMORY.md", "project-old.md", "project-stash.md"].map((name) => ({ project: id, name })));
  assert.deepEqual([out.done, out.skipped, out.gone, out.trashed.length], [3, [], 0, 1], "one Trash folder for what the merge and the delete took");
  assert.deepEqual(["project-old.md", "project-stash-race.md", "project-stash.md", "project-demo.md"].map(live), [false, false, true, true]);
  assert.doesNotMatch(memory.read(id, "project-stash.md").text, /merges:/, "the memory keeps no merge note");
  assert.match(memory.read(id, "project-stash.md").text, /Commit work in progress/);
  const text = index();
  assert.ok(text.startsWith("# Git\n- [Stash](project-stash.md) — Never git stash with parallel workers\n"), text);
  assert.doesNotMatch(text, /project-old|project-stash-race/);
  assert.equal((text.match(/\(project-demo\.md\)/g) || []).length, 1, "a memory the new index left out is added back");
  assert.deepEqual(memory.pending(), []);

  // A delete discarded keeps the memory; a delete of one already merged away just drops it.
  propose("project-demo.md", "---\nname: project-demo\ndescription: x\naction: delete\n---\n");
  memory.discard(id, "project-demo.md");
  assert.equal(live("project-demo.md"), true);
  propose("project-demo.md", "---\nname: project-demo\ndescription: x\naction: delete\n---\n");
  fs.rmSync(path.join(memory.dirOf(id), "project-demo.md"));
  memory.approve(id, "project-demo.md");
  assert.doesNotMatch(index(), /project-demo/);
  memory.remove(id, "project-stash.md");
});

test("what a clean-up deletes or merges away goes to one Trash folder per Approve All, with where each came from", () => {
  const trash = path.join(HOME, ".Trash");
  const bins = () => (fs.existsSync(trash) ? fs.readdirSync(trash).filter((n) => n.startsWith(`Bridge memory ${id} `)) : []);
  fs.rmSync(trash, { recursive: true, force: true });
  for (const n of ["project-a.md", "project-b.md", "project-c.md", "project-d.md"]) {
    propose(n, topic(n.slice(0, -3), `About ${n.slice(0, -3)}`, `Body of ${n}.`));
    memory.approve(id, n);
  }
  propose("project-a.md", "---\nname: project-a\ndescription: Stale\naction: delete\n---\n");
  propose("project-b.md", `---\nname: project-b\ndescription: B and C\nmerges: project-c.md\nmetadata:\n  type: project\n---\nBoth.\n`);
  propose("project-new.md", topic("project-new", "New", "New."));
  propose("project-odd.md", "---\nname: project-odd\ndescription: Would go, but has a problem\naction: delete\n---\n");
  assert.deepEqual(memory.removals(memory.pending()), { deletes: 1, merged: 1 }, "what Approve All's confirmation counts: not the delete it skips");

  const out = memory.bulk("approve", ["project-a.md", "project-b.md", "project-new.md"].map((name) => ({ project: id, name })));
  assert.equal(out.done, 3);
  assert.equal(bins().length, 1, "one folder for the whole Approve All");
  assert.deepEqual(out.trashed, [path.join(trash, bins()[0])]);
  const bin = out.trashed[0];
  const dir = memory.dirOf(id);
  assert.deepEqual(fs.readdirSync(bin).sort(), ["MEMORY.md", "Where these came from.txt", "project-a.md", "project-b.md", "project-c.md"]);
  assert.match(fs.readFileSync(path.join(bin, "MEMORY.md"), "utf8"), /\(project-a\.md\)[^\n]*\n[^\n]*\(project-b\.md\)[^\n]*\n[^\n]*\(project-c\.md\)/, "the index from before the Approve All");
  assert.match(fs.readFileSync(path.join(bin, "project-b.md"), "utf8"), /Body of project-b\.md/, "the merge's kept memory as it was");
  assert.match(fs.readFileSync(path.join(bin, "project-c.md"), "utf8"), /Body of project-c\.md/, "the file as it was");
  const before = " (the version before the clean-up)";
  assert.equal(
    fs.readFileSync(path.join(bin, "Where these came from.txt"), "utf8"),
    `Each memory here came from:\nMEMORY.md: ${path.join(dir, "MEMORY.md")}${before}\nproject-a.md: ${path.join(dir, "project-a.md")}\nproject-b.md: ${path.join(dir, "project-b.md")}${before}\nproject-c.md: ${path.join(dir, "project-c.md")}\n`,
  );
  assert.deepEqual(["project-a.md", "project-c.md"].map((n) => fs.existsSync(path.join(dir, n))), [false, false]);
  memory.discard(id, "project-odd.md");

  // One approve is a folder of its own; an approve that removes nothing makes none.
  propose("project-d.md", "---\nname: project-d\ndescription: Stale too\naction: delete\n---\n");
  assert.equal(memory.approve(id, "project-d.md").trashed.startsWith(path.join(trash, `Bridge memory ${id} `)), true);
  assert.equal(bins().length, 2);
  propose("project-b.md", topic("project-b", "B, trimmed", "Shorter."));
  assert.equal(memory.approve(id, "project-b.md").trashed, "", "an agent's ordinary amend keeps no copy");
  assert.equal(bins().length, 2);

  // A clean-up's trim keeps the version it replaces, and the index, in a folder of its own.
  propose("project-b.md", topic("project-b", "B, trimmed again", "Shortest.").replace("metadata:", "cleanup: true\nmetadata:"));
  const trim = memory.approve(id, "project-b.md").trashed;
  assert.deepEqual(fs.readdirSync(trim).sort(), ["MEMORY.md", "Where these came from.txt", "project-b.md"]);
  assert.match(fs.readFileSync(path.join(trim, "project-b.md"), "utf8"), /Shorter\./);
  assert.doesNotMatch(memory.read(id, "project-b.md").text, /cleanup:/, "the memory keeps no clean-up mark");
  assert.match(memory.read(id, "MEMORY.md").text, /— B, trimmed again$/m);
  assert.equal(bins().length, 3);

  // No Trash to move it to: the approve fails and nothing changes.
  propose("project-new.md", "---\nname: project-new\ndescription: Gone\naction: delete\n---\n");
  fs.rmSync(trash, { recursive: true, force: true });
  fs.writeFileSync(trash, "not a folder");
  const index = memory.read(id, "MEMORY.md").text;
  assert.throws(() => memory.approve(id, "project-new.md"));
  assert.deepEqual([fs.existsSync(path.join(dir, "project-new.md")), memory.read(id, "MEMORY.md").text, memory.pending().some((p) => p.name === "project-new.md")], [true, index, true]);
  fs.rmSync(trash);
  memory.discard(id, "project-new.md");
  for (const n of ["project-b.md", "project-new.md"]) memory.remove(id, n);
});
