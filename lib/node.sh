#!/usr/bin/env bash
# Node runtime acquisition for Termux.
#
# Why a private, glibc-linked Node instead of `pkg install nodejs`:
#   Termux's nodejs is built against Bionic. Every native module dsh needs
#   (node-pty, koffi, sharp/libvips, @vscode/ripgrep, node-addon-require-builtin,
#   node-addon-system) publishes prebuilds for linux-*-gnu only. Under a glibc
#   Node, process.platform is "linux" and all of them resolve to those prebuilds,
#   so nothing is compiled on the phone and nothing needs a per-version patch.
#
# The official Node binary is pointed at Termux's glibc loader with patchelf so
# the kernel execs node DIRECTLY (no `grun`, which would make process.execPath the
# loader and break dsh's helper re-spawns). Two hard-won rules, both verified in
# the field: never pass --set-rpath together with --set-interpreter (segfaults),
# and never patch in place (a running process has the image mmap'd → SIGBUS).

node_major() {
  "$1" --version 2>/dev/null | sed 's/^v//; s/\..*//'
}

# ensure_node: guarantee $DSH_TERMUX_ROOT/node/bin/node runs.
ensure_node() {
  local dest="$DSH_TERMUX_ROOT/node"
  local loader prefix tmp url shasums expected actual

  if [ -x "$dest/bin/node" ] && "$dest/bin/node" --version >/dev/null 2>&1; then
    ok "node $( "$dest/bin/node" --version )"
    return 0
  fi

  if ! is_termux; then
    # Dev / CI mode: the host already runs glibc; borrow its node.
    command -v node >/dev/null 2>&1 || die "dev mode needs a system node >= 24"
    [ "$(node_major "$(command -v node)")" -ge 24 ] || die "dev mode needs node >= 24, found $(node --version)"
    mkdir -p "$dest/bin"
    ln -sfn "$(command -v node)" "$dest/bin/node"
    ok "node $(node --version) (system)"
    return 0
  fi

  [ "$(arch)" = "arm64" ] || die "only arm64 Android is supported (found $(uname -m))"
  prefix="$(termux_glibc_prefix)"
  loader="$(ls "$prefix"/lib/ld-linux-*.so.* 2>/dev/null | head -1 || true)"
  [ -n "$loader" ] || die "glibc loader missing under $prefix/lib — run: pkg install glibc-repo glibc glibc-runner"
  command -v patchelf >/dev/null 2>&1 || die "patchelf missing — run: pkg install patchelf"

  url="$DSH_NODE_MIRROR/v$NODE_PIN/node-v$NODE_PIN-linux-arm64.tar.xz"
  shasums="$(mktemp)"
  tmp="$(mktemp -d "${TMPDIR:-$(termux_prefix)/tmp}/dsh-node.XXXXXX")"
  log "Downloading Node $NODE_PIN (glibc, linux-arm64)"
  dim "    $url"
  fetch "$DSH_NODE_MIRROR/v$NODE_PIN/SHASUMS256.txt" > "$shasums" || die "cannot fetch Node checksums"
  fetch "$url" > "$tmp/node.tar.xz" || die "cannot download Node"

  expected="$(awk -v f="node-v$NODE_PIN-linux-arm64.tar.xz" '$2==f {print $1}' "$shasums")"
  [ -n "$expected" ] || die "checksum entry missing for node-v$NODE_PIN-linux-arm64.tar.xz"
  actual="$(sha256sum "$tmp/node.tar.xz" | awk '{print $1}')"
  [ "$actual" = "$expected" ] || die "Node checksum mismatch (expected $expected, got $actual)"
  ok "checksum verified"

  tar -xJf "$tmp/node.tar.xz" -C "$tmp" || die "cannot extract Node"
  mv "$tmp/node-v$NODE_PIN-linux-arm64" "$tmp/node" || die "unexpected Node tarball layout"

  # copy -> patchelf -> prove it runs -> atomic swap
  log "Pointing Node at Termux's glibc loader"
  if ! patchelf --set-interpreter "$loader" "$tmp/node/bin/node"; then
    die "patchelf failed on node"
  fi
  if ! env -u LD_PRELOAD "$tmp/node/bin/node" --version >/dev/null 2>&1; then
    die "patched Node does not run (loader: $loader)"
  fi
  mkdir -p "$dest"
  rm -rf "$dest.new"
  mv "$tmp/node" "$dest.new"
  rm -rf "$dest"
  mv "$dest.new" "$dest"
  rm -rf "$tmp" "$shasums"
  ok "node $( "$dest/bin/node" --version ) installed"
}

# fetch <url>  -> stdout. Uses curl then wget then node; keeps npm mirrors usable.
fetch() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 "$url"
  elif command -v wget >/dev/null 2>&1; then wget -qO- "$url"
  else die "need curl or wget (pkg install curl)"
  fi
}

# npm_cli: absolute path to npm-cli.js for the runtime node.
# The downloaded Node ships its own npm; in --dev mode the runtime node is a
# symlink into the host install, so resolve npm beside the real binary.
npm_cli() {
  local bundled="$DSH_TERMUX_ROOT/node/lib/node_modules/npm/bin/npm-cli.js"
  if [ -f "$bundled" ]; then printf '%s' "$bundled"; return 0; fi
  local real prefix
  real="$(readlink -f "$DSH_TERMUX_ROOT/node/bin/node")"
  prefix="$(cd "$(dirname "$real")/.." && pwd)"
  for candidate in "$prefix/lib/node_modules/npm/bin/npm-cli.js" \
                   "$(dirname "$real")/../lib/node_modules/npm/bin/npm-cli.js"; do
    [ -f "$candidate" ] && { printf '%s' "$candidate"; return 0; }
  done
  return 1
}

# npm_run ... : invoke the runtime Node's npm (its shebang may be bionic).
npm_run() {
  local cli; cli="$(npm_cli)" || die "cannot locate npm-cli.js for the runtime node"
  # npm is a glibc Node program too: without the DNS shim its every request
  # fails with EAI_AGAIN, because glibc has no /etc/resolv.conf on Android.
  local dns=()
  [ -f "$DSH_TERMUX_ROOT/shim/android-dns.cjs" ] && dns=(--require "$DSH_TERMUX_ROOT/shim/android-dns.cjs")
  "$DSH_TERMUX_ROOT/node/bin/node" ${dns[@]+"${dns[@]}"} "$cli" --registry "$DSH_NPM_REGISTRY" "$@"
}
