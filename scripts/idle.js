#!/usr/bin/env node
/**
 * Wait until Bridge's server can restart without cutting off a turn: what
 * `npm start`/`npm restart` (scripts/install.sh) and Check for Updates
 * (scripts/update.sh) run before restarting it. While it waits, the server
 * holds every new turn and keeps them for the next server (server/restart.js);
 * this asks again every second to keep that hold, prints what it's waiting
 * on, and exits 0 once nothing runs, at the server's bound, or at once with
 * --now. Exits 1 when the restart is called off in the app; ^C calls it off
 * and lets the held turns go. No server answering: nothing to wait for.
 *
 *   node scripts/idle.js <port> [--now]
 *
 * Run inside a Bridge session (BRIDGE_TASK_ID), it doesn't wait for that
 * session's own turn.
 */

const port = Number(process.argv[2]) || 4319;
const now = process.argv.includes("--now");
const base = `http://127.0.0.1:${port}/api/restart`;

async function call(method, body) {
  const r = await fetch(base, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

const down = (e) => e && e.cause && ["ECONNREFUSED", "ECONNRESET"].includes(e.cause.code);
const names = (plan) => plan.waiting.map((w) => `${w.title}${w.awaiting ? " (asking you)" : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let sent = false;
let asked = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (sent) await call("DELETE").catch(() => {});
    console.log("restart called off: held turns start now");
    process.exit(130);
  });
}

(async () => {
  let shown = "";
  let failingSince = 0;
  for (;;) {
    let plan;
    try {
      sent = true;
      ({ plan } = await call("POST", { hold: true, now, renew: asked, except: process.env.BRIDGE_TASK_ID || "" }));
      failingSince = 0;
    } catch (e) {
      // Down (or gone mid-wait): nothing left to cut off. A busy one gets a while.
      if (down(e) || (failingSince && Date.now() - failingSince > 30000)) return process.exit(0);
      failingSince = failingSince || Date.now();
      await sleep(1000);
      continue;
    }
    if (!plan) {
      console.log("restart called off in Bridge: the server keeps running");
      return process.exit(1);
    }
    asked = true;
    const list = names(plan);
    if (plan.ready) {
      const cut = list.length ? `, cutting off ${list.join(", ")}` : "";
      console.log(plan.forced ? `restarting now${cut}` : list.length ? `waited ${Math.round((plan.deadline - plan.since) / 60000)} min: restarting anyway${cut}` : "no turn running: restarting");
      return process.exit(0);
    }
    if (list.join("\n") !== shown) {
      shown = list.join("\n");
      const left = Math.max(1, Math.round((plan.deadline - Date.now()) / 60000));
      console.log(`waiting for ${list.length === 1 ? "a turn" : `${list.length} turns`} to end before restarting (new turns wait for it; restarts anyway in ${left} min, --now to restart at once, ^C to call it off):`);
      for (const n of list) console.log(`  - ${n}`);
    }
    await sleep(1000);
  }
})();
