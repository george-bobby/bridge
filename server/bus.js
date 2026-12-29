/**
 * Tiny server-sent-events bus: the app holds one stream (GET /api/events) and
 * the server pushes one named event per thing that changed, so nothing polls.
 */

const { json } = require("./text");

const clients = new Set();
const listeners = new Set();
const idle = new Set(); // told when the last app stream closes
const MAX_BUFFERED = 16e6;

function subscribe(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  clients.add(res);

  // Proxies and sleeping laptops drop idle streams silently; a comment every
  // 20s keeps the connection warm and lets the app notice a dead one.
  const ping = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      /* the close handler below cleans up */
    }
  }, 20000);

  const close = () => {
    clearInterval(ping);
    if (clients.delete(res) && !clients.size) for (const fn of idle) fn();
  };
  req.on("close", close);
  req.on("error", close);
  res.on("error", close);
}

/** `fn()` each time the last app stream closes: the app quit, crashed or lost the server. */
function onIdle(fn) {
  idle.add(fn);
  return () => idle.delete(fn);
}

/** Every event as it is broadcast, in this process (the browser Inbox's stream, server/mobile.js). */
function listen(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function broadcast(event, data) {
  for (const fn of listeners) {
    try {
      fn(event, data);
    } catch {}
  }
  if (!clients.size) return;
  const frame = `event: ${event}\ndata: ${json(data)}\n\n`;
  for (const res of clients) {
    if (res.writableLength > MAX_BUFFERED) {
      clients.delete(res);
      res.destroy();
      continue;
    }
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

/** The chat list changed: every chat's summary, as the sidebar shows it. */
const runsChanged = () => broadcast("runs", { runs: require("./store").listRunSummaries() });

module.exports = { subscribe, broadcast, runsChanged, listen, onIdle };
