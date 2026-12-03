#!/bin/bash
# vif-drop-count.sh: READ-ONLY, runs on dom0 (sent over ssh: `ssh root@<SITE_DOM0> bash -s -- <vm-name> < host/vif-drop-count.sh`).
# Prints the lock state of a VM's only NIC and the packet count of that NIC's "drop everything else" flow in the
# virtual switch (security findings F17/F22, 2026-12-02). For a LOCKED VIF, dom0's /usr/libexec/xenopsd/setup-vif-rules
# installs allow flows for the VIF's own DHCP, ARP and IPv4 (own MAC and address) and one flow at priority 4000 that
# drops the rest; its n_packets therefore counts the frames the lock stopped (forged MAC or address, IPv6, ...).
# Used by scripts/sbx-lock-verify.sh and agent/tests/gate-phase7-isolation.sh to prove a spoofed frame died in the
# switch, not at agent-gw.
# Output, last line: "DROPCOUNT <locking-mode> <ipv4-allowed> <mac> <n_packets>" or "FAIL <why>". Changes nothing.
set -u
name=${1:?usage: vif-drop-count.sh <vm-name>}
fail() { echo "FAIL $*"; exit 1; }
vm=$(xe vm-list name-label="$name" is-a-snapshot=false is-control-domain=false --minimal)
case $vm in ""|*,*) fail "no single VM called $name" ;; esac
vif=$(xe vif-list vm-uuid=$vm --minimal)
case $vif in ""|*,*) fail "$name must have exactly one NIC" ;; esac
lm=$(xe vif-param-get uuid=$vif param-name=locking-mode)
a4=$(xe vif-param-get uuid=$vif param-name=ipv4-allowed | tr -d ' ')
mac=$(xe vif-param-get uuid=$vif param-name=MAC)
dom=$(xe vm-param-get uuid=$vm param-name=dom-id)
dev=$(xe vif-param-get uuid=$vif param-name=device)
port=vif$dom.$dev
br=$(ovs-vsctl port-to-br "$port" 2>/dev/null) || fail "no switch port $port (is $name running?)"
ofp=$(ovs-vsctl get Interface "$port" ofport) || fail "no OpenFlow port number for $port"
n=$(ovs-ofctl dump-flows "$br" "in_port=$ofp" | grep 'priority=4000' | grep -o 'n_packets=[0-9]*' | cut -d= -f2 | head -1)
[ -n "$n" ] || fail "no priority-4000 drop flow on $port (the lock is not applied in the switch)"
echo "DROPCOUNT $lm ${a4:--} $mac $n"
