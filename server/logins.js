/**
 * Sources on a CLI's own login: Vercel, Modal and AWS. Bridge runs the CLI
 * (`vercel api`, `modal … --json`, `aws … --output json`) and never reads its
 * token. A login that ended is an answer, not an error: { signedIn: false }
 * with the command that logs in again, which the app runs in a terminal.
 * sources.js then leaves that CLI alone until its login files change (a login
 * rewrites them), ⌘R, or ten minutes pass.
 *
 * Each CLI renews its login when it runs and swaps the refresh token for a
 * new one (AWS's, in its source; Vercel's keeps one beside an 8-hour token),
 * so a feed makes its identity call alone before the rest run in parallel:
 * two of Bridge's processes never renew at once.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const env = require("./env");

const home = () => os.homedir();
const files = (dir) => {
  try {
    return fs.readdirSync(dir).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
};

/** Where `vercel login` keeps its login: the CLI's data folder, else its legacy ones. */
function vercelFiles() {
  const data = process.platform === "darwin" ? path.join(home(), "Library", "Application Support") : process.env.XDG_DATA_HOME || path.join(home(), ".local", "share");
  const dirs = [path.join(data, "com.vercel.cli"), path.join(home(), ".now"), path.join(data, "now")];
  return dirs.flatMap((d) => [path.join(d, "auth.json"), path.join(d, "credentials.json")]);
}

const awsConfigFile = () => process.env.AWS_CONFIG_FILE || path.join(home(), ".aws", "config");
const awsProfile = () => process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE || "default";

/** ~/.aws/config as { profile: { key: value } } ("default", "profile x" → "x"). */
function awsConfig() {
  const out = {};
  let cur = null;
  let text = "";
  try {
    text = fs.readFileSync(awsConfigFile(), "utf8");
  } catch {}
  for (const raw of text.split("\n")) {
    const line = raw.replace(/[#;].*$/, "").trim();
    const sec = line.match(/^\[\s*(.+?)\s*\]$/);
    if (sec) {
      const name = sec[1] === "default" ? "default" : (sec[1].match(/^profile\s+(.+)$/) || [])[1];
      cur = name ? (out[name] = out[name] || {}) : null;
    } else if (cur && line.includes("=")) {
      const i = line.indexOf("=");
      cur[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return out;
}

/** How a profile signs in: "sso" (IAM Identity Center), "login" (`aws login`), "keys" (no login: keys, a role, a process) or "none" yet. */
function awsKind(c = {}) {
  if (c.sso_session || c.sso_start_url) return "sso";
  if (c.login_session) return "login";
  if (c.aws_access_key_id || c.credential_process || c.role_arn || c.web_identity_token_file) return "keys";
  return "none";
}

/**
 * What logs a profile in: `aws sso login --sso-session <s>` for an SSO
 * session (one login for every profile on it), `--profile` for an older SSO
 * profile, `aws login` for a console login or a profile with nothing yet.
 */
function awsLogin(p = awsProfile()) {
  if (!/^[\w.+@-]{1,64}$/.test(p)) return null;
  const c = awsConfig()[p] || {};
  const prof = p === "default" ? [] : ["--profile", p];
  switch (awsKind(c)) {
    case "keys":
      return null;
    case "sso":
      return c.sso_session && /^[\w.+@-]{1,64}$/.test(c.sso_session) ? ["sso", "login", "--sso-session", c.sso_session] : ["sso", "login", ...prof];
    default:
      return ["login", ...prof];
  }
}

const CLIS = {
  vercel: {
    fake: "BRIDGE_VERCEL",
    install: "npm i -g vercel",
    // The CLI's own token variables: one set would stand in for its login.
    strip: ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"],
    // CI with no terminal: a team that needs SAML SSO fails at once instead of
    // the CLI opening a browser for it from the background (it does without).
    extra: { VERCEL_TELEMETRY_DISABLED: "1", NO_COLOR: "1", CI: "1" },
    files: vercelFiles,
    never: /No existing credentials/i,
    out: /authentication token|not authorized|not authenticated|token is not valid|invalid token|no existing credentials|vercel login/i,
    login: () => ["login"],
  },
  modal: {
    fake: "BRIDGE_MODAL",
    install: "uv tool install modal",
    strip: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "MODAL_OAUTH_REFRESH_TOKEN", "MODAL_OAUTH_CLIENT_ID", "MODAL_OAUTH_CLIENT_SECRET", "MODAL_OAUTH_JWT_KEY"],
    extra: { NO_COLOR: "1", TERM: "dumb", TZ: "UTC" },
    files: () => [process.env.MODAL_CONFIG_PATH || path.join(home(), ".modal.toml")],
    never: /Token missing/i,
    out: /token (missing|not found|expired|has expired|revoked|invalid)|unauthenticated|not authenticated|authentication failed|could not authenticate/i,
    login: () => ["token", "new"],
  },
  aws: {
    fake: "BRIDGE_AWS",
    install: "brew install awscli",
    strip: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"],
    extra: { AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off", AWS_EC2_METADATA_DISABLED: "true", NO_COLOR: "1" },
    files: () => [
      awsConfigFile(),
      process.env.AWS_SHARED_CREDENTIALS_FILE || path.join(home(), ".aws", "credentials"),
      ...files(process.env.AWS_LOGIN_CACHE_DIRECTORY || path.join(home(), ".aws", "login", "cache")),
      ...files(path.join(home(), ".aws", "sso", "cache")),
    ],
    never: /Unable to locate credentials|Token for .+ does not exist/i,
    out: /aws (sso )?login|unable to locate credentials|session has expired|token has expired|error loading sso token|error when retrieving token from sso|expiredtoken|invalidclienttokenid|sso session associated with this profile/i,
    login: awsLogin,
  },
};

const executable = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
// A version manager's shim answers only in a folder that pins a version, and
// the server runs in none: skip it for the binary it stands in for.
const SHIMS = /\/(mise|rtx|asdf)\/shims\/?$|\/\.asdf\/shims\/?$/;
const resolved = new Map();

/** A node CLI installed with `npm i -g` under a mise or nvm node, newest node first. */
function managed(name) {
  const roots = [path.join(home(), ".local", "share", "mise", "installs", "node"), path.join(home(), ".nvm", "versions", "node")];
  const ver = (v) => v.replace(/^v/, "").split(".").map(Number);
  for (const root of roots) {
    const versions = files(root).map((d) => path.basename(d)).filter((v) => /^v?\d+\.\d+\.\d+$/.test(v));
    versions.sort((a, b) => {
      const [x, y] = [ver(a), ver(b)];
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
    for (const v of versions) if (executable(path.join(root, v, "bin", name))) return path.join(root, v, "bin", name);
  }
  return "";
}

/** The CLI's binary: the tests' fake, the first real one on the PATH, else one under a node version manager. */
function bin(name) {
  const fake = process.env[CLIS[name].fake];
  if (fake) return fake;
  const c = resolved.get(name);
  if (c && Date.now() - c.at < 60_000) return c.path;
  const dirs = env.childPath().split(":").filter((d) => d && !SHIMS.test(d));
  const found = dirs.map((d) => path.join(d, name)).find(executable) || managed(name);
  // Not found isn't kept: Install in the app is picked up on the next read.
  if (found) resolved.set(name, { at: Date.now(), path: found });
  return found || name;
}

/** The server's environment for `name`: its folder first on PATH (a node CLI's
 *  `#!/usr/bin/env node`), without the variables that would replace its login. */
function cliEnv(name) {
  const c = CLIS[name];
  const b = bin(name);
  const e = env.childEnv(c.extra);
  if (b.includes("/")) e.PATH = `${path.dirname(b)}:${e.PATH}`;
  for (const k of c.strip) delete e[k];
  return e;
}

/** A CLI's error in one line: no boxes, no "Error:" / "aws: [ERROR]:" prefix. */
function words(text) {
  return String(text || "")
    .split("\n")
    .map((l) => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[│╭╮╰╯─]/g, "").trim())
    .filter((l) => l && !/^Error$/.test(l) && !/^>\s*$/.test(l))
    .join(" ")
    .replace(/^(aws:\s*\[ERROR\]:\s*|Error:\s*)/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

/**
 * Runs `name` with `args` and resolves its stdout. Rejects with the CLI's own
 * words, marked `missing` (not installed), `signedOut` (its login ended) and
 * `never` (it never had one).
 */
function run(name, args, { timeout = 60_000, cwd } = {}) {
  const c = CLIS[name];
  return new Promise((resolve, reject) => {
    execFile(bin(name), args, { maxBuffer: 40e6, timeout, env: cliEnv(name), ...(cwd ? { cwd } : {}) }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      if (err.code === "ENOENT") return reject(Object.assign(new Error(`The ${name} CLI isn't installed: ${c.install}`), { missing: true }));
      const text = `${stderr || ""}\n${err.killed ? "" : stdout || ""}`;
      const e = new Error(words(stderr) || words(stdout) || (err.killed ? `${name} took too long` : `${name} failed`));
      e.signedOut = c.out.test(text);
      e.never = c.never.test(text);
      reject(e);
    });
  });
}

async function json(name, args, opts) {
  const out = await run(name, args, opts);
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`${name} ${args.slice(0, 2).join(" ")}: not JSON`);
  }
}

/** Changes whenever the CLI's login files do: a login, a logout, a renewal. */
function stamp(name) {
  return CLIS[name]
    .files()
    .map((f) => {
      try {
        const s = fs.statSync(f);
        return `${f}:${s.mtimeMs}:${s.size}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

const hasLogin = (name) => CLIS[name].files().some((f) => fs.existsSync(f));

const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/**
 * What logs in: `login` to show ("aws login --profile dev"), `loginCommand`
 * for the terminal, the CLI found the way the feed finds it.
 */
function login(name, args = CLIS[name].login()) {
  if (!args) return { login: "", loginCommand: "" };
  const line = [name, ...args].map(quote).join(" ");
  const b = bin(name);
  return { login: line, loginCommand: b.includes("/") ? `PATH=${quote(path.dirname(b))}:"$PATH" ${line}` : line };
}

// Signed in at least once since the server started: a later sign-out is "Log in again".
const seen = new Set();

/** The answer for a CLI that isn't installed, or whose login ended. */
function answer(name, e) {
  if (e.missing) return { configured: false, signedIn: false, install: CLIS[name].install, at: Date.now() };
  if (!e.signedOut) return null;
  return { configured: true, signedIn: false, expired: seen.has(name) || !e.never, reason: e.message, ...login(name), at: Date.now() };
}

/** Marks a signed-in answer, with what logs in again. */
function signedIn(name, data) {
  seen.add(name);
  return { configured: true, signedIn: true, ...login(name), ...data };
}

module.exports = { CLIS, run, json, stamp, hasLogin, answer, signedIn, login, words, awsConfig, awsProfile, awsKind, awsLogin, bin };
