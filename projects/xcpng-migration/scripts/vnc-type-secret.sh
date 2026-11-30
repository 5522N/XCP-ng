#!/bin/zsh
# vnc-type-secret.sh: type one secret from the Keychain (secrets.sh) into a VM console reached through
# scripts/vnc-bridge.py, without the value appearing on any command line or in any output.
# Usage: vnc-type-secret.sh <local-vnc-port> <ENV_VAR_NAME> [enter]
#   e.g. vnc-type-secret.sh 5902 WIN_GUEST_PASSWORD enter
# The value is piped (print -rn: no trailing newline) into scripts/vnc-type.py;
# "enter" presses Return afterwards. Only the guest password variables are allowed, so this
# cannot be used to type, say, the XCP-ng root password into a guest by mistake.
set -u
port=${1:?port}; var=${2:?ENV var name}; enter=${3:-}
case $var in WIN_GUEST_PASSWORD|LINUX_GUEST_PASSWORD|WIN_GUEST_PASSWORD_PENDING) ;; *) echo "refused: $var not allowed"; exit 2;; esac
source ${0:A:h}/secrets.sh; secret_load $var || exit 1
# Python from the venv that has vncdotool installed (override with VNCPY=...).
VNCPY=${VNCPY:-$HOME/.local/share/vmh000-xcpng/vncvenv/bin/python}
# vnc-type.py holds Shift explicitly: plain `vncdo type` loses Shift on XCP-ng's qemu console.
print -rn -- "${(P)var}" | $VNCPY ${0:A:h}/vnc-type.py $port ${enter:+--enter} >/dev/null || { echo "type failed"; exit 1; }
echo "typed $var (${#${(P)var}} characters)${enter:+ + Enter}"
