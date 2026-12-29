/**
 * Sharing an artifact: the tab's Share panel, and only on a click of its
 * Publish. The route is the app's (not in policy.js BRIDGE_WRITES), so no
 * session publishes anything: an artifact stays on this Mac until you share it.
 *
 * Every artifact goes to Vercel through the vercel CLI's own login: one project
 * per team, `bridge-artifacts`, each artifact under an unguessable path of its
 * production domain. What goes up is what Open in Browser shows: the app's
 * rendered page (ArtifactDocument.standalone, its CSP and colors in) for HTML,
 * SVG, Mermaid and Markdown, an image or PDF as it is. The site's root and
 * `a/` are blank pages, so no listing names the other artifacts shared there,
 * and every response asks not to be indexed or sent as a referrer. Vercel
 * Authentication on that project would keep the link to the team, so a share
 * turns it off for that project (and says so when the team won't allow it).
 * Sharing again updates the same link: a redeploy behind the same domain.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const env = require("./env");
const store = require("./store");
const tasks = require("./tasks");
const logins = require("./logins");

const PROJECT = "bridge-artifacts";
/** Shared as the app's rendered page; images and PDFs go up as they are. */
const RENDERED = new Set(["html", "svg", "mermaid", "markdown"]);
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const sharesFile = (runId) => path.join(tasks.paths(runId).dir, "shares.json");
/** What a team's project deploys: every artifact shared to it, `a/<key>/<file>`. Bridge's own, outside every chat's folder. */
const siteDir = (team) => path.join(env.dataDir, "shares", team);
/** The Open in Browser copies the app writes (ArtifactDocument.standalone), one folder per artifact id. */
const appCopies = () => path.join(os.homedir(), "Library", "Caches", "Bridge", "artifacts");

const read = (f, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return fallback;
  }
};

/** The vercel CLI on its own login (logins.js: never VERCEL_TOKEN, CI so a team needing SAML SSO fails instead of opening a browser). */
const vc = (args, opts) => logins.run("vercel", args, opts);
const vcJson = async (args, opts) => JSON.parse(await vc(args, opts));
const ssoError = (e) => /saml|re-?authenticat/i.test(String(e.message || e));

/* ---------------------------------------------------------- targets */

/** The demo's Vercel teams (server/demo.js `VERCEL_TEAMS`), your own first by default. */
const DEMO_TEAMS = { teams: [{ slug: "acme", name: "Acme" }, { slug: "acme-labs", name: "Acme Labs" }, { slug: "alex-riveras-projects", name: "alex-rivera's projects", own: true }] };

let memo = { at: 0, value: null };

/** `ready`: an artifact went up to the team before (its project exists and is open); Share says what a first one does. */
const ready = (slug) => {
  try {
    return fs.readdirSync(path.join(siteDir(slug), "a"), { withFileTypes: true }).some((e) => e.isDirectory());
  } catch {
    return false;
  }
};

/**
 * Where a share can go: the Vercel teams the CLI's login sees (a team that
 * enforces SAML SSO the login hasn't signed in to is `needsSso`), with the
 * one Share starts on for an artifact not shared yet: Settings' (harness
 * `artifactTeam`), else your own.
 */
async function targets({ refresh = false } = {}) {
  if (!env.demo && (refresh || !memo.value || Date.now() - memo.at >= 5 * 60_000)) memo = { at: Date.now(), value: await vercelTeams().catch((e) => ({ error: e.message })) };
  const found = env.demo ? DEMO_TEAMS : memo.value;
  if (found.error) return { vercel: { error: found.error } };
  const chosen = store.readConfig().harness.artifactTeam;
  const team = (found.teams.find((t) => t.slug === chosen) || found.teams.find((t) => t.own) || found.teams[0] || {}).slug || "";
  return { vercel: { teams: found.teams.map(({ slug, name, needsSso }) => ({ slug, name, ...(needsSso ? { needsSso: true } : {}), ...(ready(slug) ? { ready: true } : {}) })), team } };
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
  return { teams };
}

/* ---------------------------------------------------------- publish */

const chain = new Map(); // team -> the deploy in flight: one at a time per site

/** A chat's shared links, by artifact id: each team's link and the team it went to last. */
function shares(runId) {
  const out = {};
  for (const [id, s] of Object.entries(read(sharesFile(runId), {}))) {
    const links = Object.fromEntries(Object.entries((s && s.vercel) || {}).filter(([, v]) => v && v.url).map(([team, v]) => [team, v.url]));
    if (!Object.keys(links).length) continue;
    const last = String(s.to || "").replace(/^vercel:/, "");
    out[id] = { team: links[last] ? last : Object.keys(links)[0], at: s.at || 0, links };
  }
  return out;
}

/** The app's rendered copy of artifact `id`: an .html file in that artifact's own folder of the app's copies, else "". */
function appCopy(id, file) {
  if (!file || path.extname(file).toLowerCase() !== ".html") return "";
  try {
    const real = fs.realpathSync(file);
    return real.startsWith(fs.realpathSync(path.join(appCopies(), id)) + path.sep) && fs.statSync(real).isFile() ? real : "";
  } catch {
    return "";
  }
}

/**
 * Publishes artifact `id` of chat `runId` to Vercel team `team` and answers
 * { url, team, updated }. `file` is the app's rendered page of it (HTML, SVG,
 * Mermaid, Markdown: the page Open in Browser shows), the only file taken
 * from outside the chat; an image or PDF goes up as it is.
 */
async function publish(runId, id, { team = "", file = "" } = {}) {
  const run = store.loadRun(runId);
  const step = run && (run.messages || []).flatMap((m) => m.steps || []).filter((s) => s.kind === "artifact" && s.id === id).pop();
  if (!step) throw new Error("no such artifact");
  if (!fs.existsSync(step.path)) throw new Error("the artifact's file is gone");
  if (!SLUG.test(team)) throw new Error("pick a Vercel team to share to");
  const source = RENDERED.has(step.format) ? appCopy(id, file) : step.path;
  if (!source) throw new Error("Bridge's rendered page of it is missing: share it from its tab in the app");
  const all = read(sharesFile(runId), {});
  const mine = all[id] || {};
  const before = ((mine.vercel || {})[team] || {}).url;
  const url = await toVercel(team, source, step, mine);
  Object.assign(mine, { url, to: `vercel:${team}`, at: Math.floor(Date.now() / 1000) });
  all[id] = mine;
  fs.mkdirSync(path.dirname(sharesFile(runId)), { recursive: true });
  fs.writeFileSync(sharesFile(runId), JSON.stringify(all, null, 1));
  return { url, team, updated: before === url };
}

/** The site's root and `a/`: blank, so neither lists the keys under it. */
const BLANK = "<!doctype html><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex\"><title>Bridge</title>\n";
/** Every response: kept out of search engines, and a link clicked in a page doesn't carry its address. */
const CONFIG = { headers: [{ source: "/(.*)", headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }, { key: "Referrer-Policy", value: "no-referrer" }, { key: "X-Content-Type-Options", value: "nosniff" }] }] };

/**
 * The team's bridge-artifacts project, redeployed with this artifact under
 * `a/<key>/` (a key kept per artifact, so its link stays; an SVG shared
 * raw before moves from `a/<key>/<file>.svg` to the rendered page at
 * `a/<key>/`, so its scripts never run on the site). Vercel
 * Authentication on the project is turned off, so the link opens for anyone.
 * A first share that fails leaves nothing for the next deploy to publish.
 * The demo builds the site and skips the CLI.
 */
function toVercel(team, source, step, mine) {
  const job = (chain.get(team) || Promise.resolve()).catch(() => {}).then(async () => {
    const site = siteDir(team);
    mine.vercel = mine.vercel || {};
    const known = (mine.vercel[team] || {}).key;
    const key = known || crypto.randomBytes(12).toString("hex");
    const dir = path.join(site, "a", key);
    const name = RENDERED.has(step.format) ? "index.html" : path.basename(step.path);
    const tail = name === "index.html" ? "" : encodeURIComponent(name);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(source, path.join(dir, name));
      fs.writeFileSync(path.join(site, "index.html"), BLANK);
      fs.writeFileSync(path.join(site, "a", "index.html"), BLANK);
      fs.writeFileSync(path.join(site, "vercel.json"), `${JSON.stringify(CONFIG, null, 1)}\n`);
      const host = env.demo ? await new Promise((r) => setTimeout(() => r(`${PROJECT}-${team}.vercel.app`), 1200)) : await deploy(team);
      const url = `https://${host}/a/${key}/${tail}`;
      mine.vercel[team] = { key, url };
      return url;
    } catch (e) {
      if (!known) fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  });
  chain.set(team, job);
  return job;
}

/** Deploys the team's site to production, opens it to anyone, and answers its shortest .vercel.app domain. */
async function deploy(team) {
  const scope = ["--scope", team];
  try {
    await vc(["deploy", "--prod", "--yes", "--project", PROJECT, "--create-if-missing", ...scope], { cwd: siteDir(team), timeout: 300_000 });
  } catch (e) {
    throw ssoError(e) ? Object.assign(new Error(`${team} needs SSO: log in to it in Settings › Feeds › Vercel`), { needsSso: true }) : e;
  }
  await open(team);
  const project = await vcJson(["api", `/v9/projects/${PROJECT}`, "--raw", ...scope]);
  const aliases = (((project.targets || {}).production || {}).alias || []).filter((a) => a.endsWith(".vercel.app")).sort((a, b) => a.length - b.length);
  if (!aliases.length) throw new Error(`deployed, but ${PROJECT} in ${team} has no production domain yet`);
  return aliases[0];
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

module.exports = { targets, publish, shares, PROJECT };
