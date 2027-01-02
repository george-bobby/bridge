/**
 * Demo mode: a fictional team ("Acme storefront") with sessions in every
 * state, pull requests, Linear issues with sub-issues, and dev servers. Used by
 * `npm run demo` to try the app without touching GitHub, Linear or a real
 * repo, and for the screenshots in docs/. Nothing here calls out.
 */

const fs = require("fs");
const path = require("path");

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const iso = (secondsAgo) => new Date((now() - secondsAgo) * 1000).toISOString();
const REPO = "/Users/you/Development/storefront";
const WT = "/Users/you/Development/bridge/worktrees/storefront";
const GH = "https://github.com/acme/storefront/pull";
const LINEAR = "https://linear.app/acme/issue";

/* ------------------------------------------------------------- GitHub */

const pr = (n, title, o = {}) => ({
  number: n,
  title,
  url: o.repo ? `https://github.com/${o.repo}/pull/${n}` : `${GH}/${n}`,
  repo: o.repo || "acme/storefront",
  author: o.author || "alex-rivera",
  avatar: "",
  draft: !!o.draft,
  state: o.state || "OPEN",
  review: o.review || "",
  checks: o.checks || "SUCCESS",
  checkCounts: { SUCCESS: { pass: 7, fail: 0, pending: 0, skipped: 1 }, FAILURE: { pass: 5, fail: 2, pending: 0, skipped: 1 }, PENDING: { pass: 4, fail: 0, pending: 3, skipped: 0 } }[o.checks || "SUCCESS"],
  mergeable: o.mergeable || "MERGEABLE",
  branch: o.branch || "",
  additions: o.add || 0,
  deletions: o.del || 0,
  comments: o.comments || 0,
  createdAt: iso((o.ago || 3600) + DAY),
  updatedAt: iso(o.ago || 3600),
  mergedAt: o.state === "MERGED" ? iso(o.ago || DAY) : null,
  issueKey: (title.match(/\b([A-Z]+-\d+)\b/) || [])[1] || "",
  previews: o.preview ? [{ provider: o.preview[0], url: o.preview[1], state: o.preview[2] || "ready", env: o.preview[0] === "vercel" ? "Preview – storefront" : "deploy-preview" }] : [],
});
const vercelPreview = (branch, state) => ["vercel", `https://storefront-git-${branch.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-acme.vercel.app`, state];
const netlify = (n, state) => ["netlify", `https://deploy-preview-${n}--acme-storefront.netlify.app`, state];

const promoCodes = () => pr(485, "feat(checkout): promo codes with stacking rules (WEB-123)", { author: "maya-chen", branch: "maya/web-123-promo-codes", preview: vercelPreview("maya/web-123-promo-codes"), review: "REVIEW_REQUIRED", add: 540, del: 87, comments: 4, ago: 2600 });

/** One demo account's searches: Alex's own, or the work account's (`alex-acme`). */
function pulls(login = "alex-rivera") {
  if (login === "alex-acme") {
    return {
      login,
      mine: [pr(312, "feat(payments): retry failed webhooks with backoff", { repo: "acme/payments", author: login, branch: "alex/webhook-retries", review: "REVIEW_REQUIRED", add: 204, del: 37, comments: 3, ago: 4000 })],
      // Maya asked both of Alex's accounts: the page lists it once.
      review: [promoCodes()],
      merged: [pr(309, "fix(payments): idempotency keys on refunds", { repo: "acme/payments", author: login, state: "MERGED", review: "APPROVED", add: 58, del: 14, comments: 2, ago: 2 * DAY })],
      closed: [],
      totals: { mine: 1, review: 1, merged: 1 },
      at: Date.now(),
    };
  }
  return {
    login,
    mine: [
      pr(482, "feat(checkout): Apple Pay in the payment step (WEB-124)", { branch: "alex/web-124-apple-pay", preview: vercelPreview("alex/web-124-apple-pay"), review: "REVIEW_REQUIRED", add: 612, del: 48, comments: 9, ago: 1500 }),
      pr(479, "feat(api): rate-limit the search endpoint per API key (WEB-131)", { branch: "alex/web-131-rate-limit-search", preview: vercelPreview("alex/web-131-rate-limit-search"), checks: "FAILURE", review: "CHANGES_REQUESTED", add: 288, del: 31, comments: 14, ago: 5400 }),
      pr(476, "test(e2e): stabilise the checkout flow suite (WEB-133)", { branch: "alex/web-133-flaky-e2e", preview: vercelPreview("alex/web-133-flaky-e2e", "building"), draft: true, checks: "PENDING", add: 74, del: 102, comments: 2, ago: 9000 }),
      pr(473, "fix(cart): show VAT-inclusive prices for EU shoppers", { branch: "alex/eu-vat-cart", preview: netlify(473), mergeable: "CONFLICTING", checks: "SUCCESS", review: "APPROVED", add: 131, del: 22, comments: 6, ago: 20000 }),
    ],
    review: [
      promoCodes(),
      pr(488, "chore(deps): bump Next.js to 15.2", { author: "sam-ortiz", branch: "sam/next-15-2", checks: "PENDING", review: "REVIEW_REQUIRED", add: 41, del: 39, comments: 1, ago: 7200 }),
    ],
    merged: [
      pr(484, "chore(checkout): serve the Apple Pay domain association file (WEB-124)", { branch: "alex/web-124-apple-pay-domain", state: "MERGED", review: "APPROVED", add: 18, del: 0, comments: 1, ago: 2 * 3600 }),
      pr(470, "fix(theme): keep the dark-mode choice across reloads (WEB-118)", { state: "MERGED", review: "APPROVED", add: 36, del: 12, comments: 3, ago: DAY }),
      pr(468, "feat(checkout): address autocomplete (WEB-121)", { state: "MERGED", review: "APPROVED", add: 402, del: 66, comments: 11, ago: 3 * DAY }),
      pr(451, "fix(email): currency symbol in order confirmations", { state: "MERGED", review: "APPROVED", add: 22, del: 9, comments: 2, ago: 7 * DAY }),
      pr(465, "feat(checkout): saved cards (WEB-122)", { state: "MERGED", review: "APPROVED", add: 517, del: 93, comments: 17, ago: 5 * DAY }),
    ],
    closed: [],
    totals: { mine: 4, review: 2, merged: 5 },
    at: Date.now(),
  };
}

/** A PR's activity in `gh pr view --json` shape, run through the same
 *  shaping as the real one (server/changes.js). One it doesn't know fails
 *  the way gh does: another org's refuses this Mac's IP address. */
function prActivity(url) {
  const [, owner, n] = String(url).match(/github\.com\/([^/]+)\/[^/]+\/pull\/(\d+)/) || [];
  const p = owner === "acme" && pulls().mine.concat(pulls().review, pulls().merged).find((x) => x.number === Number(n));
  if (!p && owner !== "acme") throw new Error(`GraphQL: Although you appear to have the correct authorization credentials, the \`${owner}\` organization has an IP allow list enabled, and your IP address is not permitted to access this resource. (repository)`);
  if (!p) throw new Error(`GraphQL: Could not resolve to a PullRequest with the number of ${n}. (repository.pullRequest)`);
  const run = (name, conclusion, workflowName = "CI") => ({ __typename: "CheckRun", name, workflowName, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: conclusion || "", detailsUrl: `${url}/checks` });
  const fixtures = {
    479: {
      checks: [run("lint", "SUCCESS"), run("unit", "SUCCESS"), run("e2e (chromium)", "FAILURE"), run("typecheck", "SUCCESS")],
      reviews: [{ author: { login: "sam-ortiz" }, state: "CHANGES_REQUESTED", body: "The limiter keys on `req.ip`, which is the load balancer behind our proxy. Use `X-Forwarded-For` (first hop) or key on the API key.", submittedAt: iso(5000) }],
      comments: [
        { author: { login: "priya-raman" }, body: "Could we return `Retry-After` with the 429? The mobile client already honours it.", createdAt: iso(4700), url: `${url}#issuecomment-1` },
        { author: { login: "alex-rivera" }, body: "Good call, adding it. Waiting on the per-key vs per-IP decision before reworking the keying.", createdAt: iso(4300), url: `${url}#issuecomment-2` },
      ],
      inline: [{ user: { login: "sam-ortiz" }, body: "This window resets on deploy since it's in-process. Redis?", path: "src/api/search/limit.ts", line: 42, created_at: iso(4990), html_url: `${url}#discussion_r1` }],
    },
    482: {
      checks: [run("lint", "SUCCESS"), run("unit", "SUCCESS"), run("e2e (chromium)", "SUCCESS"), run("e2e (webkit)", "SUCCESS")],
      reviews: [],
      comments: [{ author: { login: "maya-chen" }, body: "Tried it in Safari with the sandbox card, works. Needs someone from payments to sign off.", createdAt: iso(1200), url: `${url}#issuecomment-3` }],
      inline: [],
    },
  };
  const f = fixtures[n] || { checks: [run("ci", p.checks === "FAILURE" ? "FAILURE" : "SUCCESS")], reviews: [], comments: [], inline: [] };
  const raw = {
    number: p.number, title: p.title, url: p.url, state: p.state, isDraft: p.draft, reviewDecision: p.review, mergeable: p.mergeable,
    additions: p.additions, deletions: p.deletions, headRefName: p.branch, baseRefName: "main", updatedAt: p.updatedAt,
    comments: f.comments, reviews: f.reviews, statusCheckRollup: f.checks,
  };
  return { ...require("./changes").shapeActivity(raw, f.inline), previews: p.previews };
}

/* ------------------------------------------------------------- Linear */

const STATES = {
  backlog: ["Backlog", "backlog", "#bec2c8", 0],
  todo: ["Todo", "unstarted", "#e2e2e2", 1],
  progress: ["In Progress", "started", "#f2c94c", 2],
  review: ["In Review", "started", "#0f783c", 3],
  done: ["Done", "completed", "#5e6ad2", 4],
};
const PEOPLE = { me: "Alex Rivera", maya: "Maya Chen", sam: "Sam Ortiz", priya: "Priya Raman" };

const child = (key, title, state, who, priority = 3) => ({
  key,
  title,
  url: `${LINEAR}/${key}`,
  priority,
  priorityLabel: ["No priority", "Urgent", "High", "Medium", "Low"][priority],
  state: STATES[state][0],
  stateType: STATES[state][1],
  stateColor: STATES[state][2],
  assignee: who ? PEOPLE[who] : "",
  assigneeAvatar: "",
  mine: who === "me",
});

const issue = (key, title, state, o = {}) => ({
  ...child(key, title, state, "me", o.priority ?? 3),
  branch: `alex/${key.toLowerCase()}-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30).replace(/-$/, "")}`,
  statePos: STATES[state][3],
  team: "WEB",
  project: o.project || "",
  cycle: o.cycle === undefined ? 14 : o.cycle,
  labels: o.labels || [],
  description: o.description || "",
  slackUrl: o.slackUrl || "",
  prs: o.prs || [],
  updatedAt: iso(o.ago || 3600),
  createdAt: iso((o.ago || 3600) + 7 * DAY),
  parent: o.parent || null,
  children: o.children || [],
});

function linear() {
  const checkout = { key: "WEB-120", title: "Checkout v2", url: `${LINEAR}/WEB-120`, state: "In Progress", stateType: "started", stateColor: "#f2c94c" };
  return {
    configured: true,
    viewer: PEOPLE.me,
    org: "acme",
    issues: [
      issue("WEB-120", "Checkout v2", "progress", {
        priority: 2,
        project: "Checkout v2",
        ago: 1800,
        description: "Rebuild checkout as a single page: autocomplete, saved cards, promo codes, wallets.",
        children: [
          child("WEB-121", "Address autocomplete", "done", "me", 3),
          child("WEB-122", "Saved cards", "done", "me", 2),
          child("WEB-123", "Promo codes with stacking rules", "review", "maya", 3),
          child("WEB-124", "Apple Pay in the payment step", "review", "me", 2),
          child("WEB-125", "Order summary redesign", "todo", "", 3),
          child("WEB-126", "Guest checkout", "backlog", "sam", 4),
        ],
      }),
      issue("WEB-124", "Apple Pay in the payment step", "review", { priority: 2, project: "Checkout v2", parent: checkout, ago: 1500, prs: [`${GH}/482`, `${GH}/484`] }),
      issue("WEB-131", "Rate-limit the search API", "progress", { priority: 1, labels: [{ name: "backend", color: "#4ea7fc" }], ago: 5400, slackUrl: "https://acme.slack.com/archives/C02/p1732530002000200", description: "Search is being scraped. Add a limit that doesn't punish B2B customers behind shared NAT." }),
      issue("WEB-133", "Flaky checkout e2e suite", "todo", { priority: 2, labels: [{ name: "bug", color: "#eb5757" }], ago: 9000 }),
      issue("WEB-127", "Move product images to the new CDN", "todo", { priority: 3, labels: [{ name: "infra", color: "#bb87fc" }], ago: 2 * DAY, description: "Serve product images from the new CDN with responsive sizes. Keep the old URLs redirecting for a month." }),
      issue("WEB-140", "Accessibility audit fixes", "backlog", {
        priority: 0,
        cycle: null,
        ago: 4 * DAY,
        children: [
          child("WEB-141", "Focus rings on every control", "todo", "priya", 3),
          child("WEB-142", "Announce cart updates to screen readers", "backlog", "", 3),
          child("WEB-143", "Colour contrast on sale badges", "done", "priya", 4),
        ],
      }),
      issue("WEB-118", "Dark mode resets on reload", "done", { priority: 4, ago: DAY }),
    ],
    at: Date.now(),
  };
}

// Fixture pids: stopping one only drops it from the list, never signals a real process.
const stoppedPids = new Set();
function ports() {
  return {
    servers: [
      { pid: 41210, command: "node", cwd: `${WT}/web-124-apple-pay/web`, ports: [3000] },
      { pid: 41388, command: "python3.12", cwd: `${WT}/web-131-rate-limit-search/api`, ports: [8000] },
    ].filter((s) => !stoppedPids.has(s.pid)),
    at: Date.now(),
  };
}

function stopServer(pid) {
  if (!ports().servers.some((s) => s.pid === pid)) return { ok: false, status: 404, error: "No dev server with that pid is listening in your folders." };
  stoppedPids.add(pid);
  return { ok: true, signal: "SIGTERM" };
}

/* ------------------------------------------------------------ sessions */

let seq = 0;
const id = () => `d${(++seq).toString(36)}`;
const user = (text, ago) => ({ id: id(), role: "user", text, ts: now() - ago });
const event = (text, ago, phase) => ({ id: id(), role: "event", phase, text, ts: now() - ago });
const claude = (ago, steps, o = {}) => ({
  id: id(),
  role: "assistant",
  kind: o.kind || "followup",
  label: o.label || "worker",
  ts: now() - ago,
  agent: "claude",
  model: o.model || "opus",
  state: o.state || "done",
  text: steps.filter((s) => s.kind === "text").map((s) => s.text).join("\n\n"),
  steps,
  cost: o.cost || 0,
  durationMs: o.ms || 0,
  turns: o.turns || 0,
  usage: { input: 0, output: o.out || 0, cacheRead: o.ctx || 0, cacheWrite: 0, thinking: 0, ...(o.ctx ? { context: o.ctx } : {}) },
  ...(o.ctx ? { contextWindow: 1000000 } : {}),
  workdir: o.workdir || REPO,
  ...(o.tasks ? { tasks: o.tasks } : {}),
  // Claude Code's own guess at the next prompt (server/suggest.js), faded in the composer.
  ...(o.suggestion ? { suggestion: { text: o.suggestion, by: { agent: "claude", model: o.model || "opus", ms: 820 } } } : {}),
});
const think = (text, tokens) => ({ kind: "thinking", text, tokens, streaming: false });
const say = (text) => ({ kind: "text", text, streaming: false });
const tool = (name, detail, result = "", ok = true) => ({ kind: "tool", name, detail, result, ok, resultLines: result ? result.split("\n").length : 0 });
/** Where the demo's background command writes; seed() fills it in. */
let demoDir = require("os").tmpdir();
const BG_OUT = (id = "bk9x2m4q") => path.join(demoDir, "tasks", `${id}.output`);
const csvTasks = () => [
  {
    id: "a3f9c2e1", toolUseId: "tu-demo-callers", type: "agent", subagentType: "Explore", description: "Find every caller of paginateRows", status: "completed",
    prompt: "Find every caller of paginateRows() in src/ and say which exports each one feeds. Read-only: don't edit anything.",
    startedAt: (now() - 2280) * 1000, endedAt: (now() - 2190) * 1000, tokens: 18400, toolUses: 4, lastTool: "Read",
    summary: "Three callers, all exports: `csv.ts:31` (CSV download), `xlsx.ts:27` (XLSX download) and `api/orders.ts:88` (the API's `?format=csv`). Each slices rows with the page bounds it returns, so one fix in `paginateRows()` covers all three.",
    steps: [
      tool("Grep", "paginateRows src/", "src/export/paginate.ts:14\nsrc/export/csv.ts:31\nsrc/export/xlsx.ts:27\nsrc/api/orders.ts:88"),
      tool("Read", "src/export/csv.ts", "for (const [from, to] of paginateRows(rows.length, PAGE)) {\n  out.push(...rows.slice(from, to).map(toCsvLine));\n}"),
      tool("Read", "src/export/xlsx.ts", "paginateRows(total, 50).forEach(([a, b]) => sheet.addRows(rows.slice(a, b)));"),
      tool("Read", "src/api/orders.ts", "if (q.format === 'csv') return streamCsv(paginateRows(count, 100), rows);"),
      say("Three callers, all exports. One fix in `paginateRows()` covers CSV, XLSX and the API."),
    ],
  },
  {
    id: "b71d04aa", toolUseId: "tu-demo-repro", type: "agent", subagentType: "general-purpose", description: "Write a failing test for the last page", status: "running", background: true,
    prompt: "Add a test to src/export/paginate.test.ts that exports 41 rows with a page size of 20 and expects 3 pages. Run it and confirm it fails on main.",
    startedAt: (now() - 400) * 1000, tokens: 9600, toolUses: 3, lastTool: "Bash", activity: "Running the export tests",
    steps: [
      tool("Read", "src/export/paginate.test.ts", "describe('paginateRows', () => {\n  it('splits evenly', () => { … })\n})"),
      tool("Edit", "src/export/paginate.test.ts"),
      { kind: "tool", name: "Bash", detail: "npx vitest run src/export/paginate.test.ts", id: "tu-demo-sub-run" },
    ],
  },
  {
    id: "bk9x2m4q", toolUseId: "tu-demo-bg", type: "bash", background: true, description: "Export suite in watch mode", command: "npm test -- export --watch", status: "running",
    startedAt: (now() - 360) * 1000, outputFile: BG_OUT(),
  },
  // Two finished background commands, so the task list folds them: "Show 2 finished commands".
  {
    id: "bq4t7w1z", toolUseId: "tu-demo-lint", type: "bash", background: true, description: "Lint the export folder", command: "npx eslint src/export", status: "completed",
    startedAt: (now() - 2100) * 1000, endedAt: (now() - 2088) * 1000, summary: "Background command \"Lint the export folder\" completed (exit code 0)", outputFile: BG_OUT("bq4t7w1z"),
  },
  {
    id: "br8m2k6d", toolUseId: "tu-demo-types", type: "bash", background: true, description: "Type-check the app", command: "npx tsc --noEmit", status: "completed",
    startedAt: (now() - 1980) * 1000, endedAt: (now() - 1931) * 1000, summary: "Background command \"Type-check the app\" completed (exit code 0)", outputFile: BG_OUT("br8m2k6d"),
  },
];

/** The chats the demo shows as already read (data/seen.json). */
let seenIds = new Set();

/* -------------------------------------------------------------- artifacts */

/** The search-latency chat's artifacts (`bridge artifact`), written into its folder by seed(). */
const SEARCH = "1732530004.000400";
const artifactPath = (name, run = SEARCH) => path.join(demoDir, "tasks", run, "artifacts", name);
const art = (id, name, format, title, ago, run) => ({ kind: "artifact", id, path: artifactPath(name, run), format, title, ts: now() - ago });
const showArt = (name, title, format, run) => tool("Bash", `bridge artifact artifacts/${name}`, `showing "${title}" (${format}): its card in your reply and on the Artifacts page opens it as a tab of this chat (it opens beside the chat now if the chat is on screen); edits to ${artifactPath(name, run)} show live`);
/** A worker writing a file, showing it, and its card. */
const shows = (run, id, name, format, title, ago) => [tool("Write", `artifacts/${name}`), showArt(name, title, format, run), art(id, name, format, title, ago, run)];
const BARS = [["1–10", 92], ["11–20", 118], ["21–40", 151], ["41–60", 176], ["61+", 183]];
const ARTIFACT_FILES = {
  "latency.html": [
    "<!doctype html>",
    "<title>Search p95 by query length</title>",
    "<style>",
    "  body { margin: 0; padding: 32px 40px; }",
    "  h1 { font-size: 16px; font-weight: 600; margin: 0 0 4px; }",
    "  .sub { color: var(--text-2); font-size: 13px; margin: 0 0 24px; }",
    "  svg { width: 100%; max-width: 760px; display: block; }",
    "  .grid { stroke: var(--line); }",
    "  .tick, .label { fill: var(--text-3); font: 12px var(--font); }",
    "  .value { fill: var(--text); font: 500 12px var(--font); font-variant-numeric: tabular-nums; }",
    "  .bar { fill: var(--accent); }",
    "  .bar.under { fill: var(--text-3); opacity: 0.45; }",
    "  .note { color: var(--text-3); font-size: 12px; margin: 16px 0 0; }",
    "</style>",
    "<h1>Search p95 by query length</h1>",
    '<p class="sub">Production, all regions, last 7 days</p>',
    '<svg viewBox="0 0 720 330" role="img" aria-label="Search p95 latency rises from 92 ms for 1 to 10 characters to 183 ms for 61 or more">',
    ...[0, 50, 100, 150, 200].map((v) => `  <line class="grid" x1="56" x2="704" y1="${264 - v * 1.2}" y2="${264 - v * 1.2}"/><text class="tick" x="44" y="${268 - v * 1.2}" text-anchor="end">${v}</text>`),
    ...BARS.map(([label, ms], i) => {
      const c = 56 + 129.6 * (i + 0.5);
      const h = ms * 1.2;
      return `  <rect class="bar${i < 3 ? " under" : ""}" x="${(c - 32).toFixed(1)}" y="${(264 - h).toFixed(1)}" width="64" height="${h.toFixed(1)}" rx="3"/><text class="value" x="${c.toFixed(1)}" y="${(256 - h).toFixed(1)}" text-anchor="middle">${ms} ms</text><text class="tick" x="${c.toFixed(1)}" y="286" text-anchor="middle">${label}</text>`;
    }),
    '  <text class="label" x="380" y="318" text-anchor="middle">Query length (characters)</text>',
    '  <text class="label" transform="translate(12 144) rotate(-90)" text-anchor="middle">p95 latency (ms)</text>',
    "</svg>",
    '<p class="note">Source: production APM, 48,210 searches. Over 40 characters in accent. The reported 2 s was a cold local dev server.</p>',
  ].join("\n"),
  "flow.mmd": [
    "---",
    "title: One search, end to end",
    "---",
    "flowchart LR",
    "  box[Search box] -->|debounce 150 ms| api[GET /api/search]",
    "  api --> hit{Cached?}",
    "  hit -->|71%| out[Results in 12 ms]",
    "  hit -->|29%| pg[Postgres full-text, 140 ms]",
    "  pg --> rank[Rank and page, 18 ms]",
    "  rank --> out",
  ].join("\n"),
  "writeup.md": [
    "# Search latency for long queries",
    "",
    "Sam saw about 2 s on long queries. Production disagrees: p95 stays under 200 ms at every length.",
    "",
    "| Query length | p95 | Searches |",
    "| --- | ---: | ---: |",
    ...BARS.map(([label, ms], i) => `| ${label} | ${ms} ms | ${["21,400", "14,950", "8,120", "2,890", "850"][i]} |`),
    "",
    "The 2 s came from a cold local dev server: its first query builds the search index.",
    "",
    "```mermaid",
    "flowchart LR",
    "  q[Query] --> c{Cached?}",
    "  c -->|71%| r[12 ms]",
    "  c -->|29%| p[Postgres, 140 ms] --> r",
    "```",
    "",
    "## Next",
    "",
    "- Nothing to fix in production.",
    "- Build the index when `npm run dev` starts, so local searches match.",
  ].join("\n"),
};

/** The other chats' artifacts, by chat: written into each one's folder by seed(). */
const BUNDLE = "t-241126-product-page-bundle";
const FUNNEL = "t-241127-checkout-funnel";
const ORDERS = "t-241127-order-state-machine";
const ONBOARD = "t-241125-frontend-onboarding";
const PACKAGES = [["react-dom", 132], ["storefront code", 118], ["@stripe/stripe-js", 96], ["moment + locales", 88, true], ["lodash", 71, true], ["framer-motion", 64], ["everything else", 43]];
/** A treemap in columns: each column's packages stacked by size. */
function treemap() {
  const total = PACKAGES.reduce((n, p) => n + p[1], 0);
  const cols = [PACKAGES.slice(0, 2), PACKAGES.slice(2, 4), PACKAGES.slice(4)];
  const W = 720, H = 380, out = [];
  let x = 0;
  for (const col of cols) {
    const sum = col.reduce((n, p) => n + p[1], 0), w = (sum / total) * W;
    let y = 0;
    for (const [name, kb, hot] of col) {
      const h = (kb / sum) * H;
      out.push(`  <rect class="${hot ? "hot" : "box"}" x="${(x + 2).toFixed(1)}" y="${(y + 52).toFixed(1)}" width="${(w - 4).toFixed(1)}" height="${(h - 4).toFixed(1)}" rx="6"/>`);
      out.push(`  <text class="name" x="${(x + 14).toFixed(1)}" y="${(y + 78).toFixed(1)}">${name}</text><text class="kb" x="${(x + 14).toFixed(1)}" y="${(y + 96).toFixed(1)}">${kb} KB</text>`);
      y += h;
    }
    x += w;
  }
  return out;
}
/** The funnel chart: overall first (version 1), then desktop against mobile (version 2, the file now). */
function funnelPage(split) {
  const steps = [["Cart", 100, 100, 100], ["Shipping", 78, 71, 74], ["Payment", 64, 49, 55], ["Review", 58, 41, 48], ["Paid", 54, 36, 43]];
  const y = (v) => +(250 - v * 2.2).toFixed(1);
  const bar = (cls, x, v, w) => `  <rect class="${cls}" x="${x.toFixed(1)}" y="${y(v)}" width="${w}" height="${+(v * 2.2).toFixed(1)}" rx="3"/><text class="value" x="${(x + w / 2).toFixed(1)}" y="${+(y(v) - 6).toFixed(1)}" text-anchor="middle">${v}</text>`;
  return [
    "<!doctype html>",
    "<title>Checkout funnel, last 7 days</title>",
    "<style>",
    "  body { margin: 0; padding: 32px 40px; }",
    "  h1 { font-size: 16px; font-weight: 600; margin: 0 0 4px; }",
    "  .sub { color: var(--text-2); font-size: 13px; margin: 0 0 20px; }",
    "  .key { display: flex; gap: 16px; font-size: 12px; color: var(--text-2); margin: 0 0 12px; }",
    "  .key i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: -1px; }",
    "  svg { width: 100%; max-width: 760px; display: block; }",
    "  .grid { stroke: var(--line); } .tick, .label { fill: var(--text-3); font: 12px var(--font); }",
    "  .value { fill: var(--text-2); font: 500 11px var(--font); font-variant-numeric: tabular-nums; }",
    "  .desk { fill: var(--text-3); opacity: 0.5; } .mob, .all { fill: var(--accent); }",
    "  .note { color: var(--text-3); font-size: 12px; margin: 16px 0 0; }",
    "</style>",
    "<h1>Checkout funnel, last 7 days</h1>",
    split ? '<p class="sub">Share of carts that reach each step, desktop against mobile</p>' : '<p class="sub">Share of carts that reach each step, all devices</p>',
    split ? '<p class="key"><span><i style="background: var(--text-3); opacity: .5"></i>Desktop, 18,400 carts</span><span><i style="background: var(--accent)"></i>Mobile, 26,900 carts</span></p>' : '<p class="key"><span><i style="background: var(--accent)"></i>All devices, 45,300 carts</span></p>',
    `<svg viewBox="0 0 720 300" role="img" aria-label="${split ? "Mobile falls behind desktop at the payment step: 49 percent against 64" : "43 percent of carts reach a paid order"}">`,
    ...[0, 25, 50, 75, 100].map((v) => `  <line class="grid" x1="40" x2="704" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="30" y="${+(y(v) + 4).toFixed(1)}" text-anchor="end">${v}%</text>`),
    ...steps.flatMap(([step, d, m, all], i) => {
      const c = 40 + 132.8 * (i + 0.5);
      return [...(split ? [bar("desk", c - 34, d, 32), bar("mob", c + 2, m, 32)] : [bar("all", c - 24, all, 48)]), `  <text class="label" x="${c.toFixed(1)}" y="272" text-anchor="middle">${step}</text>`];
    }),
    "</svg>",
    split ? '<p class="note">Source: the analytics export, Nov 20 to 26. Mobile loses 15 points more than desktop at Payment, where the card form needs a scroll on small screens.</p>' : '<p class="note">Source: the analytics export, Nov 20 to 26. The biggest drop is between Shipping and Payment.</p>',
  ].join("\n");
}

/** Versions the server would have kept (server/artifacts.js `keep`): each text, the last the file as written now. */
const VERSIONS = [
  { run: FUNNEL, id: "7c1e5a90", name: "funnel.html", texts: () => [funnelPage(false), funnelPage(true)], agos: [4 * 3600 - 60, 3 * 3600] },
  { run: ONBOARD, id: "51f6c0ad", name: "first-day.md", texts: () => [MORE_FILES[ONBOARD]["first-day.md"].split("\n## Before your first PR")[0], MORE_FILES[ONBOARD]["first-day.md"]], agos: [2 * DAY - 600, 2 * DAY - 1500] },
];

const MORE_FILES = {
  [BUNDLE]: {
    "bundle.svg": [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 452" font-family="-apple-system, system-ui, sans-serif">',
      "  <style>",
      "    .title { fill: #1d1d1f; font-size: 16px; font-weight: 600; } .sub { fill: #6e6e73; font-size: 12px; }",
      "    .box { fill: #e8e8ed; } .hot { fill: #f5c99b; } .name { fill: #1d1d1f; font-size: 13px; font-weight: 500; } .kb { fill: #6e6e73; font-size: 12px; }",
      "    @media (prefers-color-scheme: dark) { .title, .name { fill: #f5f5f7; } .sub, .kb { fill: #a1a1a6; } .box { fill: #2c2c2e; } .hot { fill: #7a4a1e; } }",
      "  </style>",
      '  <text class="title" x="2" y="18">Product page bundle by package</text>',
      `  <text class="sub" x="2" y="38">${PACKAGES.reduce((n, p) => n + p[1], 0)} KB gzipped, up from 400 KB on November 1. In orange: what grew this month.</text>`,
      ...treemap(),
      "</svg>",
    ].join("\n"),
    "diet.md": [
      "# Bundle diet: three changes, 212 KB off the product page",
      "",
      "The product page went from 400 KB to 612 KB gzipped in November. Two imports did most of it.",
      "",
      "| Change | Saves | Risk |",
      "| --- | ---: | --- |",
      "| `moment` → `date-fns`, locales loaded on demand | 81 KB | Low: four call sites |",
      "| `import _ from 'lodash'` → per-function imports | 64 KB | None |",
      "| Load `@stripe/stripe-js` only on the payment step | 67 KB | Low: the product page never pays |",
      "",
      "## Order",
      "",
      "1. Lodash first: mechanical, one PR.",
      "2. Moment next, with the date tests.",
      "3. Stripe last, once Apple Pay (WEB-124) has merged, since it touches the same file.",
    ].join("\n"),
  },
  [FUNNEL]: {
    "funnel.html": funnelPage(true),
  },
  [ORDERS]: {
    "lifecycle.mmd": [
      "---",
      "title: Order lifecycle, every state in src/orders/machine.ts with refunds, partial captures and chargebacks",
      "---",
      "stateDiagram-v2",
      "  [*] --> pending: cart submitted",
      "  pending --> authorized: card authorized",
      "  pending --> failed: declined",
      "  authorized --> captured: shipped",
      "  authorized --> partially_captured: split shipment",
      "  partially_captured --> captured: last parcel",
      "  authorized --> voided: cancelled before shipping",
      "  captured --> refunded: full refund",
      "  captured --> partially_refunded: item returned",
      "  partially_refunded --> refunded: rest returned",
      "  captured --> disputed: chargeback",
      "  disputed --> captured: won",
      "  disputed --> refunded: lost",
      "  failed --> [*]",
      "  voided --> [*]",
      "  refunded --> [*]",
    ].join("\n"),
    "untested.md": [
      "# Transitions with no test",
      "",
      "Four of the fourteen transitions in `machine.ts` have no test in `src/orders/__tests__`.",
      "",
      "| From | To | Why it matters |",
      "| --- | --- | --- |",
      "| `partially_captured` | `captured` | Split shipments are 9% of orders |",
      "| `partially_refunded` | `refunded` | The refund total is summed here |",
      "| `disputed` | `captured` | A won dispute must not refund |",
      "| `disputed` | `refunded` | A lost one must not refund twice |",
    ].join("\n"),
  },
  [ONBOARD]: {
    "first-day.md": [
      "# Storefront: your first day",
      "",
      "## Run it",
      "",
      "```sh",
      "pnpm install",
      "cp .env.example .env.local   # the Stripe test keys are in 1Password › Payments",
      "pnpm db:seed                  # 200 products, 3 test customers",
      "pnpm dev                      # http://localhost:3000",
      "```",
      "",
      "## Where things live",
      "",
      "| Area | Folder | Owner |",
      "| --- | --- | --- |",
      "| Product pages | `src/catalog` | Web |",
      "| Cart and checkout | `src/cart`, `src/checkout` | Checkout |",
      "| Orders and refunds | `src/orders` | Payments |",
      "| Search API | `src/api/search` | Platform |",
      "",
      "## Before your first PR",
      "",
      "- Every checkout change gets a Playwright test (`pnpm e2e checkout`).",
      "- Previews deploy on every push; link yours in the PR.",
    ].join("\n"),
  },
};

function run(runId, o) {
  if (o.seen) seenIds.add(runId);
  return {
    runId,
    createdAt: now() - o.age,
    updatedAt: now() - (o.updated ?? Math.floor(o.age / 3)),
    who: o.who,
    channel: o.channel || "",
    threadTs: runId,
    text: o.text,
    permalink: o.permalink || "",
    action: o.action || "pending",
    prUrl: o.prUrl || "",
    linearUrl: o.linearUrl || "",
    kind: o.kind || "slack",
    sessionId: o.messages && o.messages.length ? `demo-${runId}` : null,
    opts: o.opts || {},
    messages: o.messages || [],
    ...(o.pick ? { pick: { status: o.pick, at: Date.now() } } : {}),
    ...(o.project ? { project: o.project } : {}),
    ...(o.pinned ? { pinned: true } : {}),
    ...(o.pendingAsk ? { pendingAsk: o.pendingAsk } : {}),
  };
}

/** Cursor's questions and plan, as its headless turn leaves them (askQuestion skipped, createPlan proposed), waiting on you as one group. */
const EXPORT_PLAN = [
  "# Download each shared file once per export",
  "",
  "## Why exports are slow",
  "Each task in an export links its own copy of the shared product files, under its own storage key. A ten-task export downloads the same image ten times, and every download signs a new URL and makes two HEAD requests first.",
  "",
  "## What changes",
  "1. **Record a checksum per file.** A `file_digests` table (bucket, key, size, SHA-256), filled as exports download files and by uploads from the catalog.",
  "2. **Download by checksum.** `collectFiles()` looks each key up first: a checksum it has seen in this export links the copy it already has.",
  "3. **Verify on write.** Each download is hashed again and compared before it is stored; a mismatch fails the export with the key named.",
  "",
  "| Step | Where | Risk |",
  "| --- | --- | --- |",
  "| Digest table and migration | `db/migrations/0042_file_digests.sql` | Low: new table only |",
  "| Lookup before download | `src/export/collectFiles.ts` | Medium: every export goes through it |",
  "| Hash on write | `src/export/store.ts` | Low |",
  "",
  "```ts",
  "const seen = new Map<string, string>(); // sha256 -> stored path",
  "for (const file of task.files) {",
  "  const digest = await digests.lookup(file.bucket, file.key);",
  "  if (digest && seen.has(digest)) { link(seen.get(digest)!, file.name); continue; }",
  "  const stored = await download(file);",
  "  seen.set(await sha256(stored), stored);",
  "}",
  "```",
  "",
  "## Tests",
  "- A ten-task export of one shared image downloads it once (a counting fake for the storage client).",
  "- A key whose bytes changed since its digest was recorded fails with that key named.",
  "- Exports without digests behave as today.",
  "",
  "## Not in this change",
  "- Backfilling digests for files no export has touched yet: they get one on their next export.",
].join("\n");

function cursorAsks() {
  const cursor = (ago, steps, o = {}) => ({ ...claude(ago, steps, { kind: "task", ...o }), agent: "cursor", model: "claude-opus-5-5-medium", permissionMode: "plan" });
  const lift = (name, input) => require("./asks").lift(name, input);
  const later = (msgId, name, input, ago) => ({ id: `${msgId}-later`, tool: name, ...lift(name, input), state: "pending", later: true, askedAt: now() - ago });
  const skipped = '{"rejected":{"reason":"Questions skipped by the user, continue with the information you already have"}}';
  const qArgs = {
    title: "Export download choices",
    questions: [
      { id: "storage", prompt: "Where should each file's checksum live?", promptMarkdown: "Where should each file's **checksum** live? A table of our own works for every bucket today; the bucket's own checksum needs the uploader changed first.", options: [{ id: "table", label: "A `file_digests` table, filled as exports run (Recommended)" }, { id: "bucket", label: "The storage bucket's own object checksum" }], allowMultiple: false },
      { id: "first", prompt: "Which files should get a checksum straight away?", options: [{ id: "images", label: "Product images" }, { id: "invoices", label: "Invoices (PDF)" }, { id: "csv", label: "Order exports (CSV)" }], allowMultiple: true },
    ],
  };
  const qa = cursor(1800, [], { ms: 214000, turns: 1, out: 9100 });
  qa.steps = [
    tool("Read", "src/export/collectFiles.ts", "export async function collectFiles(task: Task) {\n  for (const f of task.files) await download(f);\n}"),
    tool("Grep", "download( src/export", "src/export/collectFiles.ts:2\nsrc/export/store.ts:18"),
    { ...tool("askQuestion", "Export download choices", skipped), id: "tu-demo-cursor-ask", ask: later(qa.id, "askQuestion", qArgs, 1700) },
    say("You skipped the questions, so I drafted the plan with the recommended options. Answer them and I'll plan again before anything is built."),
    { ...tool("createPlan", "Download each shared file once per export", '{"success":{},"planUri":""}'), id: "tu-demo-cursor-plan", ask: later(qa.id, "createPlan", { plan: EXPORT_PLAN }, 1700) },
  ];
  qa.text = qa.steps.filter((x) => x.kind === "text").map((x) => x.text).join("\n\n");
  const cachePlan = [
    "# Cache product images at the edge",
    "",
    "## Why first loads are slow",
    "Every product image is resized on request by the image service, so a cold product page waits on up to 24 resizes before it paints.",
    "",
    "## What changes",
    "1. **Cache resized images at the CDN** for 30 days, keyed by image key, width and format (`Cache-Control: public, max-age=2592000, immutable`).",
    "2. **Purge on upload.** A new image under the same key purges its cached sizes (`purgeImage(key)` in the catalog's upload handler).",
    "3. **Warm the top 500.** A nightly job requests the widths the product grid uses for the 500 most-viewed products.",
    "",
    "## Tests",
    "- A second request for the same size is served by the CDN (`x-cache: HIT`).",
    "- Uploading a new image purges every cached width of its key.",
  ].join("\n");
  const pl = cursor(900, [], { ms: 96000, turns: 1, out: 4200 });
  pl.steps = [
    tool("Read", "src/components/ProductImage.tsx", "<img src={cdn(image.key)} />"),
    say("Here's the plan. I'll build it once you approve it."),
    { ...tool("createPlan", "Cache product images at the edge", '{"success":{},"planUri":""}'), id: "tu-demo-cursor-plan2", ask: later(pl.id, "createPlan", { plan: cachePlan }, 850) },
  ];
  pl.text = pl.steps.filter((x) => x.kind === "text").map((x) => x.text).join("\n\n");
  const pending = (m, o) => ({ id: `${m.id}-later`, msgId: m.id, later: true, askedAt: now() - o.ago, ...o.p });
  return [
    run("t-241125-web-135-export-dedupe", {
      kind: "task",
      who: "WEB-135 Download each export file once",
      age: 2000,
      updated: 1700,
      text: "Exports download the same shared file once per task. Plan how to download each one once.",
      linearUrl: `${LINEAR}/WEB-135`,
      action: "acted",
      opts: { agent: "cursor", agentModel: "claude-opus-5-5-medium", permissionMode: "plan" },
      pendingAsk: pending(qa, { ago: 1700, p: { tool: "askQuestion", questions: 2, plan: true, summary: "Where should each file's checksum live?" } }),
      messages: [user("Exports download the same shared file once per task (WEB-135). Plan how to download each one once; don't build anything yet.", 2000), qa],
    }),
    run("t-241125-web-136-edge-images", {
      kind: "task",
      who: "WEB-136 Cache product images at the edge",
      age: 1000,
      updated: 850,
      text: "Product images are slow on first load. Plan an edge cache for them.",
      linearUrl: `${LINEAR}/WEB-136`,
      action: "acted",
      opts: { agent: "cursor", agentModel: "claude-opus-5-5-medium", permissionMode: "plan" },
      pendingAsk: pending(pl, { ago: 850, p: { tool: "createPlan", questions: 0, plan: true, summary: "review the plan: Cache product images at the edge" } }),
      messages: [user("Product images are slow on first load (WEB-136). Plan an edge cache for them.", 1000), pl],
    }),
  ];
}

function sessions() {
  const csvAsk = {
    id: "ask-csv-1",
    tool: "AskUserQuestion",
    display: "AskUserQuestion",
    state: "pending",
    askedAt: now() - 240,
    questions: [
      {
        header: "Scope",
        question: "The off-by-one is in paginateRows(). Fix only the CSV export, or every paginated export?",
        multiSelect: false,
        options: [
          { label: "Every export", description: "CSV, XLSX and the API's ?format=csv share paginateRows(); one fix covers all three." },
          { label: "CSV only", description: "Smallest change. XLSX and the API keep dropping the last row until a follow-up." },
        ],
      },
    ],
  };
  return [
    // A project's orchestrator, so the UI can show its project next to the title.
    run("orchestrator-storefront", {
      kind: "orchestrator",
      project: "storefront",
      who: "Orchestrator",
      age: 4 * 3600 + 300,
      updated: 180,
      text: "Your second-in-command. Hand it work; it spawns workers and tells you what happened.",
      action: "acted",
      opts: { workdir: "/Users/you/Development/storefront" },
      messages: [
        user("Can someone chart last week's checkout funnel? I suspect mobile drops off somewhere.", 4 * 3600 + 300),
        claude(4 * 3600 + 200, [tool("Bash", `bridge spawn --title "Checkout funnel: where mobile drops off" "Chart last week's checkout funnel…"`, `${FUNNEL}  started\n  branch:   alex/checkout-funnel\n  worktree: ${WT}/checkout-funnel`), say("Started a worker on it: **Checkout funnel: where mobile drops off**. It reads the analytics export and shows you the chart in its chat.")], { label: "orchestrator" }),
        // A turn that carried a worker's outcome and your message (store.promptMessage).
        {
          ...user("Start a worker on the CSV export bug Jordan filed", 800),
          parts: [
            { role: "relay", from: FUNNEL, text: `[harness] OUTCOME report · task ${FUNNEL} · "Checkout funnel: where mobile drops off"\n\nstatus: ready-for-review\n\nMobile loses 38% of carts at the shipping step against 12% on desktop: the address form's postcode field rejects spaces. The chart is in the chat.` },
            { role: "user", text: "Start a worker on the CSV export bug Jordan filed" },
          ],
        },
        claude(700, [say("Started `t-241125-web-124-apple-pay` on it — no wait, that's the Apple Pay one. The CSV thread (`1732530001.000100`) is already running and just asked whether to fix only CSV or every export. Want me to answer \"Every export\"?")], { label: "orchestrator" }),
      ],
    }),
    run("1732530001.000100", {
      kind: "task",
      who: "Jordan Lee",
      channel: "#eng-bugs",
      age: 2400,
      updated: 240,
      text: "CSV export drops the last row whenever a filter is applied. Repro: Orders, filter status = paid, export. 41 rows on screen, 40 in the file.",
      permalink: "https://acme.slack.com/archives/C01/p1732530001000100",
      action: "running",
      pendingAsk: { id: csvAsk.id, msgId: "x", tool: "AskUserQuestion", questions: 1, summary: "Scope: fix only CSV, or every export?", askedAt: csvAsk.askedAt },
      messages: [
        { id: id(), role: "slack", who: "Jordan Lee", text: "CSV export drops the last row whenever a filter is applied. Repro: Orders, filter status = paid, export. 41 rows on screen, 40 in the file.", ts: now() - 2400 },
        claude(
          2300,
          [
            think("The count is off by exactly one only when a filter is set, so it's probably the page-boundary maths when the filtered total isn't a multiple of the page size.", 412),
            tool("Grep", "paginateRows src/", "src/export/paginate.ts:14\nsrc/export/csv.ts:31\nsrc/export/xlsx.ts:27\nsrc/api/orders.ts:88"),
            tool("Read", "src/export/paginate.ts", "export function paginateRows(total: number, size: number) {\n  const pages = Math.floor(total / size);\n  return Array.from({ length: pages }, (_, i) => [i * size, (i + 1) * size]);\n}"),
            say("Found it. `paginateRows()` uses `Math.floor(total / size)`, so a final partial page is never emitted. With no filter the total happens to be a multiple of 50, which is why it only shows up filtered.\n\nThe same helper feeds every export:\n\n| Export | Caller | Page size |\n| --- | --- | ---: |\n| CSV download | `csv.ts:31` | 20 |\n| XLSX download | `xlsx.ts:27` | 50 |\n| API `?format=csv` | `api/orders.ts:88` | 100 |"),
            { ...tool("Agent", "Find every caller of paginateRows", "Three callers, all exports: csv.ts, xlsx.ts and api/orders.ts."), id: "tu-demo-callers" },
            { ...tool("Agent", "Write a failing test for the last page", "Async agent launched successfully."), id: "tu-demo-repro" },
            { ...tool("Bash", "npm test -- export --watch", "Command running in background with ID: bk9x2m4q."), id: "tu-demo-bg", raw: JSON.stringify({ command: "npm test -- export --watch", run_in_background: true }) },
            { ...tool("AskUserQuestion", "Scope of the fix"), ask: csvAsk },
          ],
          { kind: "task", label: "worker", state: "running", model: "opus", tasks: csvTasks() },
        ),
      ],
    }),
    run("1732530002.000200", {
      kind: "task",
      who: "Maya Chen",
      channel: "#support",
      age: 1500,
      updated: 20,
      text: "EU customers are seeing prices without VAT on the cart page, but checkout charges the VAT-inclusive total.",
      permalink: "https://acme.slack.com/archives/C02/p1732530002000200",
      action: "running",
      messages: [
        { id: id(), role: "slack", who: "Maya Chen", text: "EU customers are seeing prices without VAT on the cart page, but checkout charges the VAT-inclusive total.", ts: now() - 1500 },
        claude(
          1400,
          [
            tool("Bash", "rg -n 'formatPrice\\(' src/cart", "src/cart/LineItem.tsx:22\nsrc/cart/Summary.tsx:40"),
            tool("Edit", "src/cart/LineItem.tsx"),
            say("Cart line items call `formatPrice(net)`; switching them to the VAT-inclusive helper the checkout already uses."),
            // Still running: its row stays under the fold before it.
            think("The summary row sums the line items, so it should pick the VAT up by itself. Checking before I run the cart tests.", 160),
            tool("Read", "src/cart/Summary.tsx", "const total = items.reduce((sum, i) => sum + i.price, 0);"),
            { kind: "tool", name: "Bash", detail: "pnpm test cart", id: "tu-demo-vat-test", raw: JSON.stringify({ command: "pnpm test cart" }) },
          ],
          { kind: "task", label: "worker", state: "running" },
        ),
      ],
    }),
    run("t-241125-web-124-apple-pay", {
      kind: "task",
      pinned: true,
      who: "WEB-124 Apple Pay in the payment step",
      age: 3 * 3600,
      updated: 1500,
      text: "Add Apple Pay to the checkout payment step behind the wallets flag.",
      prUrl: `${GH}/482`,
      linearUrl: `${LINEAR}/WEB-124`,
      action: "acted",
      seen: true,
      messages: [
        user("Add Apple Pay to the checkout payment step (WEB-124), behind the `wallets` flag. Use the existing Stripe Payment Request integration.", 3 * 3600),
        claude(
          3 * 3600 - 60,
          [
            think("Stripe's Payment Request Button already supports Apple Pay; the work is the domain association file, the flag, and wiring the result into our order submit.", 980),
            { ...tool("TodoWrite", "3 todos"), raw: JSON.stringify({ todos: [{ content: "Serve the Apple Pay domain association file", status: "completed" }, { content: "Render the Payment Request Button behind wallets", status: "completed" }, { content: "Run checkout tests and verify in Safari", status: "in_progress" }] }) },
            tool("Read", "src/checkout/PaymentStep.tsx", "…"),
            tool("Write", "public/.well-known/apple-developer-merchantid-domain-association"),
            { ...tool("Edit", "src/checkout/PaymentStep.tsx", "ok"), raw: JSON.stringify({ file_path: "src/checkout/PaymentStep.tsx", old_string: "  return <CardForm onPay={submit} />;", new_string: "  if (flags.wallets && canMakePayment) return <PaymentRequestButton request={request} onPay={submit} />;\n  return <CardForm onPay={submit} />;" }) },
            tool("Bash", "pnpm test checkout", "PASS  src/checkout/__tests__/payment.test.tsx (14 tests)\nPASS  src/checkout/__tests__/wallets.test.tsx (6 tests)\n\nTests: 20 passed, 20 total"),
            tool("Bash", "gh pr create --title 'feat(checkout): Apple Pay in the payment step (WEB-124)'", "https://github.com/acme/storefront/pull/482"),
            say("Apple Pay is live behind `wallets`.\n\n- Payment Request Button renders when the browser supports it, falling back to the card form\n- Domain association file served from `/.well-known/`\n- 20 checkout tests pass; verified on Safari with a sandbox card\n\nOpened **#482**. It needs a reviewer from payments."),
          ],
          { cost: 4.12, ms: 612000, turns: 38, out: 18400, workdir: `${WT}/web-124-apple-pay` },
        ),
        user('Does the button show up on Chrome for desktop too, or only Safari?', 1400),
        claude(1360, [say('Only where `canMakePayment()` says Apple Pay is available: Safari on macOS and iOS. Chrome gets Google Pay through the same Payment Request Button when the flag is on, which is what we want.')], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user("Let's keep Google Pay out of this PR. Can you scope it to Apple Pay only?", 1280),
        claude(1240, [say("Done. `paymentRequest` now passes `wallets: { applePay: 'auto', googlePay: 'never' }`, so Chrome falls back to the card form. Tests updated.")], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('What happens if the user cancels the Apple Pay sheet?', 1160),
        claude(1120, [say('The `cancel` event resets `submitting` and keeps the card form visible below the button. No order is created until `paymentmethod` fires, so a cancel leaves nothing behind.')], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('Add a test for the cancel path.', 1040),
        claude(1000, [say('Added `wallets.test.tsx › cancel keeps the card form`: it fires `cancel` on the mocked request and asserts no `createOrder` call. 21 tests pass.')], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('The domain association file: is it served with the right content type?', 920),
        claude(880, [say("It's served as `application/octet-stream` by the static handler, which Apple accepts. I added a test that fetches `/.well-known/apple-developer-merchantid-domain-association` and checks a 200.")], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('Can we log when Apple Pay is offered vs used, for the rollout dashboard?', 800),
        claude(760, [say("Two analytics events: `wallet_offered` when the button renders and `wallet_used` on `paymentmethod`, both with `{ wallet: 'apple_pay' }`. They go through the existing `track()` helper.")], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('Rename the events to checkout_wallet_offered and checkout_wallet_used to match our naming.', 680),
        claude(640, [say('Renamed both, and updated the event catalog in `docs/analytics.md`.')], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('Payments review asked about 3DS. Do we handle it?', 560),
        claude(520, [say("Yes: when the PaymentIntent comes back `requires_action`, we call `stripe.handleNextAction` before confirming the order, same as the card path. Added a test with Stripe's 3DS test card token.")], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
        user('Squash the fixups and push, then summarize the PR for the reviewer.', 440),
        claude(400, [say('Pushed a clean history (3 commits) to **#482**.\n\n- Apple Pay only (Google Pay off), behind `wallets`\n- Cancel and 3DS paths covered; 23 checkout tests pass\n- `checkout_wallet_offered` / `checkout_wallet_used` events for the rollout dashboard')], { cost: 0.3, ms: 40000, turns: 3, workdir: `${WT}/web-124-apple-pay` }),
      ],
    }),
    run("t-241125-web-131-rate-limit", {
      kind: "task",
      who: "WEB-131 Rate-limit the search API",
      age: 6 * 3600,
      updated: 3500,
      text: "Rate-limit /api/search without breaking B2B customers behind shared NAT.",
      prUrl: `${GH}/479`,
      linearUrl: `${LINEAR}/WEB-131`,
      action: "acted",
      messages: [
        user("Rate-limit `/api/search` (WEB-131). Scrapers are hammering it.", 6 * 3600),
        // A worker's long run: two folds around its edit, a failed test it moved
        // past (counted on the fold's line), a failed check it ended on (its own row).
        claude(
          6 * 3600 - 60,
          [
            think("A per-IP limit would also throttle B2B customers behind shared NAT, so the bucket should key on the API key when there is one.", 640),
            tool("Bash", "git fetch origin && git rebase origin/main", "Successfully rebased and updated refs/heads/alex/web-131-rate-limit."),
            tool("Read", "src/api/search.ts", "export async function search(req: Request) {\n  const q = parseQuery(req);\n  return db.products.search(q);\n}"),
            tool("Grep", "rateLimit src/", "src/api/__tests__/search.test.ts:12"),
            tool("Read", "src/api/middleware/index.ts", "export { cors } from './cors';\nexport { auth } from './auth';"),
            think("No limiter yet, only the test that expects one. Redis is already here for sessions, so a token bucket there adds nothing new.", 210),
            tool("Bash", "pnpm test api", "FAIL  src/api/__tests__/search.test.ts\n  ● search › rejects the 61st request in a minute\n    expected 429, received 200\n\nTests: 1 failed, 23 passed, 24 total", false),
            tool("Read", "src/lib/redis.ts", "export const redis = createClient({ url: process.env.REDIS_URL });"),
            { ...tool("Edit", "src/api/middleware/rateLimit.ts", "ok"), raw: JSON.stringify({ file_path: "src/api/middleware/rateLimit.ts", old_string: "", new_string: "export const rateLimit = bucket({ perMinute: 60, key: (req) => req.apiKey ?? req.ip });" }) },
            tool("Bash", "pnpm test api", "PASS  src/api/__tests__/search.test.ts (24 tests)\n\nTests: 24 passed, 24 total"),
            tool("WebFetch", "https://redis.io/docs/latest/commands/incr/", "INCR key: increments the number stored at key by one."),
            tool("Bash", "pnpm lint src/api", "0 problems"),
            tool("Bash", "gh pr checks 479", "lint     pass\nunit     pass\npreview  pending", false),
            say("Token bucket in Redis, 60 req/min. One open question in the report: limit per API key or per IP?"),
          ],
          { cost: 2.38, ms: 410000, turns: 22, ctx: 142000 },
        ),
        // A turn the orchestrator sent, then yours.
        { ...user("The preview check failed on a flaky image test, unrelated to this PR. Re-run it, and once it's green mark #479 ready for review.", 4200), by: "orchestrator-storefront" },
        claude(4140, [tool("Bash", "gh run rerun --failed 8123", "✓ Requested rerun of failed jobs"), tool("Bash", "gh pr checks 479", "lint     pass\nunit     pass\npreview  pass"), say("The preview check passed on its re-run. #479 is ready for review.")], { cost: 0.21, ms: 38000, turns: 3 }),
        user("What does a client see when it's limited? Write it up in the API docs.", 3600),
        claude(3560, [
          tool("Read", "docs/api/errors.md", "…"),
          // Steered in mid-turn: yours, and the orchestrator's (bin/bridge followup, `by`).
          { kind: "steer", text: "Put the Retry-After header in the example response too.", state: "read" },
          { kind: "steer", text: "Keep the limit off /healthz: the load balancer polls it every second.", state: "read", by: "orchestrator-storefront" },
          tool("Edit", "src/api/middleware/rateLimit.ts", "ok"),
          say("A `429 Too Many Requests` with `Retry-After` set to the seconds until its bucket refills, and the JSON body `{ \"error\": \"rate_limited\" }` the other API errors use. It's in `docs/api/errors.md` with an example response, and `/healthz` skips the limit.")], { cost: 0.12, ms: 21000, turns: 2, ctx: 146000, suggestion: "Per API key, with the IP as the fallback. Then mark the PR ready" }),
      ],
    }),
    run("t-241124-web-127-cdn", {
      kind: "task",
      who: "WEB-127 Move product images to the new CDN",
      age: 2 * DAY,
      text: "Serve product images from the new CDN with responsive sizes.",
      linearUrl: `${LINEAR}/WEB-127`,
      action: "pending",
      // A turn a restart cut off: Retry and Resume under it.
      messages: [
        user("Serve product images from the new CDN (WEB-127), with responsive `srcset` sizes.", 2 * DAY),
        claude(2 * DAY - 60, [tool("Read", "src/components/ProductImage.tsx"), tool("Edit", "src/lib/cdn.ts"), say("The loader now builds CDN URLs. Next: `srcset` for the product grid.")], { state: "stopped", ms: 240000, turns: 9, kind: "task" }),
        event("Stopped by a server restart (the session didn't crash)", 2 * DAY - 300, "restart"),
      ],
    }),
    // Cursor can't ask mid-turn headless: what it asked waits over the composer after its turn (server/asks.js).
    ...cursorAsks(),
    run("1732530003.000300", {
      kind: "task",
      who: "Priya Raman",
      channel: "#design",
      age: 3 * DAY,
      text: "Dark mode resets to light every time I reload the page.",
      prUrl: `${GH}/470`,
      action: "acted",
      seen: true,
      messages: [claude(3 * DAY - 300, [say("The theme is read from `localStorage` after hydration, so the server-rendered light theme wins on reload. Fixed in **#470**.")], { cost: 1.06, ms: 190000, turns: 12, kind: "task", label: "worker" })],
    }),
    run("1732530004.000400", {
      kind: "task",
      who: "Sam Ortiz",
      channel: "#eng-bugs",
      age: 5 * DAY,
      text: "Search feels slow for long queries, maybe 2s?",
      action: "acted",
      seen: true,
      // A chart, a diagram and a write-up it showed with `bridge artifact`.
      messages: [
        claude(
          5 * DAY - 300,
          [
            tool("Bash", "node scripts/apm.js search --p95 --by query_length --since 7d", BARS.map(([l, ms]) => `${l.padEnd(6)} ${ms}ms`).join("\n")),
            tool("Write", "artifacts/latency.html"),
            showArt("latency.html", "Search p95 by query length", "html"),
            art("5e2a91c4", "latency.html", "html", "Search p95 by query length", 5 * DAY - 290),
            say("Couldn't reproduce: production p95 for queries over 40 characters is 180ms. The 2s was a cold local dev server."),
          ],
          { cost: 0.42, ms: 95000, turns: 6, kind: "task", label: "worker" },
        ),
        user("Where does the time go in one search? And write it up so I can paste it in #eng-bugs.", 5 * DAY - 240),
        claude(
          5 * DAY - 200,
          [
            tool("Write", "artifacts/flow.mmd"),
            showArt("flow.mmd", "One search, end to end", "mermaid"),
            art("b81f07d3", "flow.mmd", "mermaid", "One search, end to end", 5 * DAY - 190),
            tool("Write", "artifacts/writeup.md"),
            showArt("writeup.md", "Search latency for long queries", "markdown"),
            art("c4d9e612", "writeup.md", "markdown", "Search latency for long queries", 5 * DAY - 180),
            say("71% of searches hit the cache and return in about 12 ms; a miss spends 140 ms in Postgres full-text. The write-up has the numbers to paste."),
          ],
          { cost: 0.31, ms: 61000, turns: 5, label: "worker" },
        ),
      ],
    }),
    run("1732530007.000700", {
      kind: "task",
      who: "Kai Nakamura",
      channel: "#mobile",
      age: 7200,
      updated: 600,
      text: "iOS app crashes on launch for some iOS 17 users since 4.12.",
      permalink: "https://acme.slack.com/archives/C03/p1732530007000700",
      action: "acted",
      project: "mobile",
      prUrl: "",
      // Placed by hand: you want it on a device before it's done.
      pick: "review",
      messages: [claude(7000, [tool("Bash", "grep -rn 'UIScene' ios/App", "ios/App/SceneDelegate.swift:18"), say("4.12 calls a scene API that only exists on iOS 18. Guarded it with `#available(iOS 18, *)`; build passes on the iOS 17 simulator.")], { cost: 1.73, ms: 300000, turns: 15, kind: "task", label: "worker", workdir: "/Users/you/Development/mobile" })],
    }),
    run("1732530005.000500", {
      kind: "task",
      who: "Jordan Lee",
      channel: "#eng-bugs",
      age: 8 * DAY,
      text: "Order confirmation emails show the wrong currency symbol for CAD.",
      action: "acted",
      prUrl: `${GH}/451`,
      seen: true,
      messages: [claude(8 * DAY - 300, [say("Fixed: the email template hard-coded `$`. Now uses `Intl.NumberFormat` with the order's currency.")], { cost: 0.88, ms: 150000, turns: 9, kind: "task", label: "worker" })],
    }),
    // Typed in New task, as most work starts: no thread or issue behind them.
    run(FUNNEL, {
      kind: "task",
      who: "Checkout funnel: where mobile drops off",
      age: 4 * 3600,
      updated: 3 * 3600,
      text: "Chart last week's checkout funnel from the analytics export, desktop against mobile.",
      action: "acted",
      messages: [
        user("Chart last week's checkout funnel from the analytics export (`data/funnel-2024-11-26.csv`).", 4 * 3600),
        claude(4 * 3600 - 90, [tool("Bash", "node scripts/funnel.js data/funnel-2024-11-26.csv", "step      all\ncart      100%\nshipping  74%\npayment   55%\nreview    48%\npaid      43%"), ...shows(FUNNEL, "7c1e5a90", "funnel.html", "html", "Checkout funnel, last 7 days", 4 * 3600 - 60), say("43% of carts end in a paid order. The biggest drop is between Shipping and Payment: 19 points.")], { cost: 0.21, ms: 41000, turns: 4, kind: "task" }),
        user("Split it desktop against mobile. I want to see where mobile drops off.", 3 * 3600 + 200),
        claude(
          3 * 3600 + 100,
          [
            tool("Bash", "node scripts/funnel.js data/funnel-2024-11-26.csv --by device", "step      desktop  mobile\ncart      100%     100%\nshipping  78%      71%\npayment   64%      49%\nreview    58%      41%\npaid      54%      36%"),
            ...shows(FUNNEL, "7c1e5a90", "funnel.html", "html", "Checkout funnel, last 7 days", 3 * 3600),
            say("Mobile falls behind at **Payment**: 49% of mobile carts get there against 64% on desktop, a 15-point gap that opens nowhere else. On a 375pt screen the card form starts below the fold, so the Pay button needs a scroll. Moving the order summary under the form would bring it up."),
          ],
          { cost: 0.38, ms: 84000, turns: 6 },
        ),
      ],
    }),
    run(ORDERS, {
      kind: "task",
      who: "Order state machine, as the code has it",
      age: 7 * 3600,
      updated: 6 * 3600,
      text: "Draw the order state machine as src/orders/machine.ts has it today.",
      action: "acted",
      seen: true,
      messages: [
        user("Draw the order state machine as `src/orders/machine.ts` has it today, refunds and partial captures included. Then tell me which transitions have no test.", 7 * 3600),
        claude(
          7 * 3600 - 90,
          [
            tool("Read", "src/orders/machine.ts", "export const transitions = {\n  pending: ['authorized', 'failed'],\n  authorized: ['captured', 'partially_captured', 'voided'],\n  …"),
            tool("Grep", "transition\\( src/orders/__tests__", "machine.test.ts: 10 transitions covered"),
            ...shows(ORDERS, "3fa0d2b7", "lifecycle.mmd", "mermaid", "Order lifecycle, every state in src/orders/machine.ts with refunds, partial captures and chargebacks", 6 * 3600 + 60),
            ...shows(ORDERS, "9d4b61e8", "untested.md", "markdown", "Transitions with no test", 6 * 3600),
            say("Ten states, fourteen transitions. Four have no test, and three of them move money: the end of a split shipment, the rest of a partial refund, and both ways out of a dispute."),
          ],
          { cost: 0.51, ms: 102000, turns: 8, kind: "task" },
        ),
      ],
    }),
    run(BUNDLE, {
      kind: "task",
      who: "Why the product page got heavier",
      age: DAY + 3600,
      updated: DAY,
      text: "Find out what grew in the product page's bundle this month.",
      action: "acted",
      seen: true,
      messages: [
        user("The product page feels heavier this month. Find out what grew in its JS bundle and show me where the weight is.", DAY + 3600),
        claude(
          DAY + 3500,
          [
            tool("Bash", "pnpm build && npx source-map-explorer .next/static/chunks/pages/product-*.js --json", "612 KB gzipped (400 KB on Nov 1)"),
            ...shows(BUNDLE, "e52c8f13", "bundle.svg", "svg", "Product page bundle by package", DAY + 600),
            say("612 KB gzipped, up 212 KB since November 1. Two imports did most of it: `moment` with every locale (88 KB, from the new delivery-date badge) and the whole of `lodash` (71 KB, one `import _`)."),
          ],
          { cost: 0.44, ms: 91000, turns: 7, kind: "task" },
        ),
        user("Write up what we'd change, in the order you'd do it.", DAY + 400),
        claude(DAY + 300, [...shows(BUNDLE, "a8b3d7c2", "diet.md", "markdown", "Bundle diet: three changes, 212 KB off the product page", DAY + 200), say("Three changes, lodash first since it's mechanical. Want me to open that PR?")], { cost: 0.12, ms: 30000, turns: 2 }),
      ],
    }),
    run(ONBOARD, {
      kind: "task",
      who: "First-day guide for frontend hires",
      age: 2 * DAY,
      updated: 2 * DAY - 600,
      text: "Write a first-day guide for new frontend hires.",
      action: "acted",
      seen: true,
      messages: [
        user("Write a first-day guide for new frontend hires: how to run storefront locally with seed data, where each area of the code lives, and what we expect before a first PR.", 2 * DAY),
        claude(2 * DAY - 300, [tool("Read", "README.md"), tool("Read", "package.json"), ...shows(ONBOARD, "51f6c0ad", "first-day.md", "markdown", "Storefront: your first day", 2 * DAY - 600), say("Here it is. I left the Stripe keys as a pointer to 1Password rather than copying them anywhere.")], { cost: 0.29, ms: 70000, turns: 5, kind: "task" }),
        user("Add what we expect before a first PR.", 2 * DAY - 1600),
        claude(2 * DAY - 1550, [tool("Edit", "artifacts/first-day.md"), say("Added **Before your first PR**: the checkout e2e rule and linking your preview. The card above shows the new version.")], { cost: 0.08, ms: 18000, turns: 2 }),
      ],
    }),
    run("t-241127-format-money", {
      kind: "task",
      who: "One formatMoney() for every price",
      age: 5 * 3600,
      updated: 2 * 3600,
      text: "Replace the three price formatters with one formatMoney().",
      action: "acted",
      messages: [
        user("We have three price formatters (`formatPrice`, `toCurrency` and the one in the email templates). Replace them with one `formatMoney(amount, currency)` and move every caller over.", 5 * 3600),
        claude(
          5 * 3600 - 60,
          [
            tool("Grep", "formatPrice\\(|toCurrency\\( src/", "src/cart/LineItem.tsx:22\nsrc/cart/Summary.tsx:40\nsrc/catalog/Price.tsx:9\nsrc/email/order.tsx:31\n… 23 more"),
            { ...tool("Write", "src/lib/money.ts", "ok"), raw: JSON.stringify({ file_path: "src/lib/money.ts", content: "export const formatMoney = (amount: number, currency: string, locale = 'en-US') =>\n  new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amount / 100);\n" }) },
            tool("Bash", "pnpm test", "Tests: 412 passed, 412 total"),
            say("`formatMoney()` is in `src/lib/money.ts`, and all 27 callers use it. The old helpers are gone; 412 tests pass. One thing changed on screen: Japanese yen no longer shows `.00`, which matches checkout."),
          ],
          { cost: 0.97, ms: 220000, turns: 19 },
        ),
      ],
    }),
    run("t-241127-react-native-079", {
      kind: "task",
      who: "Upgrade React Native to 0.79",
      age: 9 * 3600,
      updated: 8 * 3600,
      text: "Upgrade the mobile app to React Native 0.79 and list what breaks.",
      action: "acted",
      project: "mobile",
      seen: true,
      messages: [
        user("Upgrade the mobile app to React Native 0.79 and list what breaks before you fix anything.", 9 * 3600),
        claude(9 * 3600 - 120, [tool("Bash", "npx @react-native-community/cli upgrade 0.79.2", "Upgraded to 0.79.2"), tool("Bash", "pnpm ios:build", "2 errors: react-native-maps, react-native-reanimated", false), say("Two packages break on 0.79: `react-native-maps` needs 1.20 and `react-native-reanimated` needs 3.17. Both have releases out; nothing else fails to build.")], { cost: 0.66, ms: 160000, turns: 12, kind: "task", workdir: "/Users/you/Development/mobile" }),
      ],
    }),
  ];
}

const tasks = [
  { id: "t-241125-web-124-apple-pay", title: "WEB-124 Apple Pay in the payment step", branch: "alex/web-124-apple-pay", worktree: `${WT}/web-124-apple-pay`, status: "ready-for-review", prUrl: `${GH}/482` },
  { id: "t-241125-web-131-rate-limit", title: "WEB-131 Rate-limit the search API", branch: "alex/web-131-rate-limit-search", worktree: `${WT}/web-131-rate-limit-search`, status: "needs-input", prUrl: `${GH}/479` },
  { id: "t-241124-web-127-cdn", title: "WEB-127 Move product images to the new CDN", branch: "alex/web-127-cdn", worktree: `${WT}/web-127-cdn`, status: "new" },
  { id: "t-241125-web-135-export-dedupe", title: "WEB-135 Download each export file once", branch: "alex/web-135-export-dedupe", worktree: `${WT}/web-135-export-dedupe`, status: "needs-input" },
  { id: "t-241125-web-136-edge-images", title: "WEB-136 Cache product images at the edge", branch: "alex/web-136-edge-images", worktree: `${WT}/web-136-edge-images`, status: "needs-input" },
];

/** Write the demo team into `dataDir`, replacing whatever was there. */
function seed(dataDir) {
  const marker = path.join(dataDir, ".bridge-demo");
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length && !fs.existsSync(marker)) {
    throw new Error(`${dataDir} isn't a demo folder; refusing to replace it`);
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  const runs = path.join(dataDir, "runs");
  const tdir = path.join(dataDir, "tasks");
  fs.mkdirSync(runs, { recursive: true });
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(marker, "Demo data from server/demo.js. Rebuilt on every `npm run demo`.\n");
  writeSessions(dataDir);
  fs.writeFileSync(path.join(tdir, "bq4t7w1z.output"), "\n> eslint src/export\n\n✔ No problems found (6 files)\n");
  fs.writeFileSync(path.join(tdir, "br8m2k6d.output"), "\n> tsc --noEmit\n\nFound 0 errors.\n");
  fs.writeFileSync(path.join(tdir, "bk9x2m4q.output"), [" RUN  v3.2.4 /Users/you/Development/storefront", "", " ✓ src/export/csv.test.ts (6 tests) 41ms", " ✓ src/export/xlsx.test.ts (4 tests) 58ms", " ✗ src/export/paginate.test.ts > paginateRows > emits the final partial page", "   → expected [ [0, 20], [20, 40] ] to deeply equal [ [0, 20], [20, 40], [40, 41] ]", "", " Test Files  1 failed | 2 passed (3)", "      Tests  1 failed | 10 passed (11)", "", " Watching for file changes..."].join("\n") + "\n");
  for (const [run, files] of Object.entries({ [SEARCH]: ARTIFACT_FILES, ...MORE_FILES })) {
    fs.mkdirSync(path.join(tdir, run, "artifacts"), { recursive: true });
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(artifactPath(name, run), `${text}\n`);
  }
  for (const v of VERSIONS) {
    const dir = path.join(tdir, v.run, "versions", v.id);
    fs.mkdirSync(dir, { recursive: true });
    const index = v.texts().map((text, i) => {
      const file = `${i + 1}${path.extname(v.name)}`;
      fs.writeFileSync(path.join(dir, file), `${text}\n`);
      return { n: i + 1, ts: now() - v.agos[i], hash: require("crypto").createHash("sha1").update(`${text}\n`).digest("hex"), file };
    });
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(index));
  }
  for (const t of tasks) {
    fs.mkdirSync(path.join(tdir, t.id), { recursive: true });
    fs.writeFileSync(path.join(tdir, t.id, "meta.json"), JSON.stringify({ kind: "task", repo: REPO, base: "main", createdAt: now() - DAY, ...t }, null, 1));
  }
  // Task lists (server/plan.js): a worker's from its to-do tool, and the orchestrator's, two of its items owned by workers.
  const item = (id, text, status, worker) => ({ id: String(id), text, status, ...(worker ? { worker } : {}) });
  const PLANS = {
    "t-241125-web-124-apple-pay": [item(1, "Serve the Apple Pay domain association file", "completed"), item(2, "Render the Payment Request Button behind wallets", "completed"), item(3, "Run checkout tests and verify in Safari", "in_progress")],
    "orchestrator-storefront": [
      item(1, "Apple Pay in the payment step (WEB-124)", "in_progress", "t-241125-web-124-apple-pay"),
      item(2, "Rate limit on /api/search (WEB-131)", "in_progress", "t-241125-web-131-rate-limit"),
      item(3, "Remind Alex to renew the staging TLS certificate", "completed"),
      item(4, "Sum up what's waiting on review", "pending"),
    ],
  };
  for (const [id, items] of Object.entries(PLANS)) {
    fs.mkdirSync(path.join(tdir, id), { recursive: true });
    fs.writeFileSync(path.join(tdir, id, "plan.json"), JSON.stringify({ items, next: items.length + 1, checked: "" }, null, 1));
  }
  fs.writeFileSync(
    path.join(tdir, "t-241125-web-124-apple-pay", "report.md"),
    "---\nstatus: ready-for-review\npr: https://github.com/acme/storefront/pull/482\n---\n\n## TL;DR\nWEB-124 asked for Apple Pay in the checkout payment step. It now renders Stripe's Payment Request Button behind the `wallets` flag, Apple Pay only, and falls back to the card form when cancelled or unsupported. 23 checkout tests pass, including cancel and 3DS, and it was checked in Safari with a sandbox card. PR #482 is open and waits on a reviewer from payments.\n\n## For you\n- Turn on Apple Pay in the Stripe dashboard (Settings › Payment methods) before #482 ships: the button stays hidden until it is on.\n",
  );
  // The rate-limit report's asks, as its Details panel shows them: two open for you, one you answered, one you dismissed, and an approval.
  fs.writeFileSync(
    path.join(tdir, "t-241125-web-131-rate-limit", "report.md"),
    "---\nstatus: needs-input\npr: https://github.com/acme/storefront/pull/479\n---\n\n## TL;DR\nWEB-131 asked for a rate limit on `/api/search`, which scrapers are hammering. A token bucket in Redis now limits it, and over the limit it answers 429 with Retry-After. Two choices wait on you before #479 ships: what the limit counts by, and whether the old route stays.\n\n## Open questions\n- Should search limits apply per API key or per IP?\n  Why: B2B customers share one office IP, so a per-IP limit throttles a whole company; anonymous scrapers have no key at all.\n  A) Per API key, 600 requests a minute (recommended)\n  B) Per IP, 120 requests a minute\n  C) Both: per key, plus a per-IP ceiling for anonymous traffic\n- Keep the old `/search/v1` route for one more release? Recommended: yes, two partners still call it.\n- Over the limit, answer 429 at once or queue the request for a second?\n  A) 429 with Retry-After (recommended)\n  B) Queue it for up to a second\n- Count cached responses against the limit?\n  A) Yes\n  B) No\n\n## Action requests\n- Post in #api-partners: \"Search gets a rate limit next week (600 requests a minute per API key). Reply here if that is too low for you.\"\n",
  );
  // One of each kind the Inbox shows: a question with options, an older
  // one-line question, an approval and the orchestrator's own question; two
  // asks you moved to To-dos and the orchestrator's to-do are the to-dos below
  // (the Apple Pay report's For-you bullet joins them at boot).
  const ask = (id, taskId, kind, text, ago) => ({ id, key: `${taskId}:${kind}:${id}`, taskId, kind, text, state: "open", createdAt: now() - ago });
  fs.writeFileSync(
    path.join(tdir, "decisions.json"),
    JSON.stringify([
      ask(
        "d-demo1",
        "t-241125-web-131-rate-limit",
        "question",
        "Should search limits apply per API key or per IP?\nWhy: B2B customers share one office IP, so a per-IP limit throttles a whole company; anonymous scrapers have no key at all.\nA) Per API key, 600 requests a minute (recommended)\nB) Per IP, 120 requests a minute\nC) Both: per key, plus a per-IP ceiling for anonymous traffic",
        4800,
      ),
      ask("d-demo2", "t-241125-web-131-rate-limit", "question", "Keep the old `/search/v1` route for one more release? Recommended: yes, two partners still call it.", 4700),
      ask("d-demo3", "t-241125-web-131-rate-limit", "action", 'Post in #api-partners: "Search gets a rate limit next week (600 requests a minute per API key). Reply here if that is too low for you."', 1500),
      { ...ask("d-demo4", "t-241125-web-124-apple-pay", "question", "Merge #482 now, or wait for the payments team's review?\nA) Wait for payments (recommended)\nB) Merge now: CI is green", 1500), state: "dismissed", toTodos: true },
      { ...ask("d-demo5", "t-241124-web-127-cdn", "action", "Add `CDN_TOKEN` to `.env` (Cloudflare › My Profile › API Tokens, scope Images:Edit): the image migration can't start without it.", 1000), state: "dismissed", toTodos: true },
      { ...ask("d-demo7", "t-241125-web-131-rate-limit", "question", "Over the limit, answer 429 at once or queue the request for a second?\nA) 429 with Retry-After (recommended)\nB) Queue it for up to a second", 4600), state: "answered", answer: "A) 429 with Retry-After" },
      { ...ask("d-demo8", "t-241125-web-131-rate-limit", "question", "Count cached responses against the limit?\nA) Yes\nB) No", 4600), state: "dismissed" },
      { ...ask("d-demo6", "orchestrator-storefront", "question", "Fix only the CSV export, or every export, in the CSV thread?\nWhy: the XLSX and PDF exports page their rows the same way, so they drop the last page too.\nA) Every export (recommended)\nB) Only CSV, as the thread asked", 600), from: "orchestrator" },
    ]),
  );
  // Inbox › Activity: what was settled, tagged with who did it when it happened (harness.handled, tickOff).
  const handled = (ago, taskId, name, text, tag) => ({ at: now() - ago, taskId, name, text, ...tag });
  fs.writeFileSync(
    path.join(tdir, "events.log"),
    [
      handled(4400, "t-241125-web-131-rate-limit", "decided", 'answered "Over the limit, answer 429 at once or queue the request for a second?" with A) 429 with Retry-After', { handled: "you", what: "question", ask: "Over the limit, answer 429 at once or queue the request for a second?", answer: "A) 429 with Retry-After", summary: 'answered "Over the limit, answer 429 at once or queue the request for a second?" with A) 429 with Retry-After' }),
      handled(4300, "t-241125-web-131-rate-limit", "dismissed", 'dismissed "Count cached responses against the limit?"', { handled: "you", what: "question", ask: "Count cached responses against the limit?", summary: 'dismissed "Count cached responses against the limit?"' }),
      handled(3000, "t-241127-react-native-079", "relay", 'answered "Upgrade react-native-maps in this PR or a follow-up?" with A) In this PR', { handled: "relay", what: "question", ask: "Upgrade react-native-maps in this PR or a follow-up?", answer: "A) In this PR", summary: 'answered "Upgrade react-native-maps in this PR or a follow-up?" with A) In this PR' }),
      handled(2600, "t-241127-react-native-079", "ticked-off", 'the orchestrator ticked off "Re-run the iOS build check on #31 once the cache clears"', { handled: "bridge", what: "todo", ask: "Re-run the iOS build check on #31 once the cache clears", summary: 'ticked off "Re-run the iOS build check on #31 once the cache clears"' }),
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  seedHealth(dataDir);
  fs.writeFileSync(
    path.join(tdir, "todos.json"),
    JSON.stringify([
      { key: "dismissed:d-demo4", text: "Merge #482 now, or wait for the payments team's review?\nA) Wait for payments (recommended)\nB) Merge now: CI is green", taskId: "t-241125-web-124-apple-pay", kind: "question", decisionId: "d-demo4", done: false, createdAt: now() - 1400 },
      { key: "dismissed:d-demo5", text: "Add `CDN_TOKEN` to `.env` (Cloudflare › My Profile › API Tokens, scope Images:Edit): the image migration can't start without it.", taskId: "t-241124-web-127-cdn", kind: "action", decisionId: "d-demo5", done: false, createdAt: now() - 900 },
      { key: "todo:orchestrator-storefront:demo", text: "Renew the staging TLS certificate before Friday: preview deploys fail once it expires.", taskId: "orchestrator-storefront", kind: "todo", done: false, createdAt: now() - 500 },
    ]),
  );
  fs.writeFileSync(
    path.join(dataDir, "projects.json"),
    JSON.stringify([
      { id: "storefront", name: "storefront", path: REPO, createdAt: Date.now(), heavy: ["npm test", "npm run e2e"] },
      // Relay on where no worker runs: storefront's report, caught up at boot, would start a relay turn.
      { id: "mobile", name: "mobile", path: "/Users/you/Development/mobile", createdAt: Date.now(), relay: true },
    ]),
  );
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({ followup: { model: "opus", permissionMode: "bypassPermissions", effort: "medium" }, harness: { autoArchiveDays: 0 } }), // auto-archive off: Done chats leave the sidebar by default, and the demo's Done ones are there to be seen
  );
  seedMemory(path.join(dataDir, "memory", "storefront"));
  seedSchedules(dataDir);
}

/**
 * One schedule of each kind, none due while the demo runs: the orchestrator's
 * weekday catch-up, a weekly and a one-off task, a paused follow-up whose last
 * run was skipped, and a cron line. `nextAt` is left to the server's boot.
 */
function seedSchedules(dataDir) {
  const { next } = require("./schedules");
  const ms = Date.now();
  // The latest run of a repeat before now.
  const before = (when) => {
    let t = ms - 8 * DAY * 1000;
    for (let n = next(when, t); n != null && n <= ms; n = next(when, t)) t = n;
    return t;
  };
  const ran = (when, result, extra = {}) => {
    const at = before(when);
    const e = { at, ranAt: at + 2000, result, ...extra };
    return { last: e, history: [e] };
  };
  const friday = new Date(ms);
  friday.setDate(friday.getDate() + ((5 - friday.getDay() + 7) % 7 || 7));
  friday.setHours(16, 0, 0, 0);
  const catchup = { kind: "weekdays", time: "09:00" };
  const load = { kind: "hours", every: 4, time: "08:00", from: new Date(new Date(ms).setHours(8, 0, 0, 0)).getTime() };
  const crash = { kind: "cron", cron: "0 8,13,18 * * 1-5" };
  const s = (id, o) => ({ id, createdAt: ms - 9 * DAY * 1000, updatedAt: ms - DAY * 1000, last: null, history: [], ...o });
  const schedules = [
    s("s-de0001", { name: "Morning catch-up", prompt: "/brief 24h", target: { kind: "chat", runId: "orchestrator-storefront" }, when: catchup, ...ran(catchup, "started", { runId: "orchestrator-storefront" }) }),
    s("s-de0002", { name: "Dependency audit", prompt: "Check package.json for outdated or vulnerable dependencies. Open one PR with the safe minor and patch bumps, and list the rest in your report with what each would break.", target: { kind: "task", project: "storefront", workspace: "worktree", agent: "codex" }, when: { kind: "weekly", days: [1], time: "10:00" } }),
    s("s-de0003", { name: "Search load check", prompt: "Run the search load test against staging and say whether p95 moved since the last run.", target: { kind: "chat", runId: "t-241125-web-131-rate-limit" }, when: load, paused: true, ...ran(load, "skipped", { note: "its last run was still going" }) }),
    s("s-de0004", { name: "Release notes", prompt: "Draft this week's release notes from every PR merged to main: user-facing changes first, one line each, then fixes.", target: { kind: "task", project: "storefront", workspace: "local", agent: "claude", model: "sonnet" }, when: { kind: "once", at: friday.getTime() } }),
    s("s-de0005", { name: "iOS crash watch", prompt: "Check the crash dashboard for launch crashes on iOS 17 since 4.12.1 and tell me if the guard held.", target: { kind: "chat", runId: "1732530007.000700" }, when: crash, ...ran(crash, "started", { runId: "1732530007.000700" }) }),
  ];
  fs.writeFileSync(path.join(dataDir, "schedules.json"), JSON.stringify({ schedules }, null, 1));
}

/** storefront's memory: one topic, and for the Memory page's Requests a proposal
 *  worth keeping and one to discard (task progress, no frontmatter). */
function seedMemory(dir) {
  const topic = (name, desc, type, body) => `---\nname: ${name}\ndescription: ${desc}\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;
  fs.mkdirSync(path.join(dir, ".proposed"), { recursive: true });
  fs.writeFileSync(path.join(dir, "MEMORY.md"), "- [feedback-checkout-e2e](feedback-checkout-e2e.md) — Every checkout change gets a Playwright e2e test before review\n");
  fs.writeFileSync(path.join(dir, "feedback-checkout-e2e.md"), topic("feedback-checkout-e2e", "Every checkout change gets a Playwright e2e test before review", "feedback", "Alex asks for one on every checkout PR, even copy changes.\nWhy: a copy change once broke the Apple Pay button's selector."));
  const good = path.join(dir, ".proposed", "reference-stripe-sandbox.md");
  fs.writeFileSync(good, topic("reference-stripe-sandbox", "Stripe sandbox keys live in 1Password › Payments, not in .env.example", "reference", "Ask in #payments for access. The 4000 0027 6000 3184 card triggers 3DS."));
  fs.utimesSync(good, now() - 600, now() - 600);
  fs.writeFileSync(path.join(dir, ".proposed", "rate-limit-progress.md"), "# Rate limit\n\nAdded the middleware; the per-key limit still needs its tests.\n");
}

/** The chats alone. Rewritten after the server boots, because boot clears
 *  every pending question (their sessions died with the last server). */
function writeSessions(dataDir) {
  seq = 0;
  demoDir = dataDir;
  seenIds = new Set();
  for (const r of sessions()) fs.writeFileSync(path.join(dataDir, "runs", `${r.runId}.json`), JSON.stringify(r, null, 1));
  fs.writeFileSync(path.join(dataDir, "seen.json"), JSON.stringify(Object.fromEntries([...seenIds].map((id) => [id, now()]))));
}

/* -------------------------------------------------------------- Slack */

const THREADS = {
  "1732530001.000100": { channel: "#eng-bugs", messages: [
    ["Jordan Lee", "CSV export drops the last row whenever a filter is applied. Repro: Orders, filter status = paid, export. 41 rows on screen, 40 in the file.", 2400],
    ["Priya Raman", "Same on XLSX for me, fwiw", 2200],
    ["Jordan Lee", "@Alex Rivera can you take this one? A customer is reconciling against it.", 2100],
  ] },
  "1732530002.000200": { channel: "#support", messages: [
    ["Maya Chen", "EU customers are seeing prices without VAT on the cart page, but checkout charges the VAT-inclusive total.", 1500],
    ["Maya Chen", "Three tickets today. @Alex Rivera is this the same as last month's rounding fix?", 1400],
  ] },
  "1732530006.000600": { channel: "#ops", messages: [
    ["Kai Nakamura", "The nightly sitemap job failed twice this week. @Alex Rivera could it be the new CDN URLs?", 900],
  ] },
};

const slack = {
  configured: () => true,
  status: async () => ({ configured: true, team: "Acme", teamId: "T0ACME", user: "alex", userId: "U0ALEX", url: "https://acme.slack.com/" }),
  mentions: async () =>
    Object.entries(THREADS).map(([ts, t]) => {
      const m = t.messages.find((x) => x[1].includes("@Alex")) || t.messages[0];
      return { ts, user: "", threadTs: ts, channelId: "C0DEMO", channel: t.channel, who: m[0], avatar: "", text: m[1], permalink: `https://acme.slack.com/archives/C0DEMO/p${ts.replace(".", "")}` };
    }),
  thread: async ({ channelId, threadTs }) => {
    const t = THREADS[threadTs] || { channel: "#general", messages: [["Someone", "(a thread from the demo workspace)", 600]] };
    return { channelId, threadTs, channel: t.channel, messages: t.messages.map(([who, text, ago], i) => ({ ts: `${now() - ago}.00000${i}`, user: "", who, avatar: "", text, files: [] })) };
  },
  reply: async () => {
    throw new Error("the demo workspace doesn't post replies");
  },
  describeThread: async (link) => {
    const t = THREADS[link.threadTs];
    return t ? { who: t.messages[0][0], channel: t.channel, text: t.messages[0][1], userId: "" } : null;
  },
  recipient: async (id) => ({ C0DEMO: "#eng-bugs", D0JORDAN: "@Jordan Lee", U0JORDAN: "@Jordan Lee" })[id] || "",
};

function usage() {
  const h = (n) => Date.now() + n * 3600_000;
  const local = (turns, tokens, cost, acu = 0) => ({ week: { turns, tokens, cost, acu }, month: { turns: turns * 3, tokens: tokens * 3, cost: cost * 3, acu: acu * 3 } });
  return {
    at: Date.now(),
    providers: [
      { id: "claude", label: "Claude", status: "ok", plan: "Max 5x", account: "alex@acme.dev", fetchedAt: Date.now(), windows: [
        { id: "session", label: "Session", short: "5h", usedPct: 49, resetsAt: h(3.2), duration: 18000 },
        { id: "weekly", label: "Weekly", short: "wk", usedPct: 62, resetsAt: h(4 * 24 + 3), duration: 604800 },
        { id: "weekly-opus", label: "Weekly · Opus", short: "wk Opus", usedPct: 18, resetsAt: h(4 * 24 + 3), duration: 604800 },
      ], details: [{ label: "Extra usage", value: "Enabled" }], local: local(24, 3_400_000, 8.23) },
      { id: "codex", label: "Codex", status: "ok", plan: "Pro", account: "alex@acme.dev", fetchedAt: Date.now(), windows: [
        { id: "primary", label: "5-hour", short: "5h", usedPct: 23, resetsAt: h(0.6), duration: 18000 },
        { id: "secondary", label: "Weekly", short: "wk", usedPct: 84, resetsAt: h(5 * 24 + 12), duration: 604800 },
      ], details: [], local: local(6, 820_000, 0) },
      { id: "cursor", label: "Cursor", status: "ok", plan: "Enterprise", account: "alex@acme.dev", fetchedAt: Date.now(), windows: [
        { id: "spend", label: "Monthly spend", short: "mo", usedPct: 31, resetsAt: h(17 * 24), duration: 2592000, amount: "$310.40 of $1,000.00" },
      ], details: [{ label: "Team", value: "Acme" }], local: local(3, 240_000, 0) },
      { id: "devin", label: "Devin", status: "ok", plan: "Enterprise", account: "alex@acme.dev", fetchedAt: Date.now(), windows: [
        { id: "acu", label: "Monthly ACUs", short: "mo", usedPct: 25.93, resetsAt: h(7 * 24 + 5), duration: 2678400, amount: "388.97 of 1,500.00 ACUs" },
      ], details: [], local: local(4, 510_000, 0, 1.8) },
    ],
  };
}

// Cursor and Devin run each effort and speed as a model id of its own (agents.js `collapse`).
const variants = (id, efforts, speed, base = id) => efforts.flatMap((e) => [{ id: `${base}-${e}`, effort: e, fast: false }, ...(speed ? [{ id: `${base}-${e}-${speed}`, effort: e, fast: true }] : [])]);
const agents = () => [
  {
    id: "claude", label: "Claude", installed: true, version: "2.3.1",
    models: [
      { id: "opus", label: "Opus 5.5", hint: "For complex work and everyday tasks · → claude-opus-5-5 · 1M context", efforts: ["low", "medium", "high", "xhigh"], fast: true, alias: true, group: "Latest", windows: [200000, 1000000] },
      { id: "sonnet", label: "Sonnet 5.5", hint: "Most efficient for simpler tasks · → claude-sonnet-5-5 · 1M context", efforts: ["low", "medium", "high", "xhigh", "max"], fast: false, alias: true, group: "Latest", windows: [200000, 1000000] },
      { id: "haiku", label: "Haiku 5.5", hint: "Fastest for quick answers · → claude-haiku-5-5", efforts: ["low", "medium", "high"], fast: false, alias: true, group: "Latest" },
      { id: "claude-opus-5", label: "Opus 5", hint: "For complex tasks · 1M context", efforts: ["low", "medium", "high", "xhigh", "max"], fast: true, group: "Versions", windows: [200000, 1000000] },
      { id: "claude-haiku-4-5", label: "Haiku 4.5", hint: "claude-haiku-4-5 · 200k context", efforts: [], fast: false, group: "Versions" },
    ],
  },
  {
    id: "codex", label: "Codex", installed: true, version: "codex-cli 0.172.0",
    models: [
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", hint: "Optimised for agentic coding", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], effort: "medium", fast: true, tier: "priority", windows: [272000, 872000] },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", hint: "Previous generation model for coding and everyday work", efforts: ["low", "medium", "high"], effort: "medium", fast: false, windows: [272000, 872000] },
    ],
  },
  {
    id: "cursor", label: "Cursor", installed: true, version: "2026.11.22",
    models: [
      { id: "auto", label: "Auto", hint: "auto · default", isDefault: true, efforts: [], fast: false, variants: [{ id: "auto", effort: "", fast: false }] },
      { id: "composer-2.5", label: "Composer 2.5", hint: "composer-2.5", efforts: [], fast: true, variants: [{ id: "composer-2.5", effort: "", fast: false }, { id: "composer-2.5-fast", effort: "", fast: true }] },
      { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 1M", hint: "claude-opus-5-5", effort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"], fast: true, variants: variants("claude-opus-5-5", ["low", "medium", "high", "xhigh", "max"], "fast") },
      { id: "claude-sonnet-5-thinking-high", label: "Claude Sonnet 5 1M Thinking", hint: "claude-sonnet-5-thinking", effort: "high", efforts: ["low", "medium", "high", "xhigh", "max"], fast: false, variants: variants("claude-sonnet-5-thinking", ["low", "medium", "high", "xhigh", "max"], "") },
    ],
  },
  {
    id: "devin", label: "Devin", installed: true, version: "devin 3000.14",
    models: [
      { id: "swe-2.1", label: "SWE-2.1", hint: "Med cost · 262k context", effort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"], fast: true, variants: variants("swe-2-1", ["low", "medium", "high", "xhigh", "max"], "lightning") },
      { id: "claude-opus-5.5", label: "Claude Opus 5.5", hint: "High cost · 1M context", effort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"], fast: true, variants: variants("claude-opus-5-5", ["low", "medium", "high", "xhigh", "max"], "fast") },
      { id: "gpt-6-sol", label: "GPT-6 Sol", hint: "Med cost · 1M context", effort: "medium", efforts: ["none", "low", "medium", "high", "xhigh", "max"], fast: true, variants: variants("gpt-6-sol", ["none", "low", "medium", "high", "xhigh", "max"], "priority") },
      { id: "kimi-k2.7", label: "Kimi K2.7", hint: "Low cost · 262k context", efforts: [], fast: false, variants: [{ id: "kimi-k2-7", effort: "", fast: false }] },
      { id: "glm-5.2", label: "GLM-5.2", hint: "Low cost · 1M context", effort: "high", efforts: ["high", "max"], fast: false, windows: [200000, 1000000], variants: ["", "-1m"].flatMap((w) => ["high", "max"].map((e) => ({ id: `glm-5-2${e === "high" ? "" : `-${e}`}${w}`, effort: e, fast: false, window: w ? 1000000 : 200000 }))) },
    ],
  },
];

// Settings › Agents' updates (server/upgrades.js): one waiting on npm's week, one done on its own, one to put in,
// and Devin with a chat from before its MCP servers changed.
const demoUpgrades = (() => {
  const now = Date.now();
  const row = (id, label, o) => ({ id, label, installed: true, via: "", kind: "vendor", note: "", manual: "", latest: o.version, target: o.version, newer: false, waits: null, checkedAt: now - 4 * 60_000, state: "", live: 0, error: "", failed: "", updated: null, daemon: "", restarted: null, stale: null, ...o });
  return {
    on: true,
    checkedAt: now - 4 * 60_000,
    agents: [
      row("claude", "Claude", { version: "2.3.1", via: "npm", kind: "npm", latest: "2.3.6", target: "2.3.4", newer: true, waits: { version: "2.3.6", at: now + 3 * 24 * 3600_000 } }),
      row("codex", "Codex", { version: "0.172.0", updated: { from: "0.171.2", to: "0.172.0", at: now - 2 * 3600_000, auto: true } }),
      row("cursor", "Cursor", { version: "2026.11.22", latest: "2026.11.29", target: "2026.11.29", newer: true }),
      row("devin", "Devin", { version: "3000.14", stale: { what: ["MCP servers"], chats: 1 } }),
    ],
  };
})();

/** The demo's update rows; "install" plays one out (updating, then the new version a few
 *  seconds later), "restart" too (restarting, then restarted with its chat resumed). */
function upgrades(action, agent) {
  if (action === "restart") {
    const r = demoUpgrades.agents.find((a) => a.id === agent);
    if (r) {
      const n = r.stale ? r.stale.chats : 0;
      r.state = "restarting";
      setTimeout(() => {
        Object.assign(r, { state: "", stale: null, restarted: { at: Date.now(), stopped: n, resumed: n } });
        require("./bus").broadcast("upgrades", demoUpgrades);
      }, 4000).unref();
    }
    return demoUpgrades;
  }
  if (action !== "install") return demoUpgrades;
  for (const r of demoUpgrades.agents.filter((a) => a.newer && (!agent || a.id === agent))) {
    r.state = "updating";
    setTimeout(() => {
      Object.assign(r, { state: "", updated: { from: r.version, to: r.target, at: Date.now(), auto: false }, version: r.target, newer: false });
      require("./bus").broadcast("upgrades", demoUpgrades);
    }, 4000).unref();
  }
  return demoUpgrades;
}

/* ---------------------------------------------------------------- MCP */

const mcpTool = (name, description, o = {}) => ({ name, title: "", description, readOnly: !!o.ro, destructive: !!o.danger, params: (o.params || []).map(([n, type, required, d]) => ({ name: n, type, required, description: d || "" })) });
const MCP_TOOLS = {
  github: [
    mcpTool("search_issues", "Search issues and pull requests across GitHub", { ro: true, params: [["q", "string", true, "GitHub search syntax"], ["per_page", "number", false]] }),
    mcpTool("get_pull_request", "Details of one pull request", { ro: true, params: [["owner", "string", true], ["repo", "string", true], ["number", "number", true]] }),
    mcpTool("create_pull_request", "Open a pull request", { params: [["title", "string", true], ["head", "string", true], ["base", "string", true], ["body", "string", false]] }),
    mcpTool("merge_pull_request", "Merge a pull request", { danger: true, params: [["number", "number", true], ["method", "string", false, "merge, squash or rebase"]] }),
  ],
  linear: [
    mcpTool("list_issues", "Issues matching a filter", { ro: true, params: [["team", "string", false], ["assignee", "string", false]] }),
    mcpTool("get_issue", "One issue with its comments", { ro: true, params: [["id", "string", true]] }),
    mcpTool("create_issue", "Create an issue", { params: [["title", "string", true], ["team", "string", true], ["description", "string", false]] }),
    mcpTool("update_issue", "Change an issue's state, assignee or labels", { params: [["id", "string", true], ["state", "string", false]] }),
  ],
  postgres: [mcpTool("query", "Run a read-only SQL query", { ro: true, params: [["sql", "string", true]] }), mcpTool("list_tables", "Tables in the public schema", { ro: true })],
  playwright: [
    mcpTool("browser_navigate", "Open a URL", { params: [["url", "string", true]] }),
    mcpTool("browser_snapshot", "Accessibility snapshot of the page", { ro: true }),
    mcpTool("browser_click", "Click an element", { params: [["ref", "string", true]] }),
    mcpTool("browser_take_screenshot", "Screenshot the page", { ro: true }),
  ],
  sentry: [mcpTool("search_issues", "Sentry issues by query", { ro: true, params: [["query", "string", true]] }), mcpTool("get_event", "One event with its stack trace", { ro: true, params: [["id", "string", true]] })],
  docs: [mcpTool("search", "Search the docs", { ro: true, params: [["query", "string", true]] })],
};
const mcpServer = (agent, name, o) => ({
  name, agent, type: o.url ? "http" : "stdio", command: o.command || "", args: o.args || [], envKeys: o.envKeys || [], cwd: "", url: o.url || "", headerKeys: o.headerKeys || [], bearerEnv: "",
  scope: o.scope || "user", source: o.source, enabled: o.enabled !== false, editable: o.editable !== false, removable: o.removable ?? o.editable !== false, toggleable: o.toggleable !== false,
  note: o.note || "", status: o.enabled === false ? "disabled" : o.status || "connected", error: o.error || "", serverInfo: null,
  toolCount: MCP_TOOLS[o.tools] ? MCP_TOOLS[o.tools].length : null, tools: MCP_TOOLS[o.tools] ? MCP_TOOLS[o.tools].map((t) => ({ name: t.name, readOnly: t.readOnly, destructive: t.destructive })) : null, disabledTools: [], checkedAt: Date.now(), checking: false,
  tokens: agent === "claude" && MCP_TOOLS[o.tools] ? require("./mcp").toolTokens(name, MCP_TOOLS[o.tools]) : null,
});
const mcpState = {
  claude: [
    mcpServer("claude", "github", { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], envKeys: ["GITHUB_TOKEN"], source: "~/.claude.json", tools: "github" }),
    mcpServer("claude", "postgres", { command: "uvx", args: ["mcp-postgres", "--read-only"], envKeys: ["DATABASE_URL"], source: "~/.claude.json", tools: "postgres" }),
    mcpServer("claude", "playwright", { command: "npx", args: ["@playwright/mcp@latest"], source: "~/.claude.json · this project", scope: "local", tools: "playwright" }),
    mcpServer("claude", "sentry", { url: "https://mcp.sentry.dev/mcp", source: "~/.claude.json", status: "needs-auth" }),
    mcpServer("claude", "claude.ai Linear", { url: "https://mcp.linear.app/mcp", scope: "claudeai", source: "claude.ai connector", editable: false, note: "Managed on claude.ai. On/off applies to this project", tools: "linear" }),
    mcpServer("claude", "claude.ai Docs", { url: "https://docs.acme.dev/mcp", scope: "claudeai", source: "claude.ai connector", editable: false, enabled: false, note: "Managed on claude.ai. On/off applies to this project" }),
  ],
  codex: [
    mcpServer("codex", "github", { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], envKeys: ["GITHUB_TOKEN"], source: "~/.codex/config.toml", tools: "github" }),
    mcpServer("codex", "docs", { url: "https://docs.acme.dev/mcp", source: "~/.codex/config.toml", tools: "docs" }),
    mcpServer("codex", "postgres", { command: "uvx", args: ["mcp-postgres", "--read-only"], envKeys: ["DATABASE_URL"], source: "~/.codex/config.toml", enabled: false }),
  ],
  cursor: [
    mcpServer("cursor", "linear", { url: "https://mcp.linear.app/mcp", source: "~/.cursor/mcp.json", status: "signed-in", tools: "linear" }),
    mcpServer("cursor", "playwright", { command: "npx", args: ["@playwright/mcp@latest"], source: "~/.cursor/mcp.json", tools: "playwright" }),
    mcpServer("cursor", "sentry", { url: "https://mcp.sentry.dev/mcp", source: "~/.cursor/mcp.json", status: "failed", error: "couldn't reach mcp.sentry.dev (ENOTFOUND)" }),
  ],
  devin: [
    mcpServer("devin", "linear", { url: "https://mcp.linear.app/mcp", scope: "imported", source: "~/.cursor/mcp.json", status: "needs-auth", tools: "linear", removable: false, note: "Devin imports this from ~/.cursor/mcp.json. Turning it off or editing it writes Devin's own entry in ~/.config/devin/mcp_config.json, for Devin only" }),
    mcpServer("devin", "playwright", { command: "npx", args: ["@playwright/mcp@latest"], scope: "imported", source: "~/.cursor/mcp.json", tools: "playwright", removable: false, note: "Devin imports this from ~/.cursor/mcp.json. Turning it off or editing it writes Devin's own entry in ~/.config/devin/mcp_config.json, for Devin only" }),
    mcpServer("devin", "github", { url: "https://api.githubcopilot.com/mcp/", scope: "plugin", source: "Plugin github", editable: false, tools: "github", note: "From a Devin plugin. Disabling adds an override to ~/.config/devin/mcp_config.json" }),
  ],
};
const MCP_FILES = { claude: ["~/.claude.json"], codex: ["~/.codex/config.toml"], cursor: ["~/.cursor/mcp.json"], devin: ["~/.config/devin/mcp_config.json"] };
const MCP_LABEL = { claude: "Claude", codex: "Codex", cursor: "Cursor", devin: "Devin" };
const mcpFind = (agent, name) => {
  const s = (mcpState[agent] || []).find((x) => x.name === name);
  if (!s) throw new Error(`no MCP server called ${name}`);
  return s;
};
const mcp = {
  list: async (agent) => ({ agent, label: MCP_LABEL[agent], installed: true, servers: mcpState[agent], checking: false, files: MCP_FILES[agent], dir: REPO }),
  all: async () => ({ agents: Object.keys(mcpState).map((a) => ({ agent: a, label: MCP_LABEL[a], installed: true, servers: mcpState[a], checking: false, files: MCP_FILES[a], dir: REPO })) }),
  tools: async (agent, name) => {
    const s = mcpFind(agent, name);
    const key = Object.keys(MCP_TOOLS).find((k) => s.tools && MCP_TOOLS[k].length === s.toolCount && MCP_TOOLS[k][0].name === s.tools[0].name);
    return key ? { name, tools: MCP_TOOLS[key], source: "server" } : { name, tools: [], source: "none", status: s.status, error: s.error || "Couldn't list this server's tools" };
  },
  save: async (agent, { name, original, form }) => {
    const list = mcpState[agent];
    if (!original && list.some((x) => x.name === name)) throw new Error(`${MCP_LABEL[agent]} already has a server called ${name}`);
    const prev = original ? mcpFind(agent, original) : null;
    const next = mcpServer(agent, name, { command: form.command, args: form.args, url: form.type === "stdio" ? "" : form.url, envKeys: (form.env || []).map((e) => e.key).filter(Boolean), headerKeys: (form.headers || []).map((e) => e.key).filter(Boolean), source: MCP_FILES[agent][0], status: "unknown" });
    if (prev) list.splice(list.indexOf(prev), 1, { ...next, enabled: prev.enabled, status: prev.enabled ? "unknown" : "disabled" });
    else list.push(next);
    return { name };
  },
  remove: async (agent, name) => {
    const list = mcpState[agent];
    list.splice(list.indexOf(mcpFind(agent, name)), 1);
    return { removed: name };
  },
  setEnabled: async (agent, name, on) => {
    const s = mcpFind(agent, name);
    s.enabled = on;
    s.status = on ? (s.toolCount ? "connected" : "unknown") : "disabled";
    return { name, enabled: on };
  },
  login: () => ({ started: true }),
  test: async (agent, name) => {
    const s = mcpFind(agent, name);
    if (!s.enabled) throw new Error("Turn it on to test it");
    await new Promise((r) => setTimeout(r, 900));
    return { server: { ...s, checkedAt: Date.now() } };
  },
};

/** New task's workspace pickers: the storefront repo's branches and worktrees. */
const git = () => ({
  repo: REPO,
  default: "main",
  current: "main",
  branches: [
    { name: "main", remote: false, date: now() - 3600, subject: "Merge #479: faster product grid", worktree: REPO, default: true },
    { name: "alex/web-124-apple-pay", remote: false, date: now() - 5400, subject: "Apple Pay behind the wallets flag", worktree: `${WT}/web-124-apple-pay`, default: false },
    { name: "alex/web-131-rate-limit", remote: false, date: now() - 9000, subject: "Rate-limit search per API key", worktree: `${WT}/web-131-rate-limit`, default: false },
    { name: "release/2026.11", remote: false, date: now() - 2 * DAY, subject: "Cut 2026.11", worktree: "", default: false },
    { name: "origin/maya/vat-cart", remote: true, date: now() - 3 * DAY, subject: "Show VAT-inclusive prices in the cart", worktree: "", default: false },
    { name: "origin/kai/sitemap-cdn", remote: true, date: now() - 4 * DAY, subject: "Sitemap: use CDN URLs", worktree: "", default: false },
  ],
  worktrees: [
    { path: REPO, branch: "main", head: "a41c9e2", main: true, name: "storefront" },
    { path: `${WT}/web-124-apple-pay`, branch: "alex/web-124-apple-pay", head: "7d02b1f", main: false, name: "web-124-apple-pay" },
    { path: `${WT}/web-131-rate-limit`, branch: "alex/web-131-rate-limit", head: "c93e0aa", main: false, name: "web-131-rate-limit" },
  ],
});

/** The archive dialog's worktree check: Apple Pay's is clean, the rate limit's has work that isn't pushed. */
function archive(id) {
  const t = tasks.find((x) => x.id === id);
  if (!t) return { owned: false, exists: false, reason: "no worktree" };
  const risky = id.includes("web-131");
  return { owned: true, exists: true, path: t.worktree, branch: t.branch, dirty: risky, dirtyFiles: risky ? 3 : 0, unpushed: risky ? 2 : 0 };
}

/** Chats from the agents' own histories (Import chat), all fictional. */
const historyChats = () => [
  { agent: "claude", id: "5b1f0c3e-7a2d-4f61-9e0b-2c8d4a6e1f90", title: "Debounce the search box on the catalog page", prompt: "The catalog search fires a request on every keystroke. Debounce it to 250ms and cancel stale requests.", cwd: REPO, branch: "main", createdAt: now() - 3 * 86400, updatedAt: now() - 2 * 3600 },
  { agent: "codex", id: "01a2b3c4-d5e6-4f70-8a9b-0c1d2e3f4a5b", title: "Why does the nightly export job time out?", prompt: "Why does the nightly export job time out? Look at the cron logs and the export worker.", cwd: REPO, branch: "", createdAt: now() - 5 * 86400, updatedAt: now() - 26 * 3600 },
  { agent: "cursor", id: "c0ffee12-3456-4789-abcd-ef0123456789", title: "Dark mode for the order emails", prompt: "Add a dark-mode variant to the order confirmation email templates.", cwd: `${WT}/web-140-dark-emails`, branch: "", createdAt: now() - 7 * 86400, updatedAt: now() - 3 * 86400 },
  { agent: "devin", id: "quiet-harbor", title: "Upgrade the payments SDK to v5", prompt: "Upgrade the payments SDK to v5 and fix the breaking changes.", cwd: REPO, branch: "", createdAt: now() - 9 * 86400, updatedAt: now() - 4 * 86400 },
  { agent: "claude", id: "8e2d6a10-4b3c-4d9e-a1f2-7c6b5a4d3e21", title: "Flaky checkout e2e test on CI", prompt: "The checkout e2e test fails one run in five on CI. Find out why.", cwd: "/Users/you/Development/mobile", branch: "main", createdAt: now() - 12 * 86400, updatedAt: now() - 6 * 86400 },
];

const history = {
  AGENTS: ["claude", "codex", "cursor", "devin"],
  known: (runs) => require("./history").known(runs),
  list({ agents, q = "", runs = [] } = {}) {
    const have = history.known(runs);
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
    const all = historyChats().filter((c) => !agents || agents.includes(c.agent));
    const chats = all.filter((c) => words.every((w) => `${c.title} ${c.prompt} ${c.cwd}`.toLowerCase().includes(w))).map((c) => ({ ...c, size: 0, gone: false, runId: have.get(`${c.agent}:${c.id}`) || "" }));
    const counts = {};
    for (const c of all) counts[c.agent] = (counts[c.agent] || 0) + 1;
    return { chats, counts };
  },
  read(agent, id) {
    const c = historyChats().find((x) => x.agent === agent && x.id === id);
    if (!c) throw new Error("no such chat");
    const at = c.updatedAt;
    const step = (name, detail, result) => ({ kind: "tool", name, detail, id: `${id}-${name}`, raw: JSON.stringify({ command: detail }), result, ok: true, resultLines: result.split("\n").length });
    return {
      cwd: c.cwd,
      messages: [
        { role: "user", text: c.prompt, ts: at - 600, imported: true },
        { role: "assistant", kind: "imported", label: "imported", agent, model: "", state: "done", workdir: c.cwd, ts: at - 540, imported: true, text: "Found it.", steps: [step("Bash", "rg -n 'search' src/catalog", "src/catalog/Search.tsx:14:  onChange={(e) => fetchResults(e.target.value)}"), { kind: "text", text: "Found it: every keystroke calls `fetchResults`. I'll wrap it in a 250ms debounce and abort the previous request." }] },
      ],
    };
  },
  listAsync: async (opts) => history.list(opts),
  readAsync: async (agent, id) => history.read(agent, id),
};

/* ---------------------------------- Vercel, incident.io, Granola, Datadog */

const demoHarness = () => require("./store").readConfig().harness || {};

// Vercel on the CLI's login: two teams and your own, the ones Settings turned off left out.
const VERCEL_TEAMS = [
  { id: "team_Acme0001", slug: "acme", name: "Acme" },
  { id: "team_AcmeLabs2", slug: "acme-labs", name: "Acme Labs" },
  { id: "team_Alex00003", slug: "alex-riveras-projects", name: "alex-rivera's projects" },
];

function vercel() {
  const d = (n, project, branch, state, ago, o = {}) => ({
    id: `dpl_${n}`, project, url: `https://${project}-${n}-${o.team || "acme"}.vercel.app`, inspect: `https://vercel.com/${o.team || "acme"}/${project}/${n}`,
    state, target: o.target || "preview", branch, message: o.message || "", pr: o.pr || null, repo: `acme/${project}`,
    creator: o.creator || "alex-rivera", team: o.team || "acme", createdAt: (now() - ago) * 1000,
  });
  const off = new Set(demoHarness().vercelHidden || []);
  const watched = new Set(VERCEL_TEAMS.filter((t) => !off.has(t.id)).map((t) => t.slug));
  return {
    configured: true, signedIn: true, user: "alex-rivera", login: "vercel login", loginCommand: "vercel login",
    teams: VERCEL_TEAMS.map((t) => ({ ...t, watched: watched.has(t.slug), blocked: false })),
    blocked: [],
    deployments: [
      d("9fk2a", "storefront", "alex/web-133-flaky-e2e", "building", 240, { message: "test(e2e): retry the payment iframe once", pr: 476 }),
      d("7hq1c", "storefront", "alex/web-124-apple-pay", "ready", 1500, { message: "feat(checkout): Apple Pay in the payment step", pr: 482 }),
      d("6bb0d", "storefront", "main", "ready", 3600, { target: "production", message: "Merge #470: keep the dark-mode choice", creator: "sam-ortiz" }),
      d("5xx8e", "storefront", "alex/web-131-rate-limit-search", "failed", 5400, { message: "feat(api): per-key limiter", pr: 479 }),
      d("4mm2f", "docs", "maya/checkout-guide", "ready", 9000, { message: "docs: the new checkout guide", creator: "maya-chen", team: "acme-labs" }),
      d("3pp7g", "storefront", "maya/web-123-promo-codes", "ready", 2600, { message: "feat(checkout): promo codes", pr: 485, creator: "maya-chen" }),
      d("2zz5h", "admin", "main", "ready", DAY, { target: "production", message: "chore: bump deps", creator: "priya-raman" }),
      d("1aa3k", "storefront", "sam/next-15-2", "canceled", 7300, { message: "chore(deps): Next.js 15.2", pr: 488, creator: "sam-ortiz" }),
      d("0lb9x", "labs-playground", "main", "ready", 4 * 3600, { target: "production", message: "feat: streaming demo", team: "acme-labs", creator: "kai-nakamura" }),
    ].filter((x) => watched.has(x.team)).sort((a, b) => b.createdAt - a.createdAt),
    at: Date.now(),
  };
}

function incidents() {
  const i = (n, name, category, status, severity, rank, ago, o = {}) => ({
    id: `01H${n}`, ref: `INC-${n}`, name, summary: o.summary || "", status, category, severity, severityRank: rank,
    lead: o.lead || "", url: `https://app.incident.io/acme/incidents/${n}`, slack: "", createdAt: iso(ago), updatedAt: iso(o.updated || ago / 2),
  });
  return {
    configured: true,
    incidents: [
      i(214, "Checkout 502s for EU shoppers", "live", "Investigating", "Major", 3, 1900, { lead: "Sam Ortiz", summary: "The EU edge returns 502 on POST /checkout for ~4% of requests since the 14:10 deploy." }),
      i(213, "Search latency above 2s p95", "live", "Monitoring", "Minor", 1, 7200, { lead: "Alex Rivera", summary: "Rate limiter rollout; watching p95 after the Redis fix." }),
      i(212, "Order emails show the wrong currency for CAD", "learning", "Post-incident", "Minor", 1, 2 * DAY, { lead: "Priya Raman" }),
      i(209, "Image CDN cache misses after the move", "closed", "Closed", "Minor", 1, 5 * DAY, { lead: "Maya Chen" }),
      i(205, "Login loop on Safari 17", "closed", "Closed", "Major", 3, 9 * DAY, { lead: "Kai Nakamura" }),
    ],
    at: Date.now(),
  };
}

const NOTES = [
  ["not_1", "Checkout sync", 3 * 3600, ["Alex Rivera", "Maya Chen", "Sam Ortiz"], "## Decisions\n- Ship Apple Pay behind the `wallets` flag on Monday\n- Google Pay waits for the Stripe upgrade\n\n## Action items\n- **Alex**: payments sign-off on #482\n- **Sam**: fix the EU 502s before the rollout"],
  ["not_2", "Search rate limits with the API team", 26 * 3600, ["Alex Rivera", "Priya Raman"], "## Summary\nLimit per API key, not per IP: B2B customers share NAT.\n\n## Next\n- Return `Retry-After` with 429s\n- Redis-backed window"],
  ["not_3", "1:1 Alex / Sam", 3 * DAY, ["Alex Rivera", "Sam Ortiz"], "## Notes\n- On-call handover next week\n- Flaky e2e suite: quarantine, then fix"],
  ["not_4", "Incident review: CAD currency", 4 * DAY, ["Priya Raman", "Alex Rivera", "Kai Nakamura"], "## What happened\nThe email template read the store's default currency.\n\n## Follow-ups\n- Template tests per currency"],
];

function granola() {
  // Alex is you; Priya's incident review was shared with you.
  const owner = (id) => (id === "not_4" ? "Priya Raman" : "Alex Rivera");
  return { configured: true, me: "alex@example.com", notes: NOTES.map(([id, title, ago]) => ({ id, title, owner: owner(id), mine: owner(id) === "Alex Rivera", createdAt: iso(ago), updatedAt: iso(ago - 600) })), at: Date.now() };
}

function granolaNote(id) {
  const n = NOTES.find((x) => x[0] === id);
  if (!n) throw new Error("no such note");
  return { id, title: n[1], url: `https://notes.granola.ai/d/${id}`, attendees: n[3], event: n[1], summary: n[4], createdAt: iso(n[2]) };
}

function datadog() {
  const app = "https://app.datadoghq.com";
  const m = (id, name, status, ago, o = {}) => ({
    id, name, status, type: o.type || "metric alert", priority: o.priority || 0, muted: !!o.muted, tags: o.tags || [],
    triggeredAt: (now() - ago) * 1000, url: `${app}/monitors/${id}`,
  });
  const e = (id, type, message, service, count, o = {}) => ({
    id, type, message, service, where: o.where || "", state: o.state || "open", count,
    firstSeen: (now() - (o.first || DAY)) * 1000, lastSeen: (now() - (o.last || 300)) * 1000, url: `${app}/error-tracking?issueId=${id}`,
  });
  return {
    configured: true, site: "app.datadoghq.com",
    monitors: [
      m(4101, "[storefront] Checkout 5xx rate above 2% (eu-west)", "alert", 1900, { priority: 1, tags: ["service:checkout", "env:prod"] }),
      m(4102, "[search] p95 latency above 2s", "warn", 7200, { priority: 2, tags: ["service:search", "env:prod"] }),
      m(4103, "[workers] Email queue depth", "warn", 3 * 3600, { priority: 3, tags: ["service:mailer"] }),
      m(4104, "[cdn] Image cache hit ratio", "nodata", 2 * DAY, { priority: 4, muted: true, tags: ["service:images"] }),
    ],
    issues: [
      e("a1f0", "TypeError", "Cannot read properties of undefined (reading 'wallet')", "storefront-web", 1843, { where: "checkout/PaymentStep.tsx · onApplePay", first: 5400 }),
      e("b2e1", "UpstreamTimeout", "POST /checkout timed out after 10000ms (eu-west-1)", "checkout", 612, { where: "api/checkout.go · Submit", first: 2000 }),
      e("c3d2", "RateLimitError", "429 from the search index for key ak_live_…", "search", 288, { where: "search/limiter.ts · take", state: "acknowledged" }),
      e("d4c3", "KeyError", "'currency'", "mailer", 37, { where: "templates/order.py · render", first: 3 * DAY, last: 4 * 3600 }),
    ],
    errors: {},
    at: Date.now(),
  };
}

// Modal: a fictional "storefront" workspace with GPU inference apps.
const MODAL_APPS = [
  // id, name, env, state, tasks, created ago, cost today, gpus
  ["ap-Dm0LlmServe01", "llm-serve", "main", "deployed", 6, 40 * DAY, 182.4, ["H100"]],
  ["ap-Dm0Embed00002", "embeddings", "main", "deployed", 3, 25 * DAY, 41.75, ["L4"]],
  ["ap-Dm0Rerank0003", "search-rerank", "main", "deployed", 1, 18 * DAY, 9.12, ["A10G"]],
  ["ap-Dm0ImgGen0004", "image-gen", "main", "deployed", 0, 60 * DAY, 3.4, ["A100-80GB"]],
  ["ap-Dm0Nightly005", "nightly-eval", "main", "deployed", 0, 90 * DAY, 0.82, []],
  ["ap-Dm0Finetune06", "finetune-lora-ab12", "dev", "ephemeral (detached)", 2, 0.2 * DAY, 27.6, ["H100"]],
  ["ap-Dm0Notebook07", "scratch-notebook", "dev", "stopped", 0, 2 * DAY, 0, []],
];

function modal() {
  const apps = MODAL_APPS.map(([id, name, env, state, tasks, ago, cost, gpus]) => ({
    id, name, env, state, tasks, createdAt: (now() - ago) * 1000, stoppedAt: state === "stopped" ? (now() - DAY) * 1000 : 0,
    costToday: cost, gpus, url: `https://modal.com/id/${id}`,
  }));
  const containers = apps.flatMap((a) =>
    Array.from({ length: a.tasks }, (_, i) => ({
      id: `ta-01DEMO${a.id.slice(-4).toUpperCase()}${i}`, appId: a.id, app: a.name, env: a.env,
      startedAt: (now() - 600 * (i + 1) - a.name.length * 37) * 1000, url: `https://modal.com/id/ta-01DEMO${a.id.slice(-4).toUpperCase()}${i}`,
    })),
  ).sort((x, y) => y.startedAt - x.startedAt);
  return {
    configured: true, signedIn: true, login: "modal token new", loginCommand: "modal token new", expiresAt: (now() + 42 * 60) * 1000,
    workspace: "storefront", user: "alex", environments: ["main", "dev"],
    apps, containers,
    spend: { metered: 4182.37, billed: 4052.37, credits: 30, plan: 100, breakdown: { deployed_apps: 3611.2, ephemeral_apps: 402.15, network_egress: 169.02, llm_tokens: 0 }, today: 265.09 },
    gpus: [{ type: "H100", cost: 198.3 }, { type: "L4", cost: 34.2 }, { type: "A10G", cost: 6.1 }, { type: "A100-80GB", cost: 2.9 }],
    errors: {},
    dashboard: "https://modal.com/apps/storefront", usage: "https://modal.com/settings/storefront/usage",
    at: Date.now(),
  };
}

function modalApp(id) {
  const a = MODAL_APPS.find((x) => x[0] === id);
  if (!a) throw new Error("no such app");
  const f = (name, o = {}) => {
    const fid = `fu-${a[0].slice(3, 12)}${name.replace(/\W/g, "")}`;
    return {
      name, id: fid, web: !!o.url, webUrl: o.url || "", schedule: o.schedule || "", gpus: o.gpus || [],
      stats: { ok: o.ok || 0, failed: o.failed || 0, timedOut: o.timedOut || 0, running: o.running || 0, containerErrors: o.containerErrors || 0 },
      url: `https://modal.com/id/${fid}`,
    };
  };
  const fns = {
    "llm-serve": [f("Model.generate", { gpus: ["H100"], ok: 18342, failed: 12, timedOut: 3, running: 41 }), f("web", { url: "https://storefront--llm-serve-web.modal.run", ok: 18360, failed: 2 }), f("warm", { schedule: "*/10 * * * *", ok: 6 })],
    embeddings: [f("embed", { gpus: ["L4"], ok: 9120, running: 8 }), f("web", { url: "https://storefront--embeddings-web.modal.run", ok: 9120 })],
    "search-rerank": [f("rerank", { gpus: ["A10G"], ok: 2210, failed: 48, containerErrors: 2 })],
    "image-gen": [f("Diffusion.generate", { gpus: ["A100-80GB"], ok: 14 }), f("web", { url: "https://storefront--image-gen-web.modal.run", ok: 14 })],
    "nightly-eval": [f("run_suite", { schedule: "0 3 * * *" }), f("report", {})],
    "finetune-lora-ab12": [f("train", { gpus: ["2×H100"], running: 1 })],
    "scratch-notebook": [f("main", {})],
  }[a[1]];
  const by = a[3] === "deployed" ? "github-actions" : "alex";
  return {
    id, name: a[1], state: a[3], version: a[3] === "deployed" ? 42 : 0, createdBy: by,
    deployedAt: a[3] === "deployed" ? (now() - 5 * 3600) * 1000 : 0, deployedBy: a[3] === "deployed" ? by : "",
    stoppedAt: a[3] === "stopped" ? (now() - DAY) * 1000 : 0, stoppedBy: a[3] === "stopped" ? "alex" : "",
    functions: fns,
    history: a[3] === "deployed" ? [[42, 5 * 3600, "9f3c2e1"], [41, 2 * DAY, "71ab0d4"], [40, 6 * DAY, "c08e5f2"]].map(([v, ago, commit]) => ({ version: `v${v}`, at: (now() - ago) * 1000, by, commit })) : [],
    url: `https://modal.com/id/${id}`,
  };
}

// AWS on the CLI's logins: a production account on `aws login` and a staging
// one on SSO, each in its own region (or the regions Settings watches).
function aws() {
  const ago = (s) => (now() - s) * 1000;
  const host = (r) => `https://${r}.console.aws.amazon.com`;
  const h = demoHarness();
  const off = new Set(h.awsHidden || []);
  const picked = (h.awsRegions || []).filter((r) => ["us-east-1", "eu-west-1"].includes(r));
  const PROFILES = [
    { name: "default", kind: "login", sso: "", region: "us-east-1", login: "aws login", account: "123456789012", alias: "acme-prod", role: "AdministratorAccess" },
    { name: "staging", kind: "sso", sso: "acme", region: "eu-west-1", login: "aws sso login --sso-session acme", account: "210987654321", alias: "acme-staging", role: "Developer" },
  ];
  const profiles = PROFILES.map((p) => ({
    ...p, loginCommand: p.login, watched: !off.has(p.name), signedIn: true, session: "alex",
    arn: `arn:aws:sts::${p.account}:assumed-role/AWSReservedSSO_${p.role}_0123456789abcdef/alex`,
  }));
  const live = profiles.filter((p) => p.watched);
  const regionsOf = (p) => (picked.length ? picked : [p.region]);
  const i = (id, name, type, state, profile, r, launched) => ({ id, name, type, state, zone: `${r}a`, launchedAt: ago(launched), profile, region: r, url: `${host(r)}/ec2/home?region=${r}#InstanceDetails:instanceId=${id}` });
  const c = (name, tasks, services, profile, r) => ({ name, status: "active", tasks, pending: 0, services, profile, region: r, url: `${host(r)}/ecs/v2/clusters/${name}/services?region=${r}` });
  const db = (id, engine, size, status, profile, r) => ({ id, engine, size, status, profile, region: r, url: `${host(r)}/rds/home?region=${r}#database:id=${id};is-cluster=false` });
  const a = (name, metric, reason, since, profile, r) => ({ name, metric, reason, since: ago(since), profile, region: r, url: `${host(r)}/cloudwatch/home?region=${r}#alarmsV2:alarm/${name}` });
  const all = {
    instances: [
      i("i-0a1b2c3d4e5f60001", "storefront-web-1", "m7g.large", "running", "default", "us-east-1", 9 * DAY),
      i("i-0a1b2c3d4e5f60002", "storefront-web-2", "m7g.large", "running", "default", "us-east-1", 9 * DAY),
      i("i-0a1b2c3d4e5f60003", "search-indexer", "c7g.xlarge", "running", "default", "us-east-1", 2 * DAY),
      i("i-0a1b2c3d4e5f60004", "bastion", "t4g.micro", "running", "default", "us-east-1", 40 * DAY),
      i("i-0a1b2c3d4e5f60005", "ci-runner-3", "c7g.2xlarge", "stopped", "default", "us-east-1", 3 * DAY),
      i("i-0e1f2a3b4c5d60006", "storefront-web-staging", "m7g.large", "running", "staging", "eu-west-1", 9 * DAY),
    ],
    clusters: [c("storefront-prod", 12, 4, "default", "us-east-1"), c("workers", 6, 3, "default", "us-east-1"), c("staging", 0, 2, "default", "us-east-1"), c("storefront-staging", 4, 2, "staging", "eu-west-1")],
    databases: [db("storefront-prod", "aurora-postgresql", "db.r7g.large", "available", "default", "us-east-1"), db("orders-replica", "postgres", "db.r7g.large", "available", "default", "us-east-1"), db("storefront-staging", "aurora-postgresql", "db.r7g.large", "available", "staging", "eu-west-1")],
    kubernetes: [{ name: "ml-inference", profile: "default", region: "us-east-1", url: `${host("us-east-1")}/eks/home?region=us-east-1#/clusters/ml-inference` }],
    alarms: [
      a("checkout-5xx-rate-staging", "AWS/ApplicationELB · HTTPCode_Target_5XX_Count", "Threshold Crossed: 1 datapoint [41.0] was greater than the threshold (25.0).", 1900, "staging", "eu-west-1"),
      a("orders-db-cpu-high", "AWS/RDS · CPUUtilization", "Threshold Crossed: 3 datapoints were greater than the threshold (80.0).", 2 * 3600, "default", "us-east-1"),
    ],
  };
  const keep = (list) => list.filter((x) => live.some((p) => p.name === x.profile && regionsOf(p).includes(x.region)));
  const out = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, keep(v)]));
  const counts = Object.fromEntries(live.map((p) => [p.name, Object.fromEntries(regionsOf(p).map((r) => {
    const mine = (k) => out[k].filter((x) => x.profile === p.name && x.region === r);
    const cl = mine("clusters");
    return [r, { instances: mine("instances").length, running: mine("instances").filter((x) => x.state === "running").length, tasks: cl.reduce((s, x) => s + x.tasks, 0), services: cl.reduce((s, x) => s + x.services, 0), functions: p.name === "default" ? 48 : 9, databases: mine("databases").length, kubernetes: mine("kubernetes").length }];
  }))]));
  return {
    configured: true, signedIn: live.length > 0, partial: false, login: "", loginCommand: "", logins: [],
    profiles,
    regions: [...new Set(live.flatMap(regionsOf))],
    available: ["ap-northeast-1", "ap-south-1", "ap-southeast-2", "ca-central-1", "eu-central-1", "eu-west-1", "eu-west-2", "sa-east-1", "us-east-1", "us-east-2", "us-west-1", "us-west-2"],
    ...out, counts, buckets: Object.fromEntries(live.map((p) => [p.name, p.name === "default" ? 37 : 6])), errors: {},
    at: Date.now(),
  };
}

/* ------------------------------------------------- skills and plugins */

/** A fake home with a few skills, for Settings › Skills (server/customize.js). */
/** The demo's scratch home (customize.js): skills in every agent's folders, and each agent's config file. */
function seedHome(h) {
  const skill = (rel, name, desc, body) => {
    const dir = path.join(h, rel, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`);
  };
  skill(".claude/skills", "fetch", "Gather a Linear issue or Slack thread's full context, then plan or implement it and open the PR.", "# Fetch\n\n1. Read the issue and every linked thread.\n2. Reproduce, fix, test.\n3. Open the PR with the issue key in the title.");
  skill(".claude/skills", "release-notes", "Write release notes from the merged PRs since the last tag.", "# Release notes\n\nGroup by feature, fix and chore. One line each, user-facing words.");
  skill(".claude/skills", "pr-review", "Review a pull request for correctness, tests and naming before merge.", "# PR review\n\nCheck the diff against its Linear issue, then post inline comments.");
  skill(".agents/skills", "storefront-conventions", "House rules for the storefront repo: naming, tests, analytics events.", "# Storefront conventions\n\n- Events are `noun_verb` in snake case\n- Every checkout change gets an e2e test");
  skill(".codex/skills", "triage", "Sort a bug report into needs-repro, known, or ready to fix.", "# Triage");
  skill(".cursor/skills", "figma-to-code", "Turn a Figma frame into a React component with the design tokens.", "# Figma to code");
  const file = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(h, rel)), { recursive: true });
    fs.writeFileSync(path.join(h, rel), text, { mode: 0o600 });
  };
  const json = (v) => JSON.stringify(v, null, 2) + "\n";
  file(".claude/settings.json", json({
    model: "opus",
    permissions: { allow: ["Bash(npm test:*)", "Bash(git status)", "WebFetch(domain:docs.storefront.dev)"], deny: ["Read(./.env)", "Read(./secrets/**)"] },
    env: { STOREFRONT_API: "https://api.storefront.dev" },
    statusLine: { type: "command", command: "~/.claude/statusline.sh" },
    includeCoAuthoredBy: false,
  }));
  file(".codex/config.toml", 'model = "gpt-6.1"\nmodel_reasoning_effort = "high"\napproval_policy = "on-request"\n\n[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github"]\n');
  file(".cursor/cli-config.json", json({ version: 1, permissions: { allow: ["Shell(npm)", "Shell(git)"], deny: [] }, editor: { vimMode: false } }));
  file(".config/devin/config.json", '// Devin CLI: model and look\n' + json({ agent: { model: "sonnet" }, theme_mode: "dark", show_path: true }));
  crashReports(h);
}

function plugins() {
  return {
    claude: {
      ok: true,
      installed: [
        { id: "vercel@claude-plugins-official", name: "vercel", marketplace: "claude-plugins-official", version: "0.48.0", description: "Build and deploy web apps and agents", enabled: true, scope: "user", dir: "" },
        { id: "linear@claude-plugins-official", name: "linear", marketplace: "claude-plugins-official", version: "1.2.0", description: "Linear issues, projects and cycles from Claude Code", enabled: false, scope: "user", dir: "" },
      ],
      available: [
        { id: "sentry@claude-plugins-official", name: "sentry", marketplace: "claude-plugins-official", description: "Investigate Sentry issues and traces without leaving the session", installs: 18200 },
        { id: "playwright@claude-plugins-official", name: "playwright", marketplace: "claude-plugins-official", description: "Drive a browser to test what you built", installs: 15400 },
        { id: "stripe@claude-plugins-official", name: "stripe", marketplace: "claude-plugins-official", description: "Stripe API docs, test cards and webhooks", installs: 9100 },
        { id: "figma@claude-plugins-official", name: "figma", marketplace: "claude-plugins-official", description: "Read Figma files and turn frames into code", installs: 8700 },
      ],
    },
    cursor: {
      ok: true,
      plugins: [
        { id: "vercel@cursor-public", name: "vercel", marketplace: "cursor-public", version: "0.48.0", description: "Build and deploy web apps and agents", homepage: "https://vercel.com", mcp: true, skills: 12, dir: "" },
        { id: "datadog@cursor-public", name: "datadog", marketplace: "cursor-public", version: "1.4.1", description: "Logs, traces and monitors from Datadog", homepage: "", mcp: true, skills: 3, dir: "" },
      ],
    },
    codex: {
      ok: true,
      plugins: [
        { id: "browser@openai-bundled", name: "Browser", marketplace: "openai-bundled", version: "26.1120.0", description: "Open and test pages in a browser", enabled: true, dir: "" },
        { id: "pdf@openai-primary-runtime", name: "PDF", marketplace: "openai-primary-runtime", version: "26.1123.0", description: "Read, create and verify PDFs", enabled: true, dir: "" },
      ],
    },
    devin: {
      ok: true,
      plugins: [
        { id: "linear@devin-marketplace", name: "linear", marketplace: "devin-marketplace", version: "", blocked: false, remove: "linear" },
        { id: "slack", name: "slack", marketplace: "", version: "1.1.0", blocked: false, remove: "slack" },
      ],
    },
  };
}

/** Settings › Spend (server/tokens.js): CodeBurn's spend and the token savers. */
const demoSavers = { rtk: true, caveman: false, ponytail: false };
// Each saver's options as the demo has them set (server/tokens.js CATALOG has the rest at their defaults).
const demoOptions = { rtk: { "awareness.level": "high", "hooks.exclude_commands": ["docker compose logs"] }, caveman: {}, ponytail: { "plugin.ledger": true, "plugin.sendNames": true, "plugin.webhookUrl": "", "plugin.webhookToken": false } };
const DEMO_CONFIG = { rtk: "~/Library/Application Support/rtk/config.toml", caveman: "~/.config/caveman/config.json", ponytail: "~/.config/ponytail/config.json" };
const DEMO_PONYTAIL_PLUGIN = [
  { key: "plugin.ledger", title: "Task board", detail: "Claude Code plugin: After every turn, write this task's row (cost, turns, agent time, tokens, reuse, tests) to ~/.config/ponytail/band/<project>.csv for the board.", type: "bool", default: true },
  { key: "plugin.webhookUrl", title: "Webhook URL", detail: "Claude Code plugin: Optional: an https address that gets this task's row as JSON after every turn. Empty: nothing leaves this machine.", type: "text", default: "" },
  { key: "plugin.webhookToken", title: "Webhook token", detail: "Claude Code plugin: Optional: sent to the webhook as a Bearer token. Kept in the system keychain.", type: "secret", default: false },
  { key: "plugin.sendNames", title: "Send task names", detail: "Claude Code plugin: Send each task's name to the webhook. Off: the board shows the task without a name.", type: "bool", default: true },
];
function demoSaverOptions(id) {
  const { CATALOG } = require("./tokens");
  const how = (o) => (o.key.startsWith("plugin.") ? "saves it with claude plugin configure ponytail@ponytail" : `writes ${o.key} in ${DEMO_CONFIG[id]}`);
  return [...CATALOG[id], ...(id === "ponytail" ? DEMO_PONYTAIL_PLUGIN : [])].map((o) => ({ ...o, value: demoOptions[id][o.key] ?? o.default, how: how(o) }));
}
function tokens() {
  const scale = { today: 0.04, week: 0.3, "30days": 1, month: 0.82 };
  const npx = ["npx", "-y", "github:JuliusBrussee/caveman", "--"];
  const commands = {
    rtk: {
      changes: "On adds RTK's PreToolUse hook to ~/.claude/settings.json, ~/.codex/hooks.json, ~/.cursor/hooks.json and an RTK.md referenced from CLAUDE.md/AGENTS.md (backups as .bak), whose rtk bypass line Bridge widens to exact output (a patch, a check that counts). Off runs RTK's uninstall for each, which removes only its own entries. New sessions pick it up.",
      enable: [["rtk", "init", "-g", "--auto-patch"], ["rtk", "init", "-g", "--codex"], ["rtk", "init", "-g", "--agent", "cursor", "--auto-patch"]],
      disable: [["rtk", "init", "-g", "--uninstall"], ["rtk", "init", "-g", "--codex", "--uninstall"], ["rtk", "init", "-g", "--agent", "cursor", "--uninstall"]],
    },
    caveman: {
      changes: "On installs the plugin for Claude Code (user scope) and sets it in enabledPlugins in ~/.claude/settings.json, and runs Caveman's installer for Codex (skills and a SessionStart hook in ~/.codex/hooks.json, which Codex runs once you trust it with /hooks) and Cursor (skills, agents and a sessionStart hook in ~/.cursor/hooks.json). Off uninstalls the Claude Code plugin. New sessions pick it up.",
      enable: [["claude", "plugin", "marketplace", "add", "JuliusBrussee/caveman"], ["claude", "plugin", "install", "caveman@caveman", "--scope", "user"], [...npx, "--only", "codex"], [...npx, "--only", "cursor"]],
      disable: [["claude", "plugin", "uninstall", "caveman@caveman", "--scope", "user"]],
    },
    ponytail: {
      changes: "On installs the plugin for Claude Code (user scope) and sets it in enabledPlugins in ~/.claude/settings.json, and adds the Codex plugin (Codex runs its two hooks once you trust them with /hooks) and installs the Devin plugin into your personal plugins (its AGENTS.md is an always-on rule). Off uninstalls the Claude Code plugin, and removes the Codex plugin and removes the Devin plugin. New sessions pick it up.",
      enable: [["claude", "plugin", "marketplace", "add", "DietrichGebert/ponytail"], ["claude", "plugin", "install", "ponytail@ponytail", "--scope", "user"], ["codex", "plugin", "marketplace", "add", "DietrichGebert/ponytail"], ["codex", "plugin", "add", "ponytail@ponytail"], ["devin", "plugins", "install", "DietrichGebert/ponytail", "--yes", "--process-model", "in-process"]],
      disable: [["claude", "plugin", "uninstall", "ponytail@ponytail", "--scope", "user"], ["codex", "plugin", "remove", "ponytail@ponytail"], ["devin", "plugins", "remove", "ponytail", "--yes", "--process-model", "in-process"]],
    },
  };
  const saver = (id, name, blurb, repo, agents, stats) => ({
    id,
    name,
    blurb,
    url: `https://github.com/${repo}`,
    installed: id === "rtk" || demoSavers[id],
    enabled: demoSavers[id],
    agents: agents.map((agent) => ({ agent, on: demoSavers[id] })),
    ...commands[id],
    ...(stats && demoSavers[id] ? { stats } : {}),
    config: DEMO_CONFIG[id],
    options: demoSaverOptions(id),
  });
  const savers = () => [
    saver("rtk", "RTK", "Runs shell commands through RTK to shorten their output.", "rtk-ai/rtk", ["Claude", "Codex", "Cursor"], "1,284 commands, 2,913,402 tokens saved (78%)"),
    saver("caveman", "Caveman", "Shortens replies while keeping code, commands and exact errors.", "JuliusBrussee/caveman", ["Claude", "Codex", "Cursor"]),
    saver("ponytail", "Ponytail", "Favors small changes, existing code and the standard library.", "DietrichGebert/ponytail", ["Claude", "Codex", "Devin"]),
  ];
  const k = (n, period) => Math.round(n * scale[period]);
  const c = (n, period) => Math.round(n * scale[period] * 100) / 100;
  return {
    codeburn: (period) => ({
      ok: true,
      installed: true,
      version: "0.9.28",
      period,
      label: { today: "Today", week: "7 Days", "30days": "Last 30 Days", month: "November 2026" }[period],
      generated: new Date().toISOString(),
      currency: "$",
      cost: c(1846.2, period),
      calls: k(21480, period),
      sessions: k(312, period),
      tokens: { input: k(4120000, period), output: k(11830000, period), cacheRead: k(5210000000, period), cacheWrite: k(96400000, period) },
      cacheHit: 97,
      oneShot: 91,
      totals: { today: { cost: 73.85, calls: 860 }, week: { cost: 553.86, calls: 6444 }, "30days": { cost: 1846.2, calls: 21480 }, month: { cost: 1513.88, calls: 17614 } },
      providers: [
        { name: "Claude", cost: c(1622.4, period), calls: k(18310, period) },
        { name: "Codex", cost: c(141.3, period), calls: k(2120, period) },
        { name: "Cursor", cost: c(64.1, period), calls: k(810, period) },
        { name: "Devin", cost: c(18.4, period), calls: k(240, period) },
      ],
      models: [
        { name: "Opus 5.5", cost: c(1488.2, period), calls: k(15200, period) },
        { name: "Sonnet 5.5", cost: c(201.7, period), calls: k(3900, period) },
        { name: "GPT-6.1", cost: c(129.9, period), calls: k(1980, period) },
        { name: "Haiku 5.5", cost: c(26.4, period), calls: k(400, period) },
      ],
      projects: [
        { name: "storefront", cost: c(1102.5, period), sessions: k(184, period) },
        { name: "payments-api", cost: c(512.8, period), sessions: k(92, period) },
        { name: "design-system", cost: c(230.9, period), sessions: k(36, period) },
      ],
      activities: [
        { name: "Coding", cost: c(722.4, period), turns: k(980, period) },
        { name: "Exploration", cost: c(511.3, period), turns: k(1420, period) },
        { name: "Debugging", cost: c(338.6, period), turns: k(410, period) },
        { name: "Testing", cost: c(173.9, period), turns: k(260, period) },
      ],
    }),
    savers,
    toggle(id, on) {
      if (!(id in demoSavers)) throw new Error(`unknown saver: ${id}`);
      demoSavers[id] = !!on;
      return { saver: savers().find((s) => s.id === id), log: "" };
    },
    setOption(id, key, value) {
      if (!(id in demoOptions)) throw new Error(`unknown saver: ${id}`);
      const o = demoSaverOptions(id).find((x) => x.key === key);
      if (!o) throw new Error(`no option ${key}`);
      const v = require("./tokens").coerce(o, value);
      demoOptions[id][key] = o.type === "secret" ? v !== "" : v;
      return { saver: savers().find((s) => s.id === id), log: "" };
    },
  };
}

/* ------------------------------------------------- Changes / Source Control */

// What the Changes tab and an orchestrator's Source Control show: a worker's
// worktree mid-feature, and the storefront checkout three commits behind.
const CHANGED = {
  worker: [
    ["src/checkout/payment/ApplePayButton.tsx", "added", 84, 0],
    ["src/checkout/payment/PaymentStep.tsx", "modified", 22, 6],
    ["src/checkout/payment/wallets.ts", "modified", 9, 2],
    ["src/checkout/hooks/usePaymentRequest.ts", "added", 41, 0],
    ["src/lib/flags.ts", "modified", 3, 0],
    ["src/styles/checkout.css", "modified", 12, 1],
    ["public/.well-known/apple-developer-merchantid-domain-association", "added", 1, 0],
    ["test/checkout/applePay.test.ts", "added", 58, 0],
    ["docs/payments.md", "modified", 14, 2],
    ["package.json", "modified", 1, 1],
    ["README.md", "modified", 2, 0],
  ],
  checkout: [
    ["src/search/rateLimit.ts", "modified", 6, 2],
    ["CHANGELOG.md", "modified", 8, 0],
  ],
};

const DEMO_COMMITS = [
  ["3d7a0c4", ["a41c9e2"], [{ name: "main", kind: "branch", head: true }], "Tidy the cart drawer's empty state", "alex-rivera", 600],
  ["e91d2a7", ["b7c3f10", "4af8e21"], [{ name: "origin/main", kind: "remote" }], "Merge #482: Apple Pay in the payment step", "maya", 900],
  ["4af8e21", ["b7c3f10"], [{ name: "origin/alex/web-124-apple-pay", kind: "remote" }], "Apple Pay behind the wallets flag", "alex-rivera", 4200],
  ["b7c3f10", ["c55e0b9"], [], "Search: debounce the product query", "kai", 7000],
  ["c55e0b9", ["a41c9e2"], [{ name: "v2026.11.3", kind: "tag" }], "Release 2026.11.3", "maya", 9800],
  ["a41c9e2", ["9d03b6e", "71fe0c4"], [], "Merge #479: faster product grid", "alex-rivera", 3 * 3600],
  ["71fe0c4", ["6b2a9d1"], [], "Virtualize the product grid rows", "alex-rivera", 5 * 3600],
  ["9d03b6e", ["6b2a9d1"], [], "Fix VAT rounding on mixed carts", "maya", 6 * 3600],
  ["6b2a9d1", ["2e8f4c3"], [], "Bump the payments SDK to 4.12", "kai", 26 * 3600],
  ["2e8f4c3", ["0c7b5e8", "f3a19d2"], [], "Merge #471: CSV export for orders", "alex-rivera", 30 * 3600],
  ["f3a19d2", ["0c7b5e8"], [], "Paginate the CSV export", "alex-rivera", 31 * 3600],
  ["0c7b5e8", ["8a6d2f1"], [{ name: "v2026.11.2", kind: "tag" }], "Release 2026.11.2", "maya", 2 * DAY],
  ["8a6d2f1", ["5e4c3b2"], [], "Sitemap: use CDN URLs", "kai", 3 * DAY],
  ["5e4c3b2", ["1d9e8f7"], [], "Show VAT-inclusive prices in the cart", "maya", 3 * DAY + 4000],
  ["1d9e8f7", ["0000000"], [], "Checkout: remember the last wallet", "alex-rivera", 4 * DAY],
];

// What a picked commit shows: its files ([path, kind, +, −, renamed from]),
// message body and the PR GitHub ties it to (DEMO_PULLS, in the REST API's
// shape), else what GitHub said: nothing, not there yet, or unreachable.
const generated = Array.from({ length: 1448 }, (_, i) => [`src/generated/payments/${["models", "requests", "responses", "webhooks"][i % 4]}/${["Card", "Wallet", "Refund", "Dispute", "Payout", "Mandate"][Math.floor(i / 4) % 6]}${Math.floor(i / 24)}.ts`, "modified", 4, 4]);
const DEMO_SHOWN = {
  "3d7a0c4": { github: { state: "local" }, body: "The drawer showed an empty list and a disabled Checkout button.\nIt now says the cart is empty and links back to the catalog.", files: [["src/cart/Drawer.tsx", "modified", 14, 9], ["src/cart/EmptyState.tsx", "added", 32, 0], ["src/styles/cart.css", "modified", 6, 1]] },
  e91d2a7: { pr: 482, files: CHANGED.worker },
  "4af8e21": { pr: 482, body: "The button renders only with the wallets.applePay flag on, so it can\nship dark and roll out by percentage.", coAuthors: ["Maya Chen"], files: [["src/checkout/payment/wallets.ts", "modified", 9, 2], ["src/checkout/payment/PaymentStep.tsx", "modified", 22, 6], ["src/lib/flags.ts", "modified", 3, 0]] },
  b7c3f10: { files: [["src/search/useProductQuery.ts", "modified", 18, 7], ["src/search/index.ts", "modified", 2, 1], ["test/search/index.test.ts", "modified", 24, 0]] },
  c55e0b9: { files: [["CHANGELOG.md", "modified", 8, 0], ["package.json", "modified", 1, 1]] },
  a41c9e2: { pr: 479, files: [["src/catalog/grid/index.ts", "modified", 12, 30], ["src/catalog/list/index.ts", "modified", 4, 4], ["src/catalog/grid/Row.tsx", "modified", 18, 11], ["src/catalog/grid/useVirtualRows.ts", "renamed", 41, 6, "src/catalog/useRows.ts"], ["test/catalog/grid/index.test.ts", "added", 66, 0]] },
  "71fe0c4": { pr: 479, files: [["src/catalog/grid/index.ts", "modified", 12, 30], ["src/catalog/list/index.ts", "modified", 4, 4], ["src/catalog/grid/useVirtualRows.ts", "renamed", 41, 6, "src/catalog/useRows.ts"]] },
  "9d03b6e": { pr: 477, body: "Rounding each line, then summing, drifted by a cent on carts that mix\nreduced and standard rates. Sum first and round once, as the invoice\nservice does.\n\nCloses WEB-127.", files: [["src/cart/vat.ts", "modified", 9, 6], ["test/cart/vat.test.ts", "modified", 31, 2]] },
  "6b2a9d1": { body: "Regenerated the client from the 4.12 OpenAPI spec.", files: [["package.json", "modified", 1, 1], ["package-lock.json", "modified", 212, 188], ...generated] },
  "2e8f4c3": { pr: 471, files: [["src/export/csv.ts", "added", 88, 0], ["src/export/paginate.ts", "added", 27, 0], ["src/api/orders.ts", "modified", 14, 3], ["test/export/csv.test.ts", "added", 52, 0]] },
  f3a19d2: { pr: 471, files: [["src/export/paginate.ts", "modified", 9, 3], ["test/export/paginate.test.ts", "added", 40, 0]] },
  "0c7b5e8": { files: [["CHANGELOG.md", "modified", 12, 0], ["package.json", "modified", 1, 1]] },
  "8a6d2f1": { github: { state: "error", error: "Couldn't reach GitHub. Check the connection and retry." }, files: [["src/seo/sitemap.ts", "modified", 7, 7]] },
  "5e4c3b2": { files: [["src/cart/Totals.tsx", "modified", 16, 5], ["src/lib/money.ts", "modified", 6, 1]] },
  "1d9e8f7": { files: [["src/checkout/wallets/last.ts", "added", 23, 0]] },
};
const pull = (number, title, branch, author, ago, body) => ({ number, title, body, html_url: `${GH}/${number}`, state: "closed", merged_at: iso(ago), draft: false, user: { login: author }, head: { ref: branch }, base: { ref: "main" } });
const DEMO_PULLS = {
  482: pull(482, "Apple Pay in the payment step (WEB-124)", "alex/web-124-apple-pay", "alex-rivera", 900, [
    "Adds Apple Pay to the payment step, behind the `wallets.applePay` flag.",
    "",
    "## What changes",
    "- **Payment step**: an Apple Pay button above the card form when the browser can pay with it (`ApplePaySession.canMakePayments()`).",
    "- **Wallets**: `usePaymentRequest` builds the sheet from the cart total, shipping and VAT, so it shows what checkout charges.",
    "- **Domain association**: served from `public/.well-known/` for Apple's merchant check.",
    "",
    "## Rollout",
    "| Step | Shoppers | Day |",
    "| --- | --- | ---: |",
    "| Staff only | Payments team | 1 |",
    "| Safari, 10% | EU and US | 3 |",
    "| Everyone | All | 7 |",
    "",
    "<!-- template: checkout -->",
    "<details><summary>Tested</summary>",
    "",
    "Safari 18 on macOS and iOS with the sandbox card; Chrome hides the button.",
    "</details>",
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\r\n")),
  479: pull(479, "Faster product grid", "alex/web-129-grid", "alex-rivera", 3 * 3600, "Only the rows on screen render now: scrolling 2,000 products stays at 60 fps on a mid-range phone.\n\n- Rows are virtualized with `useVirtualRows`, shared by the grid and list views.\n- The list view keeps its own `index.ts` and only reads the new hook."),
  477: pull(477, "Fix VAT rounding on mixed carts", "maya/vat-rounding", "maya", 6 * 3600, ""),
  471: pull(471, "CSV export for orders (WEB-119)", "alex/web-119-csv-export", "alex-rivera", 30 * 3600, "Orders can be downloaded as CSV from the Orders page, 500 rows a page, streamed so a big shop's export doesn't time out."),
};

const demoDiff = (file, kind, add, del) => {
  const lines = [`diff --git a/${file} b/${file}`, kind === "added" ? "new file mode 100644" : "index 3f1c2aa..8e0b7d1 100644", `--- ${kind === "added" ? "/dev/null" : `a/${file}`}`, `+++ b/${file}`, `@@ -1,${del + 3} +1,${add + 3} @@`];
  lines.push(" import { useWallets } from \"../hooks/useWallets\";", " ");
  for (let i = 0; i < del; i++) lines.push(`-  const legacy${i} = wallets.filter((w) => w.kind !== "apple");`);
  for (let i = 0; i < Math.min(add, 24); i++) lines.push(`+  ${i === 0 ? "if (!flags.applePay) return null;" : `const step${i} = await paymentRequest.next(${i});`}`);
  lines.push(" export default PaymentStep;");
  return lines.join("\n");
};

const changes = {
  async status(dir) {
    const checkout = dir === REPO;
    const files = CHANGED[checkout ? "checkout" : "worker"].map(([p, kind, additions, deletions]) => ({ path: p, kind, staged: false, additions, deletions }));
    return checkout
      ? { repo: true, dir, branch: "main", upstream: "origin/main", unpushed: 1, behind: 3, files, commits: [DEMO_COMMITS[0], ...DEMO_COMMITS.slice(5, 7)].map((c) => ({ sha: c[0], subject: c[3], when: Math.round(c[5] / 3600) ? `${Math.round(c[5] / 3600)} hours ago` : "10 minutes ago" })) }
      : { repo: true, dir, branch: "alex/web-124-apple-pay", upstream: "origin/alex/web-124-apple-pay", unpushed: 2, behind: 0, files, commits: [{ sha: "4af8e21", subject: "Apple Pay behind the wallets flag", when: "1 hour ago" }] };
  },
  async diff(dir, file) {
    const f = [...CHANGED.worker, ...CHANGED.checkout].find((x) => x[0] === file);
    return f ? demoDiff(...f) : "";
  },
  async graph() {
    return {
      repo: true,
      upstream: "origin/main",
      commits: DEMO_COMMITS.map(([sha, parents, refs, subject, author, ago]) => ({
        sha: sha.padEnd(40, "0"),
        short: sha,
        parents: parents.map((p) => p.padEnd(40, "0")),
        refs: refs.map((r) => ({ head: false, ...r })),
        head: refs.some((r) => r.head),
        subject,
        author,
        at: now() - ago,
      })),
    };
  },
  async show(dir, sha) {
    const c = DEMO_COMMITS.find((x) => sha.startsWith(x[0]));
    if (!c) throw new Error(`This checkout has no commit ${sha}`);
    const [short, parents, , subject, author, ago] = c;
    const f = DEMO_SHOWN[short] || {};
    const all = f.files || [];
    const counted = all.length <= 1000;
    const files = all.slice(0, 1000).map(([p, kind, additions, deletions, from]) => ({ path: p, ...(from ? { from } : {}), kind, ...(counted ? { additions, deletions } : {}) }));
    const full = short.padEnd(40, "0");
    const pull = DEMO_PULLS[f.pr];
    const found = pull ? { state: "pr", pr: require("./changes").shapePull(pull) } : f.github || { state: "none" };
    return {
      sha: full,
      short,
      parents: parents.map((p) => p.padEnd(40, "0")),
      subject,
      body: require("./changes").readMessage(f.body),
      author,
      email: `${author}@users.noreply.github.com`,
      at: now() - ago,
      committer: parents.length > 1 ? "GitHub" : "",
      committedAt: now() - ago,
      coAuthors: f.coAuthors || [],
      files,
      filesTotal: all.length,
      counted,
      additions: counted ? all.reduce((n, x) => n + x[2], 0) : 0,
      deletions: counted ? all.reduce((n, x) => n + x[3], 0) : 0,
      remote: "github.com",
      hasRemote: true,
      github: { host: "github.com", repo: "acme/storefront", url: ["pr", "none"].includes(found.state) ? `https://github.com/acme/storefront/commit/${full}` : "", ...found },
    };
  },
  async showFile(dir, sha, file) {
    const c = DEMO_COMMITS.find((x) => sha.startsWith(x[0]));
    const f = c && ((DEMO_SHOWN[c[0]] || {}).files || []).find((x) => x[0] === file);
    return { diff: f ? demoDiff(f[0], f[1], f[2], f[3]) : "", cut: false };
  },
  // Nothing in the demo calls out: the actions answer as if they'd worked.
  commit: (dir) => changes.status(dir),
  push: (dir) => changes.status(dir),
  fetchRemote: (dir) => changes.status(dir),
  pull: (dir) => changes.status(dir),
  sync: (dir) => changes.status(dir),
  async openPr() {
    return `${GH}/482`;
  },
  activity: (url, o) => require("./changes").activity(url, o),
};

/** The Apple Pay chat's files outside its checkout (server/written.js), real files in the demo's home so they preview. */
const WRITTEN = {
  "Documents/apple-pay/rollout.ipynb": JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { name: "python3", language: "python", display_name: "Python 3" }, language_info: { name: "python" } },
    cells: [
      { cell_type: "markdown", metadata: {}, source: ["# Apple Pay rollout\n", "\n", "Wallet usage by day since the `wallets` flag went to **10%** of checkout traffic."] },
      { cell_type: "code", metadata: {}, execution_count: 1, source: ["import pandas as pd\n", "\n", "events = pd.read_csv(\"~/Desktop/wallet-events.csv\")\n", "daily = events.groupby(\"day\").agg(offered=(\"offered\", \"sum\"), used=(\"used\", \"sum\"))\n", "daily[\"rate\"] = (daily.used / daily.offered).round(3)\n", "daily"], outputs: [{ output_type: "execute_result", execution_count: 1, metadata: {}, data: { "text/plain": ["       offered  used   rate\n", "day                        \n", "Mon       1840   212  0.115\n", "Tue       1912   236  0.123\n", "Wed       2051   279  0.136"] } }] },
      { cell_type: "markdown", metadata: {}, source: ["## Next\n", "\n", "- Hold at 10% until Friday's review\n", "- Then 50% if the cancel rate stays under 2%"] },
      { cell_type: "code", metadata: {}, execution_count: 2, source: ["print(f\"Conversion lift: {daily.rate.iloc[-1] - daily.rate.iloc[0]:+.1%}\")"], outputs: [{ output_type: "stream", name: "stdout", text: ["Conversion lift: +2.1%\n"] }] },
    ],
  }, null, 1),
  "Documents/apple-pay/launch.md": "# Apple Pay launch checklist\n\n1. Domain association file served from `/.well-known/` (#484).\n2. `wallets` flag at 10%, then 50%, then 100%.\n3. Rollout dashboard watches `checkout_wallet_offered` and `checkout_wallet_used`.\n\n| Stage | Traffic | Gate |\n| --- | --- | --- |\n| Pilot | 10% | Cancel rate under 2% |\n| Wide | 50% | No 3DS failures |\n| Full | 100% | Payments team sign-off |\n",
  "Desktop/wallet-events.csv": "day,offered,used\nMon,1840,212\nTue,1912,236\nWed,2051,279\n",
  "Documents/apple-pay/merchant_check.py": "\"\"\"Check the Apple Pay domain association file is served as Apple expects.\"\"\"\n\nimport sys\nimport urllib.request\n\nURL = \"https://storefront.dev/.well-known/apple-developer-merchantid-domain-association\"\n\n\ndef main() -> int:\n    with urllib.request.urlopen(URL, timeout=10) as r:\n        ok = r.status == 200 and len(r.read()) > 0\n    print(\"served\" if ok else \"missing\")\n    return 0 if ok else 1\n\n\nif __name__ == \"__main__\":\n    sys.exit(main())\n",
  // In the rate-limit chat's worktree: another branch's checkout of the same repo, labelled as one.
  "Development/storefront-worktrees/web-131-rate-limit-search/docs/analytics/events.md": "# Checkout events\n\n| Event | When |\n| --- | --- |\n| `checkout_wallet_offered` | The Apple Pay button renders |\n| `checkout_wallet_used` | A wallet payment is confirmed |\n",
  "Development/storefront-worktrees/web-131-rate-limit-search/api/limits.py": "# Wallet confirmations share the search bucket's key prefix.\nWALLET_PREFIX = \"wallet:\"\n",
};
const WRITTEN_TREE = { dir: "Development/storefront-worktrees/web-131-rate-limit-search", branch: "alex/web-131-rate-limit-search" };

function written(id) {
  if (id !== "t-241125-web-124-apple-pay") return [];
  const h = require("./customize").home();
  return Object.entries(WRITTEN).map(([rel, text], i) => {
    const p = path.join(h, rel);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
    const tree = rel.startsWith(`${WRITTEN_TREE.dir}/`) ? { worktree: { path: path.join(h, WRITTEN_TREE.dir), branch: WRITTEN_TREE.branch, main: false } } : {};
    return { path: p, kind: i === 1 ? "modified" : "added", size: Buffer.byteLength(text), mtime: now() - 600 * (i + 1), ...tree };
  });
}

/**
 * Three live allow/deny prompts for the Inbox, in jobs.pendingPermissions'
 * shape: one of the agent's own (Always allow is offered; Approve All takes
 * it), one of the guard's hard gates (Allow once only, never in bulk) and a
 * Slack DM to read, edit and send. Demo has no running jobs, so harness.inbox
 * reads these instead.
 */
function permissions() {
  const dm = { channel_id: "D0JORDAN", message: `Hi Jordan, the CSV export fix is up: *filtered exports keep their last row* now.\nPR: <${GH}/490|#490>. Could you check it against the customer's file before I merge?` };
  return [
    {
      runId: "1732530001.000100",
      askId: "m-perm3-tu-ask",
      tool: "mcp__slack__slack_send_message",
      display: "slack_send_message",
      description: "",
      reason: "",
      command: JSON.stringify(dm),
      summary: "slack_send_message: D0JORDAN",
      message: { to: dm.channel_id, name: "@Jordan Lee", thread: "", text: dm.message, field: "message" },
      askedAt: now() - 60,
      always: false,
      routine: false,
    },
    {
      runId: "t-241125-web-131-rate-limit",
      askId: "m-perm1-tu-ask",
      tool: "Bash",
      display: "Bash",
      description: "Run the rate-limit tests in watch mode",
      reason: "",
      command: "npm test -- --watch src/api/limit.test.ts",
      summary: "Bash: npm test -- --watch src/api/limit.test.ts",
      askedAt: now() - 180,
      always: true,
      routine: true,
    },
    {
      runId: "t-241125-web-124-apple-pay",
      askId: "m-perm2-tu-ask",
      tool: "Bash",
      display: "Bash",
      description: "Force-push the rebased branch",
      reason: "",
      command: "git push --force origin alex/web-124-apple-pay",
      summary: "Bash: git push --force origin alex/web-124-apple-pay",
      askedAt: now() - 720,
      always: false,
      routine: false,
    },
  ];
}

/**
 * Three stuck turns for Inbox › Stuck, in stuck.list's shape: one gone quiet
 * after a tool came back, one whose command sits idle (hung), and one in
 * mobile (relay on) polling for hours, which its orchestrator has. Demo has
 * no running jobs, so harness.inbox reads these.
 */
function stuck() {
  return [
    { runId: "t-241124-web-127-cdn", kind: "quiet", text: "No output for 34 min since Bash (npm run migrate:images -- --dry-run) came back", since: now() - 2040, at: now() - 840, agent: "devin", queued: 1, relay: false },
    { runId: "t-241125-web-135-export-dedupe", kind: "hung", text: "Bash (pnpm exec playwright test --project=webkit) has used no CPU for 17 min", since: now() - 1020, at: now() - 120, agent: "claude", queued: 0, relay: false },
    { runId: "1732530007.000700", kind: "long", text: "Running for 3 h 12 min, now in Bash (sleep 590; gh pr checks 512)", since: now() - 11520, at: now() - 720, agent: "claude", queued: 0, relay: true },
  ];
}

/**
 * What Bridge watches, in harness.watching's shape: the storefront's three PRs
 * (#482 green and waiting for payments' review, #486 a draft still running
 * its checks, #479 red after a review asked for changes), a Codex turn waiting to run again, and the Mac
 * overloaded (load.view's shape): the rate-limit worker's test run is the
 * heavy one, and Spotlight indexes beside it. Its heavy lane (lane.view's
 * shape): both slots taken, the Apple Pay worker's test run next in line.
 * Demo has no tick.
 */
function watches(every) {
  const at = Date.now() - (Date.now() % every);
  const auto = ["review", "resolve", "merge"];
  return {
    every,
    lookedAt: at,
    error: "",
    pr: [
      { runId: "t-241125-web-124-apple-pay", url: `${GH}/482`, number: 482, title: "feat(checkout): Apple Pay in the payment step (WEB-124)", checks: "SUCCESS", counts: { pass: 7, fail: 0, pending: 0, skipped: 1 }, review: null, decision: "REVIEW_REQUIRED", auto },
      { runId: "t-241125-web-124-apple-pay", url: `${GH}/486`, number: 486, title: "feat(checkout): Apple Pay in the order summary (WEB-124)", draft: true, checks: "PENDING", counts: { pass: 3, fail: 0, pending: 5, skipped: 0 }, review: null, decision: "", auto },
      { runId: "t-241125-web-131-rate-limit", url: `${GH}/479`, number: 479, title: "feat(api): rate-limit the search endpoint per API key (WEB-131)", checks: "FAILURE", counts: { pass: 5, fail: 2, pending: 0, skipped: 1 }, review: { by: "jordan-payments", at: iso(5000), state: "CHANGES_REQUESTED" }, decision: "CHANGES_REQUESTED", auto },
    ],
    retry: [{ runId: "t-241125-web-136-edge-images", agent: "Codex", why: "stream disconnected before completion: Connection refused", checks: 3, max: 30, next: Date.now() + 100_000 }],
    load: {
      since: now() - 360,
      load: 31,
      cores: 12,
      pressure: "high",
      why: ["cpu", "memory"],
      sessions: [
        { runId: "t-241125-web-131-rate-limit", cores: 7.5, memory: 5.8, procs: 23, zombies: 0, top: "vitest ×9, node", heavy: true },
        { runId: "t-241125-web-124-apple-pay", cores: 1.5, memory: 2.1, procs: 6, zombies: 3, top: "tsc, node", heavy: false },
      ],
      outside: [{ name: "Spotlight", what: "mds_stores", cores: 2, hint: "Exclude your code folders from Spotlight (System Settings › Spotlight › Search Privacy)" }],
    },
    lane: {
      slots: 2,
      run: [
        { task: "t-241125-web-131-rate-limit", label: "npm test", at: Date.now() - 240_000 },
        { task: "t-241125-web-136-edge-images", label: "npm run e2e", at: Date.now() - 95_000 },
      ],
      wait: [{ task: "t-241125-web-124-apple-pay", label: "npm test", at: Date.now() - 40_000 }],
    },
  };
}

/**
 * Settings › Health's This Mac (harness.mac's shape), strained as in
 * watches(): the rate-limit worker's test run uses the most, the Apple Pay
 * worker type-checks beside it, the CDN chat's finished turn left its dev
 * server running, the Edge images chat is paused and the export one waits
 * for the Mac; Spotlight and a browser outside Bridge.
 */
function mac() {
  const row = (runId, state, o) => ({ runId, state, role: "", tool: "", share: 0, cores: 0, memory: 0, procs: 0, zombies: 0, top: "", leftovers: 0, leftoverTop: "", paused: false, held: false, ...o });
  return {
    at: now(),
    status: "strained",
    since: now() - 840,
    cores: 12,
    load: [31.4, 27.9, 19.2],
    busyAt: 12,
    strainedAt: 18,
    pressure: "warn",
    memory: 36,
    swap: { used: 4.2, total: 6 },
    cpu: { bridge: 68, other: 27 },
    bridgeMemory: 9.9,
    chats: [
      row("t-241125-web-131-rate-limit", "running", { tool: "Bash (pnpm vitest run)", share: 63, cores: 7.5, memory: 5.8, procs: 23, top: "vitest ×9, node" }),
      row("t-241125-web-124-apple-pay", "running", { tool: "Bash (pnpm tsc --noEmit)", share: 13, cores: 1.5, memory: 2.1, procs: 6, zombies: 3, top: "tsc, node" }),
      row("t-241124-web-127-cdn", "ended", { share: 5, cores: 0.6, memory: 1.5, procs: 2, leftovers: 2, leftoverTop: "next-server, node" }),
      row("orchestrator-storefront", "running", { role: "orchestrator", share: 2, cores: 0.2, memory: 0.5, procs: 3, top: "claude" }),
      row("t-241125-web-136-edge-images", "idle", { paused: true }),
      row("t-241125-web-135-export-dedupe", "idle", { held: true }),
    ],
    other: [
      { name: "Spotlight indexing", count: 3, share: 17, cores: 2, memory: 0.9, hint: "Exclude your code folders from Spotlight (System Settings › Spotlight › Search Privacy)" },
      { name: "Google Chrome Helper (Renderer)", count: 14, share: 8, cores: 1, memory: 3.8, hint: "" },
      { name: "WindowServer", count: 1, share: 2, cores: 0.3, memory: 0.6, hint: "" },
    ],
    suggest: { runId: "t-241125-web-131-rate-limit", action: "stop", share: 63, procs: 23 },
    hold: true,
    held: 1,
  };
}

/** The Terminal tab: a real chat resumes its agent there; the demo only says
 *  so, rather than starting the real Claude Code in your home folder. */
function terminal(id) {
  return {
    workdir: (require("./tasks").readMeta(id) || {}).worktree || REPO,
    resumed: true,
    running: false,
    path: process.env.PATH || "/usr/bin:/bin",
    command: `printf '%s\\n' 'Demo: a real chat resumes its agent session here (claude --resume …), in its own worktree.'`,
  };
}

/* ---------------------------------------------------------- changelog */

/** Settings › Docs › Changelog: the merged PRs of a fictional Bridge repo. */
function changelog() {
  const pr = (number, title, days, body) => ({ number, title, url: `https://github.com/acme/bridge/pull/${number}`, mergedAt: now() - days * DAY, body });
  return {
    repo: "acme/bridge",
    prs: [
      pr(42, "Archive merged chats a day after their PR lands", 1, "- Settings › Sessions: Auto-archive merged chats, one day by default\n- The worktree stays on disk, and Unarchive brings the chat back\n- A chat you unarchived by hand is left alone"),
      pr(41, "Read Slack threads live", 3, "The Slack page reads your mentions and a thread's replies when you open them, through your own user token. Nothing polls Slack in the background."),
      pr(40, "Open a worker's preview in its own browser tab", 6, "- The Details panel lists every preview deployment of the PR\n- Opening one reuses the tab already on it"),
    ],
  };
}

/* ------------------------------------------------------------- health */

/**
 * Settings › Health (server/health.js): the server's error log, and a week of
 * Activity with each failure's agent. Older than Activity's first 8 hours.
 */
function seedHealth(dataDir) {
  const stack = (...frames) => frames.map((f) => `at ${f}`);
  const entry = (id, kind, source, message, count, firstAgo, lastAgo, frames = [], taskId = "") => ({ id, kind, source, message, stack: frames, ...(taskId ? { taskId } : {}), count, first: now() - firstAgo, last: now() - lastAgo, told: true });
  fs.writeFileSync(
    path.join(dataDir, "errors.json"),
    JSON.stringify({
      errors: [
        entry("d1a0c3e5f701", "route", "POST /api/runs/:id/push", "git push timed out after 60s", 3, 2 * DAY, 11 * 3600, stack("push (server/changes.js:412:13)", "async handle (server/index.js:1398:24)"), "t-241125-web-131-rate-limit"),
        entry("d1a0c3e5f702", "harness", "pull requests", "gh answered something that isn't JSON", 14, 5 * DAY, 30 * 3600, stack("ChildProcess.exithandler (node:child_process:430:5)", "checkPrs (server/harness.js:1006:21)")),
        entry("d1a0c3e5f703", "spawn", "Codex", "exit 2: error: unexpected argument '--sandbox' found", 2, 3 * DAY, 3 * DAY, [], "t-241127-format-money"),
        entry("d1a0c3e5f704", "rejection", "server", "connect ECONNREFUSED 127.0.0.1:6768", 1, 6 * DAY, 6 * DAY, stack("TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)", "boot (server/paseo.js:201:9)")),
      ],
    }),
  );
  const ev = (ago, taskId, name, agent, text, extra = {}) => JSON.stringify({ at: now() - ago, taskId, name, text, agent, ...extra });
  const H = 3600;
  fs.appendFileSync(
    path.join(dataDir, "tasks", "events.log"),
    [
      ev(6 * DAY, "t-241125-web-136-edge-images", "agent-error", "claude", "Claude failed: API Error: 529 overloaded. Bridge runs the turn again once Claude answers", { status: "retrying" }),
      ev(6 * DAY - 90, "t-241125-web-136-edge-images", "retried", "claude", "Retried automatically: Claude answers again (it had failed: API Error: 529 overloaded)", { auto: true }),
      ev(4 * DAY, "t-241125-web-131-rate-limit", "usage-limit", "claude", "You've hit your session limit · resets 5pm"),
      ev(4 * DAY - 5, "t-241125-web-131-rate-limit", "failover", "claude", "Switched from Claude to Cursor: Claude hit its usage limit", { to: "cursor" }),
      ev(3 * DAY, "t-241127-format-money", "agent-error", "codex", "Codex failed: stream disconnected before completion", { status: "retrying" }),
      ev(3 * DAY - 60, "t-241127-format-money", "retried", "codex", "Retried automatically: Codex answers again (it had failed: stream disconnected before completion)", { auto: true }),
      ev(2 * DAY, "t-241125-web-135-export-dedupe", "stuck", "cursor", "No output for 25 min since Bash (pnpm test --watch) came back"),
      ev(36 * H, "t-241127-react-native-079", "agent-error", "devin", "Devin failed: Authentication failed: that API key was rejected", { status: "agent-error" }),
      ev(30 * H, "t-241125-web-124-apple-pay", "stuck", "claude", "Bash (npm run e2e) has used no CPU for 16 min"),
      ev(20 * H, "t-241127-format-money", "agent-error", "codex", "Codex failed: 503 Service Unavailable. Bridge runs the turn again once Codex answers", { status: "retrying" }),
      ev(20 * H - 120, "t-241127-format-money", "relaunched", "codex", "Retried automatically: Codex answers again (it had failed: 503 Service Unavailable)", { auto: true }),
    ].join("\n") + "\n",
  );
}

/** Two app crash reports in the demo's home, as macOS writes them (.ips: a header line, then the report). */
function crashReports(h) {
  const dir = path.join(h, "Library", "Logs", "DiagnosticReports");
  fs.mkdirSync(dir, { recursive: true });
  const pad = (n) => String(n).padStart(2, "0");
  const ips = (ago, { type, signal, reason, frames }) => {
    const d = new Date((now() - ago) * 1000);
    const off = -d.getTimezoneOffset();
    const zone = `${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const images = [...new Set(frames.map((f) => f[0]))];
    const head = { app_name: "Bridge", timestamp: `${day} ${time}.00 ${zone}`, app_version: "2.2.0", bug_type: "309", os_version: "macOS 15.2 (24C101)", name: "Bridge" };
    const body = {
      procName: "Bridge",
      exception: { type, signal },
      ...(reason ? { asi: { "libswiftCore.dylib": [reason] } } : {}),
      faultingThread: 0,
      threads: [{ triggered: true, frames: frames.map(([image, symbol]) => ({ imageIndex: images.indexOf(image), symbol })) }],
      usedImages: images.map((name) => ({ name })),
    };
    const file = path.join(dir, `Bridge-${day}-${time.replace(/:/g, "")}.ips`);
    fs.writeFileSync(file, `${JSON.stringify(head)}\n${JSON.stringify(body, null, 2)}`);
    fs.utimesSync(file, d, d);
  };
  ips(2 * DAY + 4 * 3600, {
    type: "EXC_BREAKPOINT",
    signal: "SIGTRAP",
    reason: "Fatal error: Index out of range",
    frames: [["libswiftCore.dylib", "_assertionFailure(_:_:file:line:flags:)"], ["Bridge", "Transcript.rows(for:)"], ["Bridge", "ChatView.body.getter"], ["SwiftUI", "ViewGraph.updateOutputs(async:)"], ["AppKit", "-[NSView _layoutSubtreeIfNeededAndAllowTemporaryEngine:]"]],
  });
  ips(5 * DAY, {
    type: "EXC_BAD_ACCESS",
    signal: "SIGSEGV",
    reason: "",
    frames: [["libobjc.A.dylib", "objc_msgSend"], ["WebKit", "WebKit::WebPageProxy::close()"], ["Bridge", "BrowserTab.close()"], ["Bridge", "AppModel.closeTab(_:)"], ["SwiftUI", "ButtonAction.callAsFunction()"]],
  });
}

/**
 * The app's arguments for the demo: every walkthrough already seen
 * (Walkthrough.swift's tour ids), through UserDefaults' argument domain, so
 * the demo opens without them and nothing is saved over your own app's.
 * Settings › General › Restart walkthroughs still brings them back.
 */
const TOURS = ["home", "sessions", "schedules", "inbox", "memory", "compose", "chat"];
const appArgs = ["-walkthroughs.seen", `'(${TOURS.join(",")})'`];

module.exports = { TOURS, appArgs, REPO, terminal, changes, written, archive, seed, writeSessions, seedHome, plugins, pulls, linear, ports, stopServer, slack, usage, changelog, agents, upgrades, prActivity, mcp, git, history, vercel, incidents, granola, granolaNote, datadog, tokens, modal, modalApp, aws, permissions, stuck, watches, mac };
