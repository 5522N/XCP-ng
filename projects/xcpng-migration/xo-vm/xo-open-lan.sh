#!/bin/bash
# xo-open-lan.sh: lifts the setup hold that xo-configure.sh puts on a fresh Xen Orchestra install (F19, 2026-12-02).
# Runs as root on the VM "xo", sent by scripts/xo-setup.sh (ssh … 'sudo -n bash -s' < xo-open-lan.sh) and only
# after xo-setup.mjs has succeeded: the factory admin is deleted and the host was registered only if no account
# other than the owner's and the agent's existed.
#
# What it does:
#   - no hold tag in /etc/xo-server/config.toml (setup finished earlier, or a config from before the hold):
#     changes nothing and restarts nothing, so a token renewal on a running instance is untouched; exit 0;
#   - otherwise removes the tagged lines (`hostname = 'localhost' # vmh000-setup-hold`), restores the config's
#     owner and mode (root:xo, 640, as xo-configure.sh sets them), restarts xo-server and waits up to 120 s for
#     443 to listen beyond the loopback.
# Output: one result line, LAN_OPEN or LAN_OPEN_FAILED (no secrets); exit 0 only when XO listens on the LAN or no
# hold was found.
set -euo pipefail
CONF=/etc/xo-server/config.toml
HOLD_TAG='vmh000-setup-hold'
# Loopback listener addresses as ss prints them (the same pattern as in xo-configure.sh).
LOOPBACK_RE='^(127\.[0-9.]+|\[::1\]|\[::ffff:127\.[0-9.]+\]):(80|443)$'
[[ -f $CONF ]] || { echo "LAN_OPEN_FAILED: $CONF not found (run xo-configure.sh first)"; exit 1; }
if ! grep -q -- "$HOLD_TAG" "$CONF"; then echo "LAN_OPEN: no setup hold in $CONF, nothing changed"; exit 0; fi
# Only the hold lines end with the tag; a tag left anywhere else means the file was edited by hand: stop.
sed -i '/# vmh000-setup-hold[[:space:]]*$/d' "$CONF"   # literal script: the same tag as HOLD_TAG above
if grep -q -- "$HOLD_TAG" "$CONF"; then echo "LAN_OPEN_FAILED: $CONF still mentions $HOLD_TAG after the edit; check it by hand"; exit 1; fi
chown root:xo "$CONF"; chmod 640 "$CONF"
systemctl restart xo-server
for i in $(seq 1 60); do
  # Any 443 listener that is not on the loopback means the LAN is open. grep reads all its input (no -q), so
  # pipefail cannot see a SIGPIPE from an early exit.
  if ss -ltnH | awk '{print $4}' | grep -E ':443$' | grep -vE "$LOOPBACK_RE" >/dev/null; then
    echo "LAN_OPEN: setup hold removed, xo-server listens on the LAN"; exit 0
  fi
  sleep 2
done
echo "LAN_OPEN_FAILED: hold removed but xo-server does not listen on 443 beyond loopback after 120 s (journalctl -u xo-server)"
exit 1
