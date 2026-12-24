/**
 * The .env layer.
 *
 * Everything that is specific to *one* person's Slack workspace, Linear team
 * and repo lives in `.env` — never in the code, and never in a committed file.
 * `.env.example` documents every key; `.env` is gitignored.
 *
 * Hand-rolled rather than `dotenv` on purpose: this project has zero npm
 * dependencies and `node server` is meant to work with nothing installed.
 * Node's own `--env-file` would do, but it is a flag on every entry point
 * (including the ones launchd and the dashboard spawn), so a 40-line parser
 * that just works is the cheaper contract.
 *
 * Precedence: a real environment variable always wins over `.env`, so a
 * launchd plist or a one-off `BRIDGE_PORT=4400 node server` still
 * overrides the file.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const ENV_FILE = process.env.BRIDGE_ENV_FILE || path.join(ROOT, ".env");

/** KEY=value, one per line. `#` comments, blank lines, optional `export `,
 *  and single/double quotes around the value. Nothing more — a .env file that
 *  needs more than this wants to be a config file. */
function parse(text) {
  const out = {};
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    } else {
      // An unquoted trailing comment is the one convenience worth having.
      // `KEY=   # note` is an empty value, not the note.
      const hash = value.startsWith("#") ? 0 : value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

let fileEnv = {};
try {
  fileEnv = parse(fs.readFileSync(ENV_FILE, "utf8"));
} catch {
  // No .env is a valid state: every getter below has a default, and the
  // defaults are a working single-user setup minus the workspace-specific ids.
}

// Real env wins, so nothing here can shadow what launchd or a shell set.
for (const [k, v] of Object.entries(fileEnv)) {
  if (process.env[k] === undefined) process.env[k] = v;
}

function str(key, fallback = "") {
  const v = process.env[key];
  return v === undefined || v === "" ? fallback : String(v);
}

function num(key, fallback) {
  const v = process.env[key] ? Number(process.env[key]) : NaN;
  return Number.isFinite(v) ? v : fallback;
}

/**
 * Every value the prompts and the code are parameterised on, resolved once.
 */
const env = {
  // --- who the bridge acts as ---------------------------------------------
  slackUserName: str("SLACK_USER_NAME", "the user"),
  githubLogin: str("GITHUB_LOGIN"),

  defaultDir: str("DEFAULT_DIR"),

  // Personal API key for the Linear view. Read by the server only, never sent
  // to the app or a session; empty hides the view's data.
  linearApiKey: str("LINEAR_API_KEY"),
  incidentApiKey: str("INCIDENT_API_KEY"),
  granolaApiKey: str("GRANOLA_API_KEY"),
  datadogApiKey: str("DD_API_KEY"),
  datadogAppKey: str("DD_APP_KEY"),
  datadogSite: str("DD_SITE", "datadoghq.com"),
  // Slack user token (xoxp-) for the native Slack connector (server/slack.js).
  // Acts as you: no bot, nothing to add to a channel. Server-only, like the
  // Linear key.
  slackUserToken: str("SLACK_USER_TOKEN"),

  // --- runtime ------------------------------------------------------------
  port: num("BRIDGE_PORT", 4319),
  // The browser Inbox (server/mobile.js): its own listener on your network,
  // off until Settings › Connect turns it on.
  mobilePort: num("BRIDGE_MOBILE_PORT", 4321),
  // launchd hands a job /usr/bin:/bin:/usr/sbin:/sbin and nothing else, so the
  // directories holding `claude` and `uvx` have to be named somewhere. The
  // dashboard runs under launchd and spawns every job, so its jobs inherit this.
  extraPath: str("EXTRA_PATH", `${process.env.HOME || "~"}/.local/bin:/opt/homebrew/bin`),
  // Extra MCP tool-name prefixes the guard treats as read-only, for tools on
  // your own MCP servers that don't start with a read verb. Comma-separated
  // regex fragments, e.g. `docs_,brain_,ddsql_(get|read)`.
  mcpReadPrefixes: str("MCP_READ_PREFIXES")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // --- the harness --------------------------------------------------------
  // Branch names for tasks the harness spawns: `<prefix>/<slug>`. Defaults to
  // the GitHub login.
  branchPrefix: str("BRANCH_PREFIX", str("GITHUB_LOGIN", "task")),
  // Everything mutable. Overridden by the tests so they never touch the real
  // chats, tasks or config.
  dataDir: path.resolve(str("BRIDGE_DATA_DIR", path.join(ROOT, "data"))),
  // The agent binary. The tests point this at test/stub.js, which
  // speaks the same stream-json and costs nothing.
  claudeBin: str("CLAUDE_BIN", "claude"),

  // `npm run demo`: fictional sessions, PRs and issues (server/demo.js) in place
  // of GitHub, Linear and your repos.
  demo: str("BRIDGE_DEMO") === "1",

  ENV_FILE,

  // What .env itself says for the keys Bridge can also work out (server/
  // identity.js): an explicit value here is an override and always wins.
  raw: {
    githubLogin: str("GITHUB_LOGIN"),
    branchPrefix: str("BRANCH_PREFIX"),
    slackUserName: str("SLACK_USER_NAME"),
    extraPath: str("EXTRA_PATH"),
  },
};

/** PATH for a child process: EXTRA_PATH ahead of the server's own. */
env.childPath = () => `${env.extraPath}:${process.env.PATH || "/usr/bin:/bin"}`;

/** `gh` as your login shell finds it (BRIDGE_GH in tests): the shell's PATH
 *  (`shellPath`, from server/identity.js) in its own order first, so a
 *  wrapper you put ahead of Homebrew's runs here too (mercor-proxy's shim,
 *  through an org's IP allow list), then the children's PATH; EXTRA_PATH
 *  needs no reordering for it. */
const ghFound = new Map();
env.ghBin = () => {
  if (process.env.BRIDGE_GH) return process.env.BRIDGE_GH;
  const dirs = `${env.shellPath || ""}:${env.childPath()}`;
  if (!ghFound.has(dirs)) {
    const runs = (f) => {
      try {
        fs.accessSync(f, fs.constants.X_OK);
        return fs.statSync(f).isFile();
      } catch {
        return false;
      }
    };
    ghFound.set(dirs, dirs.split(":").filter((d) => path.isAbsolute(d)).map((d) => path.join(d, "gh")).find(runs) || "gh");
  }
  return ghFound.get(dirs);
};
/** The environment a child process (a CLI, an agent) runs in: the server's,
 *  that PATH, `extra` on top. Without ACP_BACKEND, which Bridge inherits when
 *  it runs inside an IDE agent's session: Devin then says "Not logged in". */
env.childEnv = (extra = {}) => {
  const e = { ...process.env, PATH: env.childPath(), ...extra };
  delete e.ACP_BACKEND;
  return e;
};

// Server-only secret: keep it out of the environment every session inherits.
delete process.env.LINEAR_API_KEY;
delete process.env.INCIDENT_API_KEY;
delete process.env.GRANOLA_API_KEY;
delete process.env.DD_API_KEY;
delete process.env.DD_APP_KEY;
delete process.env.SLACK_USER_TOKEN;
// The Vercel and Modal CLIs' own token variables, which an older .env holds:
// set, they'd stand in for the CLI login in every session (logins.js reads the CLIs' logins).
delete process.env.VERCEL_TOKEN;
delete process.env.MODAL_TOKEN_ID;
delete process.env.MODAL_TOKEN_SECRET;

module.exports = env;

// Fill in what .env left out from what Bridge last worked out (identity.js).
try {
  const identity = require("./identity");
  if (typeof identity.apply === "function") identity.apply(env); // not while identity.js is itself loading env
} catch {
  // First run, or a scratch data dir: .env and the defaults stand.
}
