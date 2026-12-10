#!/usr/bin/env bash
# Optional fixed web token for remote clients.
#
# Upstream mints a random launch token for every `dsh web` process and exposes
# no setting for it, so a client that connects straight to the web port (SSH
# tunnel, reverse proxy) has to paste a fresh token after every restart. When
# $DSH_HOME/web-token exists we pin the token to that value: one small,
# idempotent patch to the installed package plus DSH_WEB_TOKEN, which bin/dsh
# exports.
#
# This is the only place dsh-termux-alpha edits installed upstream code, and it
# is opt-in: without $DSH_HOME/web-token nothing changes.

web_token_file() {
  printf '%s/web-token' "${DSH_HOME:-$HOME/.dsh}"
}

ensure_web_token() {
  local file token
  file="$(web_token_file)"
  if [ -s "$file" ]; then
    chmod 600 "$file" 2>/dev/null || true
    return 0
  fi
  mkdir -p "$(dirname "$file")"
  token="$("$NODE_BIN" -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')" || return 1
  [ -n "$token" ] || return 1
  ( umask 077; printf '%s\n' "$token" > "$file" )
  ok "web token pinned in $file"
}

apply_token_patch() {
  local root="${1:-${ROOT_DIR:-$DSH_TERMUX_ROOT}}" file patched=0
  for file in "$root"/versions/*/node_modules/@deepseek-ai/dsh-host-authentication-token/lib/index.js; do
    [ -f "$file" ] || continue
    grep -q 'DSH_WEB_TOKEN' "$file" && continue
    sed -i 's#const created = encodeBase64Url(randomBytes(SECRET_BYTES));#const created = process.env.DSH_WEB_TOKEN || encodeBase64Url(randomBytes(SECRET_BYTES));#' "$file" || return 1
    patched=$((patched + 1))
  done
  if [ "$patched" -gt 0 ]; then
    ok "web token patch applied ($patched build(s))"
  fi
  return 0
}
