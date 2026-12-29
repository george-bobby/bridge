#!/usr/bin/env node
/**
 * A fake Anthropic API for the end-to-end tests (test/rig.js): Claude Code's
 * base URL, listing the stub's opus in a 1M window and answering the HEAD
 * agents.answers sends to check that Claude is back, each one appended to
 * the log file. While the down file exists (test/stub.js's $STUB_DOWN) that
 * check gets no answer. A process of its own, so it answers while the test
 * waits on a spawnSync (bin/bridge spawn checks a Claude model against it).
 *
 *   node test/anthropic.js <port> <down file> <log file>
 */
const fs = require("fs");
const http = require("http");

const [port, down, log] = process.argv.slice(2);
http
  .createServer((req, res) => {
    if (req.method === "HEAD") fs.appendFileSync(log, "HEAD\n");
    if (req.method === "HEAD" && fs.existsSync(down)) return req.socket.destroy();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify({ data: [{ id: "claude-opus-stub", display_name: "Opus (stub)", max_input_tokens: 1000000 }] }));
  })
  .listen(Number(port), "127.0.0.1", () => process.stdout.write("up\n"));
