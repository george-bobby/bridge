// Claude's usage answer: enterprise seats publish spend (used vs a monthly
// cap) instead of rate windows; the parser turns either into the windows and
// details the Usage page renders. Payloads here are fictional.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-usage-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const { claudeResult } = require("../server/usage");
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
  assert.ok(r.details.some((d) => d.label === "Spend" && d.value === "$62.50 of $500.00"));
});

test("a cap missing from spend falls back to extra_usage's monthly_limit, computed pct", () => {
  const r = claudeResult(
    { extra_usage: { is_enabled: true, monthly_limit: 100000, used_credits: 25000, currency: "USD", decimal_places: 2 } },
    creds,
    profile,
  );
  const w = r.windows.find((x) => x.id === "spend");
  assert.equal(w.usedPct, 25);
  assert.ok(r.details.some((d) => d.value === "$250.00 of $1,000.00"));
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
