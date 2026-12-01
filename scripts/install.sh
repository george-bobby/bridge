#!/usr/bin/env bash
#
# Set the project up on this machine: run the dashboard under launchd, so it
# is always there to paste a Slack link into. Nothing here watches Slack or
# runs on a timer. Every run is one you start.
#
#   ./scripts/install.sh            start the dashboard under launchd
#   ./scripts/install.sh start      the same
#   ./scripts/install.sh stop       stop the dashboard
#   ./scripts/install.sh uninstall  remove the launchd job (project files left alone)
#
set -euo pipefail

# The app runs this from a login shell that never reads .zshrc, so mise's node isn't on PATH.
command -v node >/dev/null || export PATH="$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"

# This script lives in scripts/; the project it installs is one level up.
PROJ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS="$PROJ/scripts"

if [[ ! -f "$PROJ/.env" ]]; then
  echo "error: no .env — run: cp .env.example .env && \$EDITOR .env" >&2
  exit 1
fi

# Read .env with the dashboard's own parser rather than sourcing it: a value
# that's fine for node (parentheses, spaces) is a syntax error to the shell.
# An exported variable still wins, as it does in server/env.js.
envval() { node -e 'const fs=require("fs");const m=fs.readFileSync(process.argv[1],"utf8").match(new RegExp("^\\s*(?:export\\s+)?"+process.argv[2]+"\\s*=\\s*[\"\x27]?([^\"\x27#\\s]*)","m"));process.stdout.write(m?m[1]:"")' "$PROJ/.env" "$1"; }
: "${LAUNCHD_LABEL:=$(envval LAUNCHD_LABEL)}"
: "${BRIDGE_PORT:=$(envval BRIDGE_PORT)}"

LABEL="${LAUNCHD_LABEL:-local.bridge}"
DASH_LABEL="$LABEL.dashboard"
DASH_PLIST_SRC="$SCRIPTS/launchd.plist"
DASH_PLIST_DST="$HOME/Library/LaunchAgents/$DASH_LABEL.plist"
PORT="${BRIDGE_PORT:-4319}"

# `launchctl bootout` returns before the job is actually gone — if it's busy
# the teardown outlives the command, and the bootstrap that follows dies with
# "5: Input/output error", leaving NOTHING loaded. Wait for the service to
# really disappear, then bootstrap with a few retries.
bootout_wait() {
  local label="$1"
  launchctl bootout "gui/$UID/$label" 2>/dev/null || true
  for _ in $(seq 1 40); do
    launchctl print "gui/$UID/$label" >/dev/null 2>&1 || break
    sleep 0.25
  done
}

reload_job() {
  local label="$1" plist="$2"
  bootout_wait "$label"
  for _ in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$UID" "$plist" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  echo "error: could not bootstrap $label" >&2
  launchctl bootstrap "gui/$UID" "$plist"  # run once more, unmuted, for the real message
}

dashboard_start() {
  [[ -f "$DASH_PLIST_SRC" ]] || { echo "error: missing $DASH_PLIST_SRC" >&2; exit 1; }
  mkdir -p "$HOME/Library/LaunchAgents" "$PROJ/logs"

  # launchd runs jobs with a near-empty PATH, so resolve node here. Ask node
  # itself for its binary rather than following the symlink: a version-manager
  # shim (mise, asdf) is a link to the manager, so its realpath is `mise`, and
  # launchd would run `mise server/index.js` instead of node.
  command -v node >/dev/null || { echo "error: node not found in PATH" >&2; exit 1; }
  NODE_BIN="$(node -p 'process.execPath')"
  [[ -x "$NODE_BIN" ]] || { echo "error: could not resolve the node binary (got '$NODE_BIN')" >&2; exit 1; }

  # Stop the old dashboard job BEFORE freeing the port — under KeepAlive it
  # would just respawn onto the port we're about to clear.
  bootout_wait "$DASH_LABEL"

  # Anything still holding the port — typically a `node server` you started
  # by hand — would make the new job crash-loop against EADDRINUSE under
  # KeepAlive. Hand the port over instead.
  if OLD_PIDS="$(lsof -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null)" && [[ -n "$OLD_PIDS" ]]; then
    echo "port $PORT was held by pid(s) $(echo "$OLD_PIDS" | tr '\n' ' ')— stopping, launchd takes over."
    kill $OLD_PIDS 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      lsof -t -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break
      sleep 0.3
    done
    kill -9 $OLD_PIDS 2>/dev/null || true
  fi

  sed -e "s|__PROJ__|$PROJ|g" \
      -e "s|__LABEL__|$LABEL|g" \
      -e "s|__NODE__|$NODE_BIN|g" \
      -e "s|__PORT__|$PORT|g" \
      "$DASH_PLIST_SRC" >"$DASH_PLIST_DST"

  reload_job "$DASH_LABEL" "$DASH_PLIST_DST"

  # KeepAlive means "running" is the steady state, so a port that never opens is
  # a real failure worth surfacing now rather than at first use.
  for _ in $(seq 1 20); do
    curl -fs -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/api/state" 2>/dev/null && DASH_UP=1 && break
    sleep 0.5
  done
  return 0
}

dashboard_stop() {
  launchctl bootout "gui/$UID/$DASH_LABEL" 2>/dev/null || true
  [[ -f "$DASH_PLIST_DST" ]] && rm "$DASH_PLIST_DST" && echo "removed $DASH_PLIST_DST"
  return 0
}

case "${1:-}" in
  start | "")
    dashboard_start
    echo
    if [[ "${DASH_UP:-}" == "1" ]]; then
      echo "server on http://localhost:$PORT — open the Bridge app (npm run app builds it)."
    else
      echo "loaded $DASH_LABEL — but nothing is answering on port $PORT yet."
      echo "  check:  tail $PROJ/logs/dashboard.err.log"
    fi
    echo "  logs:   $PROJ/logs/dashboard.{out,err}.log"
    echo "  stop:   npm stop"
    ;;
  stop)
    dashboard_stop
    echo "dashboard stopped."
    ;;
  uninstall)
    dashboard_stop
    echo "done — project files untouched at $PROJ"
    ;;
  *)
    echo "error: unknown command '$1'" >&2
    echo "usage: ./scripts/install.sh [start|stop|uninstall]" >&2
    exit 2
    ;;
esac
