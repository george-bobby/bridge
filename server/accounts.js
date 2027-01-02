/**
 * The GitHub accounts `gh` is logged in to, so a project can commit and push
 * as one of them (Overview › Projects). Tokens are only ever read into a
 * child's environment (GH_TOKEN); they are never returned or logged, and
 * gh's active account is never switched. A project with an account does all
 * its Git and GitHub work as it, or stops and says why: never as another.
 *
 * `BRIDGE_GH` points at another gh binary (the tests' fake).
 */

const { execFile, execFileSync } = require("child_process");
const os = require("os");

const env = require("./env");

const gh = () => process.env.BRIDGE_GH || env.ghBin();

function run(args, extra) {
  return new Promise((resolve) =>
    execFile(gh(), args, { cwd: os.homedir(), timeout: 15000, env: env.childEnv(extra) }, (err, out) => resolve(err ? null : String(out || ""))),
  );
}

const DEMO = [
  { host: "github.com", login: "alex-rivera", active: true },
  { host: "github.com", login: "alex-acme", active: false },
];

let memo = { at: 0, list: [] };

/**
 * [{host, login, active}] from `gh auth status --json hosts`, cached a minute.
 * `strict`: null when gh gave no answer (missing, timed out, unreadable), so
 * a caller can tell that from an answer of no accounts (gh ran and exited
 * with none: signed out).
 */
async function list({ refresh = false, strict = false } = {}) {
  if (env.demo) return DEMO;
  if (!refresh && Date.now() - memo.at < 60000) return strict && !memo.ok ? null : memo.list;
  // gh exits 1 when an account's token is bad, still printing the rest; signed out, it prints
  // nothing and says so on stderr. Any other failure (a wrapper's, a timeout) is no answer.
  const hosts = await new Promise((resolve) =>
    execFile(gh(), ["auth", "status", "--json", "hosts"], { cwd: os.homedir(), timeout: 15000, env: env.childEnv() }, (err, stdout, stderr) => {
      try {
        resolve((JSON.parse(stdout) || {}).hosts || null);
      } catch {
        resolve(err && /not logged in/i.test(stderr) ? {} : null);
      }
    }),
  );
  const all = [];
  for (const [host, accounts] of Object.entries(hosts || {})) {
    for (const a of accounts || []) if (a && a.login && a.state !== "error") all.push({ host, login: a.login, active: !!a.active });
  }
  memo = { at: Date.now(), list: all, ok: !!hosts };
  return strict && !hosts ? null : all;
}

// Each account's token, read from gh (the keychain) at most every 5 minutes;
// only a token found is kept. In memory only, like the rest of this module's.
const tokens = new Map(); // `${host}/${login}` -> { at, token }
const TOKEN_TTL = 5 * 60_000;
const known = (login, host) => {
  const hit = tokens.get(`${host}/${login}`);
  return hit && Date.now() - hit.at < TOKEN_TTL ? hit.token : "";
};
const keep = (login, host, t) => {
  if (t) tokens.set(`${host}/${login}`, { at: Date.now(), token: t });
  return t;
};

/** The token gh holds for one account, or "" (sync: read at session spawn). */
function token(login, host = "github.com") {
  if (!login || env.demo) return "";
  if (known(login, host)) return known(login, host);
  try {
    return keep(login, host, execFileSync(gh(), ["auth", "token", "--user", login, "--hostname", host], { timeout: 5000, env: env.childEnv(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
  } catch {
    return "";
  }
}

/** The same token without blocking: for the feeds. */
async function tokenFor(login, host = "github.com") {
  if (!login || env.demo) return "";
  return known(login, host) || keep(login, host, String((await run(["auth", "token", "--user", login, "--hostname", host])) || "").trim());
}

/**
 * What a project stores for an account: login, host and the commit identity
 * (profile name, else the login; GitHub's noreply address, never the profile's
 * email). Throws when gh isn't logged in to that account.
 */
async function profile(login, host = "github.com") {
  const known = (await list({ refresh: true })).find((a) => a.login === login && a.host === host);
  if (!known) throw new Error(`gh isn't logged in to ${login} on ${host} (gh auth login)`);
  if (env.demo) return { login, host, name: login, email: `${login}@users.noreply.github.com` };
  const t = token(login, host);
  const out = t ? await run(["api", "user", "--hostname", host], { GH_TOKEN: t, GH_HOST: host }) : null;
  let u = {};
  try {
    u = JSON.parse(out || "{}") || {};
  } catch {}
  return { login, host, name: u.name || login, email: u.id ? `${u.id}+${login}@users.noreply.${host}` : `${login}@users.noreply.${host}` };
}

/** An account's commit identity: its name and GitHub's noreply address, never a personal one. */
function ident(account) {
  const host = account.host || "github.com";
  const name = account.name || account.login;
  const email = String(account.email || "").toLowerCase().endsWith(`@users.noreply.${host}`) ? account.email : `${account.login}@users.noreply.${host}`;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/**
 * gh and git on one token, for its host only: gh reads GH_TOKEN (and
 * GH_ENTERPRISE_TOKEN off github.com), git's https asks gh (that host's other
 * helpers dropped, as `gh auth setup-git` writes it), and an ssh address in
 * GitHub's default form (`git@host:`, `ssh://git@host/`), which signs in with
 * whatever key ssh offers, is read as https. A longer insteadOf of your own
 * (a certificate's `org-<id>@host:`) still wins: git takes the longest match.
 */
function signIn(t, host) {
  const config = [
    [`credential.https://${host}.helper`, ""],
    [`credential.https://${host}.helper`, `!"${gh()}" auth git-credential`],
    [`url.https://${host}/.insteadOf`, `git@${host}:`],
    [`url.https://${host}/.insteadOf`, `ssh://git@${host}/`],
  ];
  return {
    GH_TOKEN: t,
    GH_HOST: host,
    ...(host === "github.com" || host.endsWith(".ghe.com") ? {} : { GH_ENTERPRISE_TOKEN: t }),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
  };
}

// What gh and git get for an account gh is signed out of: a token GitHub refuses.
const SIGNED_OUT = "signed-out";
const unavailable = (a) => new Error(`This project's GitHub account, ${a.login}, isn't signed in to gh on ${a.host || "github.com"}, and Bridge won't use another one: run gh auth login, or pick an account in Overview › Projects.`);

/**
 * Environment for a session in a project with an account: commits authored
 * and committed as it, gh and git on its token. Without one (gh signed out of
 * it), gh and git still get a token that GitHub refuses, so the session's
 * GitHub work fails instead of running as gh's active account or your key.
 */
function sessionEnv(account) {
  if (!account || !account.login) return {};
  const host = account.host || "github.com";
  return { ...ident(account), ...signIn(token(account.login, host) || SIGNED_OUT, host) };
}

/**
 * sessionEnv as shell assignments (`quote` quotes a word), for a command you
 * run or paste yourself: gh reads the token when it runs, so none is written
 * out, and an account gh is signed out of gets the one GitHub refuses.
 */
function shellEnv(account, quote) {
  if (!account || !account.login) return "";
  const host = account.host || "github.com";
  const read = `"$(${[gh(), "auth", "token", "--user", account.login, "--hostname", host].map(quote).join(" ")} 2>/dev/null || echo ${SIGNED_OUT})"`;
  const vars = { ...ident(account), ...signIn(read, host) };
  return Object.entries(vars).map(([k, v]) => `${k}=${v === read ? read : quote(v)}`).join(" ");
}

/** gh as a project's account (`{}` with none: gh's active one); throws when gh can't sign in as it. */
async function ghEnv(account) {
  if (!account || !account.login || env.demo) return {};
  const host = account.host || "github.com";
  const t = await tokenFor(account.login, host);
  if (!t) throw unavailable(account);
  return signIn(t, host);
}

/**
 * Where a remote URL goes, for an account on `host`: "https" (its token signs
 * in), "ssh" (git's default form: whatever key ssh offers) or "" (another
 * host, or an SSH identity the remote names itself: a ~/.ssh/config alias or a
 * certificate's `org-<id>@` user, kept as you set it up).
 */
function transport(url, host) {
  const s = String(url || "").trim();
  const web = /^https:\/\/(?:[^@/]+@)?([^/:]+)/i.exec(s);
  if (web) return web[1].toLowerCase() === host.toLowerCase() ? "https" : "";
  const ssh = /^ssh:\/\/(?:([^@/]+)@)?([^/:]+)/i.exec(s) || /^(?:([^@/:]+)@)?([^/:]+):(?!\/)/.exec(s);
  return ssh && ssh[2].toLowerCase() === host.toLowerCase() && (!ssh[1] || ssh[1] === "git") ? "ssh" : "";
}

const urlsOf = (dir, remote, push, extra) =>
  new Promise((resolve) =>
    execFile("git", ["remote", "get-url", ...(push ? ["--push"] : []), "--all", remote], { cwd: dir, timeout: 10000, env: { ...process.env, ...extra } }, (err, out) =>
      resolve(err ? [] : String(out).split("\n").filter(Boolean)),
    ),
  );

/**
 * Environment for a Git command Bridge runs in `dir` for a project with
 * `account`: commits as it, and `remotes` (the ones the command reaches)
 * signed in as it. Throws, saying what to change, when one of them is on the
 * account's host and gh can't sign in as it, or still goes over ssh with your
 * default key. No account (Default): `{}`, git's own identity and sign-in.
 */
async function gitEnv(account, dir, remotes = []) {
  if (!account || !account.login || env.demo) return {};
  const host = account.host || "github.com";
  const t = remotes.length ? await tokenFor(account.login, host) : "";
  const out = { ...ident(account), ...(t ? signIn(t, host) : {}) };
  for (const r of remotes) {
    for (const url of (await Promise.all([false, true].map((push) => urlsOf(dir, r, push, out)))).flat()) {
      const how = transport(url, host);
      if (how && !t) throw unavailable(account);
      if (how === "ssh") throw new Error(`${r} reaches ${host} over SSH (${url}) with whatever key ssh offers, not as ${account.login}, this project's GitHub account: give it an https address, or pick Default in Overview › Projects.`);
    }
  }
  return out;
}

module.exports = { list, token, tokenFor, profile, sessionEnv, shellEnv, ghEnv, gitEnv, transport };
