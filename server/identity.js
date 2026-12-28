/**
 * What Bridge can work out instead of asking: who you are on GitHub, Slack and
 * Linear, and your login shell's PATH (launchd starts the server with almost
 * none).
 *
 *   GitHub   the active github.com account in `gh auth status`
 *   Slack    auth.test + users.info on SLACK_USER_TOKEN
 *   Linear   viewer, organization and teams on LINEAR_API_KEY
 *   PATH     `$SHELL -ilc 'echo $PATH'`
 *
 * Resolved in the background on start and after Settings saves, and cached in
 * data/identity.json. Connected identities take precedence over saved names.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const env = require("./env");
const { writeJson } = require("./text");

const FILE = path.join(env.dataDir, "identity.json");
const DEFAULT_EXTRA = `${process.env.HOME || "~"}/.local/bin:/opt/homebrew/bin`;

function cached() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

function sh(cmd, args, { cwd, timeout = 10000, extraPath = env.extraPath } = {}) {
  return new Promise((resolve) =>
    execFile(cmd, args, { cwd: cwd || os.homedir(), timeout, env: { ...process.env, PATH: `${extraPath}:${process.env.PATH || "/usr/bin:/bin"}` } }, (err, out) =>
      resolve(err ? "" : String(out || "").trim()),
    ),
  );
}

/** The active account, {} once gh says there's none, or null when gh gave no answer (keep the cached one). */
async function github() {
  const accounts = await require("./accounts").list({ refresh: true, strict: true });
  if (!accounts) return null;
  const active = accounts.find((a) => a.host === "github.com" && a.active);
  return active ? { login: active.login } : {};
}

async function slack() {
  if (env.demo) return { userId: "U0DEMO", name: "Alex Rivera", team: "Acme" };
  if (!env.slackUserToken) return {};
  try {
    const s = require("./slack");
    const me = await s.status();
    const u = me.userId ? await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(me.userId)}`, { headers: { Authorization: `Bearer ${env.slackUserToken}` }, signal: AbortSignal.timeout(10000) }).then((r) => r.json()) : {};
    const p = (u.user && u.user.profile) || {};
    return { userId: me.userId || "", name: p.real_name || p.display_name || me.user || "", team: me.team || "" };
  } catch {
    return {};
  }
}

async function linear() {
  if (env.demo) return { name: "Alex Rivera", workspace: "acme", teams: [{ key: "WEB", name: "Web" }, { key: "MOB", name: "Mobile" }] };
  if (!env.linearApiKey) return {};
  try {
    const res = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: env.linearApiKey },
      body: JSON.stringify({ query: "{ viewer { name organization { urlKey name } teams(first: 50) { nodes { key name } } } }" }),
      signal: AbortSignal.timeout(15000),
    });
    const v = ((await res.json()).data || {}).viewer;
    if (!v) return {};
    return { name: v.name, workspace: v.organization.urlKey, org: v.organization.name, teams: v.teams.nodes.map((t) => ({ key: t.key, name: t.name })) };
  } catch {
    return {};
  }
}

async function shellPath() {
  if (env.demo) return "";
  const shell = process.env.SHELL || "/bin/zsh";
  const out = await sh(shell, ["-ilc", 'printf "__P__%s__P__" "$PATH"'], { timeout: 8000, extraPath: DEFAULT_EXTRA });
  return (out.match(/__P__(.*)__P__/) || [])[1] || "";
}

let inflight = null;

/** Work everything out again and cache it. Never throws: a missing piece is just left out. */
function resolve() {
  if (inflight) return inflight;
  inflight = Promise.all([github(), slack(), linear(), shellPath()])
    .then(([gh, sl, li, p]) => {
      const prev = cached();
      const next = {
        github: gh || prev.github || {},
        slack: sl.userId ? sl : env.slackUserToken ? prev.slack || {} : {},
        linear: li.workspace ? li : env.linearApiKey ? prev.linear || {} : {},
        path: p || prev.path || "",
        at: Date.now(),
      };
      writeJson(FILE, next);
      apply(env, next);
      return next;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * Use the connected accounts, independent of which PR feed is selected.
 * Keep explicit branch naming and shell configuration separate.
 */
function apply(e = env, facts = cached()) {
  const raw = e.raw;
  const set = (k, v) => {
    if (v) e[k] = v;
  };
  e.githubLogin = facts.github?.login || "";
  set("branchPrefix", raw.branchPrefix || e.githubLogin || "task");
  set("slackUserName", facts.slack?.name || raw.slackUserName || "the user");
  // Your login shell's PATH as it is, in its order: which gh to run (env.ghBin).
  e.shellPath = String(facts.path || "");
  // launchd's PATH plus your shell's: where claude, gh, uvx and friends live.
  if (!raw.extraPath) {
    const dirs = [...DEFAULT_EXTRA.split(":"), ...String(facts.path || "").split(":")].filter((d) => d && d !== "." && path.isAbsolute(d));
    set("extraPath", [...new Set(dirs)].join(":"));
  }
  return e;
}

/** For Settings: the facts, and what each overridable key resolves to right now
 *  (the demo's paths under a fictional home: its screenshots never show this Mac's). */
function summary() {
  const f = cached();
  const home = (p) => (env.demo ? String(p).split(os.homedir()).join("/Users/you") : p);
  return {
    github: f.github || {},
    slack: f.slack || {},
    linear: f.linear || {},
    at: f.at || 0,
    derived: {
      GITHUB_LOGIN: env.githubLogin,
      BRANCH_PREFIX: env.branchPrefix,
      SLACK_USER_NAME: env.slackUserName,
      EXTRA_PATH: home(env.extraPath),
      DEFAULT_DIR: home(require("./projects").rootDir()),
    },
  };
}

module.exports = { resolve, apply, cached, summary };
