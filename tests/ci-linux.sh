#!/usr/bin/env bash
# Local reproduction of .github/workflows/alpha.yml (glibc Linux, no Termux).
# Requires node >= 24 on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== shim unit tests"
node tests/shim.test.mjs

echo "== install newest alpha (dev mode)"
DSH_TERMUX_ROOT="${DSH_TERMUX_ROOT:-$HOME/.local/share/dsh-termux-alpha-ci}" \
DSH_BIN_DIR="${DSH_BIN_DIR:-$HOME/.local/bin}" \
  bash install.sh --dev --version alpha

ROOT="${DSH_TERMUX_ROOT:-$HOME/.local/share/dsh-termux-alpha-ci}"
BIN="${DSH_BIN_DIR:-$HOME/.local/bin}"

echo "== version"
"$BIN/dsh" --version
"$BIN/dsh-t" versions

echo "== doctor"
"$BIN/dsh-t" doctor

echo "== attachment path under simulated denial"
DSH_TERMUX_DSH_ROOT="$(readlink -f "$ROOT/current")/node_modules" \
DSH_TERMUX_SHIM_DENY_PREFIXES="${TMPDIR:-/tmp}" \
  node --require "$ROOT/shim/android-fs.cjs" tests/attachment.test.mjs

echo "== all good"
