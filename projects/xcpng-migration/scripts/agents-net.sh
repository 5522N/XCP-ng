#!/bin/zsh
# agents-net.sh: per-owner sandbox networks on vmh000 (projects/management-agent/PHASE7.md, "Per-owner isolation").
#
# Each sandbox owner gets its OWN private XCP-ng network `agents-<owner>` (no physical NIC), so sandboxes of
# different owners share no network segment at all. agent-gw has one NIC on each; NIC device d serves the subnet
# 10.66.(d-1).0/24, with the gateway at .1 and DHCP .100-.199. agent-gw routes only to the internet allow-list and
# drops everything to private ranges, which includes every other owner's subnet.
#
# Usage: agents-net.sh ensure <owner>   create the network and agent-gw's NIC on it if missing, then re-run
#                                       agent-gw-setup.sh so the gateway serves it; prints AGENTS_NET_OK <owner> <subnet>
#        agents-net.sh remove <owner>   reclaim an owner's network once NO VM or snapshot uses it any more: unplug and
#                                       delete agent-gw's NIC on it, delete the network, re-run agent-gw-setup.sh
#        agents-net.sh list             owner, network uuid, gateway NIC device, subnet
# Run it under the operation lock when calling it by hand (with-ops-lock.sh); new-vm.sh calls `ensure` in sandbox mode.
# Limits: agent-gw's allowed NIC devices are 1-15 here, so at most 15 owners; set, NOT tested beyond 2 (XCP-ng's
# documented per-VM VIF limit may be lower). Networks are not reclaimed automatically: every owner name that ever
# created a sandbox keeps its network and gateway NIC until `remove`.
set -u
here=${0:A:h}
DOM0=(ssh -o BatchMode=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@192.0.2.7)
cmd=${1:?usage: agents-net.sh ensure <owner> | list}
die() { echo "AGENTS_NET_FAILED: $*"; exit 1; }

list() {
  "${DOM0[@]}" 'gw=$(xe vm-list name-label=agent-gw --minimal)
    for n in $(xe network-list --minimal | tr , " "); do
      name=$(xe network-param-get uuid=$n param-name=name-label)
      case $name in agents-*) ;; *) continue ;; esac
      d=$(xe vif-list vm-uuid=$gw network-uuid=$n params=device --minimal)
      echo "${name#agents-} $n ${d:-none} ${d:+10.66.$((d-1)).0/24}"
    done' 2>&1 | grep -v '^\*\*'
}

case $cmd in
  list) list ;;
  ensure)
    owner=${2:?usage: agents-net.sh ensure <owner>}
    [[ $owner =~ '^[a-z][a-z0-9-]{0,30}$' ]] || die "owner must be lower-case letters, digits and '-' (starting with a letter)"
    out=$("${DOM0[@]}" bash -s -- "$owner" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
owner=$1; name="agents-$owner"
gw=$(xe vm-list name-label=agent-gw --minimal)
[ -n "$gw" ] || { echo "FAIL no agent-gw VM"; exit 1; }
net=$(xe network-list name-label="$name" --minimal)
if [ -z "$net" ]; then
  net=$(xe network-create name-label="$name" name-description="Private network for the sandboxes of owner $owner: no physical interface; egress only through agent-gw (projects/management-agent/PHASE7.md)") || { echo "FAIL network-create"; exit 1; }
  echo "created network $name $net"
fi
case $net in *,*) echo "FAIL more than one network called $name"; exit 1 ;; esac
v=$(xe vif-list vm-uuid=$gw network-uuid=$net --minimal)
if [ -z "$v" ]; then
  used=" $(xe vif-list vm-uuid=$gw params=device --minimal | tr , ' ') "
  dev=; for d in $(xe vm-param-get uuid=$gw param-name=allowed-VIF-devices | tr -d ' ' | tr ';' ' '); do
    [ "$d" -ge 1 ] && [ "$d" -le 15 ] && case "$used" in *" $d "*) ;; *) dev=$d; break ;; esac
  done
  [ -n "$dev" ] || { echo "FAIL agent-gw has no free NIC device (at most 15 owners)"; exit 1; }
  # An explicit, locally administered MAC: `mac=random` gave c6:c6:c6:c6:c6:c6 here (2026-11-30).
  m=$(printf "02:%02x:%02x:%02x:%02x:%02x" $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)))
  v=$(xe vif-create vm-uuid=$gw network-uuid=$net device=$dev mac=$m) && xe vif-plug uuid=$v || { echo "FAIL vif"; exit 1; }
  echo "agent-gw NIC $dev on $name ($m)"
fi
d=$(xe vif-param-get uuid=$v param-name=device)
echo "OK $owner $net $d 10.66.$((d-1)).0/24"
DOM0
)
    print -r -- "$out" | sed 's/^/  dom0: /'
    last=${out##*$'\n'}
    [[ $last == OK* ]] || die "${last#FAIL }"
    read -r _ _ net dev subnet <<< "$last"
    # Have the gateway serve it: re-run the (idempotent) gateway setup unless the gateway already has its address
    # there. Other owners' networks keep working meanwhile (allow4 is kept; services restart only on change).
    gwaddr=${subnet%0/24}1
    if ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_xcpng_ed25519 ops@192.0.2.9 "ip -4 -o addr show | grep -q ' $gwaddr/24 ' && sudo nft list chain inet agw forward | grep -q '${subnet}'"; then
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
    out=$("${DOM0[@]}" bash -s -- "$owner" <<'DOM0' 2>&1 | grep -v '^\*\*'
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
echo "OK removed $name"
DOM0
)
    print -r -- "$out" | sed 's/^/  dom0: /'
    [[ ${out##*$'\n'} == OK* ]] || die "${${out##*$'\n'}#FAIL }"
    gwout=$(zsh $here/agent-gw-setup.sh 2>&1); print -r -- "$gwout" | tail -4 | sed 's/^/  gw: /'
    [[ $gwout == *AGW_OK* ]] || die "network removed, but agent-gw-setup.sh failed"
    echo "AGENTS_NET_OK removed $owner"
    ;;
  *) die "unknown command $cmd" ;;
esac
