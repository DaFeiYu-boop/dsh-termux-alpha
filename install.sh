#!/usr/bin/env bash
# dsh-termux-alpha installer.
#
#   bash install.sh                 # install the newest alpha and verify it
#   bash install.sh --version latest
#   bash install.sh --version 0.2.3-alpha.4
#   bash install.sh --dev           # on any glibc Linux (CI / maintainers)
#
# Design: no dsh source file is patched. A private glibc Node (linux-arm64,
# interpreter repointed at Termux's glibc loader) makes every native dependency
# resolve to its official prebuild; a preload shim adapts Android's link() and
# ancestor-fsync behaviour; the launcher carries the Android environment. That
# is why `dsh-t update` can move to any future release without a patch set.
set -euo pipefail

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
ROOT_DIR="$(cd "$(dirname "$SELF")" && pwd)"
export ROOT_DIR
# shellcheck source=lib/common.sh
. "$ROOT_DIR/lib/common.sh"
# shellcheck source=lib/node.sh
. "$ROOT_DIR/lib/node.sh"

WANT="alpha"
DEV=0
NO_DOCTOR=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version) WANT="${2:?--version needs a value}"; shift 2 ;;
    --version=*) WANT="${1#*=}"; shift ;;
    --dev) DEV=1; shift ;;
    --no-doctor) NO_DOCTOR=1; shift ;;
    -y|--yes) shift ;;
    -h|--help) sed -n '3,12p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

log "$APP_NAME $APP_VERSION → $DSH_TERMUX_ROOT"
if [ "$DEV" = "1" ]; then
  dim "    dev mode: Termux packages and patchelf are skipped"
fi

# --- 1. platform + system packages -----------------------------------------
if [ "$DEV" = "0" ]; then
  is_termux || die "not a Termux environment (use --dev on a desktop Linux)"
  [ "$(arch)" = "arm64" ] || die "only arm64 Android is supported (found $(uname -m))"

  log "Installing Termux prerequisites (glibc runtime, patchelf, download tools)"
  pkg update -y >/dev/null 2>&1 || warn "pkg update failed; continuing with existing package index"
  pkg install -y glibc-repo glibc glibc-runner patchelf curl tar xz-utils coreutils \
    || die "pkg install failed — run 'pkg update' and retry"
  ok "prerequisites installed"
fi

mkdir -p "$DSH_TERMUX_ROOT"/{versions,shim,scripts,bin,lib}

# --- 2. Node ----------------------------------------------------------------
ensure_node

# --- 3. stage our runtime files --------------------------------------------
log "Staging runtime files"
for d in lib shim scripts; do
  rm -rf "$DSH_TERMUX_ROOT/$d"
  cp -R "$ROOT_DIR/$d" "$DSH_TERMUX_ROOT/$d"
done
cp "$ROOT_DIR/bin/dsh" "$ROOT_DIR/bin/dsh-t" "$DSH_TERMUX_ROOT/bin/"
# Pin the interpreter to this host's bash: `/usr/bin/env` does not exist on
# Android unless termux-exec rewrites it, and the launcher must survive that.
BASH_BIN="$(command -v bash)"
for f in "$DSH_TERMUX_ROOT/bin/dsh" "$DSH_TERMUX_ROOT/bin/dsh-t"; do
  sed -i "1s|.*|#!$BASH_BIN|" "$f"
  chmod +x "$f"
done
cp "$ROOT_DIR/VERSION" "$ROOT_DIR/NODE_VERSION" "$DSH_TERMUX_ROOT/"
ok "runtime staged"

# --- 4. install / switch the requested dsh --------------------------------
log "Installing dsh ($WANT)"
DSH_SKIP_DOCTOR=1 bash "$DSH_TERMUX_ROOT/bin/dsh-t" update "$WANT"

# --- 5. expose the launchers ----------------------------------------------
if [ "$DEV" = "1" ]; then
  BIN_DIR="${DSH_BIN_DIR:-$HOME/.local/bin}"
else
  BIN_DIR="$(termux_prefix)/bin"
fi
mkdir -p "$BIN_DIR"
for name in dsh dsh-t; do
  if [ -e "$BIN_DIR/$name" ] && [ ! -L "$BIN_DIR/$name" ]; then
    warn "$BIN_DIR/$name exists and is not a symlink — leaving it alone"
    continue
  fi
  ln -sfn "$DSH_TERMUX_ROOT/bin/$name" "$BIN_DIR/$name"
done
ok "launchers: $BIN_DIR/dsh, $BIN_DIR/dsh-t"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "add to PATH:  export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

if [ "$NO_DOCTOR" = "0" ]; then
  echo
  log "Self-check"
  bash "$DSH_TERMUX_ROOT/bin/dsh-t" doctor --quick || warn "doctor reported problems (see above)"
fi

echo
ok "done"
print_status
echo
dim "  start:  dsh web        (or: dsh)"
dim "  update: dsh-t update   (alpha → newest alpha)"
dim "  check:  dsh-t doctor"
