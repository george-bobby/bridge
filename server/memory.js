/**
 * One memory per project, shared by Claude Code, Codex, Cursor and Devin.
 *
 * It lives in `data/memory/<project id>/`: a `MEMORY.md` index (one line per
 * memory) and one topic file per fact, in the format Claude Code's own auto
 * memory writes: frontmatter `name`, `description` and `metadata.type`, one of
 * `TYPES`. Every session Bridge starts gets the index (`block()`); agents
 * started anywhere else find it through the pointers `connect()` writes into
 * each agent's own global instructions.
 *
 * Agents never edit it. They write a proposal, a whole topic file, into the
 * folder's `.proposed/`, which nothing loads; it shows on the app's Memory
 * page and in the browser Inbox's Memory tab (`pending`, `scan`), where you
 * approve or discard it, one at a time or all at once (`bulk`), and can fix its
 * type first (`setType`). Approving writes the file and its index line
 * together, so the index and the folder can't drift.
 *
 * A proposal can also delete a memory (`action: delete`), fold others into
 * itself (`merges: a.md, b.md`) or replace the index (`.proposed/MEMORY.md`):
 * what Memory › Clean up (prompts/memory.md) proposes. Approving one moves
 * the files it removes to the Trash (`trashBin`), never deletes them: data/
 * has no history to restore a bad clean-up from.
 */

const fs = require("fs");
const path = require("path");
const env = require("./env");
const projects = require("./projects");
const { home, claudeDir, codexDir, ownsHome, putFile, upsertBlock, claudeImport } = require("./home");
const { writeAtomic } = require("./text");

const ROOT = path.join(env.dataDir, "memory");
const PROPOSED = ".proposed";
// Claude Code's memory types (code.claude.com/docs/en/memory › Auto memory):
// user (who you are), feedback (corrections and confirmed approaches), project
// (ongoing work the code doesn't show), reference (where things outside live).
const TYPES = ["user", "feedback", "project", "reference"];
const TYPE_LIST = TYPES.join(" | ");
const INDEX_CAP = 25000;

/** A project's memory folder, or throw for an unknown project. */
function dirOf(projectId) {
  const p = projects.get(String(projectId || ""));
  if (!p) throw new Error(`no such project: ${projectId}`);
  return path.join(ROOT, p.id);
}

/** `name`, `description` and `metadata.type` from a topic file's frontmatter. */
function describe(text, file) {
  const fm = text.startsWith("---\n") ? text.slice(4, text.indexOf("\n---", 4) + 1) : "";
  // Quoted YAML scalars: the quotes and their escapes are syntax, not content.
  const field = (k) => {
    const raw = (fm.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, "m")) || [, ""])[1].trim();
    const m = raw.match(/^(['"])([\s\S]*)\1$/);
    if (!m) return raw;
    return m[1] === '"' ? m[2].replace(/\\(["\\])/g, "$1") : m[2].replace(/''/g, "'");
  };
  const heading = (text.match(/^#\s+(.+)$/m) || [, ""])[1].trim();
  return { title: field("name") || heading || file.replace(/\.md$/, ""), heading, desc: field("description"), type: field("type"), action: field("action"), merges: field("merges"), cleanup: field("cleanup") === "true" };
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

/** What approving a proposal does: replace the index, delete the memory of its
 *  name, merge others into it, or add or update one. */
function intent(name, meta, live) {
  if (name === "MEMORY.md") return { action: "index", merges: [] };
  if (meta.action === "delete") return { action: "delete", merges: [] };
  const merges = [...new Set(String(meta.merges || "").replace(/[[\]"']/g, "").split(/[,\s]+/))].filter((n) => NAME.test(n) && n !== name && n !== "MEMORY.md");
  return { action: merges.length ? "merge" : live ? "update" : "add", merges };
}

/** A proposal's text as the memory keeps it: without `action`, `merges` and `cleanup`. */
function plain(text) {
  const end = text.startsWith("---\n") ? text.indexOf("\n---", 4) : -1;
  if (end < 0) return text;
  const fm = text.slice(4, end + 1).replace(/^[ \t]*(action|merges|cleanup):.*\n/gm, "");
  // Nothing left (an index marked only `cleanup: true`): no frontmatter at all.
  return fm.trim() ? `---\n${fm}${text.slice(end + 1)}` : text.slice(end + 5).replace(/^\n/, "");
}

/** The files an index's entries link to. */
const listed = (text) => text.split("\n").map((l) => (l.match(ENTRY) || [, ""])[1]).filter(Boolean);

/** An index line's title: the file's heading, else its name in words (`feedback-voice-dictation` → "Voice dictation"). */
function indexTitle(meta) {
  if (meta.heading) return meta.heading;
  const words = meta.title.replace(/\.md$/, "").replace(new RegExp(`^(${TYPES.join("|")})-`), "").replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function files(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    try {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      out.push({ name, size: stat.size, mtime: Math.floor(stat.mtimeMs / 1000), ...describe(fs.readFileSync(file, "utf8"), name) });
    } catch {}
  }
  return out.sort((a, b) => (a.name === "MEMORY.md" ? -1 : b.name === "MEMORY.md" ? 1 : a.name.localeCompare(b.name)));
}

/** The index first, then every memory; pending proposals beside them. */
function list(projectId) {
  const dir = dirOf(projectId);
  const live = files(dir);
  const names = new Set(live.map((f) => f.name));
  const idx = live.find((f) => f.name === "MEMORY.md");
  return {
    dir,
    project: projectId,
    files: live,
    proposals: files(path.join(dir, PROPOSED)).map((f) => ({ ...f, updates: names.has(f.name), ...intent(f.name, f, names.has(f.name)) })),
    indexBytes: idx ? idx.size : 0,
  };
}

/** A bare `*.md` name inside the folder (or its `.proposed/`), or throw. */
function resolve(projectId, name, proposed = false) {
  if (!NAME.test(String(name || ""))) throw new Error("memory files are named like feedback-thing.md");
  const dir = proposed ? path.join(dirOf(projectId), PROPOSED) : dirOf(projectId);
  const file = path.resolve(dir, name);
  if (path.dirname(file) !== path.resolve(dir)) throw new Error("outside the memory folder");
  return file;
}

function read(projectId, name, proposed = false) {
  return { name, text: fs.readFileSync(resolve(projectId, name, proposed), "utf8") };
}

const save = (file, text) => writeAtomic(file, text.endsWith("\n") ? text : text + "\n");

function checkText(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("a memory needs text");
  if (text.length > 500_000) throw new Error("that is too long to be a memory");
}

/** Edit a memory, or the index, that already exists. */
function write(projectId, name, text) {
  const file = resolve(projectId, name);
  if (!fs.existsSync(file)) throw new Error(`no such memory: ${name}`);
  checkText(text);
  save(file, text);
  return { name, savedAt: Math.floor(Date.now() / 1000) };
}

/* ------------------------------------------------------------------ index */

// `MEMORY.md` entries are `- [Title](file.md) — hook` under `#` headings;
// anything else in the file is carried through untouched.
const ENTRY = /^\s*-\s*\[[^\]]*\]\(([^)]+)\)/;

function readIndex(dir) {
  try {
    return fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8");
  } catch {
    return "";
  }
}

/** One line per file: a new one goes at the end; a listed one keeps its place and title and takes the new hook. */
function addToIndex(text, { name, title, hook }) {
  const one = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const line = (t) => `- [${one(t).replace(/[[\]]/g, "")}](${name})${one(hook) ? ` — ${one(hook)}` : ""}`;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => (l.match(ENTRY) || [, ""])[1] === name);
  if (at >= 0) {
    lines[at] = line(lines[at].match(/\[([^\]]*)\]/)[1]);
    return lines.join("\n");
  }
  // Under the last entry when the index ends with one, else after a blank line.
  const body = text.replace(/\s*$/, "");
  const gap = !body ? "" : ENTRY.test(body.slice(body.lastIndexOf("\n") + 1)) ? "\n" : "\n\n";
  return `${body}${gap}${line(title)}\n`;
}

/** Drop a file's entry, and its heading if that leaves the section empty. */
function removeFromIndex(text, name) {
  const lines = text.split("\n").filter((l) => (l.match(ENTRY) || [, ""])[1] !== name);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) {
      let hasBody = false;
      for (let j = i + 1; j < lines.length && !/^#{1,6}\s/.test(lines[j]); j++) if (lines[j].trim()) hasBody = true;
      if (!hasBody) {
        while (i + 1 < lines.length && !lines[i + 1].trim()) i++;
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
}

/* --------------------------------------------------- approve and discard */

/**
 * A proposal becomes a memory: written into the folder (replacing the memory
 * of the same name, if it amends one) and listed in the index. `text` is the
 * proposal as you last edited it.
 */
function approve(projectId, name, text, bin = trashBin(projectId)) {
  const from = resolve(projectId, name, true);
  if (!fs.existsSync(from)) throw new Error(`no such proposal: ${name}`);
  const body = typeof text === "string" ? text : fs.readFileSync(from, "utf8");
  checkText(body);
  const dir = dirOf(projectId);
  const file = resolve(projectId, name);
  const meta = describe(body, name);
  const { action, merges } = intent(name, meta, fs.existsSync(file));
  // A clean-up's (`cleanup: true`, or a delete, merge or index only it
  // proposes): the versions it replaces go to the Trash too, the index as it
  // was before the first of them.
  if (meta.cleanup || action === "delete" || action === "merge" || action === "index") {
    bin(path.join(dir, "MEMORY.md"), { keep: true });
    if (action !== "index" && action !== "delete") bin(file, { keep: true });
  }
  if (action === "index") save(file, newIndex(dir, plain(body)));
  else if (action === "delete") {
    // Already gone (merged away first): only its index line is left to drop.
    bin(file);
    save(path.join(dir, "MEMORY.md"), removeFromIndex(readIndex(dir), name));
  } else {
    if (!meta.desc) throw new Error("frontmatter needs a description: it is what the index line says");
    if (!TYPES.includes(meta.type)) throw new Error(`frontmatter needs metadata.type of ${TYPE_LIST}`);
    // The Trash first: one that can't take a file stops the approve before anything changed.
    for (const m of merges) bin(resolve(projectId, m));
    save(file, plain(body));
    save(path.join(dir, "MEMORY.md"), merges.reduce(removeFromIndex, addToIndex(readIndex(dir), { name, title: indexTitle(meta), hook: meta.desc })));
  }
  fs.rmSync(from, { force: true });
  connect(); // a first memory puts Default in the pointers
  return { name, action, approvedAt: Math.floor(Date.now() / 1000), trashed: bin.dir() };
}

const WHERE_FROM = "Where these came from.txt";

/**
 * Where one clean-up's deleted and merged-away memories go: a folder in the
 * Trash, made at the first file, named for the project and the time, with a
 * list of each file's original path to put it back from. `bin(file)` moves
 * one there (nothing when it's already gone) and throws when it can't, so
 * nothing is lost; `bin(file, {keep: true})` copies the version a clean-up is
 * about to replace, once per folder. `bin.dir()` is the folder, or "" while
 * it's empty.
 */
function trashBin(projectId) {
  let dir = "";
  const kept = new Set();
  const bin = (file, { keep = false } = {}) => {
    if (!fs.existsSync(file) || (keep && kept.has(file))) return;
    if (!dir) {
      const d = new Date();
      const two = (n) => String(n).padStart(2, "0");
      // Local time, as Finder shows it: "Bridge memory bridge 2026-12-27 12-52-49".
      const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
      const base = path.join(home(), ".Trash", `Bridge memory ${projectId} ${stamp}`);
      dir = base;
      for (let n = 2; fs.existsSync(dir); n++) dir = `${base} ${n}`;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, WHERE_FROM), "Each memory here came from:\n");
    }
    // A second version of one name (kept, then merged away): "x 2.md".
    let to = path.join(dir, path.basename(file));
    for (let n = 2; fs.existsSync(to); n++) to = path.join(dir, path.basename(file).replace(/\.md$/, ` ${n}.md`));
    if (keep) {
      fs.copyFileSync(file, to);
      kept.add(file);
    } else {
      try {
        fs.renameSync(file, to);
      } catch (e) {
        if (e.code !== "EXDEV") throw e;
        fs.copyFileSync(file, to);
        fs.rmSync(file);
      }
    }
    fs.appendFileSync(path.join(dir, WHERE_FROM), `${path.basename(to)}: ${file}${keep ? " (the version before the clean-up)" : ""}\n`);
  };
  bin.dir = () => dir;
  return bin;
}

/** A proposed index as written, once every file it lists exists; a memory it
 *  leaves out goes back in at the end, so no memory drops out of sight. */
function newIndex(dir, text) {
  const live = files(dir).filter((f) => f.name !== "MEMORY.md");
  const names = listed(text);
  const missing = names.filter((n) => !live.some((f) => f.name === n));
  if (missing.length) throw new Error(`the index lists ${missing.join(", ")}, which ${missing.length === 1 ? "isn't a memory" : "aren't memories"}: approve the proposals that make ${missing.length === 1 ? "it" : "them"} first`);
  return live.filter((f) => !names.includes(f.name)).reduce((out, f) => addToIndex(out, { name: f.name, title: indexTitle(f), hook: f.desc }), text);
}

function discard(projectId, name) {
  fs.rmSync(resolve(projectId, name, true), { force: true });
  return { name };
}

/** Set a proposal's `metadata.type` in its file: the type line rewritten in
 *  place, else added under `metadata:` (made if missing). It keeps its time,
 *  so it keeps its place among the requests. */
function setType(projectId, name, type) {
  if (!TYPES.includes(type)) throw new Error(`a memory's type is one of ${TYPE_LIST}`);
  const file = resolve(projectId, name, true);
  if (!fs.existsSync(file)) throw new Error(`no such proposal: ${name}`);
  const { atime, mtime } = fs.statSync(file);
  save(file, withType(fs.readFileSync(file, "utf8"), type));
  fs.utimesSync(file, atime, mtime);
  return { name, type };
}

function withType(text, type) {
  const end = text.startsWith("---\n") ? text.indexOf("\n---", 4) : -1;
  if (end < 0) return `---\nmetadata:\n  type: ${type}\n---\n${text}`;
  let fm = text.slice(4, end + 1);
  if (/^[ \t]*type:.*$/m.test(fm)) fm = fm.replace(/^([ \t]*)type:.*$/m, `$1type: ${type}`);
  else if (/^metadata:[ \t]*$/m.test(fm)) fm = fm.replace(/^metadata:[ \t]*$/m, `metadata:\n  type: ${type}`);
  else fm += `metadata:\n  type: ${type}\n`;
  return `---\n${fm}${text.slice(end + 1)}`;
}

/**
 * Approve All and Discard All, on exactly the proposals the app counted
 * (`items`: `{project, name}`), each judged again: an approve skips one with a
 * problem, and one already gone is counted, not an error.
 */
function bulk(action, items) {
  if (action !== "approve" && action !== "discard") throw new Error("bulk is approve or discard");
  const now = new Map(pending().map((p) => [`${p.project}/${p.name}`, p]));
  const out = { done: 0, skipped: [], gone: 0, trashed: [] };
  // One Trash folder per project for the whole Approve All.
  const bins = new Map();
  const binOf = (project) => bins.get(project) || bins.set(project, trashBin(project)).get(project);
  // A new index goes last, once the memories it lists are in.
  const ordered = [...items].sort((a, b) => (a.name === "MEMORY.md") - (b.name === "MEMORY.md"));
  for (const { project, name } of ordered) {
    const p = now.get(`${project}/${name}`);
    now.delete(`${project}/${name}`);
    if (!p) out.gone++;
    else if (action === "approve" && p.problem) out.skipped.push({ project, name, problem: p.problem });
    else {
      try {
        if (action === "approve") approve(project, name, undefined, binOf(project));
        else discard(project, name);
        out.done++;
      } catch (e) {
        out.skipped.push({ project, name, problem: e.message });
      }
    }
  }
  out.trashed = [...bins.values()].map((b) => b.dir()).filter(Boolean);
  return out;
}

/** Delete a memory and its index line. */
function remove(projectId, name) {
  if (name === "MEMORY.md") throw new Error("MEMORY.md is the index, not a memory");
  const file = resolve(projectId, name);
  if (!fs.existsSync(file)) throw new Error(`no such memory: ${name}`);
  fs.rmSync(file);
  const dir = dirOf(projectId);
  save(path.join(dir, "MEMORY.md"), removeFromIndex(readIndex(dir), name));
  return { name };
}

/* -------------------------------------------------------------- the Inbox */

const BODY_PREVIEW = 600;

/** What would stop or waste an approve, said before you click it. Flags only:
 *  a proposal is the agent's file, so nothing here deletes one. `known`: the
 *  memories an index or a merge may name. */
function problem(meta, body, live, it, known) {
  const not = (verb, names) => (names.length ? `${verb} ${names.join(", ")}, which ${names.length === 1 ? "isn't a memory" : "aren't memories"}` : "");
  if (it.action === "index") return not("Lists", listed(body).filter((n) => !known.has(n))) || (live !== null && live.trim() === body.trim() ? "Unchanged: same as the index" : "");
  if (it.action === "delete") return live === null ? "Nothing to delete: no memory has this name" : "";
  const gone = not("Merges", it.merges.filter((n) => !known.has(n)));
  if (gone) return gone;
  if (!meta.desc) return "No description: add one before approving, it is the index line";
  const pick = `pick ${TYPES.slice(0, -1).join(", ")} or ${TYPES.at(-1)}`;
  if (!meta.type) return `No type: ${pick}`;
  if (!TYPES.includes(meta.type)) return `"${meta.type}" isn't a memory type: ${pick}`;
  if (live !== null && live.trim() === body.trim()) return "Unchanged: same as the memory it would replace";
  return "";
}

/** What Approve All would take out of the memory (each to the Trash): the
 *  memories it deletes and those it merges into others, over the proposals
 *  it approves, those without a problem. */
function removals(rows) {
  const ok = rows.filter((p) => !p.problem);
  return { deletes: ok.filter((p) => p.action === "delete").length, merged: ok.reduce((n, p) => n + p.merges.length, 0) };
}

/** Every project's pending proposals, newest first: the Memory page's Requests. */
function pending() {
  const out = [];
  const strip = (t) => (t.startsWith("---\n") ? t.slice(t.indexOf("\n---", 4) + 4) : t);
  for (const p of projects.withRoot()) {
    const dir = path.join(ROOT, p.id);
    const rows = files(path.join(dir, PROPOSED)).map((f) => {
      let text = "";
      let live = null;
      try {
        text = fs.readFileSync(path.join(dir, PROPOSED, f.name), "utf8");
        live = fs.readFileSync(path.join(dir, f.name), "utf8");
      } catch {}
      return { f, text, live, it: intent(f.name, f, live !== null) };
    });
    // The memories once every proposal here is approved: what an index or a merge may name.
    const after = new Set(files(dir).map((f) => f.name));
    for (const { f, it } of rows) {
      if (it.action === "delete") after.delete(f.name);
      else if (it.action !== "index") after.add(f.name);
      for (const m of it.merges) after.delete(m);
    }
    const before = new Set(files(dir).map((f) => f.name));
    for (const { f, text, live, it } of rows) {
      out.push({
        project: p.id,
        projectName: p.name,
        name: f.name,
        title: it.action === "index" ? "MEMORY.md" : f.title,
        desc: f.desc || (it.action === "index" ? "A new index for this project's memory" : ""),
        type: f.type,
        updates: live !== null,
        action: it.action,
        merges: it.merges,
        mtime: f.mtime,
        // A delete shows what goes.
        body: strip(it.action === "delete" ? live || "" : text).trim().slice(0, BODY_PREVIEW),
        problem: problem(f, text, live, it, it.action === "merge" ? before : after),
      });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// project/name -> mtime of every proposal seen by the last scan; null before
// the first, which only seeds it, so a restart doesn't re-announce them.
let seen = null;

/** Stat-poll the `.proposed/` folders (agents outside Bridge write them too):
 *  whether anything changed, and the proposals new since the last scan. */
function scan() {
  const now = new Map();
  for (const p of projects.withRoot()) {
    const dir = path.join(ROOT, p.id, PROPOSED);
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      try {
        now.set(`${p.id}/${name}`, fs.statSync(path.join(dir, name)).mtimeMs);
      } catch {}
    }
  }
  const before = seen;
  seen = now;
  if (!before) return { changed: false, added: [] };
  const added = [...now.keys()].filter((k) => !before.has(k));
  const changed = added.length > 0 || now.size !== before.size || [...now].some(([k, m]) => before.get(k) !== m);
  return { changed, added: added.map((k) => ({ project: k.slice(0, k.indexOf("/")), name: k.slice(k.indexOf("/") + 1) })) };
}

/* ------------------------------------------------------------- sessions */

const HOW_TO_PROPOSE = (dir) =>
  `Propose a memory only for a durable fact a future agent here would otherwise get wrong: a user preference or correction, a confirmed non-obvious gotcha, where something outside the repo lives. Not task progress, a guess, or what the repo, its docs or the index already cover. Never edit these files: write the whole topic file (frontmatter \`name\`, a one-sentence \`description\`, \`metadata.type\` ${TYPE_LIST}) to \`${path.join(dir, PROPOSED)}/<kebab-name>.md\`; an existing file's name amends it. It's used once approved in Bridge.`;

// Once every agent's home carries the pointer (connect), it says when and
// how to propose; a session's block keeps only where its proposals go.
let linked = false;
const WHERE_TO_PROPOSE = (dir) => `Proposals (see your shared-memory instructions) go to \`${path.join(dir, PROPOSED)}/<kebab-name>.md\`: a one-sentence \`description\`, \`metadata.type\` ${TYPE_LIST}.`;

/** What a session is told: the index, capped, and how to propose. The index
 *  is the MEMORY.md the home pointer (`connect`) sends agents to read, so the
 *  block says it's already here. */
function block(projectId) {
  let dir;
  try {
    dir = dirOf(projectId);
  } catch {
    return "";
  }
  // A line's title restates its file's name: the session gets the name and the hook.
  let index = readIndex(dir)
    .replace(/^- \[[^\]\n]*\]\(([^)\s]+)\)( — )?/gm, (_, file, hook) => `- ${file}${hook ? ": " : ""}`)
    .trim();
  if (index.length > INDEX_CAP) index = `${index.slice(0, INDEX_CAP)}\n(index cut short)`;
  const head = `## This project's memory\nIts MEMORY.md, shared by every agent, is below: no need to read it. Topic files are in ${dir}: open one when its line bears on the task.`;
  return `${head}\n\n${index || "(empty so far)"}\n\n${(linked ? WHERE_TO_PROPOSE : HOW_TO_PROPOSE)(dir)}\n`;
}

/* -------------------------------------------- agents started elsewhere */

const BEGIN = "<!-- bridge:memory -->";
const END = "<!-- /bridge:memory -->";

function pointer() {
  const rows = projects.withRoot().filter((p) => !p.root || fs.existsSync(path.join(ROOT, p.id, "MEMORY.md")));
  const lines = rows.map((p) => `- ${p.path}${p.root ? "" : ` (and its worktrees in ${p.path}-worktrees/)`}: ${path.join(ROOT, p.id, "MEMORY.md")}`);
  return [
    "## Shared memory",
    "",
    "Claude Code, Codex, Cursor and Devin share one memory per project, kept by Bridge. When you work in one of these folders, read its MEMORY.md index first (unless your instructions already include it) and open the topic files beside it whose line bears on the task:",
    "",
    ...lines,
    "",
    `To remember a durable fact a future agent in that project would otherwise get wrong (a user preference or correction, a confirmed non-obvious gotcha, where something outside the repo lives), write a proposal into that folder's \`.proposed/\` (the whole topic file with frontmatter \`name\`, \`description\`, \`metadata.type\` ${TYPE_LIST}); an existing file's name amends it. Not task progress, a guess, or what the repo, its docs or the index already cover. It is used once approved in Bridge. Never edit the memory files directly.`,
  ].join("\n");
}

/**
 * Point every agent at the shared memory, wherever it is started:
 * Claude Code through a file ~/.claude/CLAUDE.md imports, Codex through
 * ~/.codex/AGENTS.md, Cursor (and Devin, which reads it too) through a user
 * rule. Claude's own
 * auto memory is turned off, so it proposes like the rest instead of writing
 * a second memory under ~/.claude/projects. Idempotent; run at startup,
 * whenever projects change and after an approve. Only the real server
 * touches your home (`ownsHome`). Never throws: a home it can't write to
 * costs the pointers, not the caller.
 */
function connect() {
  linked = false;
  if (!ownsHome()) return;
  try {
    link();
    linked = true;
  } catch (e) {
    console.error("memory pointers:", e.message);
  }
}

function link() {
  const body = pointer();
  claudeImport("bridge-memory.md", BEGIN, END, body);
  upsertBlock(path.join(codexDir(), "AGENTS.md"), BEGIN, END, body);
  putFile(path.join(home(), ".cursor", "rules", "bridge-memory.mdc"), `---\ndescription: Shared memory for every project Bridge knows\nalwaysApply: true\n---\n\n${body}\n`);

  const settings = path.join(claudeDir(), "settings.json");
  let json = {};
  try {
    json = JSON.parse(fs.readFileSync(settings, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") return; // never rewrite a settings file we couldn't parse
  }
  if (json.autoMemoryEnabled !== false) save(settings, JSON.stringify({ ...json, autoMemoryEnabled: false }, null, 2));
}

module.exports = { ROOT, dirOf, list, read, write, approve, discard, setType, bulk, remove, block, connect, addToIndex, pending, removals, scan };
