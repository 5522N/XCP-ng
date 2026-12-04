#!/bin/zsh
# sandbox-op.sh: reset or destroy ONE sandbox VM on vmh000 (projects/management-agent/PHASE7.md). Run on the Mac; the
# agent's broker runs it as a job for an approved (or, for reset, policy-approved) plan.
#
# Usage: sandbox-op.sh reset   <vm-name> <owner>   revert to its snapshot "clean" (taken by new-vm.sh), start it again
#        sandbox-op.sh destroy <vm-name> <owner>   shut down, delete its snapshots, then the VM with its disks; delete
#                                                  its console-password Keychain item
# <owner> is the owner the caller acts for (the broker passes the plan's owner; per-owner isolation, PHASE7.md).
# Optional 4th argument `allow-contained`: act on a sandbox tagged `contained` (finding F08, 2026-12-01). Without it a
# contained VM is refused, because a reset or destroy wipes the evidence the emergency stop froze, and only the owner
# may decide that: the broker passes it only for a plan the owner approved with Touch ID knowing the VM was contained.
# Safety: refuses any VM that is not tagged `sandbox` AND `owner:<owner>`, or whose NICs are not all on that owner's
# network agents-<owner>, or that is tagged `contained` (unless allow-contained) — all checked on dom0 right before
# acting, not only by the caller, so a plan approved before a containment, or a run by hand, cannot slip through.
# Reset and the VIF lock (F17/F22, 2026-12-02): a reset needs the sandbox's NIC LOCKED to its MAC and one address
# (new-vm.sh does it at build time, sbx-vif-lock.sh for older sandboxes) and refuses otherwise. The revert brings back
# the snapshot's VIF (for a sandbox built before the lock, an unlocked one), so the lock is set again, and read back,
# with the values it had before the revert, and the host key tag (hostkey-ed25519:…, F17) put back likewise, BEFORE
# the VM starts; if either cannot be done the VM is left halted (fail closed). The host key itself is the one the
# "clean" snapshot holds, i.e. the one recorded at build time (or by sbx-hostkey-repin.sh), so the agent's pin holds.
# A sibling that stole the key before the reset still cannot use it: its own VIF may only send from its own address.
# Output: last line SANDBOX_OK <op> <vm> … or SANDBOX_FAILED <vm>: <why>.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
op=${1:?usage: sandbox-op.sh reset|destroy <vm-name> <owner>} vm=${2:?usage: sandbox-op.sh reset|destroy <vm-name> <owner>}
owner=${3:-} allow=${4:-}
# ConnectTimeout: an unreachable dom0 fails the job in seconds instead of holding the operation lock (E130).
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0)
log() { echo "$(date +%T) $vm: $*"; }
die() { echo "SANDBOX_FAILED $vm: $*"; exit 1; }
[[ $op == reset || $op == destroy ]] || die "unknown operation $op"
[[ $vm =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || die "bad VM name"
[[ $owner =~ '^[a-z][a-z0-9-]{0,30}$' ]] || die "an owner is required (sandbox-op.sh $op $vm <owner>)"
[[ -z $allow || $allow == allow-contained ]] || die "unknown fourth argument '$allow' (the only one is allow-contained)"

# One dom0 script; the name and operation are passed as arguments, never spliced into its code.
# (Each argument quoted for dom0's shell with ${(qq)}: ssh joins its arguments into one command line.)
out=$("${SSH[@]}" bash -s -- ${(qq)op} ${(qq)vm} ${(qq)owner} ${(qq)${allow:-none}} <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
op=$1 name=$2 owner=$3 allow=$4
uuids=$(xe vm-list name-label="$name" is-a-snapshot=false is-control-domain=false --minimal)
[ -n "$uuids" ] || { echo "FAIL no VM called $name"; exit 1; }
case $uuids in *,*) echo "FAIL more than one VM is called $name"; exit 1 ;; esac
vm=$uuids
case ",$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ')," in *,sandbox,*) ;; *) echo "FAIL $name is not tagged sandbox"; exit 1 ;; esac
case ",$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ')," in *,owner:$owner,*) ;; *) echo "FAIL $name is not tagged owner:$owner"; exit 1 ;; esac
# A contained VM (vm-contain.sh / the guard) is frozen as evidence: read the tag HERE, at run time, because the plan
# may have been approved before the containment (F08). Only the owner's explicit allow-contained lets it through.
tags=",$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' '),"
# A failed read (empty tags) must not pass as "not contained": the tags just read must still show the sandbox tag.
case $tags in *,sandbox,*) ;; *) echo "FAIL could not re-read the tags of $name"; exit 1 ;; esac
case $tags in
  *,contained,*) [ "$allow" = allow-contained ] || { echo "FAIL $name is tagged contained (emergency stop): refused without the owner's allow-contained"; exit 1; }
                 echo "$name is contained: acting on the owner's allow-contained" ;;
esac
lan=$(xe network-list name-label="agents-$owner" --minimal)
[ -n "$lan" ] || { echo "FAIL no network agents-$owner"; exit 1; }
for n in $(xe vif-list vm-uuid=$vm params=network-uuid --minimal | tr , ' '); do
  [ "$n" = "$lan" ] || { echo "FAIL $name has a NIC outside agents-$owner"; exit 1; }
done
if [ "$op" = reset ]; then
  snap=$(xe snapshot-list snapshot-of=$vm name-label=clean --minimal)
  [ -n "$snap" ] && case $snap in *,*) false ;; *) true ;; esac || { echo "FAIL no single snapshot 'clean'"; exit 1; }
  # The lock and the host key record as they are now (F17/F22): one NIC, locked to one address.
  vif=$(xe vif-list vm-uuid=$vm --minimal)
  case $vif in ""|*,*) echo "FAIL $name must have exactly one NIC"; exit 1 ;; esac
  lmac=$(xe vif-param-get uuid=$vif param-name=MAC)
  lmode=$(xe vif-param-get uuid=$vif param-name=locking-mode)
  lip=$(xe vif-param-get uuid=$vif param-name=ipv4-allowed | tr -d ' ')
  if [ "$lmode" != locked ] || ! echo "$lip" | grep -Eqx '[0-9]{1,3}(\.[0-9]{1,3}){3}'; then
    echo "FAIL $name's NIC is not locked to one address (locking-mode $lmode, ipv4-allowed '$lip'): lock it first (on the Mac: zsh projects/xcpng-migration/scripts/sbx-vif-lock.sh lock $name)"; exit 1
  fi
  hk=$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , '\n' | grep '^hostkey-ed25519:' || true)
  xe snapshot-revert snapshot-uuid=$snap || { echo "FAIL snapshot-revert"; exit 1; }
  # From here on a failure leaves the VM halted (forced off should it be running): never running unlocked.
  off() { [ "$(xe vm-param-get uuid=$vm param-name=power-state)" = halted ] || xe vm-shutdown uuid=$vm force=true; echo "FAIL $* ($name left halted)"; exit 1; }
  nv=$(xe vif-list vm-uuid=$vm --minimal)
  case $nv in ""|*,*) off "after the revert $name has not exactly one NIC" ;; esac
  [ "$(xe vif-param-get uuid=$nv param-name=MAC)" = "$lmac" ] || off "after the revert the NIC's MAC is not $lmac"
  xe vif-param-set uuid=$nv locking-mode=locked ipv4-allowed=$lip || off "could not lock the NIC again"
  [ "$(xe vif-param-get uuid=$nv param-name=locking-mode)" = locked ] && [ "$(xe vif-param-get uuid=$nv param-name=ipv4-allowed | tr -d ' ')" = "$lip" ] ||
    off "the NIC's lock did not hold after the revert"
  # The host key tag(s) exactly as before the revert (a revert may bring back the snapshot's tag set).
  for t in $(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , '\n' | grep '^hostkey-ed25519:' || true); do
    xe vm-param-remove uuid=$vm param-name=tags param-key="$t" || off "could not remove host key tag $t"
  done
  for t in $hk; do xe vm-param-add uuid=$vm param-name=tags param-key="$t" || off "could not restore host key tag $t"; done
  [ "$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , '\n' | grep '^hostkey-ed25519:' | sort)" = "$(printf '%s\n' $hk | grep . | sort)" ] ||
    off "the host key tag is not as before the revert"
  echo "NIC locked again to $lmac / $lip"
  [ "$(xe vm-param-get uuid=$vm param-name=power-state)" = running ] || xe vm-start uuid=$vm || { echo "FAIL vm-start after revert"; exit 1; }
  echo "OK reset $vm to $snap locked $lip"
else
  # The clean shutdown gets 120 s (E130): a guest without a working agent never answers it, and xe would wait for
  # ever with the job (and the operation lock) behind it. Then it is forced off, as before when the clean one failed.
  # (Killing the xe client does not cancel XAPI's clean-shutdown task; XAPI probably accepts the forced shutdown
  # alongside it: not tested on the host.)
  [ "$(xe vm-param-get uuid=$vm param-name=power-state)" = halted ] || timeout 120 xe vm-shutdown uuid=$vm || xe vm-shutdown uuid=$vm force=true || { echo "FAIL shutdown"; exit 1; }
  for s in $(xe snapshot-list snapshot-of=$vm --minimal | tr , ' '); do xe snapshot-uninstall snapshot-uuid=$s force=true >/dev/null || { echo "FAIL removing snapshot $s"; exit 1; }; done
  xe vm-uninstall uuid=$vm force=true >/dev/null || { echo "FAIL vm-uninstall"; exit 1; }
  echo "OK destroy $vm"
fi
DOM0
)
print -r -- "$out" | sed 's/^/  dom0: /'
last=${out##*$'\n'}
[[ $last == OK* ]] || die "${last#FAIL }"
if [[ $op == reset ]]; then
  # Back up when SSH answers on its LOCKED address with its RECORDED host key (phase 11, 2026-12-04): the strongest proof
  # (only this VM's VIF can send from that address, and only the clean snapshot holds that key), and seconds after the
  # guest is up, where XAPI's copy of the guest agent's report came 60-120 s later. Through agent-gw's jump user with
  # the sandbox key, a throw-away known_hosts holding exactly the recorded key (the hostkey-ed25519 tag, put back above).
  uuid=${${last#OK reset }%% *}
  lip=${last##* locked }
  [[ $lip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || die "unexpected locked address '$lip'"
  hk=$("${SSH[@]}" "xe vm-param-get uuid=$uuid param-name=tags" | tr ',' '\n' | tr -d ' ' | sed -n 's/^hostkey-ed25519://p')
  [[ $hk =~ '^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$' ]] || die "reverted and started, but its recorded host key tag is missing or malformed"
  kh=$(mktemp); print -r -- "$lip ssh-ed25519 $hk" > $kh
  SK=~/.ssh/vmh000_sandbox_ed25519
  G=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=$kh -o ConnectTimeout=8 -i $SK
     -o "ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=$HOME/.ssh/known_hosts_vmh000 -o ConnectTimeout=8 -i $SK jump@$SITE_AGW" ops@$lip)
  t=$SECONDS; up=0
  while (( SECONDS - t < 300 )); do $G true 2>/dev/null && { up=1; break; }; sleep 3; done
  \rm -f $kh
  (( up )) || die "reverted and started, but no SSH on its locked address $lip with its recorded host key after 5 min"
  log "back up at $lip (SSH with the recorded host key after $((SECONDS - t)) s)"
  echo "SANDBOX_OK reset $vm $uuid $lip"
else
  source $here/secrets.sh
  item=VMCONSOLE_${${vm:u}//-/_}
  security delete-generic-password -s vmh000-xcpng -a $item >/dev/null 2>&1 && log "Keychain item $item deleted" || log "no Keychain item $item"
  echo "SANDBOX_OK destroy $vm"
fi
