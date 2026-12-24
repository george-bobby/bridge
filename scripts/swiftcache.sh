#!/usr/bin/env bash
#
# CI's Swift build cache (app/.build): prints `key=` and `prefix=` for
# $GITHUB_OUTPUT and dates each app/ file by its content. A checkout stamps
# files "now", which SwiftPM reads as changed and recompiles everything; dated
# by their git blob instead, a file keeps its date in every checkout until its
# content changes. So an exact hit (`key`: the compiler plus every app/ blob)
# builds nothing, and a near miss (`prefix`: the same compiler, an older app/)
# recompiles only what changed: the Bridge module, not SwiftTerm.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
compiler="$(swift --version 2>&1 | shasum | cut -c1-16)"
sources="$(git ls-files -s app | shasum | cut -c1-16)"
# 2000-01-01 plus the blob id's first 28 bits in seconds (within 8.5 years).
git ls-files -s -z app | node -e '
  const fs = require("fs");
  for (const rec of fs.readFileSync(0, "utf8").split("\0")) {
    const m = /^\d+ ([0-9a-f]{7})[0-9a-f]* \d\t(.+)$/s.exec(rec);
    if (!m) continue;
    const t = 946684800 + parseInt(m[1], 16);
    fs.utimesSync(m[2], t, t);
  }
'
{
  echo "key=swift-$compiler-$sources"
  echo "prefix=swift-$compiler-"
} >> "${GITHUB_OUTPUT:-/dev/stdout}"
