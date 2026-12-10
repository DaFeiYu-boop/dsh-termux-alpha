#!/usr/bin/env bash
# Shared helpers for dsh-termux-alpha.
# Sourced by install.sh and bin/dsh-t — never executed directly.

set -euo pipefail

APP_NAME="dsh-termux-alpha"
APP_VERSION="$(tr -d '[:space:]' < "${ROOT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}/VERSION" 2>/dev/null || echo dev)"
NODE_PIN="$(tr -d '[:space:]' < "${ROOT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}/NODE_VERSION" 2>/dev/null || echo 24.23.0)"

: "${DSH_TERMUX_ROOT:=$HOME/.local/share/dsh-termux-alpha}"
: "${DSH_NPM_REGISTRY:=https://registry.npmmirror.com}"
: "${DSH_NODE_MIRROR:=https://npmmirror.com/mirrors/node}"
: "${DSH_HOME:=${DSH_HOME:-$HOME/.dsh}}"
: "${DSH_PERMISSION_MODE:=danger-full-access}"
# Each dsh tree is ~800 MB, so keep the previous version for rollback and no more.
: "${DSH_KEEP_VERSIONS:=1}"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'
  C_BLU=$'\033[34m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
  C_RED=''; C_GRN=''; C_YEL=''; C_BLU=''; C_DIM=''; C_OFF=''
fi

log()  { printf '%s==>%s %s\n' "$C_BLU" "$C_OFF" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_GRN" "$C_OFF" "$*"; }
warn() { printf '%s[!]%s %s\n' "$C_YEL" "$C_OFF" "$*" >&2; }
die()  { printf '%s[!!]%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }
dim()  { printf '%s%s%s\n' "$C_DIM" "$*" "$C_OFF"; }

is_termux() {
  [ -n "${TERMUX_VERSION:-}" ] || [ -d /data/data/com.termux/files/usr ]
}

termux_prefix() {
  printf '%s' "${PREFIX:-/data/data/com.termux/files/usr}"
}

termux_glibc_prefix() {
  printf '%s' "${GLIBC_PREFIX:-$(termux_prefix)/glibc}"
}

arch() {
  case "$(uname -m)" in
    aarch64|arm64) printf 'arm64' ;;
    *) uname -m ;;
  esac
}

# Resolve one npm dist-tag to an exact version, using the glibc node's npm.
#   npm_resolve_version <dist-tag>   -> prints version or nothing
npm_resolve_version() {
  local tag="${1:-latest}" out
  local cli
  cli="$(npm_cli 2>/dev/null)" || return 1
  local dns=()
  [ -f "$DSH_TERMUX_ROOT/shim/android-dns.cjs" ] && dns=(--require "$DSH_TERMUX_ROOT/shim/android-dns.cjs")
  out="$("$DSH_TERMUX_ROOT/node/bin/node" ${dns[@]+"${dns[@]}"} "$cli" \
    view "@deepseek-ai/dsh@${tag}" version \
    --registry "$DSH_NPM_REGISTRY" 2>/dev/null | tail -1 | tr -d '[:space:]' || true)"
  [ -n "$out" ] && [ "$out" != "undefined" ] || return 1
  printf '%s' "$out"
}

current_version() {
  if [ -L "$DSH_TERMUX_ROOT/current" ]; then
    basename "$(readlink "$DSH_TERMUX_ROOT/current")"
  fi
}

version_dir() {
  printf '%s/versions/%s' "$DSH_TERMUX_ROOT" "$1"
}

# Human-facing summary used by install.sh and dsh-t status.
print_status() {
  local cur node_ver
  cur="$(current_version || true)"
  node_ver="$("$DSH_TERMUX_ROOT/node/bin/node" --version 2>/dev/null || echo missing)"
  printf '  runtime : %s\n' "$DSH_TERMUX_ROOT"
  printf '  node    : %s (glibc)\n' "$node_ver"
  printf '  dsh     : %s\n' "${cur:-not installed}"
  printf '  home    : %s\n' "$DSH_HOME"
}
