#!/usr/bin/env node
/**
 * `npm run demo`: a second server with a fictional team in it, so you can try
 * Bridge without GitHub, Linear or a repo. Its data lives in a temp folder and
 * is rebuilt on every start; any session you continue runs the stub agent from
 * test/, which costs nothing.
 *
 *   npm run demo                       server on :4420
 *   then the app command it prints     the app against it, walkthroughs off
 */

const os = require("os");
const path = require("path");

// Its own folder, never BRIDGE_DATA_DIR: seeding wipes it.
const dataDir = process.env.BRIDGE_DEMO_DIR || path.join(os.tmpdir(), "bridge-demo");
Object.assign(process.env, {
  BRIDGE_DEMO: "1",
  BRIDGE_DATA_DIR: dataDir,
  BRIDGE_PORT: process.env.BRIDGE_PORT || "4420",
  BRIDGE_ENV_FILE: path.join(dataDir, "none.env"),
  CLAUDE_BIN: path.join(__dirname, "..", "test", "stub.js"),
  // Every agent a demo chat runs on is the stub: answering its Cursor chats' questions costs nothing either.
  CODEX_BIN: path.join(__dirname, "..", "test", "stub.js"),
  CURSOR_AGENT_BIN: path.join(__dirname, "..", "test", "stub.js"),
  DEVIN_BIN: path.join(__dirname, "..", "test", "stub.js"),
  // The fictional team's, never yours from the environment it starts in.
  SLACK_USER_NAME: "Alex Rivera",
});

const demo = require("../server/demo");
demo.seed(dataDir);
require("../server");
setTimeout(() => demo.writeSessions(dataDir), 300);
console.log(`demo data in ${dataDir}`);
console.log(`open the app against it:  BRIDGE_PORT=${process.env.BRIDGE_PORT} ~/Applications/Bridge.app/Contents/MacOS/Bridge ${demo.appArgs.join(" ")}`);
