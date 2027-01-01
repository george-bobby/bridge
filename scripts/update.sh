#!/usr/bin/env bash
#
# Bring this Bridge up to date and reopen it: the clone fast-forwards to
# origin's main (past the latest release: a merge that changes only the
# server makes none), the app becomes the latest release (the DMG's app on a
# downloaded install, a rebuild from the clone on a source build), and the
# server restarts when what it runs changed (in those commits, or on disk
# since it started), only once no turn is running (scripts/idle.js).
#
#   ./scripts/update.sh           the whole run, in the foreground
#   ./scripts/update.sh plan      print the same decisions as JSON; nothing moves
#   ./scripts/update.sh --detach  the run in the background on its own
#                                 process group, so it survives the server
#                                 restart it performs; logs/update.log
#
# Env: BRIDGE_ROOT (the checkout to work on; default this repo — point it at
# the main checkout to run a worktree's copy of this script against it),
# BRIDGE_PORT (the server to check and restart; default .env's, then 4319),
# LAUNCHD_LABEL (the dashboard job's name; default .env's, then local.bridge),
# BRIDGE_APP_DST (where the app installs; default ~/Applications/Bridge.app),
# BRIDGE_APP_PID (a running Bridge.app to wait out before `open`; the app
# passes its own pid and exits when it reads "step reopen"),
# BRIDGE_RELEASES_URL (the latest-release JSON; default the GitHub API for
# origin's repo, read as gh's active account), BRIDGE_GH (the gh to ask;
# the tests' fake), BRIDGE_UPDATE_TAG / BRIDGE_UPDATE_HEAD /
# BRIDGE_UPDATE_RESTART (the release, checkout head and restart the user confirmed from `plan`; the run stops before touching
# anything if a fresh plan disagrees).
#
# "step <name>" lines mark the phases for the app's progress label.

set -uo pipefail
# A reader that goes away mid-run (the app quitting on "step reopen") must not
# take the script down with a SIGPIPE.
trap '' PIPE
# The app runs this from a login shell that never reads .zshrc, so mise's node isn't on PATH.
command -v node >/dev/null || export PATH="$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BRIDGE_ROOT:-$(cd "$HERE/.." && pwd)}"
LOG="$ROOT/logs/update.log"
APP_DST="${BRIDGE_APP_DST:-$HOME/Applications/Bridge.app}"

say() { echo "$*"; }
die() { say "error: $*" >&2; exit 1; }
step() { say "step $1"; }

# The run detached: a new process group (setsid, via node's detached spawn)
# keeps it alive when the server — possibly its own parent — goes down.
if [[ "${1:-}" == "--detach" ]]; then
  mkdir -p "$ROOT/logs"
  node -e '
    const { spawn } = require("child_process"), fs = require("fs");
    const out = fs.openSync(process.argv[1], "a");
    spawn("/bin/bash", [process.argv[2]], { detached: true, stdio: ["ignore", out, out], env: process.env }).unref();
  ' "$LOG" "$0" || die "couldn't detach the update"
  echo "updating in the background; follow $LOG"
  exit 0
fi

command -v node >/dev/null || die "node is not on PATH"

# One key out of .env, parsed the way the server does (never echoed).
envval() {
  node -e 'const fs=require("fs");const m=fs.readFileSync(process.argv[1],"utf8").match(new RegExp("^\\s*(?:export\\s+)?"+process.argv[2]+"\\s*=\\s*[\"\x27]?([^\"\x27#\\s]*)","m"));process.stdout.write(m?m[1]:"")' "$ROOT/.env" "$1" 2>/dev/null
}

PORT="${BRIDGE_PORT:-$(envval BRIDGE_PORT)}"
PORT="${PORT:-4319}"
DASH_LABEL="${LAUNCHD_LABEL:-$(envval LAUNCHD_LABEL)}"
DASH_LABEL="${DASH_LABEL:-local.bridge}.dashboard"

gitrepo() { command git -C "$ROOT" "$@"; }
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "${2:-$APP_DST}/Contents/Info.plist" 2>/dev/null; }

# The trees build.sh's output depends on: change one and the stamp changes.
head_stamp() { gitrepo rev-parse "$1:app" "$1:scripts" "$1:package.json" 2>/dev/null | paste -sd- -; }

# The commit the server started on, and what changed on disk since (server/,
# .env), one per line.
served() {
  curl -sf --max-time 2 "http://127.0.0.1:$PORT/api/state" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.meta.head||"")+"\n"+((j.restart||{}).stale||[]).join(" "))}catch{}})'
}

# Paths whose change only a restart applies: the server's own code and the
# launchd job. prompts/ and hooks/ are read fresh every turn and tool call;
# app/, scripts/, docs/ and the rest are no reason to restart at all.
server_files() { grep -Eq '^server/|^scripts/launchd\.plist$'; }

# owner/repo of origin's GitHub URL (https or ssh), as configured.
slug() { gitrepo config --get remote.origin.url 2>/dev/null | sed -nE 's#^.*github\.com[:/]([^/]+/[^/]+)$#\1#p' | sed 's/\.git$//'; }

releases_url() {
  [[ -n "${BRIDGE_RELEASES_URL:-}" ]] && { echo "$BRIDGE_RELEASES_URL"; return; }
  local s
  s="$(slug)"
  [[ -n "$s" ]] && echo "https://api.github.com/repos/$s/releases/latest"
}

GH="${BRIDGE_GH:-gh}"
# ACCESS: public | private (gh's active account LOGIN reads it) | denied
# (it can't; OTHERS: gh's other accounts that can) | signed-out | no-gh |
# unknown (GitHub didn't say). TOKEN is LOGIN's: it stays in this shell and
# reaches curl on stdin, never in argv, the log or the plan.
ACCESS=""; LOGIN=""; OTHERS=""; TOKEN=""; SLUG=""
access() {
  SLUG="$(slug)"
  [[ -n "$SLUG" ]] || return
  command -v "$GH" >/dev/null || { ACCESS=no-gh; return; }
  TOKEN="$("$GH" auth token 2>/dev/null)"
  LOGIN="$("$GH" api user 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).login||"")}catch{}})')"
  [[ -n "$TOKEN" && -n "$LOGIN" ]] || { TOKEN=""; LOGIN=""; ACCESS=signed-out; return; }
  local out rc=0 l t
  out="$("$GH" api "repos/$SLUG" 2>&1)" || rc=$?
  if (( rc == 0 )); then
    ACCESS="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(!j.private?"public":j.permissions&&j.permissions.pull?"private":"denied")}catch{process.stdout.write("unknown")}' "$out")"
  elif grep -q 'HTTP 404' <<<"$out"; then
    ACCESS=denied
  else
    ACCESS=unknown
  fi
  [[ "$ACCESS" == denied ]] || return
  for l in $("$GH" auth status --json hosts 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=(JSON.parse(s).hosts||{})["github.com"]||[];process.stdout.write([...new Set(a.filter(x=>x.state!=="error"&&x.login!==process.argv[1]).map(x=>x.login))].join(" "))}catch{}})' "$LOGIN"); do
    t="$("$GH" auth token --user "$l" 2>/dev/null)" || continue
    GH_TOKEN="$t" "$GH" api "repos/$SLUG" >/dev/null 2>&1 && OTHERS+="${OTHERS:+, }$l"
  done
}

# What the access check found, as one line for the plan and the log.
access_note() {
  case "$ACCESS" in
    public) echo "$SLUG is public; checked as gh's active account $LOGIN" ;;
    private) echo "$SLUG is private; gh's active account $LOGIN can read it" ;;
    denied)
      if [[ -n "$OTHERS" ]]; then
        echo "gh's active account $LOGIN can't see $SLUG (it's private, or gone), but $OTHERS can: run gh auth switch --user ${OTHERS%%,*}, then check again"
      else
        echo "gh's active account $LOGIN can't see $SLUG (it's private, or gone), nor can gh's other accounts: ask its owner to invite $LOGIN, or gh auth login as an account that can"
      fi ;;
    signed-out) echo "gh isn't signed in, so the check doesn't sign in: gh auth login lets it read a private repo" ;;
    no-gh) echo "gh isn't installed, so the check doesn't sign in: install gh and gh auth login to read a private repo" ;;
    unknown) echo "GitHub didn't say whether gh's active account $LOGIN can read $SLUG" ;;
  esac
}

# curl, with LOGIN's token when there is one and the URL (the last argument)
# is GitHub's: handed over on stdin, and curl keeps it off a redirect to
# another host, like the DMG's storage.
ghcurl() {
  if [[ -n "$TOKEN" && "${*: -1}" =~ ^https://(api\.)?github\.com/ ]]; then
    printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -K - "$@"
  else
    curl "$@"
  fi
}

# a > b, numerically per dot-separated part.
newer_than() {
  node -e 'const p=(v)=>String(v).replace(/^v/,"").split(/[.+-]/).map(Number);const a=p(process.argv[1]),b=p(process.argv[2]);for(let i=0;i<3;i++){const x=a[i]||0,y=b[i]||0;if(x!==y)process.exit(x>y?0:1)}process.exit(1)' "$1" "$2"
}

GIT_OK=0
gitrepo rev-parse --git-dir >/dev/null 2>&1 && GIT_OK=1

BRANCH=""; BEHIND=0; AHEAD=0; MERGE=0; REASON=""; ERROR=""
OLD_HEAD=""; NEW_HEAD=""; SERVER_UP=0; SERVER_HEAD=""; SERVER_STALE=""
LATEST=""; DMG_URL=""; CURRENT=""; TARGET=""

# The latest release: its version and DMG, read as gh's active account (or
# without a sign-in when gh has none). Failures land in ERROR, with GitHub's
# reason.
release() {
  local url out json code left reset rc=0
  access
  [[ "$ACCESS" == denied ]] && { ERROR="$(access_note)"; return; }
  url="$(releases_url)"
  [[ -n "$url" ]] || { ERROR="origin isn't a GitHub repo"; return; }
  # The body, then a line with the status and GitHub's rate-limit headers.
  out="$(ghcurl -sL --max-time 15 -H 'Accept: application/vnd.github+json' -w '\n%{http_code} %header{x-ratelimit-remaining} %header{x-ratelimit-reset}' "$url")" || rc=$?
  read -r code left reset <<<"${out##*$'\n'}"
  json="${out%$'\n'*}"
  case "$code" in
    200|000) (( rc == 0 )) || { ERROR="couldn't reach $url; check the connection and try again"; return; } ;;
    403|429)
      if [[ "$left" == 0 && -n "$reset" ]]; then
        local who="requests without a sign-in is used up on this network"
        [[ -n "$TOKEN" ]] && who="$LOGIN is used up"
        ERROR="GitHub's hourly limit for $who; try again after $(node -e 'process.stdout.write(new Date(process.argv[1]*1000).toTimeString().slice(0,5))' "$reset")"
      else
        ERROR="GitHub turned the check away (HTTP $code); try again later"
      fi
      return ;;
    404)
      ERROR="GitHub has no release at $url: none is published"
      case "$ACCESS" in
        signed-out) ERROR+=", or the repo is private and gh isn't signed in (gh auth login)" ;;
        no-gh) ERROR+=", or the repo is private and gh isn't installed to sign in with" ;;
        public|private) ;;
        *) ERROR+=", or the repo is private" ;;
      esac
      return ;;
    *) ERROR="GitHub answered HTTP $code for $url; try again later"; return ;;
  esac
  LATEST="$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).tag_name||"").replace(/^v/,""))}catch{}' "$json")"
  # A private repo's asset downloads only from its API URL, signed in.
  DMG_URL="$(node -e 'try{const a=(JSON.parse(process.argv[1]).assets||[]).find(a=>/\.dmg$/.test(a.name));process.stdout.write(a?(process.argv[2]==="private"?a.url:a.browser_download_url):"")}catch{}' "$json" "$ACCESS")"
  [[ -n "$LATEST" ]] || ERROR="no release found at $url"
}

# Decide git and the server state against origin's main. Fetch failures
# land in REASON, not a crash: the app can still update without a pull.
collect() {
  release
  CURRENT="$(plist CFBundleShortVersionString)"
  if (( GIT_OK )); then
    OLD_HEAD="$(gitrepo rev-parse HEAD 2>/dev/null)"
    # A plain fetch brings the release tag along with main and never rewrites
    # a local tag, so a plan that's cancelled leaves the clone's tags alone.
    # It signs in with the clone's own credentials, which can disagree with gh.
    local err fetched=1
    if ! err="$(GIT_TERMINAL_PROMPT=0 gitrepo fetch origin --quiet 2>&1)"; then
      fetched=0
      REASON="git fetch origin failed ($(grep -m1 . <<<"$err" | sed 's/^fatal: //'))"
      if [[ "$ACCESS" == public || "$ACCESS" == private ]]; then
        if [[ "$(gitrepo config --get remote.origin.url)" == http* ]]; then
          REASON+=", though gh's $LOGIN can read $SLUG: git signs in to https on its own; gh auth setup-git has it sign in as gh's account"
        else
          REASON+=", though gh's $LOGIN can read $SLUG: origin uses ssh, so this Mac's ssh key must be on a GitHub account that can read it (ssh -T git@github.com says which)"
        fi
      fi
    elif ! TARGET="$(gitrepo rev-parse -q --verify "refs/remotes/origin/main^{commit}")"; then
      TARGET=""
      REASON="origin has no main branch"
    else
      BRANCH="$(gitrepo symbolic-ref --short -q HEAD)"
      BEHIND="$(gitrepo rev-list --count "HEAD..$TARGET" 2>/dev/null || echo 0)"
      AHEAD="$(gitrepo rev-list --count "origin/main..HEAD" 2>/dev/null || echo 0)"
      if (( BEHIND == 0 )); then REASON="already up to date with main"
      elif [[ "$BRANCH" != main ]]; then REASON="on branch ${BRANCH:-detached HEAD}, not main"
      elif [[ -n "$(gitrepo status --porcelain --untracked-files=no)" ]]; then REASON="uncommitted changes in the checkout"
      elif (( AHEAD > 0 )); then REASON="$AHEAD unpushed commit(s) on main"
      else MERGE=1; fi
    fi
    [[ "$ACCESS" == denied ]] && (( fetched )) && ERROR+=" (git fetch origin works with the clone's own credentials, so git pull by hand still does)"
    # A feed behind origin's newest release tag (as origin lists them: a local
    # tag doesn't count) gave an old answer, a saved copy or a cache: it can't
    # say what's latest, so it's no "up to date".
    local tag=""
    (( fetched )) && tag="$(gitrepo ls-remote --tags --refs origin 'v[0-9]*' 2>/dev/null | sed 's#.*refs/tags/##' | sort -V | tail -1)"
    if [[ -z "$ERROR" && -n "$tag" ]] && newer_than "${tag#v}" "$LATEST"; then
      ERROR="$(releases_url) says the latest release is v$LATEST, but origin already has $tag: that's an old copy"
      [[ -n "${BRIDGE_RELEASES_URL:-}" ]] && ERROR+=" (BRIDGE_RELEASES_URL is set: quit Bridge and open it from Finder or the Dock to check GitHub)"
    fi
  else
    REASON="not a git checkout"
  fi
  NEW_HEAD="$OLD_HEAD"
  (( MERGE )) && NEW_HEAD="$TARGET"
  if curl -sf --max-time 2 -o /dev/null "http://127.0.0.1:$PORT/api/state"; then
    SERVER_UP=1
    { read -r SERVER_HEAD; read -r SERVER_STALE; } < <(served; echo)
  fi
}

# A downloaded app (no checkout baked in) takes the release's DMG.
is_dmg_app() { [[ -d "$APP_DST" && -z "$(plist BridgeRoot)" ]]; }

# The version build.sh would stamp at a commit: the newer of its
# package.json and the nearest release tag behind it.
head_version() {
  local pkg tag
  pkg="$(gitrepo show "$1:package.json" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).version)}catch{}})')"
  tag="$(gitrepo describe --tags --abbrev=0 --match 'v[0-9]*' "$1" 2>/dev/null || true)"
  printf '%s\n%s\n' "$pkg" "${tag#v}" | grep . | sort -V | tail -1
}

# Rebuild a source app when it's missing, was built from another checkout,
# or its stamped sources or version differ from the head we'll be on (a
# docs-only release moves only the version).
want_build() {
  (( GIT_OK )) || return 1
  [[ -d "$APP_DST" ]] || return 0
  [[ "$(plist BridgeRoot)" == "$ROOT" ]] || return 0
  local ours theirs
  ours="$(head_stamp "$NEW_HEAD")"
  theirs="$(plist BridgeSourceStamp)"
  [[ -n "$ours" && "$ours" != "$theirs" ]] && return 0
  ours="$(head_version "$NEW_HEAD")"
  [[ -n "$ours" && "$ours" != "$(plist CFBundleShortVersionString)" ]]
}

# Restart when the server is down, runs files that changed on disk since it
# started (server/, .env), or what it serves differs from the head we'll be
# on in a file it runs. Commits that only touched the app don't earn a
# restart; a server whose commit is unknown always gets one.
want_restart() {
  (( SERVER_UP )) || return 0
  [[ -n "$SERVER_STALE" ]] && return 0
  [[ -n "$SERVER_HEAD" && -n "$NEW_HEAD" ]] || return 0
  [[ "$SERVER_HEAD" == "$NEW_HEAD" ]] && return 1
  local files
  files="$(gitrepo diff --name-only "$SERVER_HEAD" "$NEW_HEAD" 2>/dev/null)" || return 0
  server_files <<<"$files"
}

# INSTALL: "dmg", "build" or "". NEWER: there's something to update: the
# clone is behind main, or the app is (a downloaded one by version, a source
# build by its stamp).
decide() {
  INSTALL=""
  if is_dmg_app; then
    if [[ -n "$LATEST" && -n "$DMG_URL" ]] && newer_than "$LATEST" "${CURRENT:-0}"; then INSTALL=dmg; fi
  elif want_build; then
    INSTALL=build
  fi
  NEWER=0
  if (( MERGE )) || [[ -n "$INSTALL" ]]; then NEWER=1; fi
  RESTART=0; want_restart && RESTART=1
}

if [[ "${1:-}" == "plan" ]]; then
  collect
  decide
  ROOT="$ROOT" PORT="$PORT" BEHIND="$BEHIND" AHEAD="$AHEAD" BRANCH="$BRANCH" MERGE="$MERGE" REASON="$REASON" \
    INSTALL="$INSTALL" RESTART="$RESTART" SERVER_UP="$SERVER_UP" NEW_HEAD="$NEW_HEAD" \
    CURRENT="$CURRENT" LATEST="$LATEST" NEWER="$NEWER" DMG_URL="$DMG_URL" ERROR="$ERROR" \
    ACCESS="$ACCESS" LOGIN="$LOGIN" OTHERS="$OTHERS" NOTE="$(access_note)" \
    node -e 'const e=process.env,b=(k)=>e[k]==="1";
      console.log(JSON.stringify({ok:!e.ERROR,error:e.ERROR,root:e.ROOT,port:Number(e.PORT),current:e.CURRENT,latest:e.LATEST,newer:b("NEWER"),dmg:e.DMG_URL,behind:Number(e.BEHIND),ahead:Number(e.AHEAD),branch:e.BRANCH,merge:b("MERGE"),reason:e.REASON,install:e.INSTALL,restart:b("RESTART"),serverUp:b("SERVER_UP"),head:e.NEW_HEAD,access:e.ACCESS,login:e.LOGIN,others:e.OTHERS?e.OTHERS.split(", "):[],note:e.NOTE}))'
  exit 0
fi

mkdir -p "$ROOT/logs"
exec > >(tee -a "$LOG") 2>&1
say "--- update $(date '+%Y-%m-%d %H:%M:%S') on $ROOT"

collect
decide

[[ -n "$ACCESS" ]] && say "$(access_note)"
[[ -n "$ERROR" ]] && die "$ERROR"
if [[ -n "${BRIDGE_UPDATE_TAG+x}" ]] && [[ "v$LATEST" != "$BRIDGE_UPDATE_TAG" || "$NEW_HEAD" != "${BRIDGE_UPDATE_HEAD:-$NEW_HEAD}" || "$RESTART" != "${BRIDGE_UPDATE_RESTART:-$RESTART}" ]]; then
  die "the release or the checkout changed since you confirmed; nothing was changed, check for updates again"
fi
say "latest release v$LATEST; this app is v${CURRENT:-?}"

if (( MERGE )); then
  step updating
  say "fast-forwarding $ROOT $BEHIND commit(s) to main"
  gitrepo merge --ff-only "$TARGET" || die "the pull failed; the checkout is untouched"
  NEW_HEAD="$(gitrepo rev-parse HEAD 2>/dev/null)"
else
  say "leaving git alone: ${REASON:-nothing to pull}"
fi

# The app to swap in: a fresh build, or the release DMG's (curl sets no
# quarantine flag, so the ad-hoc signed app opens without Gatekeeper asking).
NEW_APP=""
if [[ "$INSTALL" == build ]]; then
  step building
  (cd "$ROOT" && ./scripts/build.sh) || die "the app build failed"
  NEW_APP="$ROOT/dist/Bridge.app"
elif [[ "$INSTALL" == dmg ]]; then
  step downloading
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/bridge-update.XXXXXX")"
  # However the run ends, the image is unmounted and the download removed.
  trap 'hdiutil detach "$TMP/mnt" -quiet >/dev/null 2>&1; rm -rf "$TMP"' EXIT
  ghcurl -fsSL --max-time 600 -H 'Accept: application/octet-stream' -o "$TMP/Bridge.dmg" "$DMG_URL" || die "couldn't download $DMG_URL"
  hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$TMP/mnt" "$TMP/Bridge.dmg" >/dev/null 2>&1 || die "couldn't open the downloaded DMG"
  cp -R "$TMP/mnt/Bridge.app" "$TMP/Bridge.app" || die "couldn't copy Bridge.app out of the DMG; the installed app is untouched"
  hdiutil detach "$TMP/mnt" -quiet || true
  xattr -dr com.apple.quarantine "$TMP/Bridge.app" 2>/dev/null || true
  got="$(plist CFBundleShortVersionString "$TMP/Bridge.app")"
  [[ "$got" == "$LATEST" ]] || die "the DMG holds v${got:-?}, not v$LATEST"
  NEW_APP="$TMP/Bridge.app"
else
  say "the app is already up to date"
fi

# Copy beside the installed app first and swap only once the copy is whole,
# so a failed install leaves the running app and its bundle as they were.
# Before the restart: the server starts from the new app's BridgeServer.
if [[ -n "$NEW_APP" ]]; then
  APPS="$(dirname "$APP_DST")"
  NEXT="$APPS/.$(basename "$APP_DST").next"
  PREV="$APPS/.$(basename "$APP_DST").prev"
  mkdir -p "$APPS"
  rm -rf "$NEXT" "$PREV"
  cp -R "$NEW_APP" "$NEXT" || { rm -rf "$NEXT"; die "couldn't copy the app into $APPS; the installed one is untouched"; }
  if [[ -d "$APP_DST" ]]; then mv "$APP_DST" "$PREV" || { rm -rf "$NEXT"; die "couldn't move the installed app aside"; }; fi
  if ! mv "$NEXT" "$APP_DST"; then
    [[ -d "$PREV" ]] && mv "$PREV" "$APP_DST"
    die "couldn't swap in the new app; the previous one is back"
  fi
  rm -rf "$PREV"
  "$HERE/register.sh" "$APP_DST" >/dev/null
  say "swapped in the new app"
fi

if (( RESTART )); then
  # Once no turn is running: new ones wait for the next server meanwhile.
  if (( SERVER_UP )); then
    step waiting
    node "$HERE/idle.js" "$PORT" || die "the restart was called off; the server still runs the old code: check for updates again to restart it"
  fi
  step restarting
  if [[ -f "$ROOT/.env" ]]; then
    BRIDGE_APP="$APP_DST" "$ROOT/scripts/install.sh" start --now || die "the server didn't restart (install.sh failed)"
  elif launchctl print "gui/$UID/$DASH_LABEL" >/dev/null 2>&1; then
    launchctl kickstart -k "gui/$UID/$DASH_LABEL" || die "couldn't restart the server"
  else
    die "nothing restarts the server: no .env for npm start, no launchd job"
  fi
  for _ in $(seq 1 60); do
    curl -sf --max-time 1 -o /dev/null "http://127.0.0.1:$PORT/api/state" && break
    sleep 0.5
  done
  curl -sf --max-time 2 -o /dev/null "http://127.0.0.1:$PORT/api/state" || die "the server isn't answering on :$PORT"
  say "the server is back on :$PORT"
else
  say "the server keeps running"
fi

step reopen
# `open` only focuses a running instance, so the old app has to be gone first:
# the app exits on "step reopen"; a stray pid gets a moment, then a push.
if [[ -n "${BRIDGE_APP_PID:-}" ]]; then
  for _ in $(seq 1 40); do
    kill -0 "$BRIDGE_APP_PID" 2>/dev/null || break
    sleep 0.25
  done
  kill -9 "$BRIDGE_APP_PID" 2>/dev/null || true
fi
# With launchd's environment, as from the Dock, plus the port of the server
# this run used: `open` hands the new app this run's, and a one-off
# BRIDGE_RELEASES_URL would answer every later check.
env -i BRIDGE_PORT="$PORT" /usr/bin/open "$APP_DST" || die "couldn't open $APP_DST"
say "done: v$(plist CFBundleShortVersionString) on $(gitrepo rev-parse --short HEAD 2>/dev/null || echo '?'), server on :$PORT"
