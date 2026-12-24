#!/usr/bin/env bash
#
# Build Bridge.app, the native desktop client (SwiftUI, app/).
#
#   ./scripts/build.sh            build into dist/Bridge.app
#   ./scripts/build.sh install    build, then copy to ~/Applications and open it;
#                                 the server keeps running (it says when the
#                                 server's code or .env changed since it started)
#   ./scripts/build.sh dmg        build for download into dist/Bridge-<version>.dmg:
#                                 no checkout path baked in (the app asks for it)
#
# Needs only the Xcode command line tools (swift build). The app talks to the
# server on BRIDGE_PORT and starts it under launchd if it isn't up.

set -euo pipefail

PROJ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="Bridge"
APP="$PROJ/dist/$NAME.app"
# The release workflow passes the version it tags; a local build takes the
# newer of package.json's and the nearest release tag behind HEAD.
VERSION="${BRIDGE_VERSION:-}"
if [[ -z "$VERSION" ]]; then
  VERSION="$(node -p 'require(process.argv[1]).version' "$PROJ/package.json")"
  TAG="$(git -C "$PROJ" describe --tags --abbrev=0 --match 'v[0-9]*' HEAD 2>/dev/null || true)"
  TAG="${TAG#v}"
  [[ -n "$TAG" ]] && VERSION="$(printf '%s\n%s\n' "$VERSION" "$TAG" | sort -V | tail -1)"
fi
ROOT="$PROJ"
[[ "${1:-}" == "dmg" ]] && ROOT=""
PORT="$(node -e 'process.stdout.write(String(require(process.argv[1]).port))' "$PROJ/server/env.js")"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

echo "building app/ (swift build -c release)"
# pipefail (set above) makes a failed compile fatal here, so a stale binary
# from an earlier build is never packaged.
(cd "$PROJ/app" && swift build -c release 2>&1 | grep -E "error|warning: |Compiling|Build complete")
BINS="$(cd "$PROJ/app" && swift build -c release --show-bin-path)"
[[ -x "$BINS/Bridge" && -x "$BINS/BridgeServer" ]] || { echo "error: build failed" >&2; exit 1; }
cp "$BINS/Bridge" "$APP/Contents/MacOS/$NAME"
# The launcher launchd runs the server through (scripts/install.sh), so macOS
# attributes the server and its sessions to this app.
cp "$BINS/BridgeServer" "$APP/Contents/MacOS/BridgeServer"

# App icon: scripts/icon.swift draws every size at its own resolution
# (heavier strokes at 16/32px); fall back to downscaling app/icon.png. Drawn
# once per version of the script (seconds of compiling on a fresh machine) and
# kept in app/.build, which CI caches.
ICNS="$PROJ/app/.build/icon-$(shasum "$PROJ/scripts/icon.swift" | cut -c1-16).icns"
if [[ ! -s "$ICNS" ]]; then
  ICONSET="$(mktemp -d)/$NAME.iconset"
  if swift "$PROJ/scripts/icon.swift" --iconset "$ICONSET" >/dev/null 2>&1; then
    iconutil -c icns "$ICONSET" -o "$ICNS"
  else
    ICNS="$ICONSET.icns"
    mkdir -p "$ICONSET"
    for s in 16 32 128 256 512; do
      sips -z $s $s "$PROJ/app/icon.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
      sips -z $((s * 2)) $((s * 2)) "$PROJ/app/icon.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
    done
    iconutil -c icns "$ICONSET" -o "$ICNS"
  fi
fi
cp "$ICNS" "$APP/Contents/Resources/$NAME.icns"

# What this build was made from: the app/, scripts/ and package.json trees at
# HEAD. update.sh compares it with the checkout it's about to run and skips
# the rebuild when nothing it packages has moved.
STAMP="$(git -C "$PROJ" rev-parse HEAD:app HEAD:scripts HEAD:package.json 2>/dev/null | paste -sd- -)"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>local.bridge.app</string>
  <key>CFBundleExecutable</key><string>$NAME</string>
  <key>CFBundleIconFile</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$(date +%Y%m%d%H%M)</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>BridgeRoot</key><string>$ROOT</string>
  <key>BridgePort</key><string>$PORT</string>
  <key>BridgeSourceStamp</key><string>${STAMP:-nogit}</string>
</dict>
</plist>
PLIST

# Ad-hoc signed, with the bundle id as its designated requirement: the default
# for ad-hoc code is its hash, which every build changes, so macOS would drop
# Bridge's privacy grants (Screen Recording, Accessibility) on every update.
codesign --force --sign - --identifier local.bridge.server "$APP/Contents/MacOS/BridgeServer" >/dev/null 2>&1 || true
codesign --force --sign - --requirements '=designated => identifier "local.bridge.app"' "$APP" >/dev/null 2>&1 || true
echo "built $APP (dashboard on :$PORT)"

if [[ "${1:-}" == "install" ]]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/$NAME.app"
  cp -R "$APP" "$HOME/Applications/"
  echo "installed ~/Applications/$NAME.app"
  # The only copy macOS keeps: dist/ and older installs would each be another
  # "Bridge" in System Settings, and a notification could open one of them.
  "$PROJ/scripts/register.sh" "$HOME/Applications/$NAME.app"
  # With launchd's environment, as from the Dock, not this shell's (a
  # session's GH_TOKEN and BRIDGE_* would follow the app into everything it runs).
  env -i /usr/bin/open "$HOME/Applications/$NAME.app"
  # A new app never restarts the server (BridgeServer moves over to it in
  # place): say whether what the server runs moved since it started.
  node -e '
    const [port, proj] = process.argv.slice(1);
    fetch("http://127.0.0.1:" + port + "/api/state", { signal: AbortSignal.timeout(3000) })
      .then((r) => r.json())
      .then((j) => {
        const stale = j.restart ? j.restart.stale : null;
        const real = (p) => { try { return require("fs").realpathSync(p); } catch { return p; } };
        const where = real(j.meta.root) === real(proj) ? "" : " (it runs from " + j.meta.root + ", not this checkout)";
        console.log(!stale
          ? "the server keeps running" + where + "; it is too old to say what changed since it started: npm restart applies any server/ or .env change"
          : stale.length
            ? "the server keeps running" + where + ", on what it started with: " + stale.join(" and ") + " changed since. npm restart applies that once no turn is running"
            : "the server keeps running" + where + ": nothing it runs changed since it started, no restart needed");
      })
      .catch(() => console.log("the server is not running: the app starts it"));
  ' "$PORT" "$PROJ"
fi

if [[ "${1:-}" == "dmg" ]]; then
  DMG="$PROJ/dist/$NAME-$VERSION.dmg"
  STAGE="$(mktemp -d)"
  cp -R "$APP" "$STAGE/"
  ln -s /Applications "$STAGE/Applications"
  rm -f "$DMG"
  hdiutil create -volname "$NAME" -srcfolder "$STAGE" -fs HFS+ -format UDZO -ov "$DMG" >/dev/null
  rm -rf "$STAGE"
  echo "packaged $DMG"
fi
