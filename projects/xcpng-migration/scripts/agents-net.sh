#!/bin/zsh
# agents-net.sh: per-owner sandbox networks on vmh000 (projects/management-agent/PHASE7.md, "Per-owner isolation").
#
# Each sandbox owner gets its OWN private XCP-ng network `agents-<owner>` (no physical NIC), so sandboxes of
# different owners share no network segment at all. agent-gw has one NIC on each; NIC device d serves the subnet
# <SITE_SBX_PREFIX>.(d-1).0/24 (site.conf), with the gateway at .1 and DHCP .100-.199. agent-gw routes only to the internet allow-list and
# drops everything to private ranges, which includes every other owner's subnet.
#
# Usage: agents-net.sh ensure <owner>   create the network and agent-gw's NIC on it if missing, then re-run
#                                       agent-gw-setup.sh so the gateway serves it; prints AGENTS_NET_OK <owner> <subnet>.
#                                       It also sets the VIF locking defaults (F17/F22, 2026-12-02): agent-gw's NIC
#                                       explicitly `unlocked` (it forwards for the sandboxes), and the network's
#                                       default-locking-mode `disabled` once every VM's VIF on it is locked, so a VIF
#                                       nobody locked passes no traffic at all (see the ensure branch)
#        agents-net.sh remove <owner>   reclaim an owner's network once NO VM or snapshot uses it any more: unplug and
#                                       delete agent-gw's NIC on it, delete the network, re-run agent-gw-setup.sh;
#                                       when it was the LAST owner network, put agent-gw into IDLE instead (dnsmasq and
#                                       agw-dnsset off and disabled, jump key removed; see the remove branch)
#        agents-net.sh list             owner, network uuid, gateway NIC device, subnet
# Run it under the operation lock when calling it by hand (with-ops-lock.sh); new-vm.sh calls `ensure` in sandbox mode.
# Limits: agent-gw's allowed NIC devices are 1-15 here, so at most 15 owners; set, NOT tested beyond 2 (XCP-ng's
# documented per-VM VIF limit may be lower). Networks are not reclaimed automatically: every owner name that ever
# created a sandbox keeps its network and gateway NIC until `remove`.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
DOM0=(ssh -o BatchMode=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0)
cmd=${1:?usage: agents-net.sh ensure <owner> | remove <owner> | list}
die() { echo "AGENTS_NET_FAILED: $*"; exit 1; }

list() {
  "${DOM0[@]}" 'gw=$(xe vm-list name-label=agent-gw --minimal)
    for n in $(xe network-list --minimal | tr , " "); do
      name=$(xe network-param-get uuid=$n param-name=name-label)
      case $name in agents-*) ;; *) continue ;; esac
      d=$(xe vif-list vm-uuid=$gw network-uuid=$n params=device --minimal)
      echo "${name#agents-} $n ${d:-none} ${d:+'"$SITE_SBX_PREFIX"'.$((d-1)).0/24}"
    done' 2>&1 | grep -v '^\*\*'
}

case $cmd in
  list) list ;;
  ensure)
    owner=${2:?usage: agents-net.sh ensure <owner>}
    [[ $owner =~ '^[a-z][a-z0-9-]{0,30}$' ]] || die "owner must be lower-case letters, digits and '-' (starting with a letter)"
    out=$("${DOM0[@]}" bash -s -- ${(qq)owner} ${(qq)SITE_SBX_PREFIX} <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
owner=$1; sbx=$2; name="agents-$owner"
gw=$(xe vm-list name-label=agent-gw --minimal)
[ -n "$gw" ] || { echo "FAIL no agent-gw VM"; exit 1; }
net=$(xe network-list name-label="$name" --minimal)
if [ -z "$net" ]; then
  net=$(xe network-create name-label="$name" name-description="Private network for the sandboxes of owner $owner: no physical interface; egress only through agent-gw (projects/management-agent/PHASE7.md)") || { echo "FAIL network-create"; exit 1; }
  echo "created network $name $net"
  # F22 (live deploy, 2026-12-03): XAPI refuses default-locking-mode on a network that has an active VIF ("Network has
  # active VIFs"), so the default can only be set NOW, before agent-gw's NIC is plugged. A VIF nobody locked then passes
  # nothing; agent-gw's own NIC is set explicitly to unlocked below, sandboxes are locked explicitly by new-vm.sh.
  xe network-param-set uuid=$net default-locking-mode=disabled || { echo "FAIL could not set default-locking-mode on new network $name"; exit 1; }
  echo "network $name: default-locking-mode disabled (set at creation)"
fi
case $net in *,*) echo "FAIL more than one network called $name"; exit 1 ;; esac
v=$(xe vif-list vm-uuid=$gw network-uuid=$net --minimal)
if [ -z "$v" ]; then
  used=" $(xe vif-list vm-uuid=$gw params=device --minimal | tr , ' ') "
  dev=; for d in $(xe vm-param-get uuid=$gw param-name=allowed-VIF-devices | tr -d ' ' | tr ';' ' '); do
    [ "$d" -ge 1 ] && [ "$d" -le 15 ] && case "$used" in *" $d "*) ;; *) dev=$d; break ;; esac
  done
  [ -n "$dev" ] || { echo "FAIL agent-gw has no free NIC device (at most 15 owners)"; exit 1; }
  # An explicit, locally administered MAC: `mac=random` gave a MAC whose six bytes were all 0xc6 here (2026-11-30).
  m=$(printf "02:%02x:%02x:%02x:%02x:%02x" $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)))
  v=$(xe vif-create vm-uuid=$gw network-uuid=$net device=$dev mac=$m) && xe vif-plug uuid=$v || { echo "FAIL vif"; exit 1; }
  echo "agent-gw NIC $dev on $name ($m)"
fi
# VIF locking (F17/F22, 2026-12-02). Sandbox VIFs are locked to their MAC and address (new-vm.sh, sbx-vif-lock.sh).
# agent-gw's own NIC must not be: it sends replies from internet addresses on behalf of the sandboxes, so it is set
# EXPLICITLY to `unlocked` (read back), before anything else changes. Then the network's default becomes `disabled`:
# a VIF left on network_default (one made by hand, or a snapshot VIF just reverted, before sandbox-op.sh re-locks it)
# then passes nothing, instead of everything. The default is switched only once every VM's VIF on the network is
# locked (or disabled), so an older, not yet locked sandbox is never cut off here; ensure says which ones still are
# (sbx-vif-lock.sh runs ensure again after locking them). Undo: xe network-param-set uuid=<net> default-locking-mode=unlocked.
[ "$(xe vif-param-get uuid=$v param-name=locking-mode)" = unlocked ] || xe vif-param-set uuid=$v locking-mode=unlocked
[ "$(xe vif-param-get uuid=$v param-name=locking-mode)" = unlocked ] || { echo "FAIL could not set agent-gw's NIC on $name to unlocked"; exit 1; }
dl=$(xe network-param-get uuid=$net param-name=default-locking-mode)
if [ "$dl" != disabled ]; then
  open=
  for x in $(xe vif-list network-uuid=$net --minimal | tr , ' '); do
    [ "$x" = "$v" ] && continue
    xvm=$(xe vif-param-get uuid=$x param-name=vm-uuid)
    [ "$(xe vm-param-get uuid=$xvm param-name=is-a-snapshot)" = true ] && continue
    case $(xe vif-param-get uuid=$x param-name=locking-mode) in locked|disabled) ;; *) open="$open $(xe vm-param-get uuid=$xvm param-name=name-label)" ;; esac
  done
  if [ -z "$open" ]; then
    # XAPI refuses this while any VIF on the network is active (seen live 2026-12-03: "Network has active VIFs"; agent-gw's
    # NIC always is). Then the default stays as it is: every VM's VIF on the network is already locked explicitly, which
    # is what the broker's and the guard's checks require; the default only covers a VIF someone adds by hand.
    if xe network-param-set uuid=$net default-locking-mode=disabled 2>/dev/null; then
      echo "network $name: default-locking-mode disabled (was $dl): a VIF nobody locked passes nothing"
    else
      echo "NOTE network $name keeps default-locking-mode $dl: XAPI allows the change only with no active VIF on the network; every VM VIF on it is locked explicitly"
    fi
  else
    echo "NOTE network $name keeps default-locking-mode $dl: the VIFs of$open are not locked (sbx-vif-lock.sh lock <vm>)"
  fi
fi
d=$(xe vif-param-get uuid=$v param-name=device)
echo "OK $owner $net $d $sbx.$((d-1)).0/24"
DOM0
)
    print -r -- "$out" | sed 's/^/  dom0: /'
    last=${out##*$'\n'}
    [[ $last == OK* ]] || die "${last#FAIL }"
    read -r _ _ net dev subnet <<< "$last"
    # Have the gateway serve it: re-run the (idempotent) gateway setup unless the gateway already has its address
    # there. Other owners' networks keep working meanwhile (allow4 is kept; services restart only on change).
    gwaddr=${subnet%0/24}1
    if ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_xcpng_ed25519 ops@$SITE_AGW "ip -4 -o addr show | grep -q ' $gwaddr/24 ' && sudo nft list chain inet agw forward | grep -q '${subnet}'"; then
      echo "  gw: already serves $subnet"
    else
      gwout=$(zsh $here/agent-gw-setup.sh 2>&1); print -r -- "$gwout" | tail -4 | sed 's/^/  gw: /'
      [[ $gwout == *AGW_OK* ]] || die "agent-gw-setup.sh failed"
    fi
    echo "AGENTS_NET_OK $owner $subnet"
    ;;
  remove)
    owner=${2:?usage: agents-net.sh remove <owner>}
    [[ $owner =~ '^[a-z][a-z0-9-]{0,30}$' ]] || die "bad owner"
    out=$("${DOM0[@]}" bash -s -- ${(qq)owner} <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
name="agents-$1"
net=$(xe network-list name-label="$name" --minimal)
[ -n "$net" ] || { echo "FAIL no network $name"; exit 1; }
case $net in *,*) echo "FAIL more than one network called $name"; exit 1 ;; esac
gw=$(xe vm-list name-label=agent-gw --minimal)
# Any VIF on it other than agent-gw's (a VM, a halted VM or a snapshot) means it is still in use.
for v in $(xe vif-list network-uuid=$net --minimal | tr , ' '); do
  [ "$(xe vif-param-get uuid=$v param-name=vm-uuid)" = "$gw" ] && continue
  echo "FAIL still used by $(xe vm-param-get uuid=$(xe vif-param-get uuid=$v param-name=vm-uuid) param-name=name-label)"; exit 1
done
for v in $(xe vif-list network-uuid=$net vm-uuid=$gw --minimal | tr , ' '); do xe vif-unplug uuid=$v; xe vif-destroy uuid=$v || { echo "FAIL vif-destroy"; exit 1; }; done
xe network-destroy uuid=$net || { echo "FAIL network-destroy"; exit 1; }
# How many owner networks agent-gw still serves: none left means the Mac puts the gateway into idle (below).
left=0
for v in $(xe vif-list vm-uuid=$gw --minimal | tr , ' '); do
  case $(xe network-param-get uuid=$(xe vif-param-get uuid=$v param-name=network-uuid) param-name=name-label) in agents-*) left=$((left + 1)) ;; esac
done
echo "OK removed $name left=$left"
DOM0
)
    print -r -- "$out" | sed 's/^/  dom0: /'
    last=${out##*$'\n'}
    [[ $last == OK* ]] || die "${last#FAIL }"
    left=${last##*left=}
    [[ $left =~ '^[0-9]+$' ]] || die "network removed, but could not count the owner networks left ('$last')"
    if (( left > 0 )); then
      # Other owners remain: the (idempotent) gateway setup rewrites the config for them and deletes the
      # NetworkManager connection of the network that is gone.
      gwout=$(zsh $here/agent-gw-setup.sh 2>&1); print -r -- "$gwout" | tail -4 | sed 's/^/  gw: /'
      [[ $gwout == *AGW_OK* ]] || die "network removed, but agent-gw-setup.sh failed"
    else
      # The LAST owner network is gone. agent-gw-setup.sh refuses to run with no owner network, and a gateway
      # config with no owner interfaces would be unsafe (dnsmasq without interface= lines listens on the LAN; the
      # jump user without permitopen limits could forward anywhere). So switch the sandbox side OFF instead
      # (2026-11-30): stop and disable agw-dnsset and dnsmasq (both: agw-dnsset Requires= dnsmasq, so leaving it
      # enabled would start dnsmasq again at boot); empty the jump user's authorized_keys (the sandbox key opens
      # nothing); delete the agents-* NetworkManager connections. agents.conf is left as it is (its interface=
      # lines name NICs that no longer exist, so a stray start binds nothing) and nftables stays loaded (its
      # rules are fail-closed for any non-WAN interface). The next `ensure` re-runs agent-gw-setup.sh, which
      # rewrites the config and restarts both services because they are inactive (set, not tested from idle).
      gwout=$(ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_xcpng_ed25519 ops@$SITE_AGW 'sudo bash -s' <<'IDLE' 2>&1
set -uo pipefail
for u in agw-dnsset dnsmasq; do systemctl disable --now -q "$u" 2>/dev/null; echo "$u: $(systemctl is-enabled "$u" 2>/dev/null) $(systemctl is-active "$u" 2>/dev/null)"; done
if [[ -d /home/jump/.ssh ]]; then : > /home/jump/.ssh/authorized_keys; echo "jump: authorized_keys emptied ($(wc -c < /home/jump/.ssh/authorized_keys) bytes)"; fi
while IFS= read -r c; do [[ -n $c ]] || continue; nmcli con delete "$c" >/dev/null && echo "removed connection $c"; done < <(nmcli -t -f NAME con show | grep '^agents-' || true)
if systemctl is-active -q agw-dnsset || systemctl is-active -q dnsmasq || systemctl is-enabled -q dnsmasq 2>/dev/null; then echo "IDLE_FAILED a service is still on"; exit 1; fi
[[ ! -s /home/jump/.ssh/authorized_keys ]] || { echo "IDLE_FAILED jump key still present"; exit 1; }
echo AGW_IDLE_OK
IDLE
)
      print -r -- "$gwout" | sed 's/^/  gw: /'
      [[ $gwout == *AGW_IDLE_OK* ]] || die "network removed, but putting agent-gw into idle failed"
    fi
    echo "AGENTS_NET_OK removed $owner"
    ;;
  *) die "unknown command $cmd" ;;
esac
