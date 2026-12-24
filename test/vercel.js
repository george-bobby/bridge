#!/usr/bin/env node
/**
 * A fake `vercel` CLI for the Vercel feed tests (BRIDGE_VERCEL): `vercel api`
 * on the login in the CLI's own auth.json under HOME, with the real CLI's
 * words for a refused token ("bad"), one whose renewal fails ("stale": the
 * CLI then deletes its login) and a team that enforces SAML (corp). Each run
 * is logged to FAKE_LOG.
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
else if (a[1] === "/v2/teams") out({ teams: [{ id: "team_acme", slug: "acme", name: "Acme" }, { id: "team_corp", slug: "corp", name: "Corp" }] });
else if (a[1] === "/v6/deployments" && q.teamId === "team_corp") fail('Not authorized: Trying to access resource under scope "corp". You must re-authenticate to this scope or use a token with access to this scope. (403)');
else if (a[1] === "/v6/deployments" && q.teamId === "team_acme") out({ deployments: [d("dpl_acme")] });
else fail(`unknown ${a.join(" ")}`);
