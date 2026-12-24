/**
 * Artifacts: a file a worker shows rendered beside its chat (`bridge artifact
 * <file>`). The file stays where the session wrote it, normally its chat's own
 * folder (`data/tasks/<id>/artifacts/`, outside the repo, so it never lands in a
 * diff); the app reads it, renders it in a sandbox (app Sandbox.swift) and
 * follows its edits. This module decides which files qualify and builds the
 * `artifact` step that puts a card in the reply that made it.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const env = require("./env");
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
  jsx: "react",
  tsx: "react",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  pdf: "pdf",
};
const MAX_BYTES = 10 * 1024 * 1024;
const TEXT = new Set(["html", "svg", "mermaid", "markdown", "react"]);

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
  if (!format) throw new Error(`can't show ${path.basename(abs)}: use .html, .svg, .mmd, .md, .jsx/.tsx, .png/.jpg/.gif/.webp or .pdf`);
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
  const text = TEXT.has(format) ? fs.readFileSync(abs, "utf8").slice(0, 65536) : "";
  const before = (run.messages || []).flatMap((m) => m.steps || []).filter((s) => s.kind === "artifact" && s.path === abs).pop();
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

module.exports = { FORMATS, MAX_BYTES, dirOf, formatOf, titleOf, step };
