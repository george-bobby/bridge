#!/usr/bin/env node
/**
 * `npm run lint`: the checks that need nothing installed. Every server-side
 * script must parse, every committed JSON file must parse, and nothing may
 * require a package outside Node's standard library (the server has zero
 * dependencies, and stays that way). No file but the root AGENTS.md may be
 * named like an agent's rules file in any case: on a case-insensitive disk
 * Devin loaded docs/dev/agents.md (now adapters.md) as an AGENTS.md whenever
 * a session read a file beside it. And no tracked file or branch name may
 * carry a private word (below).
 */

const fs = require("fs");
const path = require("path");
const { isBuiltin } = require("module");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const DIRS = ["server", "hooks", "scripts", "test"];
const FILES = ["bin/bridge"];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

const all = [...FILES.map((f) => path.join(ROOT, f)), ...DIRS.flatMap((d) => walk(path.join(ROOT, d)))];
const scripts = all.filter((f) => f.endsWith(".js") || FILES.includes(path.relative(ROOT, f)));
const plugin = ["paseo-plugin.json", "package.json", "tsconfig.json"].map((f) => path.join(ROOT, "paseo", f));
const json = [...all, ...walk(path.join(ROOT, "docs")), path.join(ROOT, "data/config.example.json"), ...plugin].filter((f) => f.endsWith(".json"));
const errors = [];

for (const file of scripts) {
  const rel = path.relative(ROOT, file);
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (check.status !== 0) errors.push(check.stderr.trim());
  const src = fs.readFileSync(file, "utf8");
  for (const [, name] of src.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
    if (name.startsWith(".") || name.startsWith("/")) continue;
    if (!isBuiltin(name)) errors.push(`${rel}: requires "${name}", which is not part of Node's standard library`);
  }
}

for (const file of json) {
  try {
    JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    errors.push(`${path.relative(ROOT, file)}: ${e.message}`);
  }
}

const RULES = /^(agents?|claude|agents\.local)\.md$|^\.windsurfrules$/i;
const tracked = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
for (const rel of tracked) if (RULES.test(path.basename(rel)) && rel !== "AGENTS.md") errors.push(`${rel}: agents load a file named like this as rules; rename it`);

/* ----------------------------------------------- words that must not ship */

/**
 * This repo is public, so an employer and its orgs, a workspace, a person, an
 * internal host or an MCP server name must never reach a file in it. The list
 * of those words would itself be the leak, so it lives outside: whatever
 * `BRIDGE_PRIVATE_WORDS` holds (words separated by commas or newlines; CI
 * passes a repo secret), else `data/private.txt` in the checkout, which every
 * worktree shares through the main one. Neither: nothing is checked, and a
 * fresh clone lints as it always did.
 *
 * The branch name counts, and so does every commit message the branch adds: a
 * squash merge keeps both in main's, and the pull request wears the branch
 * name forever. A match is reported as its line with the word blanked out, so
 * no terminal or CI log repeats the word itself.
 */
const common = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
const wordsFile = path.join(common ? path.resolve(ROOT, path.dirname(common)) : ROOT, "data", "private.txt");
const listed = process.env.BRIDGE_PRIVATE_WORDS || (fs.existsSync(wordsFile) ? fs.readFileSync(wordsFile, "utf8") : "");
const words = [...new Set(listed.split(/[,\n]/).map((w) => w.trim()).filter((w) => w.length >= 3 && !w.startsWith("#")))];
const source = process.env.BRIDGE_PRIVATE_WORDS ? "BRIDGE_PRIVATE_WORDS" : "data/private.txt";
const MOST = 20;

if (words.length) {
  const pattern = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const blank = (s) => s.replace(new RegExp(pattern, "gi"), "***").trim().slice(0, 120);
  const found = new RegExp(pattern, "i");
  const hits = [];
  // The commits this branch adds, ahead of the files because they are the ones
  // nothing can take back: on main, only a history rewrite reaches them.
  // Nothing to compare against (a shallow clone, no main yet) reads none.
  const base = ["origin/main", "main"].find((r) => !spawnSync("git", ["rev-parse", "--verify", "--quiet", r], { cwd: ROOT }).status);
  const added = base ? spawnSync("git", ["log", `${base}..HEAD`, "--format=%H"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean) : [];
  for (const sha of added) {
    const message = spawnSync("git", ["log", "-1", "--format=%B", sha], { cwd: ROOT, encoding: "utf8" }).stdout;
    for (const line of message.split("\n")) {
      if (found.test(line)) hits.push(`commit ${sha.slice(0, 8)}: a private word (${source}), in: ${blank(line)}`);
    }
  }
  for (const rel of tracked) {
    let buf;
    try {
      buf = fs.readFileSync(path.join(ROOT, rel));
    } catch {
      continue; // a submodule, or a file this checkout doesn't have
    }
    // Binaries (the screenshots) hold no text to read; their pixels aren't checked.
    if (buf.includes(0)) continue;
    const text = buf.toString("utf8");
    if (!found.test(text)) continue;
    text.split("\n").forEach((line, i) => {
      if (found.test(line)) hits.push(`${rel}:${i + 1}: a private word (${source}), in: ${blank(line)}`);
    });
  }
  errors.push(...hits.slice(0, MOST));
  if (hits.length > MOST) errors.push(`…and ${hits.length - MOST} more lines with a private word`);
  const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  if (branch && branch !== "HEAD" && found.test(branch)) errors.push(`the branch name holds a private word (${blank(branch)}): its merge commit and pull request would carry it`);
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`lint: ${scripts.length} scripts and ${json.length} JSON files ok; ${words.length ? `${words.length} private words checked` : `no private words to check (${source})`}`);
