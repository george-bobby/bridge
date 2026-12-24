#!/usr/bin/env node
/**
 * A fake `vercel` CLI for the Vercel feed tests (BRIDGE_VERCEL): `vercel api`
 * on the login in the CLI's own auth.json under HOME, with the real CLI's
 * words for a refused token ("bad") and one whose renewal fails ("stale": the
 * CLI then deletes its login). Team corp enforces SAML SSO, and the login
 * hasn't signed in to it until auth.json says `"sso": ["corp"]`: with CI set
 * and no terminal the real CLI fails at once with its words; without, it would
 * open the browser, which a background read must never do. Team lab refuses
 * the login for another reason. Each run is logged to FAKE_LOG.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const a = process.argv.slice(2);
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `vercel ${a.join(" ")}\n`);
const fail = (msg) => {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
};
if (process.env.VERCEL_TOKEN) fail("VERCEL_TOKEN reached the CLI");
const data = process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support") : process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const auth = path.join(data, "com.vercel.cli", "auth.json");
let login;
try {
  login = JSON.parse(fs.readFileSync(auth, "utf8"));
} catch {
  // The real CLI starts a device login here; the feed must never get this far.
  fail("No existing credentials found. Starting login flow...");
}
if (login.token === "bad") fail("Not authorized (403)");
if (login.token === "stale") {
  fs.rmSync(auth);
  fail("The request is missing an authentication token (403)");
}
if (a[0] !== "api" || !a.includes("--non-interactive")) fail(`unexpected ${a.join(" ")}`);
const q = {};
for (let i = 0; i < a.length; i++) if (a[i] === "-q") {
  const [k, v] = a[i + 1].split("=");
  q[k] = v;
}
const out = (o) => process.stdout.write(JSON.stringify(o));
const d = (id) => ({ uid: id, name: "web", url: `${id}.vercel.app`, state: "READY", target: "production", created: 1_700_000_000_000 });
if (a[1] === "/v2/user") out({ user: { username: "alex", version: "northstar" } });
else if (a[1] === "/v2/teams") out({ teams: [{ id: "team_acme", slug: "acme", name: "Acme" }, { id: "team_corp", slug: "corp", name: "Corp" }, { id: "team_lab", slug: "lab", name: "Lab" }] });
else if (a[1] === "/v6/deployments" && q.teamId === "team_corp" && !(login.sso || []).includes("corp")) {
  if (!process.env.CI || process.stdin.isTTY) fail("opened a browser from a background read");
  fail("SAML re-authentication is required for corp scope, but the current environment is non-interactive so interactive authentication cannot be completed. Run `vercel login` in an interactive shell, or set VERCEL_TOKEN / pass `--token` with a token that is authorized for that scope.");
} else if (a[1] === "/v6/deployments" && q.teamId === "team_corp") out({ deployments: [d("dpl_corp")] });
else if (a[1] === "/v6/deployments" && q.teamId === "team_lab") fail("Not authorized: this team's plan doesn't allow API access (403)");
else if (a[1] === "/v6/deployments" && q.teamId === "team_acme") out({ deployments: [d("dpl_acme")] });
else fail(`unknown ${a.join(" ")}`);
