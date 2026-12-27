#!/usr/bin/env node
/**
 * RTK's Cursor hook (`rtk hook cursor`) without its "ask". RTK answers "ask"
 * for every rewrite of a command Cursor's allowlist doesn't name, and Cursor
 * then must ask you: a headless run (every Cursor session Bridge starts, even
 * with --force) can't, so it refuses the command. Without a permission Cursor
 * takes RTK's rewrite and decides by its own rules, as with no hook at all.
 * server/tokens.js puts this in ~/.cursor/hooks.json in place of RTK's entry.
 *
 * Fails open: anything unexpected prints `{}`, and the command runs as written.
 */

const { spawnSync } = require("child_process");

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  let out = {};
  try {
    const r = spawnSync("rtk", ["hook", "cursor"], { input: raw, encoding: "utf8", timeout: 8000 });
    out = JSON.parse(r.stdout || "{}");
    if (out.permission === "ask") delete out.permission;
  } catch {
    out = {};
  }
  process.stdout.write(JSON.stringify(out));
});
