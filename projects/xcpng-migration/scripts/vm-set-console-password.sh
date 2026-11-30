#!/bin/zsh
# vm-set-console-password.sh: (re)set the root CONSOLE password of an agent-built Linux VM from its
# Keychain item VMCONSOLE_<NAME>, creating the item first if it does not exist. Use it to rotate
# the console password, or to repair a VM whose first boot did not set it.
# Usage: vm-set-console-password.sh <vm-name> <ip> [--rotate]
#   --rotate  generate a new 40-character value first (pending → apply → promote, as elsewhere)
# The value never appears on a command line: only its SHA-512 crypt hash travels, by stdin, to
# `chpasswd -e` on the guest (as ops, via sudo). Root SSH logins stay disabled; this is for the console.
set -u
here=${0:A:h}
source $here/secrets.sh
name=${1:?usage} ip=${2:?usage} mode=${3:-}
item=VMCONSOLE_${${name:u}//-/_}
SSHG=(ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_xcpng_ed25519 ops@$ip)
use=$item
if [[ $mode == --rotate ]] || ! secret_get $item >/dev/null 2>&1; then
  secret_new | secret_put ${item}_PENDING || { echo "FAILED: could not store ${item}_PENDING"; exit 1; }
  use=${item}_PENDING
fi
{ print -rn -- "root:"; secret_get $use | /opt/homebrew/bin/openssl passwd -6 -stdin; } | $SSHG 'sudo chpasswd -e' ||
  { echo "FAILED: chpasswd on $name"; exit 1; }
if [[ $use != $item ]]; then
  secret_get $use | secret_put $item && security delete-generic-password -s $VMH_SERVICE -a $use $VMH_KEYCHAIN >/dev/null 2>&1 ||
    { echo "FAILED: promote $use (pending kept; it is the live value)"; exit 1; }
fi
[[ "$($SSHG "sudo awk -F: '\$1==\"root\"{print substr(\$2,1,3)}' /etc/shadow")" == '$6$' ]] && echo "OK console password set on $name ($item)" ||
  { echo "FAILED: root hash not present after chpasswd"; exit 1; }
