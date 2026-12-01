#!/usr/bin/env bash
#
# Run the Bridge server under launchd (KeepAlive), so it is up whenever the
# app is and comes back after Settings' restart or a crash.
#
#   ./scripts/install.sh            start (or restart) the server under launchd
#   ./scripts/install.sh start      the same (npm start, npm restart); a running
#                                   server restarts once no turn is running
#   ./scripts/install.sh start --now   restart without waiting, cutting off turns
#   ./scripts/install.sh stop       stop it at once and remove the launchd job
#                                   (project files left alone)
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

CMD="${1:-start}"
NOW=0
for a in "${@:2}"; do
  case "$a" in
    --now) NOW=1 ;;
    *) echo "error: unknown option '$a'" >&2; exit 2 ;;
  esac
done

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

# Nothing else trims the logs: one past 5 MB moves to <name>.1 (replacing the
# last) while the server is down, and the new one starts empty.
rotate_logs() {
  local f
  for f in "$PROJ"/logs/*.log; do
    [[ -f "$f" ]] || continue
    if (( $(wc -c <"$f") > 5 * 1024 * 1024 )); then mv -f "$f" "$f.1"; fi
  done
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

  # Node runs under Bridge.app's BridgeServer (app/Sources/Server), so macOS's
  # privacy prompts and lists (Screen Recording, Accessibility, Files and
  # Folders) name Bridge, not node, for the server and every session it starts.
  # BRIDGE_APP is the app that asked (the app, update.sh); before the app is
  # built, or while its launcher won't run, node runs on its own. A browser
  # download's quarantine flag is skipped: Gatekeeper would stop it with a dialog.
  LAUNCHER=""
  for app in "${BRIDGE_APP:-}" "$HOME/Applications/Bridge.app" /Applications/Bridge.app; do
    [[ -n "$app" && -x "$app/Contents/MacOS/BridgeServer" ]] || continue
    xattr -p com.apple.quarantine "$app/Contents/MacOS/BridgeServer" >/dev/null 2>&1 && continue
    if "$app/Contents/MacOS/BridgeServer" --check 2>/dev/null; then LAUNCHER="$app/Contents/MacOS/BridgeServer"; break; fi
  done
  LAUNCH_SED=(-e "s|__LAUNCHER__|$LAUNCHER|g")
  [[ -n "$LAUNCHER" ]] || LAUNCH_SED=(-e "/__LAUNCHER__/d")

  # A server that's up restarts once no turn is running: scripts/idle.js
  # holds new turns for the next server and says what it waits on (--now
  # doesn't wait; ^C or Cancel in the app calls it off).
  local idle=("$PORT")
  (( NOW )) && idle+=(--now)
  node "$SCRIPTS/idle.js" "${idle[@]}" || exit $?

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

  rotate_logs

  sed "${LAUNCH_SED[@]}" \
      -e "s|__PROJ__|$PROJ|g" \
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

case "$CMD" in
  start)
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
  *)
    echo "error: unknown command '$CMD'" >&2
    echo "usage: ./scripts/install.sh [start [--now]|stop]" >&2
    exit 2
    ;;
esac
