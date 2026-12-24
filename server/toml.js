/**
 * TOML 1.0, read whole: Settings › Agents › Config saves Codex's config.toml
 * only when this parses it, so it refuses what Codex's own parser would: the
 * full syntax (strings, numbers, dates, arrays, inline tables, headers) and
 * the rules against defining a key or table twice. An error names the line and
 * the key, never a value: these files hold tokens.
 */

const meta = new WeakMap();
const make = (type, how) => {
  const v = type === "array" ? [] : Object.create(null);
  meta.set(v, { type, how });
  return v;
};

const BARE = /[A-Za-z0-9_-]/;
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const DEC = /^[+-]?(0|[1-9](_?\d)*)$/;
const HEX = /^0x[0-9A-Fa-f](_?[0-9A-Fa-f])*$/;
const OCT = /^0o[0-7](_?[0-7])*$/;
const BIN = /^0b[01](_?[01])*$/;
const FLOAT = /^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/;
const SPECIAL = /^[+-]?(inf|nan)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2}):(\d{2})(\.\d+)?$/;
const DATETIME = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([Zz]|[+-]\d{2}:\d{2})?$/;
const TOKEN = /[0-9A-Za-z_+\-.:]+/y;
const SPACED_TIME = / \d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})?/y;

/** The document as nested objects; throws `line N: why` on the first error. */
function parse(src) {
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  const root = make("table", "root");
  let cur = root;
  const fail = (why) => {
    const e = new Error(`line ${line}: ${why}`);
    e.line = line;
    throw e;
  };
  const at = (s) => src.startsWith(s, i);
  const ws = () => {
    while (src[i] === " " || src[i] === "\t") i++;
  };
  const newline = () => {
    if (src[i] === "\n") i++;
    else if (at("\r\n")) i += 2;
    else return false;
    line++;
    return true;
  };
  const comment = () => {
    if (src[i] !== "#") return;
    while (i < src.length && src[i] !== "\n" && !at("\r\n")) {
      if (CONTROL.test(src[i]) && src[i] !== "\r") fail("a control character in a comment");
      if (src[i] === "\r") fail("a lone carriage return");
      i++;
    }
  };
  /** The rest of the line: blanks and a comment, then its end. */
  const eol = () => {
    ws();
    comment();
    if (i < src.length && !newline()) fail("expected the end of the line");
  };
  /** Blanks, comments and new lines: what may sit between an array's values. */
  const gap = () => {
    for (;;) {
      ws();
      comment();
      if (!newline()) return;
    }
  };
  const expect = (s, what) => {
    if (!at(s)) fail(`expected ${what || s}`);
    i += s.length;
  };

  function escape() {
    const c = src[++i];
    const simple = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" }[c];
    if (simple !== undefined) {
      i++;
      return simple;
    }
    if (c === "u" || c === "U") {
      const n = c === "u" ? 4 : 8;
      const hex = src.slice(i + 1, i + 1 + n);
      if (!new RegExp(`^[0-9A-Fa-f]{${n}}$`).test(hex)) fail("a broken \\u escape");
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail("an escape that isn't a Unicode scalar value");
      i += 1 + n;
      return String.fromCodePoint(cp);
    }
    return fail("an unknown escape in a string");
  }

  function basic() {
    i++;
    let out = "";
    for (;;) {
      const c = src[i];
      if (c === undefined || c === "\n" || c === "\r") fail("a string that doesn't end on its line");
      if (c === '"') {
        i++;
        return out;
      }
      if (c === "\\") out += escape();
      else if (CONTROL.test(c)) fail("a control character in a string");
      else {
        out += c;
        i++;
      }
    }
  }

  function literal() {
    i++;
    const end = src.indexOf("'", i);
    const nl = src.slice(i, end < 0 ? undefined : end).search(/[\r\n]/);
    if (end < 0 || nl >= 0) fail("a string that doesn't end on its line");
    const s = src.slice(i, end);
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(s)) fail("a control character in a string");
    i = end + 1;
    return s;
  }

  /** `"""…"""` or `'''…'''`: new lines allowed, one right after the opening dropped, up to two quotes before the closing kept. */
  function multi(q) {
    const delim = q.repeat(3);
    i += 3;
    newline();
    let out = "";
    for (;;) {
      if (i >= src.length) fail(`a ${delim} string that never ends`);
      if (at(delim)) {
        let n = 3;
        while (src[i + n] === q && n < 5) n++;
        out += q.repeat(n - 3);
        i += n;
        return out;
      }
      const c = src[i];
      if (c === "\n" || at("\r\n")) {
        out += "\n";
        newline();
      } else if (q === '"' && c === "\\") {
        // A line-ending backslash eats the new line and the blanks after it.
        let j = i + 1;
        while (src[j] === " " || src[j] === "\t") j++;
        if (src[j] === "\n" || src.startsWith("\r\n", j)) {
          i = j;
          while (newline() || src[i] === " " || src[i] === "\t") if (src[i] === " " || src[i] === "\t") i++;
        } else out += escape();
      } else if (CONTROL.test(c) || c === "\r") fail("a control character in a string");
      else {
        out += c;
        i++;
      }
    }
  }

  function simpleKey() {
    if (src[i] === '"') {
      if (at('"""')) fail("a key can't be a multi-line string");
      return basic();
    }
    if (src[i] === "'") {
      if (at("'''")) fail("a key can't be a multi-line string");
      return literal();
    }
    const start = i;
    while (i < src.length && BARE.test(src[i])) i++;
    if (i === start) fail("expected a key");
    return src.slice(start, i);
  }

  function key() {
    const keys = [simpleKey()];
    for (;;) {
      const save = i;
      ws();
      if (src[i] !== ".") {
        i = save;
        return keys;
      }
      i++;
      ws();
      keys.push(simpleKey());
    }
  }

  const name = (keys) => keys.map((k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))).join(".");

  /** `a.b.c = v` into `t`: the dotted parts make tables, or extend ones made the same way. */
  function assign(t, keys, v) {
    for (let n = 0; n < keys.length - 1; n++) {
      const k = keys[n];
      if (!(k in t)) t[k] = make("table", "dotted");
      const m = meta.get(t[k]);
      if (!m || m.type !== "table" || m.how !== "dotted") fail(`${name(keys.slice(0, n + 1))} is already defined`);
      t = t[k];
    }
    const last = keys[keys.length - 1];
    if (last in t) fail(`duplicate key ${name(keys)}`);
    t[last] = v;
  }

  /** The table a header's path leads through: made on the way, the last element of an array of tables. */
  function walk(keys) {
    let t = root;
    for (let n = 0; n < keys.length - 1; n++) {
      const k = keys[n];
      if (!(k in t)) t[k] = make("table", "implicit");
      const m = meta.get(t[k]);
      if (m && m.type === "array" && m.how === "tables") t = t[k][t[k].length - 1];
      else if (m && m.type === "table" && m.how !== "inline") t = t[k];
      else fail(`${name(keys.slice(0, n + 1))} is already defined`);
    }
    return t;
  }

  function header() {
    const many = at("[[");
    i += many ? 2 : 1;
    ws();
    const keys = key();
    ws();
    expect(many ? "]]" : "]", many ? "]] to close the header" : "] to close the header");
    const t = walk(keys);
    const last = keys[keys.length - 1];
    if (many) {
      if (!(last in t)) t[last] = make("array", "tables");
      const m = meta.get(t[last]);
      if (!m || m.type !== "array" || m.how !== "tables") fail(`${name(keys)} is already defined`);
      const el = make("table", "header");
      t[last].push(el);
      return el;
    }
    if (last in t) {
      const m = meta.get(t[last]);
      if (m && m.type === "table" && m.how === "implicit") {
        m.how = "header";
        return t[last];
      }
      fail(`table ${name(keys)} is defined twice`);
    }
    t[last] = make("table", "header");
    return t[last];
  }

  function array() {
    i++;
    const out = make("array", "static");
    for (;;) {
      gap();
      if (src[i] === "]") {
        i++;
        return out;
      }
      out.push(value());
      gap();
      if (src[i] === ",") i++;
      else if (src[i] === "]") {
        i++;
        return out;
      } else fail("expected , or ] in an array");
    }
  }

  function inline() {
    i++;
    const t = make("table", "building");
    ws();
    if (src[i] === "}") {
      i++;
      meta.get(t).how = "inline";
      return t;
    }
    for (;;) {
      const keys = key();
      ws();
      expect("=", "= after the key");
      ws();
      assign(t, keys, value());
      ws();
      if (src[i] === ",") {
        i++;
        ws();
        if (src[i] === "}") fail("a trailing comma in an inline table");
        continue;
      }
      if (src[i] === "}") {
        i++;
        meta.get(t).how = "inline";
        return t;
      }
      fail("expected , or } in an inline table");
    }
  }

  function scalar() {
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) return fail("expected a value");
    let tok = m[0];
    // A date and time may be split by one space.
    SPACED_TIME.lastIndex = i + tok.length;
    const time = DATE.test(tok) && SPACED_TIME.exec(src);
    if (time) tok += time[0];
    i += tok.length;
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (DEC.test(tok)) return Number(tok.replace(/_/g, ""));
    if (HEX.test(tok) || OCT.test(tok) || BIN.test(tok)) return Number(tok.replace(/_/g, ""));
    if (SPECIAL.test(tok)) return Number(tok.replace(/inf/, "Infinity").replace(/nan/, "NaN"));
    if (FLOAT.test(tok) && /[.eE]/.test(tok)) return Number(tok.replace(/_/g, ""));
    const d = DATETIME.exec(tok);
    if (d ? date(d[1]) && clock(d[2]) : DATE.test(tok) ? date(tok) : TIME.test(tok) && clock(tok)) return tok;
    return fail("not a valid value (strings need quotes)");
  }
  const date = (s) => {
    const [, y, mo, d] = DATE.exec(s).map(Number);
    const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return (mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1]) || fail("not a valid date");
  };
  const clock = (s) => {
    const [, h, mi, se] = TIME.exec(s).map(Number);
    return (h <= 23 && mi <= 59 && se <= 60) || fail("not a valid time");
  };

  function value() {
    if (at('"""')) return multi('"');
    if (at("'''")) return multi("'");
    if (src[i] === '"') return basic();
    if (src[i] === "'") return literal();
    if (src[i] === "[") return array();
    if (src[i] === "{") return inline();
    return scalar();
  }

  while (i < src.length) {
    ws();
    if (i >= src.length) break;
    if (src[i] === "#" || src[i] === "\n" || at("\r\n")) {
      eol();
      continue;
    }
    if (src[i] === "[") cur = header();
    else {
      const keys = key();
      ws();
      expect("=", "= after the key");
      ws();
      assign(cur, keys, value());
    }
    eol();
  }
  return root;
}

module.exports = { parse };
