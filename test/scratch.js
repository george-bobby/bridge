/**
 * What the end-to-end tests share: a scratch git repo, a scratch server on
 * its own port (started and stopped by its exact PID), a client for its API
 * and polls that wait on it.
 */

const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const SERVER = path.join(__dirname, "..", "server");

/** `fn`'s first truthy answer, polled every 150ms for up to `ms`. */
async function waitFor(fn, ms = 15000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Asserts `ok()` turns true within `ms`, checked every 25ms. */
async function until(what, ok, ms = 10000) {
  for (let i = 0; i < ms / 25 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok(), what);
}

/** `api(method, path, body)` against `base`: the JSON answer with its HTTP status. */
const client = (base) => async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

/** A server on `env` (its BRIDGE_PORT), once it answers; its stderr shows with BRIDGE_TEST_VERBOSE. */
async function startServer(env, ms = 10000) {
  const server = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.resume();
  server.stderr.on("data", (d) => process.env.BRIDGE_TEST_VERBOSE && process.stderr.write(d));
  const up = () => fetch(`http://127.0.0.1:${env.BRIDGE_PORT}/api/state`).then((r) => r.ok).catch(() => false);
  await waitFor(up, ms, "server up").catch(async (e) => {
    await stopServer(server);
    throw e;
  });
  return server;
}

/** Stops a server this test started, by its exact PID, once it has exited. */
const stopServer = (server) => (server && server.exitCode === null && server.signalCode === null ? new Promise((r) => (server.once("exit", r), server.kill("SIGTERM"))) : Promise.resolve());

/** A new repo in `dir` on main, with a committer and no signing. */
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]]) execFileSync("git", a, { cwd: dir, stdio: "ignore" });
}

module.exports = { waitFor, until, client, startServer, stopServer, initRepo };
