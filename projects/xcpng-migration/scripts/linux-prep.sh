#!/bin/bash
# linux-prep.sh: runs INSIDE the RHEL guest (as root, via `govc guest.run`). Prepares RHEL 9 to boot
# and keep its network on XCP-ng. Does NOT remove VMware tools or power off (that is a separate
# step, because removing open-vm-tools ends the guest-operations channel).
#  1. Add the Xen paravirtual disk and network drivers to every initramfs, so the root disk is
#     found when Xen unplugs the emulated disk controller at boot.
#  2. Tie the NetworkManager profile "ens33" to the VM's MAC address instead of the interface
#     name, because the NIC will be named differently under Xen (xen-netfront, e.g. enX0).
#     The MAC is kept on XCP-ng, so the same static IP config applies.
# Historical: used once for the 2026-11-29 ESXi -> XCP-ng migration. The guest's MAC is no longer written
# here (no site values in code since 2026-11-30): pass it as LINUX_PREP_MAC, e.g.
#   LINUX_PREP_MAC=02:00:00:00:00:17 bash linux-prep.sh   (read the real MAC from the VM's VIF first).
# Stops with a non-zero exit and leaves the old state if a check fails.
set -u
MAC=${LINUX_PREP_MAC:-}
# Refuse to run without a well-formed MAC: a wrong one would tie the network profile to no NIC.
[[ $MAC =~ ^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$ ]] || { echo "set LINUX_PREP_MAC to the guest NIC's MAC (six hex pairs joined by colons)"; exit 2; }
echo "### 1. dracut: add Xen drivers"
cat > /etc/dracut.conf.d/90-xen-migration.conf <<'EOF'
# Added 2026-11-29 for the ESXi -> XCP-ng migration (vmh000): Xen PV disk and network drivers
# must be in the initramfs so the root LVM is found after Xen unplugs the emulated disk.
add_drivers+=" xen-blkfront xen-netfront "
EOF
dracut -f --regenerate-all || { echo "DRACUT FAILED"; exit 1; }
for k in $(ls /lib/modules); do
  img=/boot/initramfs-$k.img
  [ -f "$img" ] || continue
  if lsinitrd "$img" | grep -q 'xen-blkfront'; then echo "OK   $img has xen-blkfront"; else echo "MISSING xen-blkfront in $img"; fail=1; fi
done
[ "${fail:-0}" = 1 ] && { echo "ABORT: driver missing from an initramfs"; exit 1; }

echo "### 2. NetworkManager: match profile ens33 by MAC, not by name"
nmcli con mod ens33 connection.interface-name "" 802-3-ethernet.mac-address "$MAC" || { echo "NMCLI FAILED"; exit 1; }
nmcli -t -f connection.id,connection.interface-name,802-3-ethernet.mac-address,ipv4.method,ipv4.addresses,ipv4.gateway,ipv4.dns con show ens33
echo "### keyfile now"
grep -E '^\[|^(id|interface-name|mac-address|method|address1|dns)=' /etc/NetworkManager/system-connections/ens33.nmconnection
echo "PREP DONE"
