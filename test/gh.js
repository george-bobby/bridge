#!/usr/bin/env node
/**
 * A fake `gh` for the tests (BRIDGE_GH): two logged-in accounts, a token
 * each, `api user` answering for whichever token GH_TOKEN holds, and
 * `auth git-credential get` handing git that token. `api graphql --input -`
 * answers the pulls feed's searches as that account (no GH_TOKEN: the active
 * one; FAKE_GH_FAIL=feed fails them, feed:<login> only that account's) and
 * `resource(url:)` lookups for the PRs in PRS, each visible only to the
 * accounts it lists. `pr list --repo` answers a repo in REPOS for the
 * accounts it lists, and `api repos/<slug>` says whether that account can
 * see it (a 404 when not). $FAKE_GH_STATE, a JSON file when it exists, gives a
 * listed PR its checks and reviews: { <url>: { head, checks, counts: { pass,
 * fail, pending }, reviews: [{ by, at, state }], required, optional: [{ name, bucket }] } }, and `fail: true` fails the feed's searches (offline).
 * `pr checks <url> [--required]` answers from its `required` (and `optional`) checks, exiting 8 while one is pending; with none, or `checksDown`, it fails. `pr create` opens #99 in acme/web as that account.
 * No GH_TOKEN is the active account, alex. Every graphql, `pr list` and `pr create` call is appended to $FAKE_GH_LOG.
 */
const ACCOUNTS = { alex: { id: 7, name: "Alex Rivera", email: "alex@example.com", token: "tok-alex" }, "alex-work": { id: 42, name: "", email: null, token: "tok-work" } };
const DAY = 86400_000;
const at = (ago) => new Date(Date.now() - ago).toISOString();
const GH = "https://github.com/acme";
// What each account's searches list ([url, state, minutes since its update, author if not the account]),
// and the PRs a chat can link to that they don't. Sam asked both accounts to review web/12, and alex-work to review alex's web/1.
const FEEDS = {
  alex: { mine: [[`${GH}/web/pull/1`, "OPEN", 30]], review: [[`${GH}/web/pull/12`, "OPEN", 20, "sam"]], merged: [[`${GH}/web/pull/2`, "MERGED", 40]], more: 70 },
  "alex-work": { mine: [[`${GH}/tools/pull/3`, "OPEN", 10]], review: [[`${GH}/web/pull/12`, "OPEN", 20, "sam"], [`${GH}/web/pull/1`, "OPEN", 30, "alex"]], merged: [] },
};
const PRS = {
  [`${GH}/web/pull/7`]: { state: "MERGED", visible: ["alex", "alex-work"], author: "alex", merged: DAY },
  [`${GH}/private/pull/9`]: { state: "MERGED", visible: ["alex-work"], author: "alex-work", merged: 3 * DAY },
  [`${GH}/web/pull/8`]: { state: "CLOSED", visible: ["alex", "alex-work"], author: "alex" },
  [`${GH}/web/pull/10`]: { state: "OPEN", visible: ["alex", "alex-work"], author: "alex-work" },
};
// Merged PRs, as `gh pr list --state merged --json …` answers them (its order, not merge order).
// `api repos/<slug>` answers a private repo for the accounts it lists, a public one (no `visible`) for all.
const REPOS = {
  "acme/open": {},
  "acme/team": { visible: ["alex", "alex-work"] },
  "acme/bridge": {
    visible: ["alex-work"],
    prs: [
      { number: 2, title: "Second", url: `${GH}/bridge/pull/2`, mergedAt: at(3 * DAY), body: "### Summary\nA short paragraph.\n\n---\n\nGenerated with [Devin](https://devin.ai)\n" },
      { number: 3, title: "Third", url: `${GH}/bridge/pull/3`, mergedAt: at(1 * DAY), body: "## Summary\n- One\n- Two\n\n## Test plan\n- [x] npm test\n\n## After the plan\nGone too.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)" },
      { number: 1, title: "First", url: `${GH}/bridge/pull/1`, mergedAt: at(5 * DAY), body: "Plain words.\r\n\r\nCo-Authored-By: Claude <noreply@anthropic.com>" },
    ],
  },
};
const node = (url, state, author, ago = 2 * DAY, merged = 2 * DAY) => ({
  number: Number(url.split("/").pop()),
  title: `PR ${url.split("/").pop()}`,
  url,
  state,
  isDraft: false,
  createdAt: at(5 * DAY),
  updatedAt: at(ago),
  mergedAt: state === "MERGED" ? at(merged) : null,
  repository: { nameWithOwner: url.split("/").slice(3, 5).join("/") },
  author: { login: author, avatarUrl: "" },
});
const a = process.argv.slice(2);
const has = (...w) => w.every((x, i) => a[i] === x);
const byToken = () => Object.entries(ACCOUNTS).find(([, v]) => v.token === process.env.GH_TOKEN);

if (has("auth", "status")) {
  process.stdout.write(JSON.stringify({ hosts: { "github.com": [{ login: "alex", active: true, state: "success" }, { login: "alex-work", active: false, state: "success" }] } }));
} else if (has("auth", "token")) {
  const u = ACCOUNTS[a.includes("--user") ? a[a.indexOf("--user") + 1] : "alex"];
  if (!u) process.exit(1);
  process.stdout.write(`${u.token}\n`);
} else if (has("api", "user")) {
  const hit = process.env.GH_TOKEN ? byToken() : ["alex", ACCOUNTS.alex];
  if (!hit) process.exit(1);
  process.stdout.write(JSON.stringify({ login: hit[0], id: hit[1].id, name: hit[1].name || null, email: hit[1].email }));
} else if (a[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(a[1] || "")) {
  const me = process.env.GH_TOKEN ? (byToken() || [])[0] : "alex";
  const slug = a[1].slice(6);
  const r = REPOS[slug];
  if (!r || (r.visible && !r.visible.includes(me))) {
    process.stdout.write(JSON.stringify({ message: "Not Found", status: "404" }));
    process.stderr.write("gh: Not Found (HTTP 404)\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ full_name: slug, private: !!r.visible, permissions: { admin: false, push: false, pull: true } }));
} else if (has("auth", "git-credential", "get")) {
  // As gh does: GH_TOKEN, whatever it holds, else the active account's.
  const hit = process.env.GH_TOKEN ? byToken() || ["x-access-token", { token: process.env.GH_TOKEN }] : ["alex", ACCOUNTS.alex];
  process.stdout.write(`protocol=https\nhost=github.com\nusername=${hit[0]}\npassword=${hit[1].token}\n`);
} else if (has("pr", "create")) {
  const me = process.env.GH_TOKEN ? (byToken() || [])[0] : "alex";
  if (process.env.FAKE_GH_LOG) require("fs").appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ as: me || "nobody", kind: "pr create" }) + "\n");
  if (!me) {
    process.stderr.write("HTTP 401: Bad credentials (https://api.github.com/graphql)\n");
    process.exit(1);
  }
  process.stdout.write(`${GH}/web/pull/99\n`);
} else if (has("pr", "list")) {
  const me = process.env.GH_TOKEN ? (byToken() || [])[0] : "alex";
  const repo = a[a.indexOf("--repo") + 1];
  if (process.env.FAKE_GH_LOG) require("fs").appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ as: me, kind: "pr list", repo }) + "\n");
  const r = REPOS[repo];
  if (!me || !r || (r.visible && !r.visible.includes(me))) {
    process.stderr.write(`GraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(r.prs || []));
} else if (has("pr", "checks")) {
  let live = {};
  try {
    live = JSON.parse(require("fs").readFileSync(process.env.FAKE_GH_STATE, "utf8"));
  } catch {}
  const s = live[a[2]] || {};
  if (s.checksDown) {
    process.stderr.write("HTTP 502: Bad Gateway\n");
    process.exit(1);
  }
  const list = a.includes("--required") ? s.required : s.required && [...s.required, ...(s.optional || [])];
  if (!list) {
    if (a.includes("--required")) process.stderr.write("no required checks reported on the 'x' branch\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(list));
  if (list.some((c) => c.bucket === "pending")) process.exit(8);
} else if (has("api", "graphql")) {
  const me = process.env.GH_TOKEN ? (byToken() || [])[0] : "alex";
  if (!me) process.exit(1);
  const req = JSON.parse(require("fs").readFileSync(0, "utf8") || "{}");
  const urls = Object.entries(req.variables || {}).filter(([k]) => /^u\d+$/.test(k)).map(([, v]) => v);
  if (process.env.FAKE_GH_LOG) require("fs").appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ as: me, kind: /resource\(url:/.test(req.query) ? "resource" : "feed", urls }) + "\n");
  if (/resource\(url:/.test(req.query)) {
    if (process.env.FAKE_GH_FAIL === "resource") process.exit(1);
    const data = {};
    urls.forEach((u, i) => {
      const p = PRS[u];
      data[`p${i}`] = p && p.visible.includes(me) ? node(u, p.state, p.author, 2 * DAY, p.merged) : null;
    });
    process.stdout.write(JSON.stringify({ data }));
  } else {
    const [fail, who] = String(process.env.FAKE_GH_FAIL || "").split(":");
    if (fail === "feed" && (!who || who === me)) {
      process.stderr.write("HTTP 401: Bad credentials (https://api.github.com/graphql)\n");
      process.exit(1);
    }
    const feed = FEEDS[me];
    let live = {};
    try {
      live = JSON.parse(require("fs").readFileSync(process.env.FAKE_GH_STATE, "utf8"));
    } catch {}
    if (live.fail) {
      process.stderr.write("error connecting to api.github.com\n");
      process.exit(1);
    }
    const withState = (n) => {
      const s = live[n.url];
      if (!s) return n;
      const c = s.counts || {};
      const counts = [["SUCCESS", c.pass], ["FAILURE", c.fail], ["IN_PROGRESS", c.pending]].filter(([, k]) => k).map(([state, count]) => ({ state, count }));
      return {
        ...n,
        headRefOid: s.head || "",
        reviews: { nodes: (s.reviews || []).map((r) => ({ author: { login: r.by }, submittedAt: r.at, state: r.state || "COMMENTED" })) },
        commits: { nodes: [{ commit: { statusCheckRollup: s.checks ? { state: s.checks, contexts: { checkRunCountsByState: counts, statusContextCountsByState: [] } } : null } }] },
      };
    };
    const search = (list, more = 0) => ({ issueCount: list.length + more, nodes: list.map(([u, state, mins, author]) => withState(node(u, state, author || me, mins * 60_000))) });
    process.stdout.write(JSON.stringify({ data: { viewer: { login: me }, mine: search(feed.mine), review: search(feed.review), merged: search(feed.merged, feed.more || 0) } }));
  }
} else {
  process.exit(1);
}
