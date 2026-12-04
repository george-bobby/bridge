#!/usr/bin/env bash
#
# Leave one Bridge.app known to macOS: the installed one.
#
#   ./scripts/register.sh <installed Bridge.app>
#
# LaunchServices remembers every bundle it has seen (each build in dist/, a
# worktree's, an update's temp copy, an old DMG install), and they all share
# the bundle id local.bridge.app. Each shows as its own "Bridge" in System
# Settings › Menu Bar, and a notification click opens whichever copy macOS
# picks, often an old one. This unregisters every other copy and registers the
# given app. A copy still on disk in /Applications is named: Spotlight would
# register it again, so it should be deleted.

set -uo pipefail

APP="${1:?usage: register.sh <installed Bridge.app>}"
LSR=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
[[ -x "$LSR" ]] || exit 0
real() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "$1"; }
KEEP="$(real "$APP")"

"$LSR" -dump 2>/dev/null \
  | awk '/^-{10,}/ { p = "" }
         /^path:/ { sub(/^path: +/, ""); sub(/ \(0x[0-9a-f]+\)$/, ""); p = $0 }
         /^identifier: +local\.bridge\.app$/ { if (p != "") print p }' \
  | sort -u \
  | while IFS= read -r p; do
      [[ "$(real "$p")" == "$KEEP" ]] && continue
      "$LSR" -u "$p" >/dev/null 2>&1
      [[ "$p" == /Applications/* && -d "$p" ]] && echo "warning: an older Bridge is still at $p: delete it, or notifications may open it"
    done
"$LSR" -f -R "$APP" >/dev/null 2>&1
echo "registered $APP as the only Bridge.app"
