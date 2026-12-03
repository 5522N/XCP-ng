#!/bin/zsh
# sbx-vif-lock.sh: lock an EXISTING sandbox's network interface (VIF) in XCP-ng to its own MAC and its current IPv4
# address, and give it a DHCP reservation for that address on agent-gw (security findings F17 and F22, 2026-12-02).
# Sandboxes built by new-vm.sh since 2026-12-02 are locked at build time; this is for the ones built before, and the
# undo. Run on the Mac, under the operation lock:
#   zsh projects/xcpng-migration/scripts/with-ops-lock.sh "lock sandbox VIF <vm>" -- zsh projects/xcpng-migration/scripts/sbx-vif-lock.sh lock <vm>
#
# Usage: sbx-vif-lock.sh status          every sandbox: owner, MAC, locking mode, allowed address, reported address,
#                                        host key recorded or not; every owner network's default locking mode (read only)
#        sbx-vif-lock.sh lock <vm>       lock the VIF to its MAC and the address the guest reports now (it must be in its
#                                        owner's subnet, .100-.199, and locked to no other VIF), then re-run
#                                        agent-gw-setup.sh (the reservation; DHCP serves only reserved MACs) and
#                                        agents-net.sh ensure (switches the owner network's default to `disabled` once
#                                        every VIF on it is locked), then check the sandbox still answers from agent-gw
#        sbx-vif-lock.sh unlock <vm>     the undo: the VIF back to network_default with no allowed address, and the owner
#                                        network's default back to `unlocked` (with `disabled` the VIF would pass nothing);
#                                        then agent-gw-setup.sh (drops the reservation: the sandbox keeps its address until
#                                        its lease runs out, at most 12 h, and then gets none from the reservation-only
#                                        DHCP; to undo the whole change, run master's agent-gw-setup.sh from before it)
#
# What locking does (dom0's /usr/libexec/xenopsd/setup-vif-rules, read 2026-12-02): the VIF passes its own DHCP
# requests, ARP from its own MAC for its own address, and IPv4 from its own MAC and address; everything else, IPv6
# included, is dropped in the virtual switch. So a sandbox can no longer answer for a sibling's address (F17: the
# agent's ssh to the sibling cannot land on it) or send frames under a sibling's MAC (F22: the guard's MAC attribution
# holds). Setting the lock on a running VIF reprograms the switch at once: expect a blip of about a second, no more
# (set, not measured here).
# Changes a host (dom0 VIF and network parameters, agent-gw's dnsmasq and nftables). Prints the undo for each step.
# Output: last line LOCK_OK / UNLOCK_OK / STATUS_OK, or SBXLOCK_FAILED <why>.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/sbx-lib.sh
K=~/.ssh/vmh000_xcpng_ed25519
DOM0=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i $K root@$SITE_DOM0)
AGW=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$SITE_AGW)
die() { echo "SBXLOCK_FAILED: $*"; exit 1; }
cmd=${1:?usage: sbx-vif-lock.sh status | lock <vm> | unlock <vm>}
vmname=${2:-}
[[ $cmd == status || $vmname =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || die "a sandbox VM name is required (sbx-vif-lock.sh $cmd <vm>)"

case $cmd in
  status)
    "${DOM0[@]}" bash -s <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
for n in $(xe network-list --minimal | tr , ' '); do
  name=$(xe network-param-get uuid=$n param-name=name-label)
  case $name in agents-*) echo "network $name default-locking-mode=$(xe network-param-get uuid=$n param-name=default-locking-mode)" ;; esac
done
for vm in $(xe vm-list is-a-snapshot=false is-control-domain=false --minimal | tr , ' '); do
  tags=",$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' '),"
  case $tags in *,sandbox,*) ;; *) continue ;; esac
  hk=no; case $tags in *,hostkey-ed25519:*) hk=yes ;; esac
  ip=$(xe vm-param-get uuid=$vm param-name=networks 2>/dev/null | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
  for v in $(xe vif-list vm-uuid=$vm --minimal | tr , ' '); do
    echo "sandbox $(xe vm-param-get uuid=$vm param-name=name-label) $(xe vm-param-get uuid=$vm param-name=power-state) mac=$(xe vif-param-get uuid=$v param-name=MAC) locking-mode=$(xe vif-param-get uuid=$v param-name=locking-mode) ipv4-allowed=[$(xe vif-param-get uuid=$v param-name=ipv4-allowed | tr -d ' ')] reports=${ip:-none} host-key-recorded=$hk"
  done
done
DOM0
    echo STATUS_OK ;;

  lock|unlock)
    # The address to lock is the one the guest reports, which the guest controls. So it must ALSO be the address
    # agent-gw's DHCP leased to that VIF's MAC (read-only: dnsmasq's lease file). Read here, checked on dom0 below,
    # where the MAC is known; no lease, or another address, refuses the lock (review of 2026-12-02).
    leases=-
    if [[ $cmd == lock ]]; then
      lr=$("${AGW[@]}" 'cat /var/lib/dnsmasq/dnsmasq.leases; echo LEASES_DONE' 2>&1)
      [[ ${lr##*$'\n'} == LEASES_DONE ]] || die "could not read agent-gw's DHCP leases"
      leases=$(print -r -- "$lr" | awk '$2 ~ /^[0-9a-f:]+$/ && $3 ~ /^[0-9.]+$/ {printf "%s,%s;", $2, $3}')
      leases=${leases:--}
    fi
    # One dom0 script: checks, the change, the read-back. The name, prefix, operation and leases are arguments, never code.
    out=$("${DOM0[@]}" "$(sbx_remote_cmd "$cmd" "$vmname" "$SITE_SBX_PREFIX" "$leases")" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
op=$1 name=$2 sbx=$3 leases=$4
fail() { echo "FAIL $*"; exit 1; }
vm=$(xe vm-list name-label="$name" is-a-snapshot=false is-control-domain=false --minimal)
[ -n "$vm" ] || fail "no VM called $name"
case $vm in *,*) fail "more than one VM is called $name" ;; esac
tags=",$(xe vm-param-get uuid=$vm param-name=tags | tr -d ' '),"
case $tags in *,sandbox,*) ;; *) fail "$name is not tagged sandbox" ;; esac
owner=$(echo "$tags" | tr , '\n' | sed -n 's/^owner://p')
echo "$owner" | grep -Eqx '[a-z][a-z0-9-]{0,30}' || fail "$name has no single valid owner tag"
net=$(xe network-list name-label="agents-$owner" --minimal)
[ -n "$net" ] && case $net in *,*) false ;; *) true ;; esac || fail "no single network agents-$owner"
vif=$(xe vif-list vm-uuid=$vm --minimal)
case $vif in ""|*,*) fail "$name must have exactly one NIC" ;; esac
[ "$(xe vif-param-get uuid=$vif param-name=network-uuid)" = "$net" ] || fail "$name's NIC is not on agents-$owner"
mac=$(xe vif-param-get uuid=$vif param-name=MAC)
pmode=$(xe vif-param-get uuid=$vif param-name=locking-mode)
pallow=$(xe vif-param-get uuid=$vif param-name=ipv4-allowed | tr -d ' ')
echo "before: $name ($vm) owner $owner, NIC $vif mac $mac locking-mode $pmode ipv4-allowed '$pallow'"
if [ "$op" = unlock ]; then
  xe vif-param-set uuid=$vif locking-mode=network_default || fail "could not set locking-mode"
  xe vif-param-clear uuid=$vif param-name=ipv4-allowed || fail "could not clear ipv4-allowed"
  # With the network's default `disabled`, an unlocked VIF would pass nothing: put the default back to unlocked.
  dl=$(xe network-param-get uuid=$net param-name=default-locking-mode)
  [ "$dl" = unlocked ] || { xe network-param-set uuid=$net default-locking-mode=unlocked || fail "could not set the network default"; echo "network agents-$owner: default-locking-mode $dl -> unlocked"; }
  echo "after: locking-mode $(xe vif-param-get uuid=$vif param-name=locking-mode) ipv4-allowed '$(xe vif-param-get uuid=$vif param-name=ipv4-allowed)'"
  echo "OK unlock $name $owner $mac"
  exit 0
fi
[ "$(xe vm-param-get uuid=$vm param-name=power-state)" = running ] || fail "$name is not running (its address is read from its guest agent; start it first)"
gw=$(xe vm-list name-label=agent-gw --minimal)
d=$(xe vif-list vm-uuid=$gw network-uuid=$net params=device --minimal)
echo "$d" | grep -Eqx '[0-9]+' && [ "$d" -ge 1 ] && [ "$d" -le 15 ] || fail "agent-gw has no usable NIC on agents-$owner"
pre="$sbx.$((d - 1))."
ip=$(xe vm-param-get uuid=$vm param-name=networks 2>/dev/null | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
case $ip in "$pre"1[0-9][0-9]) ;; *) fail "$name reports '${ip:-nothing}', not an address in ${pre}100-199" ;; esac
case ${ip##*.} in 0*) fail "unexpected address $ip" ;; esac
# The guest's report must match agent-gw's lease for this MAC (the guest cannot write that).
lease=$(echo "$leases" | tr ';' '\n' | awk -F, -v m="$mac" '$1==m {print $2}' | sort -u)
[ -n "$lease" ] || fail "agent-gw holds no DHCP lease for $mac: cannot confirm the address $name reports ($ip); refused"
[ "$lease" = "$ip" ] || fail "$name reports $ip, but agent-gw leased '$(echo $lease)' to $mac: refused (check which is right before locking)"
echo "the reported address $ip matches agent-gw's lease for $mac"
# No other VIF on the network (snapshots included) may already be allowed this address.
for x in $(xe vif-list network-uuid=$net --minimal | tr , ' '); do
  [ "$x" = "$vif" ] && continue
  [ "$(xe vif-param-get uuid=$x param-name=MAC)" = "$mac" ] && continue   # this VM's own snapshot VIF
  case ";$(xe vif-param-get uuid=$x param-name=ipv4-allowed | tr -d ' ');" in *";$ip;"*) fail "$ip is already locked to another VIF ($x)" ;; esac
done
if [ "$pmode" = locked ] && [ "$pallow" = "$ip" ]; then echo "already locked to $mac / $ip"
else
  echo "UNDO xe vif-param-set uuid=$vif locking-mode=$pmode; xe vif-param-clear uuid=$vif param-name=ipv4-allowed${pallow:+ (it was '$pallow')}"
  xe vif-param-set uuid=$vif locking-mode=locked ipv4-allowed=$ip || fail "could not lock the VIF"
fi
lm=$(xe vif-param-get uuid=$vif param-name=locking-mode) a4=$(xe vif-param-get uuid=$vif param-name=ipv4-allowed | tr -d ' ')
[ "$lm" = locked ] && [ "$a4" = "$ip" ] || fail "the lock did not hold (locking-mode '$lm', ipv4-allowed '$a4')"
echo "after: locking-mode $lm ipv4-allowed $a4"
echo "OK lock $name $owner $mac $ip"
DOM0
)
    print -r -- "$out" | sed 's/^/  dom0: /'
    last=${out##*$'\n'}
    [[ $last == OK\ * ]] || die "${last#FAIL }"
    read -r _ _ _ owner mac ip <<< "$last"
    [[ $owner =~ '^[a-z][a-z0-9-]{0,30}$' && $mac =~ '^[0-9a-f]{2}(:[0-9a-f]{2}){5}$' ]] || die "unexpected answer '$last'"
    # The reservation follows the lock (agent-gw-setup.sh reads locked VIFs from XAPI): written on lock, dropped on unlock.
    gwout=$(zsh $here/agent-gw-setup.sh 2>&1); print -r -- "$gwout" | grep -E 'DHCP reservations|WARNING|AGW_|restarted|re-read' | sed 's/^/  gw: /'
    [[ $gwout == *AGW_OK* ]] || die "the VIF is ${cmd}ed, but agent-gw-setup.sh failed (see its output; undo above)"
    if [[ $cmd == unlock ]]; then echo "UNLOCK_OK $vmname"; exit 0; fi
    [[ $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || die "unexpected address '$ip'"
    # agents-net.sh ensure: switches the owner network's default to `disabled` once every VIF on it is locked.
    nout=$(zsh $here/agents-net.sh ensure $owner 2>&1); print -r -- "$nout" | grep -E 'default-locking-mode|NOTE|AGENTS_NET' | sed 's/^/  net: /'
    [[ ${nout##*$'\n'} == AGENTS_NET_OK* ]] || die "locked and reserved, but agents-net.sh ensure $owner failed"
    # Checks: the reservation is on agent-gw, and the sandbox still answers there (ping from agent-gw, 3 s, three tries).
    chk=$("${AGW[@]}" "grep -qx ${(qq)mac},${(qq)ip} /etc/agw-dhcp-hosts && echo RES_OK; for i in 1 2 3; do ping -c 1 -W 3 ${(qq)ip} >/dev/null 2>&1 && { echo PING_OK; break; }; sleep 2; done" 2>&1)
    [[ $chk == *RES_OK* ]] || die "the reservation $mac,$ip is not in agent-gw's /etc/agw-dhcp-hosts"
    [[ $chk == *PING_OK* ]] || die "locked and reserved, but $vmname ($ip) does not answer ping from agent-gw: check it (undo: sbx-vif-lock.sh unlock $vmname)"
    echo "  $vmname answers from agent-gw at $ip; reservation $mac,$ip in place"
    echo "LOCK_OK $vmname $mac $ip" ;;
  *) die "unknown command $cmd (status | lock <vm> | unlock <vm>)" ;;
esac
