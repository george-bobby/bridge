// Claude's usage answer: enterprise seats publish spend (used vs a monthly
// cap) instead of rate windows; the parser turns either into the windows and
// details the Usage page renders. Devin's comes from the account status its
// CLI caches, a protobuf laid out as recorded from a real cache (fields the
// parser skips included). Payloads here are fictional.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-usage-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
process.env.HOME = tmp;
const { claudeResult, cursorResult, devin, devinResult } = require("../server/usage");
const { formatUsage } = require("../bin/bridge");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const creds = { subscriptionType: "enterprise", rateLimitTier: "tier_5x" };
const profile = { account: { email: "alex@acme.dev" } };

test("an enterprise seat with spend and no cap shows what it spent this cycle", () => {
  const r = claudeResult(
    {
      five_hour: null,
      seven_day: null,
      limits: [],
      extra_usage: { is_enabled: true, monthly_limit: null, used_credits: 12345, currency: "USD", decimal_places: 2 },
      spend: { used: { amount_minor: 12345, currency: "USD", exponent: 2 }, limit: null, percent: 0, enabled: true },
    },
    creds,
    profile,
  );
  assert.equal(r.plan, "Enterprise 5x");
  assert.equal(r.account, "alex@acme.dev");
  assert.deepEqual(r.windows, []);
  assert.deepEqual(r.details, [
    { label: "Extra usage", value: "Enabled" },
    { label: "Spend", value: "$123.45 this cycle, no spend limit" },
  ]);
});

test("a monthly cap turns spend into a Monthly spend window", () => {
  const r = claudeResult(
    {
      extra_usage: { is_enabled: true, monthly_limit: 50000, used_credits: 6250, currency: "USD", decimal_places: 2 },
      spend: { used: { amount_minor: 6250, currency: "USD", exponent: 2 }, limit: { amount_minor: 50000, currency: "USD", exponent: 2 }, percent: 12.5, enabled: true },
    },
    creds,
    profile,
  );
  const w = r.windows.find((x) => x.id === "spend");
  assert.equal(w.label, "Monthly spend");
  assert.equal(w.usedPct, 12.5);
  assert.equal(w.resetsAt, null);
  assert.equal(w.amount, "$62.50 of $500.00", "what the percent is of, beside it");
  assert.deepEqual(r.details, [{ label: "Extra usage", value: "Enabled" }], "no Spend row repeating the window");
});

test("a cap missing from spend falls back to extra_usage's monthly_limit, computed pct", () => {
  const r = claudeResult(
    { extra_usage: { is_enabled: true, monthly_limit: 100000, used_credits: 25000, currency: "USD", decimal_places: 2 } },
    creds,
    profile,
  );
  const w = r.windows.find((x) => x.id === "spend");
  assert.equal(w.usedPct, 25);
  assert.equal(w.amount, "$250.00 of $1,000.00");
});

test("rate windows still parse, and no spend means no Spend line", () => {
  const resets = "2027-01-05T00:00:00Z";
  const r = claudeResult(
    {
      five_hour: { utilization: 42, resets_at: resets },
      seven_day: { utilization: 10, resets_at: resets },
      seven_day_opus: { utilization: 5, resets_at: resets },
      limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Sonnet" } }, percent: 30, resets_at: resets }],
      extra_usage: { is_enabled: false },
    },
    { subscriptionType: "max", rateLimitTier: "tier_20x" },
    profile,
  );
  assert.equal(r.plan, "Max 20x");
  assert.deepEqual(
    r.windows.map((w) => [w.id, w.usedPct]),
    [
      ["session", 42],
      ["weekly", 10],
      ["weekly-opus", 5],
      ["weekly-sonnet", 30],
    ],
  );
  assert.equal(r.windows[0].resetsAt, Date.parse(resets));
  assert.deepEqual(r.details, [{ label: "Extra usage", value: "Disabled" }]);
});

/* ---------------------------------------------------------------- Cursor */

const cursorMe = { userId: "user-1", email: "alex@acme.dev", teamName: "Acme", isEnterpriseUser: true };
const cursorPeriod = { json: { billingCycleStart: 1000, billingCycleEnd: 2000 } };
const cursorPlan = { json: {} };
const cursorGrants = { json: {} };

test("Cursor: pooled plans use total cycle usage, not the on-demand subtotal", () => {
  const team = {
    json: {
      subscriptionCycleStart: "1796083200000",
      nextCycleStart: "1798761600000",
      teamMemberSpend: [{ userId: "user-1", spendCents: 14567, overallSpendCents: 31263, effectivePerUserLimitDollars: 2000 }],
    },
  };
  const r = cursorResult(cursorMe, cursorPeriod, cursorPlan, team, cursorGrants);
  assert.equal(r.windows.length, 1);
  assert.equal(r.windows[0].amount, "$312.63 of $2,000.00");
  assert.equal(r.windows[0].usedPct, 15.6315);
});

test("Cursor: per-member plans add included and on-demand usage when no total is published", () => {
  const team = {
    json: {
      teamMemberSpend: [{ email: "alex@acme.dev", includedSpendCents: 10000, spendCents: 2500, effectivePerUserLimitDollars: 500 }],
    },
  };
  const r = cursorResult(cursorMe, cursorPeriod, cursorPlan, team, cursorGrants);
  assert.equal(r.windows[0].amount, "$125.00 of $500.00");
  assert.equal(r.windows[0].usedPct, 25);
});

test("bridge usage prints every agent's plan windows and labels cached failures stale", () => {
  const providers = [
    { id: "claude", label: "Claude", status: "ok", windows: [{ id: "spend", short: "mo", usedPct: 87 }] },
    { id: "codex", label: "Codex", status: "ok", windows: [{ short: "5h", usedPct: 6 }, { short: "wk", usedPct: 47 }] },
    { id: "cursor", label: "Cursor", status: "ok", windows: [{ short: "mo", usedPct: 16 }] },
    { id: "devin", label: "Devin", status: "ok", windows: [{ short: "mo", usedPct: 90 }], stale: "request failed", fetchedAt: Date.now() - 5 * 60_000 },
  ];
  assert.deepEqual(formatUsage({ providers }), [
    "Claude: mo 87%",
    "Codex: 5h 6% · wk 47%",
    "Cursor: mo 16%",
    "Devin: mo 90% · stale (last read 5m ago)",
  ]);
  assert.deepEqual(formatUsage({ providers: [{ id: "devin", label: "Devin", status: "ok", windows: [{ short: "mo", usedPct: null }] }] }), ["Devin: mo —"]);
  assert.deepEqual(
    formatUsage({ providers: [{ id: "devin", label: "Devin", status: "ok", windows: [], details: [{ label: "Plan usage", value: "12.50 ACUs this cycle, no limit", info: true }] }] }),
    ["Devin: 12.50 ACUs this cycle, no limit"],
  );
  assert.deepEqual(formatUsage({ providers: [{ id: "devin", label: "Devin", status: "ok", windows: [], stale: "request failed" }] }), ["Devin: no published usage · stale"]);
});

/* ---------------------------------------------------------------- Devin */

const varint = (n) => {
  const out = [];
  for (; n >= 128; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return Buffer.from([...out, n]);
};
const field = (n, wire, body) => Buffer.concat([varint(n * 8 + wire), wire === 2 ? varint(body.length) : Buffer.alloc(0), body]);
const msg = (n, ...parts) => field(n, 2, Buffer.concat(parts));
const str = (n, s) => field(n, 2, Buffer.from(s));
const num = (n, v) => field(n, 0, v === -1 ? Buffer.from([255, 255, 255, 255, 255, 255, 255, 255, 255, 1]) : varint(v));
const dbl = (n, v) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v);
  return field(n, 1, b);
};
const flt = (n, v) => {
  const b = Buffer.alloc(4);
  b.writeFloatLE(v);
  return field(n, 5, b);
};
const secs = (iso) => Date.parse(iso) / 1000;

/** The CLI's user_status cache: UserStatus with its plan_status (13). */
function devinCache({ used, limit, fetched = "2026-12-24T18:29:00Z", start = "2026-09-04T08:00:00Z" }) {
  const status = Buffer.concat([
    num(1, 1),
    str(3, "Alex Rivera"),
    str(5, "devin-team$account-0000"),
    num(6, 2),
    str(7, "alex@acme.dev"),
    num(10, 12),
    msg(
      13,
      msg(1, num(1, 12), str(2, "Cognition Platform (Enterprise)"), num(9, -1), msg(33, num(1, 1), str(5, "acme.devinenterprise.com"), str(8, "Acme"))),
      msg(2, num(1, secs(start))),
      msg(3, num(1, secs("2027-09-04T08:00:00Z"))),
      num(8, -1),
      ...(used == null ? [] : [dbl(19, used)]),
      ...(limit == null ? [] : [dbl(20, limit), dbl(23, limit)]),
    ),
    msg(32, str(32, "none"), str(35, "10.0.0.0/8")),
    msg(33, msg(1, str(1, "Claude Opus 5.5 Medium"), flt(3, 45), str(22, "claude-opus-5-5-medium"))),
  ]);
  return { version: 1, identity_digest: "0000", fetched_at_secs: secs(fetched), payload: status.toString("base64") };
}

test("Devin: the month's ACUs against the limit, resetting on plan_start's day and hour", () => {
  const r = devinResult(devinCache({ used: 388.97, limit: 1500 }), Date.parse("2026-12-24T18:30:00Z"));
  assert.equal(r.plan, "Enterprise", "of Cognition Platform (Enterprise)");
  assert.equal(r.account, "alex@acme.dev");
  assert.equal(r.fetchedAt, Date.parse("2026-12-24T18:29:00Z"));
  assert.equal(r.windows.length, 1);
  const w = r.windows[0];
  assert.equal(w.label, "Monthly ACUs");
  assert.equal(Math.round(w.usedPct), 26, "the CLI's /usage: 388.97 of 1500.00 ACUs · 26% used");
  assert.equal(w.resetsAt, Date.parse("2027-01-04T08:00:00Z"));
  assert.equal(w.duration, 31 * 86400);
  assert.equal(w.amount, "388.97 of 1,500.00 ACUs");
  assert.deepEqual(r.details, [], "no row repeating the window");
});

test("Devin: on Jan 1 the cycle from Dec 4 still runs, to Jan 4 at plan_start's hour", () => {
  const r = devinResult(devinCache({ used: 1490.91, limit: 1500, fetched: "2027-01-01T09:07:00Z" }), Date.parse("2027-01-01T09:10:00Z"));
  assert.equal(Math.round(r.windows[0].usedPct), 99, "Devin's dashboard: 1,490 / 1,500 (99%) since Dec 4");
  assert.equal(r.windows[0].resetsAt, Date.parse("2027-01-04T08:00:00Z"));
  assert.equal(r.windows[0].duration, 31 * 86400);
});

test("Devin: before plan_start's hour on its day, the old cycle still runs", () => {
  const r = devinResult(devinCache({ used: 1200, limit: 1500, fetched: "2027-01-04T06:00:00Z" }), Date.parse("2027-01-04T07:00:00Z"));
  assert.equal(r.windows[0].usedPct, 80);
  assert.equal(r.windows[0].resetsAt, Date.parse("2027-01-04T08:00:00Z"));
});

test("Devin: a cache from before the reset shows the new cycle without a figure", () => {
  const r = devinResult(devinCache({ used: 1200, limit: 1500, fetched: "2027-01-03T22:00:00Z" }), Date.parse("2027-01-05T10:00:00Z"));
  assert.equal(r.windows[0].usedPct, null);
  assert.equal(r.windows[0].resetsAt, Date.parse("2027-02-04T08:00:00Z"));
  assert.deepEqual(r.details, [{ label: "Plan usage", value: "Devin hasn't run since this cycle began", info: true }]);
});

test("Devin: a plan_start on the 31st resets on a shorter month's last day", () => {
  const cache = devinCache({ used: 100, limit: 1500, fetched: "2027-02-10T00:00:00Z", start: "2026-08-31T08:00:00Z" });
  const feb = devinResult(cache, Date.parse("2027-02-10T00:00:00Z")).windows[0];
  assert.equal(feb.resetsAt, Date.parse("2027-02-28T08:00:00Z"), "Jan 31 to Feb 28");
  assert.equal(feb.duration, 28 * 86400);
  const mar = devinResult(cache, Date.parse("2027-03-01T00:00:00Z")).windows[0];
  assert.equal(mar.resetsAt, Date.parse("2027-03-31T08:00:00Z"), "Feb 28 to Mar 31, back on the 31st");
  assert.equal(mar.duration, 31 * 86400);
});

test("Devin: no ACU limit is a note with the month's ACUs, no window", () => {
  const r = devinResult(devinCache({ used: 12.5 }), Date.parse("2026-12-24T18:30:00Z"));
  assert.deepEqual(r.windows, []);
  assert.deepEqual(r.details, [{ label: "Plan usage", value: "12.50 ACUs this cycle, no limit", info: true }]);
});

test("Devin: reads the newest of the CLI's caches, and says so when there is none", async () => {
  assert.equal((await devin()).status, "unavailable");
  const dir = path.join(tmp, ".cache/devin/cli");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "user_status.aaaa.bin"), JSON.stringify(devinCache({ used: 100, limit: 1000, fetched: "2026-12-24T18:29:00Z" })));
  fs.writeFileSync(path.join(dir, "user_status.bbbb.bin"), JSON.stringify(devinCache({ used: 150, limit: 1000, fetched: "2026-12-24T18:00:00Z" })));
  fs.writeFileSync(path.join(dir, "managed_plugins.aaaa.bin"), "{}");
  const r = await devin();
  assert.equal(r.status, "ok");
  assert.equal(r.fetchedAt, Date.parse("2026-12-24T18:29:00Z"));
});
