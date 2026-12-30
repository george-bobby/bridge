/**
 * Artifacts: a file a session shows rendered beside its chat (`bridge artifact
 * <file>`). The file stays where the session wrote it, normally its chat's own
 * folder (`data/tasks/<id>/artifacts/`, outside the repo, so it never lands in a
 * diff); the app reads it, renders it in a sandbox (app Sandbox.swift) and
 * follows its edits. This module decides which files qualify and builds the
 * `artifact` step that puts a card in the reply that made it, and keeps its
 * versions: a copy each time it's shown and each time a turn ends with it
 * changed (`keep`), so a reply's edits are one version, as Claude counts them.
 * A file the session leaves in that folder without showing it is `found` at
 * its turn's end (and at boot, `adopt`), so every artifact it wrote is listed.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const env = require("./env");
const projects = require("./projects");
const tasks = require("./tasks");

/** Extension -> what the app renders it as. */
const FORMATS = {
  html: "html",
  htm: "html",
  svg: "svg",
  mmd: "mermaid",
  mermaid: "mermaid",
  md: "markdown",
  markdown: "markdown",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  pdf: "pdf",
};
const MAX_BYTES = 10 * 1024 * 1024;
const TEXT = new Set(["html", "svg", "mermaid", "markdown"]);

/** A chat's own artifacts folder: the one place in data/ a session may write one. */
const dirOf = (runId) => path.join(tasks.paths(runId).dir, "artifacts");

const formatOf = (file) => FORMATS[path.extname(String(file)).slice(1).toLowerCase()] || "";

const realOr = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};

const plain = (s) =>
  String(s || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

/** The page's own name: HTML's <title>, an SVG's <title>, a document's first heading; else the file's name. */
function titleOf(file, format, text = "") {
  let t = "";
  if (format === "html" || format === "svg") t = plain((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text) || [])[1]);
  if (format === "markdown") t = plain((/^#{1,2}\s+(.+)$/m.exec(text) || [])[1]).replace(/[*_`]/g, "");
  if (format === "mermaid") t = plain((/^\s*title:\s*(.+)$/m.exec(text) || [])[1]);
  return t || path.basename(String(file)).replace(/\.[^.]+$/, "");
}

/**
 * The step that shows `file` in `run`'s reply, or throws with what to fix.
 * The same file registered again keeps its id (its tab follows it), with a
 * fresh card where it was shown again.
 */
function step(run, { path: file, title } = {}) {
  if (!file || typeof file !== "string") throw new Error("artifact needs a file");
  const abs = realOr(path.resolve(file));
  const format = formatOf(abs);
  if (!format) throw new Error(`can't show ${path.basename(abs)}: use .html (a page or a write-up; React too, from esm.sh), .svg, .mmd, .png/.jpg/.gif/.webp or .pdf`);
  if (path.basename(abs).startsWith(".")) throw new Error(`${path.basename(abs)} is a dotfile: write the artifact under a plain name`);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new Error(`no file at ${abs}`);
  }
  if (!st.isFile()) throw new Error(`${abs} isn't a file`);
  if (st.size > MAX_BYTES) throw new Error(`${path.basename(abs)} is ${Math.round(st.size / 1048576)} MB: keep an artifact under 10 MB (aggregate the data)`);
  // Bridge's own state (settings, chats, other chats' files) is never an artifact.
  const rel = path.relative(realOr(env.dataDir), abs);
  const inData = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  if (inData && path.dirname(abs) !== realOr(dirOf(run.runId))) throw new Error(`${abs} is Bridge's own state: write the artifact in ${dirOf(run.runId)}`);
  const before = (run.messages || []).flatMap((m) => m.steps || []).filter((s) => s.kind === "artifact" && s.path === abs).pop();
  // A write-up is one HTML page: a new Markdown file there is refused (one shown before still shows; a repo's own .md shows as it is).
  if (inData && format === "markdown" && !before) throw new Error(`write ${path.basename(abs)} as one .html page instead (semantic headings, lists and tables), with no Markdown copy: a .md shows only from outside ${dirOf(run.runId)}, such as a repo's own doc`);
  const text = TEXT.has(format) ? fs.readFileSync(abs, "utf8").slice(0, 65536) : "";
  const named = plain(title);
  return {
    kind: "artifact",
    id: before ? before.id : crypto.randomBytes(4).toString("hex"),
    path: abs,
    format,
    title: named || titleOf(abs, format, text),
    ts: Math.floor(Date.now() / 1000),
  };
}

/**
 * The files directly in the chat's artifacts folder that no card shows yet: a
 * step each, as `step` makes it (the same formats; a new .md there is still
 * refused), dated by the file and marked `found` (the app opens none by
 * itself). Subfolders are the session's sources, never artifacts; an
 * orchestrator's chat takes none.
 */
function found(run) {
  if (!run || !run.runId || !Array.isArray(run.messages) || projects.isOrchestrator(run.runId)) return [];
  let dir, entries;
  try {
    dir = realOr(dirOf(run.runId));
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  // By real path: a card may name the file through a link (a data folder under /tmp).
  const shown = new Set(run.messages.flatMap((m) => (m && m.steps) || []).filter((s) => s && s.kind === "artifact" && s.path).map((s) => realOr(s.path)));
  const out = [];
  for (const e of entries) {
    const file = path.join(dir, e.name);
    if (!e.isFile() || !formatOf(e.name) || shown.has(file)) continue;
    try {
      out.push({ ...step(run, { path: file }), ts: Math.floor(fs.statSync(file).mtimeMs / 1000), found: true });
    } catch {
      /* not one it can show: left alone */
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** At boot: what `found` finds, each in the reply that was running when its file was last written (a turn a restart cut never ended to find it), a version kept. True when the run changed. */
function adopt(run) {
  const replies = (Array.isArray(run && run.messages) ? run.messages : []).filter((m) => m && m.role === "assistant");
  if (!replies.length) return false;
  const steps = found(run);
  for (const st of steps) {
    const at = replies.filter((m) => (m.ts || 0) <= st.ts).pop() || replies[0];
    at.steps = [...(Array.isArray(at.steps) ? at.steps : []), st];
    try {
      keep(run.runId, st);
    } catch (e) {
      console.error(`artifacts: keeping a version of ${st.id} failed: ${e.message}`);
    }
  }
  return steps.length > 0;
}

/* ---------------------------------------------------------------- versions */

/** The most an artifact's copies take together: past it the oldest go, the
 *  newest always stays (numbers never repeat). Text versions are kilobytes, so
 *  in practice a page, diagram or document keeps them all; a 10 MB image or
 *  PDF keeps its last two. */
const MAX_VERSION_BYTES = 25 * 1024 * 1024;

/** Its copies, outside the folder the session writes (policy.js `checkStateWrite`). */
const versionsDir = (runId, id) => path.join(tasks.paths(runId).dir, "versions", id);
const indexOf = (dir) => {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};
const hashOf = (file) => {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return "";
    return crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
};

/** A copy of the artifact's file as a new version, unless it's the last one kept (or gone). */
function keep(runId, a) {
  if (!a || !/^[0-9a-f]{1,32}$/.test(String(a.id || "")) || !a.path) return null;
  const hash = hashOf(a.path);
  if (!hash) return null;
  const dir = versionsDir(runId, a.id);
  const list = indexOf(dir);
  const last = list[list.length - 1];
  if (last && last.hash === hash) return null;
  const n = last ? last.n + 1 : 1;
  const file = `${n}${path.extname(a.path).toLowerCase()}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(a.path, path.join(dir, file));
  list.push({ n, ts: Math.floor(Date.now() / 1000), hash, file });
  const size = (v) => {
    try {
      return fs.statSync(path.join(dir, v.file)).size;
    } catch {
      return 0;
    }
  };
  let total = list.reduce((sum, v) => sum + size(v), 0);
  while (list.length > 1 && total > MAX_VERSION_BYTES) {
    const old = list.shift();
    total -= size(old);
    fs.rmSync(path.join(dir, old.file), { force: true });
  }
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(list));
  return n;
}

/** Every artifact the chat showed (the latest card of each), kept if it changed: when a turn ends. */
function keepAll(run) {
  if (!run) return;
  const byId = new Map();
  for (const m of run.messages || []) for (const st of m.steps || []) if (st && st.kind === "artifact" && st.id) byId.set(st.id, st);
  for (const a of byId.values()) {
    try {
      keep(run.runId, a);
    } catch (e) {
      console.error(`artifacts: keeping a version of ${a.id} failed: ${e.message}`);
    }
  }
}

/** Its versions, oldest first, each with its copy's path; `changed` when the
 *  file moved on since the last (a turn editing it now); `dropped`, how many
 *  of the oldest went to stay under MAX_VERSION_BYTES (v1 to v<dropped>). */
function versions(run, id) {
  const a = (run.messages || []).flatMap((m) => m.steps || []).filter((st) => st && st.kind === "artifact" && st.id === id).pop();
  if (!a) return null;
  const dir = versionsDir(run.runId, id);
  const list = indexOf(dir).map((v) => ({ n: v.n, ts: v.ts, path: path.join(dir, v.file) }));
  const last = indexOf(dir).pop();
  const now = hashOf(a.path);
  return { versions: list, changed: !!(last && now && now !== last.hash), dropped: list.length ? list[0].n - 1 : 0 };
}

module.exports = { MAX_BYTES, MAX_VERSION_BYTES, dirOf, titleOf, step, found, adopt, keep, keepAll, versions, versionsDir };
