#!/bin/zsh
# sbx-hostkey-repin.sh: record the SSH host key of a sandbox built BEFORE 2026-12-02, so the agent pins it from that
# record instead of from its own old trust-on-first-use scan (security finding F17, 2026-12-02; the owner chose to
# distrust every existing pin). Sandboxes built by new-vm.sh since then carry the record from the start.
# Run on the Mac, under the operation lock, AFTER sbx-vif-lock.sh has locked the sandbox's VIF:
#   zsh projects/xcpng-migration/scripts/with-ops-lock.sh "re-pin sandbox host key <vm>" -- zsh projects/xcpng-migration/scripts/sbx-hostkey-repin.sh <vm>
#
# Usage: sbx-hostkey-repin.sh <vm> [--accept-scan]
#
# Why the key read here can be trusted (the channel a sibling cannot spoof):
#   1. The sandbox's VIF must be LOCKED to its MAC and its address, and so must every OTHER VM's VIF on its owner
#      network (checked on dom0 first; refused otherwise). Then no other VM can answer ARP for that address or send
#      from it: the virtual switch drops it. The key is read from
#      agent-gw itself (ssh-keyscan on agent-gw, one hop on the owner network, no authentication sent), twice, and both
#      readings must agree.
#   2. It must ALSO equal the key new-vm.sh pinned for that address in ~/.ssh/known_hosts_vmh000 when it built the
#      VM. That pin was made before the change (accept-new), but on the day of the build; the two readings were taken
#      at different times by different means, so a sibling would have had to be in place, unlocked, at both.
#   If (2) finds no pin, or a different key, nothing is recorded: the script prints both fingerprints and stops. Check
#   the key on the sandbox's own console (XO, as root: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub, which goes
#   through dom0, not the network); only when it matches the SCANNED key, run again with --accept-scan.
# The record is the VM tag hostkey-ed25519:<blob> (any older one is replaced). The broker reports it as host_key and
# the agent writes it under sbx-<uuid> into its known_hosts at the next sandbox_exec, replacing whatever it pinned
# before. The sandbox's "clean" snapshot holds the same host key (the guest made it at its first boot, before the
# snapshot), and sandbox-op.sh reset puts the tag back after a revert, so a reset keeps working.
# Undo (the agent then refuses the sandbox, saying to run this script): the UNDO line printed below.
# Changes a host (one VM tag on dom0). Output: last line REPIN_OK <vm> <uuid> <fingerprint>, or REPIN_FAILED <why>.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/sbx-lib.sh
K=~/.ssh/vmh000_xcpng_ed25519
KH=~/.ssh/known_hosts_vmh000
DOM0=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i $K root@$SITE_DOM0)
AGW=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o UserKnownHostsFile=$KH -i $K ops@$SITE_AGW)
die() { echo "REPIN_FAILED: $*"; exit 1; }
vmname=${1:?usage: sbx-hostkey-repin.sh <vm> [--accept-scan]}
accept=${2:-}
[[ $vmname =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || die "bad VM name"
[[ -z $accept || $accept == --accept-scan ]] || die "unknown option '$accept' (the only one is --accept-scan)"
tmp=$(mktemp -d); chmod 700 $tmp
trap '\rm -rf $tmp' EXIT
fp() { print -r -- "x ssh-ed25519 $1" > $tmp/k.pub && ssh-keygen -lf $tmp/k.pub | awk '{print $2}'; }

# 1. dom0: a running sandbox whose one NIC is locked to the address it reports.
out=$("${DOM0[@]}" "$(sbx_remote_cmd "$vmname")" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
name=$1
fail() { echo "FAIL $*"; exit 1; }
vm=$(xe vm-list name-label="$name" is-a-snapshot=false is-control-domain=false --minimal)
[ -n "$vm" ] || fail "no VM called $name"
case $vm in *,*) fail "more than one VM is called $name" ;; esac
case ",$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ')," in *,sandbox,*) ;; *) fail "$name is not tagged sandbox" ;; esac
[ "$(xe vm-param-get uuid=$vm param-name=power-state)" = running ] || fail "$name is not running"
vif=$(xe vif-list vm-uuid=$vm --minimal)
case $vif in ""|*,*) fail "$name must have exactly one NIC" ;; esac
lm=$(xe vif-param-get uuid=$vif param-name=locking-mode) a4=$(xe vif-param-get uuid=$vif param-name=ipv4-allowed | tr -d ' ')
ip=$(xe vm-param-get uuid=$vm param-name=networks 2>/dev/null | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
[ "$lm" = locked ] && [ -n "$ip" ] && [ "$a4" = "$ip" ] || fail "$name's NIC is not locked to the address it reports (locking-mode $lm, ipv4-allowed '$a4', reports '${ip:-nothing}'): run sbx-vif-lock.sh lock $name first"
# Every OTHER VM on the owner network must be unable to send as another, or it could answer the scan for $name: its
# NIC locked to one address, or disabled, or on network_default while the network's default is disabled. agent-gw's
# own NIC is left out (it is the one scanning). Halted VMs count: they can be started.
net=$(xe vif-param-get uuid=$vif param-name=network-uuid); dl=$(xe network-param-get uuid=$net param-name=default-locking-mode)
gw=$(xe vm-list name-label=agent-gw --minimal); open=
for x in $(xe vif-list network-uuid=$net --minimal | tr , ' '); do
  [ "$x" = "$vif" ] && continue
  xvm=$(xe vif-param-get uuid=$x param-name=vm-uuid)
  [ "$xvm" = "$gw" ] && continue
  [ "$(xe vm-param-get uuid=$xvm param-name=is-a-snapshot)" = true ] && continue
  xl=$(xe vif-param-get uuid=$x param-name=locking-mode) xa=$(xe vif-param-get uuid=$x param-name=ipv4-allowed | tr -d ' ')
  case $xl in
    locked) case $xa in ""|*";"*) open="$open $(xe vm-param-get uuid=$xvm param-name=name-label)" ;; esac ;;
    disabled) ;;
    network_default) [ "$dl" = disabled ] || open="$open $(xe vm-param-get uuid=$xvm param-name=name-label)" ;;
    *) open="$open $(xe vm-param-get uuid=$xvm param-name=name-label)" ;;
  esac
done
[ -z "$open" ] || fail "other VMs on $name's owner network are not locked:$open (any of them could answer for $name): lock them first (sbx-vif-lock.sh lock <vm>)"
echo "network default-locking-mode $dl; every other VM on it is locked"
echo "OK $vm $ip"
DOM0
)
print -r -- "$out" | sed 's/^/  dom0: /'
last=${out##*$'\n'}
[[ $last == OK\ * ]] || die "${last#FAIL }"
read -r _ uuid ip <<< "$last"
[[ $uuid =~ '^[0-9a-f-]{36}$' && $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || die "unexpected answer '$last'"

# 2. The key, read on agent-gw (ssh-keyscan sends no credentials), twice, a few seconds apart.
scan() { "${AGW[@]}" "ssh-keyscan -T 5 -t ed25519 ${(qq)ip} 2>/dev/null" | awk -v h="$ip" '$1==h && $2=="ssh-ed25519"{print $3}'; }
s1=$(scan); sleep 3; s2=$(scan)
[[ $s1 != *$'\n'* && $s2 != *$'\n'* ]] || die "$ip answered with more than one ed25519 key"
hostkey_blob_ok "$s1" || die "no well-formed ed25519 host key read from $ip (got '${s1:0:20}…')"
[[ $s1 == $s2 ]] || die "two readings of $ip's host key differ: something else may be answering; investigate before recording anything"
echo "  scanned from agent-gw: $(fp $s1)"

# 3. The key new-vm.sh pinned for this address when it built the VM.
pins=($(ssh-keygen -F $ip -f $KH 2>/dev/null | awk '$1!~/^#/ && $2=="ssh-ed25519"{print $3}'))
pinfp=none; (( ${#pins} )) && pinfp=${(j:, :)${(@f)$(for x in $pins; do fp $x; done)}}
if (( ${#pins} == 1 )) && [[ ${pins[1]} == $s1 ]]; then
  echo "  matches the key pinned for $ip in $KH at build time"
elif [[ $accept == --accept-scan ]]; then
  echo "  WARNING: the build-time pin for $ip is $pinfp, not (only) the scanned key; recording the scanned key on the owner's --accept-scan"
else
  echo "  build-time pin for $ip: $pinfp"
  die "the scanned key ($(fp $s1)) does not match a single build-time pin: check it on $vmname's console (as root: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub), then run again with --accept-scan if it matches the scanned key"
fi

# 4. Record it: any older hostkey-ed25519 tag replaced, then read back.
rec=$("${DOM0[@]}" "$(sbx_remote_cmd "$uuid" "$SBX_HOSTKEY_TAG$s1")" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
vm=$1 tag=$2
for t in $(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , '\n' | grep '^hostkey-ed25519:' || true); do
  [ "$t" = "$tag" ] && continue
  echo "removing older tag $t"; xe vm-param-remove uuid=$vm param-name=tags param-key="$t" || { echo "FAIL could not remove $t"; exit 1; }
done
xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , '\n' | grep -qx "$tag" || xe vm-param-add uuid=$vm param-name=tags param-key="$tag" || { echo "FAIL could not add the tag"; exit 1; }
[ "$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , '\n' | grep '^hostkey-ed25519:')" = "$tag" ] || { echo "FAIL the tag did not hold"; exit 1; }
echo OK
DOM0
)
print -r -- "$rec" | sed 's/^/  dom0: /'
[[ ${rec##*$'\n'} == OK ]] || die "could not record the tag: ${rec##*$'\n'}"
echo "  UNDO: ssh root@<SITE_DOM0> xe vm-param-remove uuid=$uuid param-name=tags param-key=$SBX_HOSTKEY_TAG$s1"
echo "  The agent pins this key for $vmname at its next sandbox_exec (replacing any pin it made on first use)."
echo "REPIN_OK $vmname $uuid $(fp $s1)"
