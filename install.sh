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
# shellcheck source=lib/net.sh
. "$ROOT_DIR/lib/net.sh"
# shellcheck source=lib/token.sh
. "$ROOT_DIR/lib/token.sh"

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

  termux_apt() {
    apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
  }

  # Everything below is skipped when the pieces are already in place, so a second
  # run (or a tree restored from a backup) never touches the network again.
  need_apt=0
  for tool in patchelf curl tar xz; do
    command -v "$tool" >/dev/null 2>&1 || need_apt=1
  done
  ls "$(termux_glibc_prefix)"/lib/ld-linux-*.so.* >/dev/null 2>&1 || need_apt=1

  if [ "$need_apt" = "0" ]; then
    ok "prerequisites already present"
  else
    log "Installing Termux prerequisites (glibc runtime, patchelf, download tools)"

    # dpkg asks a conffile question when a package's shipped config differs from
    # the one on disk (openssl.cnf after a bootstrap upgrade is the common case).
    # With no terminal to answer it, dpkg aborts and the install fails on a device
    # that looks fine. Noninteractive plus an explicit conflict policy removes the
    # prompt; the configure pass repairs a previous interrupted run first.
    export DEBIAN_FRONTEND=noninteractive
    dpkg --force-confdef --configure -a >/dev/null 2>&1 || true

    termux_apt update >/dev/null 2>&1 || warn "apt update failed; continuing with the existing index"
    termux_apt install patchelf curl tar xz-utils coreutils >/dev/null \
      || die "prerequisite install failed — run 'pkg update' and retry"

    # glibc lives in its own repository (suite `glibc`, component `stable`). The
    # index is only reachable from packages-cf.termux.dev — no Chinese mirror
    # carries it — so a slow network shows up as a long wait, not an error.
    if ! ls "$(termux_glibc_prefix)"/lib/ld-linux-*.so.* >/dev/null 2>&1; then
      termux_apt install glibc-repo >/dev/null || die "cannot install glibc-repo"
      GLIBC_LIST="$(termux_prefix)/etc/apt/sources.list.d/glibc.list"
      if [ ! -s "$GLIBC_LIST" ]; then
        mkdir -p "$(dirname "$GLIBC_LIST")"
        printf 'deb https://packages-cf.termux.dev/apt/termux-glibc glibc stable\n' > "$GLIBC_LIST"
      fi
      termux_apt update >/dev/null 2>&1 || warn "index refresh after glibc-repo failed"
      termux_apt install glibc >/dev/null || die "cannot install glibc — check network to termux-glibc"
    fi
    ok "prerequisites installed"
  fi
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
# Decide IPv4/IPv6 once, before anything downloads: a stalled AAAA path turns a
# 10-second install into a 10-minute one and looks like a network outage.
log "Checking IPv6"
detect_network
apply_node_ipv4_preference

log "Installing dsh ($WANT)"
DSH_SKIP_DOCTOR=1 bash "$DSH_TERMUX_ROOT/bin/dsh-t" update "$WANT"

# --- 4b. Android profile defaults -----------------------------------------
# dsh resolves its first-use workspace from the OS "Documents" directory, and on
# linux it does that by running `xdg-user-dir DOCUMENTS`. Termux ships no such
# binary, so the very first launch reports "unable to create default workspace".
# Pinning documentsDirectory to $HOME gives a workspace that always exists and is
# writable; a managed block keeps it idempotent across reinstalls.
write_android_profile_patch() {
  local file="$DSH_HOME/profiles/web/cordis.patch.yml"
  local begin="# >>> dsh-termux-alpha: android defaults (managed, replaced on install)"
  local end="# <<< dsh-termux-alpha"
  mkdir -p "$(dirname "$file")"
  if [ -f "$file" ] && grep -qF "$begin" "$file" 2>/dev/null; then
    sed -i "\|^$begin|,\|^$end|d" "$file" 2>/dev/null || true
  fi
  if [ ! -s "$file" ] || [ "$(tr -d '[:space:]' < "$file")" = "[]" ]; then
    : > "$file"
  fi
  {
    printf '%s\n' "$begin"
    printf '%s\n' "- id: workspace-controller"
    printf '%s\n' "  config:"
    printf '    documentsDirectory: %s\n' "$HOME"
    printf '%s\n' "$end"
  } >> "$file"
  ok "profile defaults written ($file)"
}
write_android_profile_patch

# Optional fixed web token so remote clients keep one credential across restarts.
ensure_web_token
apply_token_patch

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
