/**
 * Text bound for JSON: run files, API answers, SSE frames, a session's stdin.
 *
 * Cutting a string with `.slice` can split an emoji's surrogate pair, and
 * JSON.stringify writes the half left over as a `\udXXX` escape, which strict
 * parsers refuse: the app's JSONSerialization drops the whole chat, the
 * Anthropic API the whole turn. `json` writes U+FFFD in its place; `clip`
 * never cuts a pair in two.
 *
 * And the files Bridge keeps: `writeAtomic` replaces one in a single rename,
 * so a reader (a job, the app, the guard) never sees half of it.
 *
 * And `limit`, the one pool that runs promises a few at a time.
 */

const fs = require("fs");
const path = require("path");

// A U+D800-U+DFFF escape after an even run of backslashes (so not escaped
// text), with a high + low pair matched whole so it is kept.
const ESCAPE = /(?<!\\)((?:\\\\)*)(\\ud[89ab][0-9a-f]{2}(?:\\ud[c-f][0-9a-f]{2})?|\\ud[c-f][0-9a-f]{2})/gi;

/** JSON text with every lone surrogate escape replaced by U+FFFD. */
const wellFormed = (s) => (/\\ud[89a-f]/i.test(s) ? s.replace(ESCAPE, (all, lead, esc) => (esc.length === 12 ? all : `${lead}\\ufffd`)) : s);

/** JSON.stringify that strict parsers accept. */
const json = (value, space) => {
  const s = JSON.stringify(value, null, space);
  return s === undefined ? s : wellFormed(s);
};

/** At most `n` UTF-16 units of `s`, ending in `more` when cut, never half a surrogate pair. */
function clip(s, n, more = "") {
  const t = String(s == null ? "" : s);
  if (t.length <= n) return t;
  let end = Math.max(0, n - more.length);
  const c = t.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return t.slice(0, end) + more;
}

/** `s` on one line, its runs of whitespace one space, clipped to `n`. */
const oneLine = (s, n = Infinity, more = "") => clip(String(s || "").replace(/\s+/g, " ").trim(), n, more);

/** A JSON file's value, or `fallback` when it's missing or won't parse. */
function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** Write `text` beside `file`, then rename it over it; the folder is made on
 *  the way (a fresh clone has no data/). `mode`: the file's permissions. */
function writeAtomic(file, text, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, text, mode == null ? undefined : { mode });
  if (mode != null) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/** `value` as JSON through writeAtomic: indented for hand-editing unless `compact`. */
const writeJson = (file, value, { compact = false, mode } = {}) => writeAtomic(file, json(value, compact ? undefined : 2) + "\n", { mode });

/** `jobs` (functions returning promises) run `n` at a time, results in order. */
async function limit(jobs, n = 4) {
  const out = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
  return out;
}

module.exports = { json, wellFormed, clip, oneLine, readJson, writeAtomic, writeJson, limit };
