#!/usr/bin/env node
/**
 * `node scripts/move.js [--apply]`: move the worktrees of the old layouts into
 * Bridge's worktrees folder (`<bridge>/worktrees/<project id>/<name>`,
 * server/projects.js): the folder beside Bridge's checkout
 * (`<bridge>-worktrees/<project id>/<name>`) and the one beside each
 * project's checkout (`<repo>-worktrees/<name>`, which for Bridge is that same
 * folder, its project folders aside).
 * A dry run unless `--apply`; run it again at any time, it only does what's
 * left. It ends with the chats whose worktree moved, to tell each one.
 *
 * Each worktree moves with `git worktree move` (its uncommitted work and git's
 * metadata with it), then what points into it follows: task meta `worktree`,
 * a chat's `opts.workdir` and its messages' `workdir`, Claude Code's history
 * (`~/.claude/projects/<cwd>`, renamed, its `cwd` fields rewritten) and
 * Cursor's (`~/.cursor/chats/<md5 of cwd>`), so every chat resumes where it
 * was. Codex and Devin resume by id in the folder they're given. A worktree
 * is held, never forced, while any process works inside it (lsof) or the
 * server runs or holds a turn for a chat in it; one that isn't a linked
 * worktree of its project, is locked, has submodules or whose new folder is
 * taken is left where it is; one whose links broke when its main checkout
 * moved is mended with `git worktree repair` first. With every worktree gone, each old folder
 * is removed (only when empty), git's records of worktrees no longer on disk are
 * pruned, the Common rules' old worktree sentence in data/rules.md becomes
 * `{{WORKTREES}}`'s, and the checkout's .cursorignore keeps its AGENTS.md out
 * of Cursor sessions in the worktrees (projects.shield).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const env = require("../server/env");
const projects = require("../server/projects");
const tasks = require("../server/tasks");
const { writeJson, writeAtomic } = require("../server/text");

const APPLY = process.argv.includes("--apply");
const DATA = env.dataDir;
const CLAUDE = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
const CURSOR = path.join(os.homedir(), ".cursor", "chats");
const OLD = `${path.dirname(DATA)}-worktrees`;
const OLD_RULES = ["another goes at `<repo>-worktrees/<branch>`, one level deep.", `another goes at \`${OLD}/<project>/<branch>\`, one level deep.`];
const RULE = "another goes at `{{WORKTREES}}/<project>/<branch>`, one level deep.";

const inside = (p, dir) => typeof p === "string" && (p === dir || p.startsWith(dir + "/"));
const swap = (p, from, to) => (inside(p, from) ? to + p.slice(from.length) : p);
const ls = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
/** Claude Code's folder name for a cwd; names over 200 characters carry a hash this can't make. */
const claudeName = (dir) => dir.replace(/[^a-zA-Z0-9]/g, "-");
const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");

/** Chats and tasks that point into a folder, read once. */
function index() {
  const metas = ls(path.join(DATA, "tasks"))
    .filter((e) => e.isDirectory())
    .map((e) => ({ id: e.name, file: path.join(DATA, "tasks", e.name, "meta.json") }))
    .map((t) => ({ ...t, meta: readJson(t.file) }))
    .filter((t) => t.meta && t.meta.worktree);
  const runs = ls(path.join(DATA, "runs"))
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => ({ id: e.name.slice(0, -5), file: path.join(DATA, "runs", e.name) }));
  return { metas, runs };
}

/** Run ids the server has a turn running or held for; null when it doesn't answer. */
function live() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: env.port, path: "/api/state", timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          const jobs = JSON.parse(body).jobs || {};
          resolve(new Set([...(jobs.running || []), ...(jobs.awaiting || [])]));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => req.destroy());
  });
}

/**
 * A worktree whose links broke when its main checkout moved: its `.git` file
 * names a folder that's gone, and the checkout still has its record under the
 * same name. `git worktree repair` points both back at each other.
 */
function repairable(dir, repo) {
  try {
    const at = (/^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(dir, ".git"), "utf8")) || [])[1];
    return !!at && !fs.existsSync(at) && fs.existsSync(path.join(repo, ".git", "worktrees", path.basename(at)));
  } catch {
    return false;
  }
}

/** Why `dir` can't move (a skip or a hold), or null; `repair` says git's links need mending first. */
async function blocker(dir, repo, to, ids, running) {
  const repair = !(await tasks.linkedWorktree(dir)) && repairable(dir, repo);
  if (repair && APPLY) await tasks.git(["worktree", "repair", dir], repo).catch(() => "");
  if (!(repair && !APPLY) && !(await tasks.linkedWorktree(dir))) return ["skip", "not a linked worktree"];
  const common = repair && !APPLY ? path.join(repo, ".git") : await tasks.git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir).catch(() => "");
  if (!common || fs.realpathSync(common) !== fs.realpathSync(path.join(repo, ".git"))) return ["skip", `not a worktree of ${repo}`];
  const list = await tasks.git(["worktree", "list", "--porcelain"], repo);
  const entry = list.split("\n\n").find((b) => b.split("\n")[0] === `worktree ${fs.realpathSync(dir)}` || b.split("\n")[0] === `worktree ${dir}`) || "";
  if (/^locked/m.test(entry)) return ["skip", "locked"];
  if (fs.existsSync(path.join(dir, ".gitmodules"))) return ["skip", "has submodules (git worktree move refuses them)"];
  if (fs.existsSync(to)) return ["skip", `${to} already exists`];
  const pids = await tasks.pidsInside(dir);
  if (pids.length) return ["held", `processes working in it (pids ${pids.join(", ")})`];
  const busy = ids.filter((id) => running && running.has(id));
  if (busy.length) return ["held", `a turn runs or waits for ${busy.join(", ")}`];
  return repair ? ["repair"] : null;
}

/** Point the chats and tasks inside `from` at `to`: [ids changed]. */
function rewrite({ metas, runs }, from, to) {
  const changed = new Set();
  for (const t of metas) {
    if (!inside(t.meta.worktree, from)) continue;
    t.meta.worktree = swap(t.meta.worktree, from, to);
    if (APPLY) writeJson(t.file, t.meta);
    changed.add(t.id);
  }
  for (const r of runs) {
    const text = fs.readFileSync(r.file, "utf8");
    if (!text.includes(JSON.stringify(from).slice(1, -1))) continue;
    const run = JSON.parse(text);
    let hit = false;
    if (run.opts && inside(run.opts.workdir, from)) [run.opts.workdir, hit] = [swap(run.opts.workdir, from, to), true];
    for (const m of run.messages || []) if (inside(m.workdir, from)) [m.workdir, hit] = [swap(m.workdir, from, to), true];
    if (!hit) continue;
    if (APPLY) writeJson(r.file, run, { compact: true });
    changed.add(r.id);
  }
  return [...changed];
}

/** The `cwd`s a Claude project folder's transcripts record (their first lines). */
function claudeCwds(dir) {
  const cwds = new Set();
  for (const e of ls(dir)) {
    if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
    const head = fs.readFileSync(path.join(dir, e.name), "utf8").slice(0, 200000);
    for (const m of head.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) cwds.add(JSON.parse(m[1]));
  }
  return cwds;
}

/** Every .jsonl under `dir`, `cwd` fields inside `from` rewritten to `to`, keeping its modified time. */
function rewriteCwds(dir, from, to) {
  const [a, b] = [JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1)];
  for (const e of ls(dir)) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) rewriteCwds(file, from, to);
    if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
    const text = fs.readFileSync(file, "utf8");
    const next = text.split(`"cwd":"${a}"`).join(`"cwd":"${b}"`).split(`"cwd":"${a}/`).join(`"cwd":"${b}/`);
    if (next === text) continue;
    const st = fs.statSync(file);
    writeAtomic(file, next);
    fs.utimesSync(file, st.atime, st.mtime);
  }
}

/** Move `from`'s entries into `to`, merging; an entry already there stays and is reported. */
function merge(from, to) {
  if (!fs.existsSync(to)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    return [];
  }
  const kept = [];
  for (const e of ls(from)) {
    const [a, b] = [path.join(from, e.name), path.join(to, e.name)];
    if (fs.existsSync(b)) kept.push(a);
    else fs.renameSync(a, b);
  }
  if (!kept.length) fs.rmdirSync(from);
  return kept;
}

/** Claude's and Cursor's history for the folders inside `from`, moved to `to`'s: notes. */
function histories(from, to) {
  const notes = [];
  const base = claudeName(from);
  for (const e of ls(CLAUDE)) {
    if (!e.isDirectory() || (e.name !== base && !e.name.startsWith(`${base}-`))) continue;
    const dir = path.join(CLAUDE, e.name);
    const cwd = [...claudeCwds(dir)].find((c) => inside(c, from) && claudeName(c) === e.name);
    if (!cwd) continue;
    const name = claudeName(swap(cwd, from, to));
    if (name.length > 200) {
      notes.push(`claude history ${e.name} not moved: its new name is over 200 characters`);
      continue;
    }
    if (APPLY) {
      rewriteCwds(dir, from, to);
      for (const k of merge(dir, path.join(CLAUDE, name))) notes.push(`claude history ${k} kept: already in the new folder`);
    }
    notes.push(`claude history → ${name}`);
  }
  const cursor = path.join(CURSOR, md5(from));
  if (fs.existsSync(cursor)) {
    if (APPLY) for (const k of merge(cursor, path.join(CURSOR, md5(to)))) notes.push(`cursor chat ${k} kept: already in the new folder`);
    notes.push(`cursor chats → ${md5(to)}`);
  }
  return notes;
}

/** Remove `dir` when only .DS_Store is left; says what it did. */
function tidy(dir) {
  if (!fs.existsSync(dir)) return;
  const left = ls(dir).map((e) => e.name);
  if (!left.every((n) => n === ".DS_Store")) return console.log(`  kept ${dir}: ${left.length} left`);
  if (!APPLY) return;
  for (const n of left) fs.rmSync(path.join(dir, n));
  fs.rmdirSync(dir);
  console.log(`  removed ${dir}`);
}

async function main() {
  const root = projects.WORKTREES;
  const all = projects.withRoot().filter((p) => !p.root);
  const folders = new Set(all.map((p) => p.id));
  const data = index();
  const running = await live();
  console.log(`${APPLY ? "Moving" : "Dry run (pass --apply to move)"}: into ${root}`);
  if (!running) console.log(`(no Bridge server answered on :${env.port}: only processes are checked for work in progress)`);
  const count = { moved: 0, held: 0, skipped: 0 };
  const told = []; // [chat id, from, to]
  for (const p of all) {
    // Beside Bridge's checkout, then beside the project's own; for Bridge the second is the first's top level.
    const sources = [...new Set([path.join(OLD, p.id), `${p.path}-worktrees`])].filter((d) => fs.existsSync(d));
    if (!sources.length) continue;
    console.log(`\n${p.id}: ${sources.join(", ")} → ${p.worktrees}`);
    for (const old of sources) {
      for (const e of ls(old).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name === ".DS_Store") continue;
        const from = path.join(old, e.name);
        // The other layout's project folders, in Bridge's flat folder.
        if (old === OLD && folders.has(e.name) && !(await tasks.linkedWorktree(from))) continue;
        const to = path.join(p.worktrees, e.name);
        const ids = [...data.metas.filter((t) => inside(t.meta.worktree, from)).map((t) => t.id)];
        let why = e.isDirectory() ? await blocker(from, p.path, to, ids, running) : ["skip", "not a folder"];
        const repaired = why && why[0] === "repair";
        if (repaired) why = null;
        if (why) {
          count[why[0] === "held" ? "held" : "skipped"]++;
          console.log(`  ${why[0] === "held" ? "held" : "skip"}   ${e.name}: ${why[1]}`);
          continue;
        }
        if (APPLY) {
          fs.mkdirSync(p.worktrees, { recursive: true });
          await tasks.git(["worktree", "move", from, to], p.path, 300000);
        }
        const chats = rewrite(data, from, to);
        for (const id of chats) told.push([id, from, to]);
        const notes = histories(from, to);
        count.moved++;
        console.log(`  ${APPLY ? "moved" : "move "}  ${e.name}${repaired ? ` (${APPLY ? "repaired" : "repairs"} git's links first: its main checkout moved)` : ""}${chats.length ? ` · chats ${chats.join(", ")}` : ""}${notes.length ? `\n         ${notes.join("\n         ")}` : ""}`);
      }
    }
    if (!APPLY) continue;
    await tasks.git(["worktree", "prune"], p.path).catch((err) => console.log(`  prune failed: ${err.message}`));
    for (const old of sources) if (old !== OLD) tidy(old);
  }
  if (APPLY) tidy(OLD);
  const rules = path.join(DATA, "rules.md");
  const text = fs.existsSync(rules) ? fs.readFileSync(rules, "utf8") : "";
  if (OLD_RULES.some((r) => text.includes(r))) {
    if (APPLY) writeAtomic(rules, OLD_RULES.reduce((t, r) => t.replace(r, RULE), text));
    console.log(`\nCommon rules (data/rules.md): ${APPLY ? "rewrote" : "would rewrite"} the worktree sentence`);
  }
  if (APPLY && projects.shield()) console.log(`\n${path.dirname(DATA)}/.cursorignore: hides its AGENTS.md from Cursor in the worktrees`);
  console.log(`\n${count.moved} ${APPLY ? "moved" : "to move"}, ${count.held} held, ${count.skipped} skipped`);
  if (told.length) console.log(`\nChats whose worktree ${APPLY ? "moved" : "would move"}:\n${told.map(([id, from, to]) => `  ${id}  ${from} → ${to}`).join("\n")}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
