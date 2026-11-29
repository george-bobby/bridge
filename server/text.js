/**
 * Text bound for JSON: run files, API answers, SSE frames, a session's stdin.
 *
 * Cutting a string with `.slice` can split an emoji's surrogate pair, and
 * JSON.stringify writes the half left over as a `\udXXX` escape, which strict
 * parsers refuse: the app's JSONSerialization drops the whole chat, the
 * Anthropic API the whole turn. `json` writes U+FFFD in its place; `clip`
 * never cuts a pair in two.
 */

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

module.exports = { json, wellFormed, clip };
