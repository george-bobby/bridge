/**
 * A chat's files outside its git checkout (server/written.js): what its Edit
 * and Write calls named and what its shell commands named, kept when the file
 * is there and changed since the chat began.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-written-")));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const home = path.join(tmp, "home");
process.env.HOME = home;
process.env.BRIDGE_DATA_DIR = path.join(home, "bridge", "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const written = require("../server/written");

const ID = "t-1-files";
const put = (p, text = "x") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
const old = (p) => {
  const t = new Date(Date.now() - 86400e3);
  fs.utimesSync(p, t, t);
  return p;
};
const edit = (file) => ({ kind: "tool", name: "Write", detail: file, raw: JSON.stringify({ file_path: file }) });
const bash = (command) => ({ kind: "tool", name: "Bash", detail: command.slice(0, 200), raw: JSON.stringify({ command }) });
const run = (steps, workdir) => ({ runId: ID, createdAt: Math.floor(Date.now() / 1000) - 60, opts: { workdir }, messages: [{ role: "assistant", workdir, steps }] });
const names = (files) => files.map((f) => path.relative(home, f.path)).sort();

test("edits and shell outputs outside the checkout, wherever they are", () => {
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  put(path.join(home, "scratch", "deck.key"));
  const r = run(
    [
      edit(put(path.join(home, "notes", "plan.md"))),
      edit(path.join(home, "notes", "gone.md")),
      // A copy into a folder: the file's name in that folder.
      bash(`cd ${path.join(home, "scratch")} && cp deck.key ~/Documents/`),
      bash("python3 make_nb.py ~/Documents/lab.ipynb && echo done > out/log.txt"),
      bash(`osascript -e 'set f to POSIX file "${path.join(home, "Documents", "talk.pdf")}"'`),
      // Read, never written: not listed.
      bash(`cat ${old(put(path.join(home, "notes", "old.md")))} ~/Documents/lab.ipynb`),
      bash("ls ~/notes/fresh.txt"),
      // A long command, its input cut mid-string when it was saved.
      { ...bash(""), raw: JSON.stringify({ command: `cp x.csv ~/Documents/table.csv && echo ${"y".repeat(5000)}` }).slice(0, 4000) },
    ],
    work,
  );
  put(path.join(home, "Documents", "deck.key"));
  put(path.join(home, "Documents", "lab.ipynb"), "{}");
  put(path.join(home, "Documents", "talk.pdf"));
  put(path.join(work, "out", "log.txt"));
  put(path.join(work, "make_nb.py"));
  put(path.join(home, "notes", "fresh.txt"));
  put(path.join(home, "Documents", "table.csv"));
  const got = written.list(r, { dir: work, id: ID });
  assert.deepStrictEqual(names(got), ["Documents/deck.key", "Documents/lab.ipynb", "Documents/table.csv", "Documents/talk.pdf", "notes/plan.md", "scratch/deck.key", "work/out/log.txt"].sort());
  assert.ok(got.every((f) => f.kind === "added" && typeof f.mtime === "number"));
});

test("a git checkout, Bridge's data and anything outside home are left out", () => {
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  const other = path.join(home, "other");
  fs.mkdirSync(other, { recursive: true });
  execFileSync("git", ["init", "-q", other]);
  const data = process.env.BRIDGE_DATA_DIR;
  const r = run(
    [
      edit(put(path.join(repo, "src", "a.js"))),
      edit(put(path.join(data, "tasks", ID, "report.md"))),
      edit(put(path.join(data, "tasks", ID, "artifacts", "guide.html"))),
      edit(put(path.join(tmp, "outside.txt"))),
      // Named by a command in another checkout: a pull rewrites those, so only an edit counts.
      bash(`cat x > ${put(path.join(other, "pulled.md"))}`),
      edit(put(path.join(other, "edited.md"))),
      bash(`touch ${put(path.join(home, ".zshrc"))}`),
    ],
    repo,
  );
  assert.deepStrictEqual(names(written.list(r, { dir: repo, id: ID })), [path.join("bridge", "data", "tasks", ID, "artifacts", "guide.html"), "other/edited.md"].sort());
  assert.deepStrictEqual(written.list({ ...r, kind: "orchestrator" }, { dir: repo, id: ID }), []);
});

test("another worktree of the chat's repo is labelled with its branch; scratch and cache folders are left out", async () => {
  const main = path.join(home, "proj");
  put(path.join(main, "README.md"));
  const g = (...a) => execFileSync("git", ["-C", main, ...a], { stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  // Wherever worktrees live: nothing here names a root, only `git worktree list`.
  const mine = path.join(home, "trees", "proj", "core");
  const sibling = path.join(home, "trees", "proj", "core-v2");
  const nested = path.join(sibling, "local", "check");
  g("worktree", "add", "-q", "-b", "core", mine);
  g("worktree", "add", "-q", "-b", "core-v2", sibling);
  g("worktree", "add", "-q", "--detach", nested);
  const tmpdir = path.join(home, "scratch-tmp");
  const before = process.env.TMPDIR;
  process.env.TMPDIR = tmpdir;
  try {
    // A link to the sibling worktree: its file is still shown from that worktree's root.
    fs.symlinkSync(sibling, path.join(home, "alias"));
    put(path.join(sibling, "linked.md"));
    const r = run(
      [
        edit(path.join(home, "alias", "linked.md")),
        edit(put(path.join(sibling, "worldgen", "generator.py"))),
        edit(put(path.join(nested, "ci.yml"))),
        edit(put(path.join(main, "docs", "note.md"))),
        edit(put(path.join(home, "Documents", "deck.md"))),
        edit(put(path.join(tmpdir, "sample-task", "instruction.md"))),
        edit(put(path.join(home, "Library", "Caches", "tool", "blob.json"))),
        edit(put(path.join(home, ".cache", "uv", "wheel.txt"))),
        edit(put(path.join(home, "notes", "__pycache__", "x.pyc"))),
        edit(put(path.join(mine, "src", "own.py"))),
      ],
      mine,
    );
    const got = written.list(r, { dir: mine, id: ID, worktrees: await require("../server/tasks").worktreeList(mine) });
    const by = Object.fromEntries(got.map((f) => [path.relative(home, f.path), f.worktree ? `${f.worktree.branch || "detached"}${f.worktree.main ? " (main)" : ""}` : ""]));
    assert.deepStrictEqual(by, {
      "trees/proj/core-v2/linked.md": "core-v2",
      "trees/proj/core-v2/worldgen/generator.py": "core-v2",
      "trees/proj/core-v2/local/check/ci.yml": "detached",
      "proj/docs/note.md": "main (main)",
      "Documents/deck.md": "",
    });
    assert.ok(got.every((f) => !f.worktree || f.path.startsWith(f.worktree.path + path.sep)), "each file's path is under the worktree it's labelled with, as sent");
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
});
