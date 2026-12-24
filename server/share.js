/**
 * Sharing an artifact: the tab's Share, and only on a click there. The route is
 * the app's (not in policy.js BRIDGE_WRITES), so no session publishes anything:
 * an artifact stays on this Mac until you share it.
 *
 * Markdown and Mermaid go up as a secret gist on gh's active account (GitHub
 * renders both; Mermaid inside a ```mermaid block). Pages, SVG, images and PDFs
 * go to Vercel through the vercel CLI's own login: one project per team,
 * `bridge-artifacts`, each artifact under an unguessable path of its production
 * domain. Vercel Authentication on that project would keep the link to the
 * team, so a share turns it off for that project (and says so when the team
 * won't allow it). Sharing again updates the same link: a new revision of the
 * gist, a redeploy behind the same domain.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const env = require("./env");
const store = require("./store");
const tasks = require("./tasks");

const PROJECT = "bridge-artifacts";
const GIST = new Set(["markdown", "mermaid"]);
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const sharesFile = (runId) => path.join(tasks.paths(runId).dir, "shares.json");
/** What a team's project deploys: every artifact shared to it, `a/<key>/<file>`. Bridge's own, outside every chat's folder. */
const siteDir = (team) => path.join(env.dataDir, "shares", team);
/** The Open in Browser / Share copy the app writes (ArtifactDocument.standalone): HTML with Bridge's colors and CSP in. */
const appCopies = () => path.join(os.homedir(), "Library", "Caches", "Bridge", "artifacts");

const read = (f, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return fallback;
  }
};

/** A CLI's error in one line, without its boxes and colors. */
const words = (text) =>
  String(text || "")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .map((l) => l.replace(/[│╭╮╰╯─▲]/g, "").trim())
    .filter((l) => l && !/^Error:?$/.test(l))
    .join(" ")
    .replace(/^Error:\s*/i, "")
    .slice(0, 300);

function run(bin, args, { cwd = os.homedir(), extra = {}, strip = [], prepend = "", timeout = 60_000 } = {}) {
  const e = env.childEnv(extra);
  for (const k of strip) delete e[k];
  if (prepend) e.PATH = `${prepend}:${e.PATH}`;
  return new Promise((resolve, reject) =>
    execFile(bin, args, { cwd, env: e, timeout, maxBuffer: 20e6 }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      if (err.code === "ENOENT") return reject(new Error(`${path.basename(bin)} isn't installed`));
      reject(new Error(words(stderr) || words(stdout) || (err.killed ? `${path.basename(bin)} took too long` : `${path.basename(bin)} failed`)));
    }),
  );
}

/* --------------------------------------------------------------- gh */

/** gh as its active account: no token from the environment stands in for it. */
const gh = (args) => run(process.env.BRIDGE_GH || "gh", args, { strip: ["GH_TOKEN", "GITHUB_TOKEN"] });

/** The account the gist goes up as: asked of gh the way the gist is made (a GH_TOKEN in the server's environment would name another). */
const ghLogin = () => gh(["api", "user", "--jq", ".login"]).then((s) => s.trim(), () => "");

/* ----------------------------------------------------------- vercel */

// A version manager's shim answers only in a folder that pins a version, and the server runs in none.
const SHIMS = /\/(mise|rtx|asdf)\/shims\/?$|\/\.asdf\/shims\/?$/;
const executable = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The vercel binary: BRIDGE_VERCEL (the tests' fake), the first real one on the PATH, else one under a mise or nvm node. */
function vercelBin() {
  if (process.env.BRIDGE_VERCEL) return process.env.BRIDGE_VERCEL;
  const onPath = env.childPath().split(":").filter((d) => d && !SHIMS.test(d)).map((d) => path.join(d, "vercel")).find(executable);
  if (onPath) return onPath;
  for (const root of [path.join(os.homedir(), ".local", "share", "mise", "installs", "node"), path.join(os.homedir(), ".nvm", "versions", "node")]) {
    let versions = [];
    try {
      versions = fs.readdirSync(root).filter((v) => /^v?\d+\.\d+\.\d+$/.test(v));
    } catch {}
    const n = (v) => v.replace(/^v/, "").split(".").map(Number);
    versions.sort((a, b) => n(b)[0] - n(a)[0] || n(b)[1] - n(a)[1] || n(b)[2] - n(a)[2]);
    for (const v of versions) if (executable(path.join(root, v, "bin", "vercel"))) return path.join(root, v, "bin", "vercel");
  }
  return "vercel";
}

/** The vercel CLI on its own login (never VERCEL_TOKEN); CI so a team needing SAML SSO fails instead of opening a browser. */
function vc(args, opts = {}) {
  const bin = vercelBin();
  return run(bin, args, { ...opts, extra: { CI: "1", NO_COLOR: "1", VERCEL_TELEMETRY_DISABLED: "1" }, strip: ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"], prepend: bin.includes("/") ? path.dirname(bin) : "" });
}
const vcJson = async (args, opts) => JSON.parse(await vc(args, opts));
const ssoError = (e) => /saml|re-?authenticat/i.test(String(e.message || e));

/* ---------------------------------------------------------- targets */

const DEMO_TARGETS = { gist: { account: "alex-rivera" }, vercel: { teams: [{ slug: "alex-rivera", name: "Alex Rivera" }, { slug: "acme", name: "Acme" }], team: "alex-rivera" } };

let memo = { at: 0, value: null };

/**
 * Where a share can go: gh's active account for gists, and the Vercel teams
 * the CLI's login sees (a team that enforces SAML SSO the login hasn't signed
 * in to is `needsSso`), with the one pages go to by default: Settings'
 * (harness `artifactTeam`), else your own.
 */
async function targets({ refresh = false } = {}) {
  if (env.demo) return DEMO_TARGETS;
  if (!refresh && memo.value && Date.now() - memo.at < 5 * 60_000) return memo.value;
  const [gist, vercel] = await Promise.all([
    ghLogin().then((account) => (account ? { account } : { error: "gh isn't signed in" })),
    vercelTeams().catch((e) => ({ error: e.message })),
  ]);
  memo = { at: Date.now(), value: { gist, vercel } };
  return memo.value;
}

async function vercelTeams() {
  const user = (await vcJson(["api", "/v2/user", "--raw"])).user || {};
  const list = (await vcJson(["api", "/v2/teams", "--raw", "-q", "limit=50"])).teams || [];
  // An account on Vercel's team model keeps its own projects in a team of its own; an older one has an account scope.
  const teams = [...(user.version === "northstar" ? [] : [{ slug: user.username, name: user.username }]), ...list.map((t) => ({ slug: t.slug, name: t.name || t.slug, saml: !!(t.saml && t.saml.enforced), own: t.id === user.defaultTeamId }))];
  await Promise.all(
    teams.filter((t) => t.saml).map((t) =>
      vc(["api", "/v9/projects", "--raw", "-q", "limit=1", "--scope", t.slug]).then(
        () => {},
        (e) => (t.needsSso = ssoError(e)),
      ),
    ),
  );
  const chosen = store.readConfig().harness.artifactTeam;
  const team = (teams.find((t) => t.slug === chosen) || teams.find((t) => t.own) || teams[0] || {}).slug || "";
  // `ready`: Bridge has published to it before (its project exists and is open); the app asks once before the first.
  const ready = (slug) => fs.existsSync(siteDir(slug));
  return { teams: teams.map(({ slug, name, needsSso }) => ({ slug, name, ...(needsSso ? { needsSso: true } : {}), ...(ready(slug) ? { ready: true } : {}) })), team };
}

/* ---------------------------------------------------------- publish */

const chain = new Map(); // team -> the deploy in flight: one at a time per site
const slugOf = (s) => String(s || "artifact").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "artifact";

/** A chat's shared links, by artifact id: { url, to, at }. */
const shares = (runId) => {
  const all = read(sharesFile(runId), {});
  return Object.fromEntries(Object.entries(all).map(([id, s]) => [id, { url: s.url, to: s.to, at: s.at }]));
};

/**
 * Publishes artifact `id` of chat `runId` to `to` ("gist", "vercel:<team>",
 * or "" for its kind's default) and answers { url, to, updated }. `file` is
 * the app's standalone copy of an HTML page (its colors and CSP in); else the
 * artifact's own file goes up.
 */
async function publish(runId, id, { to = "", file = "" } = {}) {
  const run = store.loadRun(runId);
  const step = run && (run.messages || []).flatMap((m) => m.steps || []).filter((s) => s.kind === "artifact" && s.id === id).pop();
  if (!step) throw new Error("no such artifact");
  if (!fs.existsSync(step.path)) throw new Error("the artifact's file is gone");
  const gist = GIST.has(step.format);
  const dest = to || (gist ? "gist" : `vercel:${(await targets()).vercel.team || ""}`);
  if (dest === "gist" ? !gist : !/^vercel:/.test(dest) || gist) throw new Error(gist ? "Markdown and Mermaid share as a gist" : "pages, SVG, images and PDFs share on Vercel");
  // The app's copy only from its own folder; anything else is the artifact itself.
  const source = file && path.resolve(file).startsWith(appCopies() + path.sep) && fs.existsSync(file) ? file : step.path;
  const all = read(sharesFile(runId), {});
  const mine = all[id] || {};
  const before = dest === "gist" ? mine.gist : (mine.vercel || {})[dest.slice(7)];
  const url = env.demo ? demoUrl(dest, id) : dest === "gist" ? await toGist(step, mine) : await toVercel(dest.slice(7), source, step, mine);
  Object.assign(mine, { url, to: dest, at: Math.floor(Date.now() / 1000) });
  all[id] = mine;
  fs.mkdirSync(path.dirname(sharesFile(runId)), { recursive: true });
  fs.writeFileSync(sharesFile(runId), JSON.stringify(all, null, 1));
  return { url, to: dest, updated: !!before };
}

const demoUrl = (dest, id) => (dest === "gist" ? `https://gist.github.com/alex-rivera/${crypto.createHash("sha1").update(id).digest("hex")}` : `https://bridge-artifacts-${dest.slice(7)}.vercel.app/a/${id}/`);

/** A secret gist on gh's active account: Markdown as it is, Mermaid in a ```mermaid block; again, a new revision of it. */
async function toGist(step, mine) {
  const name = `${slugOf(step.title)}.md`;
  const text = fs.readFileSync(step.path, "utf8");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-gist-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, step.format === "mermaid" ? `\`\`\`mermaid\n${text.trim()}\n\`\`\`\n` : text);
  try {
    if (mine.gist && mine.gist.id) {
      const ok = await gh(["gist", "edit", mine.gist.id, "--filename", mine.gist.file, file]).then(() => true, () => false);
      if (ok) return mine.gist.url;
    }
    const url = (await gh(["gist", "create", file, "--desc", step.title])).trim().split("\n").pop();
    mine.gist = { id: url.split("/").pop(), url, file: name };
    return url;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The team's bridge-artifacts project, redeployed with this artifact under
 * `a/<key>/` (a key kept per artifact, so its link stays). Vercel
 * Authentication on the project is turned off, so the link opens for anyone.
 */
function toVercel(team, source, step, mine) {
  if (!SLUG.test(team)) return Promise.reject(new Error("pick a Vercel team"));
  const job = (chain.get(team) || Promise.resolve()).catch(() => {}).then(async () => {
    const site = siteDir(team);
    mine.vercel = mine.vercel || {};
    const key = (mine.vercel[team] || {}).key || crypto.randomBytes(12).toString("hex");
    const dir = path.join(site, "a", key);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const name = step.format === "html" ? "index.html" : path.basename(step.path);
    fs.copyFileSync(source, path.join(dir, name));
    const scope = ["--scope", team];
    try {
      await vc(["deploy", "--prod", "--yes", "--project", PROJECT, "--create-if-missing", ...scope], { cwd: site, timeout: 300_000 });
    } catch (e) {
      throw ssoError(e) ? Object.assign(new Error(`${team} needs SSO: sign in to it in Settings › Sources › Vercel`), { needsSso: true }) : e;
    }
    await open(team);
    const project = await vcJson(["api", `/v9/projects/${PROJECT}`, "--raw", ...scope]);
    const aliases = (((project.targets || {}).production || {}).alias || []).filter((a) => a.endsWith(".vercel.app")).sort((a, b) => a.length - b.length);
    if (!aliases.length) throw new Error(`deployed, but ${PROJECT} in ${team} has no production domain yet`);
    const url = `https://${aliases[0]}/a/${key}/${name === "index.html" ? "" : encodeURIComponent(name)}`;
    mine.vercel[team] = { key, url };
    return url;
  });
  chain.set(team, job);
  return job;
}

/** Vercel Authentication or a password on the project keeps a link to the team: off, and checked. */
async function open(team) {
  const status = async () => vcJson(["project", "protection", "status", PROJECT, "--json", "--scope", team]);
  const s = await status();
  if (!s.ssoProtection && !s.passwordProtection) return;
  if (s.ssoProtection) await vc(["project", "protection", "disable", PROJECT, "--vercel-authentication", "--scope", team]).catch(() => {});
  const after = await status();
  if (after.ssoProtection || after.passwordProtection) throw new Error(`${team} keeps ${PROJECT} behind a Vercel login (Settings › Deployment Protection): the link opens only for its members`);
}

module.exports = { targets, publish, shares, vercelBin, PROJECT };
