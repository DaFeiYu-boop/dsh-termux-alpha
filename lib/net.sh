#!/usr/bin/env bash
# IPv4/IPv6 adaptation for Termux on mobile networks.
#
# Some carriers advertise AAAA records and then black-hole the IPv6 path: the
# connection opens, a few kilobytes arrive, and it stalls until the client times
# out and retries over IPv4. Measured on one such network with the same file:
# IPv4 2.98 MB/s, IPv6 5.7 KB/s. apt calls that "Ign:" and looks merely slow.
#
# Hard-coding IPv4 would be wrong twice over: it breaks an IPv6-only network, and
# it wastes a working IPv6 path. So we PROBE, record the answer, and let the
# probe run again later — `dsh-t doctor` refreshes it, so a carrier that fixes
# its IPv6 gets it back without anyone editing a file.
#
# Preference, not prohibition: Node's --dns-result-order only reorders the
# lookup result and still falls back to IPv6 when IPv4 does not connect.

NET_CONF_NAME="net.conf"

# Probe targets: both are fast, HTTPS-only, and answer from China.
NET_PROBE_URLS=(
  "https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main/dists/stable/Release"
  "https://registry.npmmirror.com/-/binary/node/index.json"
)

# ipv6_throughput <url> -> prints KB/s, non-zero exit when IPv6 does not work.
ipv6_throughput() {
  local url="$1" speed
  command -v curl >/dev/null 2>&1 || return 1
  speed="$(curl -6 -fsS --max-time 8 -o /dev/null -w '%{speed_download}' "$url" 2>/dev/null || true)"
  case "$speed" in ''|*[!0-9.]*) return 1 ;; esac
  awk -v s="$speed" 'BEGIN { exit !(s > 0) }' || return 1
  awk -v s="$speed" 'BEGIN { printf "%d", s/1024 }'
}

# detect_network: probe once and record the result in $DSH_TERMUX_ROOT/net.conf.
#   prefer_ipv4=1  IPv6 is unusable right now (or absent) — prefer IPv4
#   prefer_ipv4=0  IPv6 transfers at a sane rate — leave the resolver alone
detect_network() {
  local root="$DSH_TERMUX_ROOT" best=0 url kb
  mkdir -p "$root"
  for url in "${NET_PROBE_URLS[@]}"; do
    if kb="$(ipv6_throughput "$url")"; then
      [ "$kb" -gt "$best" ] && best="$kb"
    fi
  done

  if [ "$best" -ge 150 ]; then
    printf 'prefer_ipv4=0\nipv6_kbs=%s\nprobed_at=%s\n' "$best" "$(date -u +%FT%TZ)" > "$root/$NET_CONF_NAME"
    rm -f "$(termux_prefix)/etc/apt/apt.conf.d/99dsh-termux-ipv4"
    ok "IPv6 works (${best} KB/s) — leaving the resolver alone"
    return 0
  fi

  printf 'prefer_ipv4=1\nipv6_kbs=%s\nprobed_at=%s\n' "$best" "$(date -u +%FT%TZ)" > "$root/$NET_CONF_NAME"
  # apt ignores NODE_OPTIONS, so it needs its own switch.
  local conf
  conf="$(termux_prefix)/etc/apt/apt.conf.d/99dsh-termux-ipv4"
  if mkdir -p "$(dirname "$conf")" 2>/dev/null; then
    printf 'Acquire::ForceIPv4 "true";\n' > "$conf" 2>/dev/null || true
  fi
  warn "IPv6 is unusable here (${best} KB/s) — preferring IPv4; re-check with: dsh-t doctor"
  return 0
}

# node_ipv4_preference: echo the NODE_OPTIONS addition this host needs, if any.
node_ipv4_preference() {
  local conf="$DSH_TERMUX_ROOT/$NET_CONF_NAME"
  [ -f "$conf" ] || return 0
  grep -q '^prefer_ipv4=1' "$conf" 2>/dev/null || return 0
  printf '%s' '--dns-result-order=ipv4first'
}

# apply_node_ipv4_preference: append the flag to NODE_OPTIONS when recorded.
apply_node_ipv4_preference() {
  local flag
  flag="$(node_ipv4_preference)"
  [ -n "$flag" ] || return 0
  case "${NODE_OPTIONS:-}" in
    *--dns-result-order*) return 0 ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:-} $flag" ;;
  esac
}
