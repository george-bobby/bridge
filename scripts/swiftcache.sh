#!/usr/bin/env bash
#
# CI's Swift build cache (app/.build): prints `key=` for $GITHUB_OUTPUT (the
# compiler plus every app/ blob, so only identical sources share a build) and
# dates app/'s files to a fixed time. A checkout stamps them "now", which
# SwiftPM reads as changed and recompiles everything; with the same fixed
# date in the build that was cached and the one restoring it, a cache hit
# builds nothing. Never restore a near-miss key: the dates would hide a change.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
key="swift-$( { swift --version 2>&1; git ls-files -s app; } | shasum | cut -c1-16)"
git ls-files -z app | xargs -0 touch -t 200001010000
echo "key=$key" >> "${GITHUB_OUTPUT:-/dev/stdout}"
