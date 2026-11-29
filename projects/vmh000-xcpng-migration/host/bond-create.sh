#!/bin/bash
# bond-create.sh: bond eth0 + eth1 on vmh000 in balance-slb mode (owner's request 2026-11-29: "Bond them
# for resilience"). Run ON dom0, detached (nohup … &), because the management link drops briefly
# while the bond forms and an SSH session doing it could be cut mid-way. Log: /root/bond-create.log.
#
# What XAPI does (docs.xcp-ng.org/networking, "Bonds"): bond-create makes a bond PIF on the new
# network; because eth0 carries the management interface, XAPI moves the management IP onto the bond
# by itself. balance-slb needs no switch configuration (the Netgear GS316 is unmanaged: no LACP).
# The bond keeps eth0's MAC. VM VIFs on eth0's network: whether XAPI moves them is not documented,
# so this script records them before and after; any left behind are moved by hand afterwards.
#
# Safety: refuses if a bond already exists or if any non-dom0 VM is running.
# Recovery if the host stays unreachable: iLO serial console (COM2) → xsconsole/`xe-reset-networking`.
set -u
exec >>/root/bond-create.log 2>&1
echo "== $(date -Is) bond-create start"
[ -z "$(xe bond-list --minimal)" ] || { echo "ABORT: a bond already exists"; exit 1; }
running=$(xe vm-list is-control-domain=false power-state=running --minimal)
[ -z "$running" ] || { echo "ABORT: VMs still running: $running"; exit 1; }
P0=$(xe pif-list device=eth0 --minimal); P1=$(xe pif-list device=eth1 --minimal)
N0=$(xe pif-param-get uuid=$P0 param-name=network-uuid)
echo "eth0 PIF $P0 (network $N0, management=$(xe pif-param-get uuid=$P0 param-name=management)), eth1 PIF $P1"
echo "VIFs on eth0's network before:"; xe vif-list network-uuid=$N0 params=uuid,vm-name-label,MAC
NB=$(xe network-create name-label="bond0 (eth0+eth1)" name-description="balance-slb bond of eth0 and eth1, management + VMs")
echo "new network $NB"
B=$(xe bond-create network-uuid=$NB pif-uuids=$P0,$P1 mode=balance-slb)
echo "bond $B created (rc $?)"
sleep 40   # bond-up delay is 31 s by default
BP=$(xe bond-param-get uuid=$B param-name=master)
echo "bond PIF $BP management=$(xe pif-param-get uuid=$BP param-name=management) IP=$(xe pif-param-get uuid=$BP param-name=IP) mode=$(xe bond-param-get uuid=$B param-name=mode)"
echo "VIFs on eth0's old network after:"; xe vif-list network-uuid=$N0 params=uuid,vm-name-label
echo "VIFs on the bond network:"; xe vif-list network-uuid=$NB params=uuid,vm-name-label
ovs-appctl bond/show 2>/dev/null | head -20
echo "== $(date -Is) bond-create done"
