#!/bin/bash
# new-vm-dom0.sh: the host half of scripts/new-vm.sh. Runs on vmh000's dom0, sent over SSH as
#   ssh root@<SITE_DOM0> bash -s -- <args> < host/new-vm-dom0.sh
# so nothing needs installing on the host. It creates (does not start) a VM from an XCP-ng template,
# fills a new disk from a cloud image already copied to dom0, and inserts the cloud-init seed ISO.
#
# Arguments (all required, positional):
#   name template firmware(uefi|bios) secureboot(true|false|auto) vcpus memGiB diskGiB mac \
#   image(path on dom0, qcow2; or vdi:<uuid> = clone that template disk, phase 11) seed-iso(file name in the "Local ISOs" SR) network-uuid os-tag description \
#   lock-ipv4(an address, or "-" for none)
#
# lock-ipv4 (security findings F17/F22, 2026-12-02; new-vm.sh passes it for every SANDBOX): the VIF is locked in XCP-ng
# to its own MAC and that one IPv4 address (locking-mode=locked, ipv4-allowed) right after it is created, before the VM
# has ever run, so a sandbox can never send a frame under another MAC or address (it cannot answer for a sibling's
# address, and the guard's MAC attribution holds). Locked mode passes the VIF's own DHCP requests, ARP for its own
# address and IPv4 from that address, and drops everything else, IPv6 included (dom0's setup-vif-rules). The lock is
# read back; anything other than exactly that state fails the build here, before the VM can start (fail closed:
# an unlocked sandbox is never left to run).
# How the disk is filled: an empty VDI of diskGiB on "Local storage" (EXT, thin) is attached to dom0,
# and `qemu-img convert -n --target-is-zero -O raw` writes the image into it. --target-is-zero tells
# qemu-img the fresh VDI already reads as zeros, so zero clusters are skipped and the VHD stays thin.
# The guest's cloud-init then grows the root partition and filesystem to the full disk.
#
# Safety: refuses if a VM of that name exists; on any failure after the VDI is attached to dom0 it
# detaches it again (a VDI left plugged into dom0 blocks the VM from starting). A half-built VM is
# left in place, halted, for a human look; the output says which uuids exist.
# Output: progress lines, then a last line "DOM0_OK <vm-uuid> <vdi-uuid>" or "DOM0_FAILED <reason>".
set -u
name=$1 tmpl=$2 fw=$3 sb=$4 vcpus=$5 memg=$6 diskg=$7 mac=$8 img=$9 seed=${10} net=${11} ostag=${12} desc=${13} lockip=${14:?lock-ipv4 (an address or -) is required}
vbd= VM= VDI=
fail() {
  [ -n "$vbd" ] && { xe vbd-unplug uuid=$vbd 2>/dev/null; xe vbd-destroy uuid=$vbd 2>/dev/null; }
  echo "DOM0_FAILED $* (vm=${VM:-none} vdi=${VDI:-none})"; exit 1
}
SR=$(xe sr-list name-label='Local storage' --minimal)
ISOSR=$(xe sr-list name-label='Local ISOs' --minimal)
[ -n "$SR" ] && [ -n "$ISOSR" ] || fail "storage repositories not found"
[ -z "$(xe vm-list name-label="$name" --minimal)" ] || fail "a VM called $name already exists"
# Phase 11 (PHASE11.md): "vdi:<uuid>" names a sandbox TEMPLATE's disk; the new disk is a copy-on-write clone of it
# (thin VHD on the EXT SR: seconds, not a full image write), grown to diskGiB. Anything else is an image file.
src_vdi=
case $img in
  vdi:*) src_vdi=${img#vdi:}
         echo "$src_vdi" | grep -Eqx '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' || fail "template disk '$src_vdi' is not a uuid"
         [ "$(xe vdi-param-get uuid=$src_vdi param-name=sr-uuid 2>/dev/null)" = "$SR" ] || fail "template disk $src_vdi is not on Local storage"
         # Only the disk of a VM marked as a sandbox template (sbx-template.sh) may be cloned this way.
         tvm=$(xe vbd-list vdi-uuid=$src_vdi params=vm-uuid --minimal | cut -d, -f1)
         [ "$(xe vm-param-get uuid=$tvm param-name=other-config param-key=vmh000-sbx-template 2>/dev/null)" = true ] || fail "disk $src_vdi does not belong to a sandbox template" ;;
  *) [ -f "$img" ] || fail "image $img missing on dom0" ;;
esac
case $lockip in -) ;; *) echo "$lockip" | grep -Eqx '[0-9]{1,3}(\.[0-9]{1,3}){3}' || fail "lock-ipv4 '$lockip' is not an IPv4 address" ;; esac
xe sr-scan uuid=$ISOSR
[ -n "$(xe vdi-list sr-uuid=$ISOSR name-label="$seed" --minimal)" ] || fail "seed ISO $seed not in Local ISOs"

VM=$(xe vm-install template="$tmpl" new-name-label="$name" sr-uuid=$SR) || fail "vm-install"
echo "VM $VM from template '$tmpl'"
# The template's own empty disk is replaced by ours.
for v in $(xe vbd-list vm-uuid=$VM type=Disk params=vdi-uuid --minimal | tr , ' '); do xe vdi-destroy uuid=$v; done
xe vm-param-set uuid=$VM name-description="$desc"
xe vm-param-set uuid=$VM HVM-boot-params:firmware=$fw platform:secureboot=$sb || fail "firmware settings"
xe vm-memory-limits-set uuid=$VM static-min=${memg}GiB dynamic-min=${memg}GiB dynamic-max=${memg}GiB static-max=${memg}GiB || fail "memory"
xe vm-param-set uuid=$VM VCPUs-max=$vcpus && xe vm-param-set uuid=$VM VCPUs-at-startup=$vcpus || fail "vCPUs"
# Tags show in Xen Orchestra and let the agent find the VMs it built and maintains.
xe vm-param-add uuid=$VM param-name=tags param-key=agent-built
xe vm-param-add uuid=$VM param-name=tags param-key="$ostag"
VIF=$(xe vif-create vm-uuid=$VM network-uuid=$net device=0 mac=$mac) || fail "VIF"
if [ "$lockip" != - ]; then
  xe vif-param-set uuid=$VIF locking-mode=locked ipv4-allowed=$lockip || fail "could not lock the VIF to $lockip"
  # Read back: the effect, not the command's status. ipv4-allowed must be exactly the one address.
  lm=$(xe vif-param-get uuid=$VIF param-name=locking-mode) a4=$(xe vif-param-get uuid=$VIF param-name=ipv4-allowed | tr -d ' ')
  vm_mac=$(xe vif-param-get uuid=$VIF param-name=MAC)
  [ "$lm" = locked ] && [ "$a4" = "$lockip" ] && [ "$vm_mac" = "$mac" ] || fail "VIF lock not in place (locking-mode '$lm', ipv4-allowed '$a4', MAC '$vm_mac')"
  echo "VIF $VIF locked to $mac / $lockip"
fi

if [ -n "$src_vdi" ]; then
  VDI=$(xe vdi-clone uuid=$src_vdi new-name-label="$name disk 0") || fail "vdi-clone of template disk $src_vdi"
  xe vdi-param-set uuid=$VDI name-description="$name: clone of sandbox template disk $src_vdi" || true
  want=$((diskg*1024*1024*1024)); have=$(xe vdi-param-get uuid=$VDI param-name=virtual-size)
  [ "$have" -le "$want" ] || fail "the template disk ($have bytes) is larger than ${diskg} GiB"
  [ "$have" -eq "$want" ] || xe vdi-resize uuid=$VDI disk-size=${diskg}GiB || fail "vdi-resize to ${diskg} GiB"
  echo "$(date +%T) disk cloned from template disk $src_vdi (${diskg} GiB, copy-on-write)"
else
VDI=$(xe vdi-create sr-uuid=$SR name-label="$name disk 0" virtual-size=${diskg}GiB type=user) || fail "vdi-create"
DOM0=$(xe vm-list is-control-domain=true --minimal)
vbd=$(xe vbd-create vm-uuid=$DOM0 vdi-uuid=$VDI device=autodetect) && xe vbd-plug uuid=$vbd || fail "attach VDI to dom0"
dev=/dev/$(xe vbd-param-get uuid=$vbd param-name=device)
echo "$(date +%T) writing $img into $dev"
qemu-img convert -n --target-is-zero -O raw "$img" "$dev" || fail "qemu-img convert"
sync
xe vbd-unplug uuid=$vbd && xe vbd-destroy uuid=$vbd || fail "detach VDI from dom0"
vbd=
echo "$(date +%T) disk written; physical use $(xe vdi-param-get uuid=$VDI param-name=physical-utilisation) bytes of $((diskg*1024*1024*1024))"
fi
vmvbd=$(xe vbd-create vm-uuid=$VM vdi-uuid=$VDI device=0 bootable=true mode=RW type=Disk) || fail "attach VDI to VM"
# other-config:owner marks the disk as the VM's own, as template-made disks are: without it
# `xe vm-uninstall` removes the VM but LEAVES the disk behind (found 2026-11-29).
xe vbd-param-set uuid=$vmvbd other-config:owner=true || fail "mark disk as owned by the VM"
xe vm-cd-add uuid=$VM cd-name="$seed" device=3 || fail "insert seed ISO"
echo "DOM0_OK $VM $VDI"
