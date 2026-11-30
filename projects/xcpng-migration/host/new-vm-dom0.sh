#!/bin/bash
# new-vm-dom0.sh: the host half of scripts/new-vm.sh. Runs on vmh000's dom0, sent over SSH as
#   ssh root@<SITE_DOM0> bash -s -- <args> < host/new-vm-dom0.sh
# so nothing needs installing on the host. It creates (does not start) a VM from an XCP-ng template,
# fills a new disk from a cloud image already copied to dom0, and inserts the cloud-init seed ISO.
#
# Arguments (all required, positional):
#   name template firmware(uefi|bios) secureboot(true|false|auto) vcpus memGiB diskGiB mac \
#   image(path on dom0, qcow2) seed-iso(file name in the "Local ISOs" SR) network-uuid os-tag description
#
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
name=$1 tmpl=$2 fw=$3 sb=$4 vcpus=$5 memg=$6 diskg=$7 mac=$8 img=$9 seed=${10} net=${11} ostag=${12} desc=${13}
vbd= VM= VDI=
fail() {
  [ -n "$vbd" ] && { xe vbd-unplug uuid=$vbd 2>/dev/null; xe vbd-destroy uuid=$vbd 2>/dev/null; }
  echo "DOM0_FAILED $* (vm=${VM:-none} vdi=${VDI:-none})"; exit 1
}
SR=$(xe sr-list name-label='Local storage' --minimal)
ISOSR=$(xe sr-list name-label='Local ISOs' --minimal)
[ -n "$SR" ] && [ -n "$ISOSR" ] || fail "storage repositories not found"
[ -z "$(xe vm-list name-label="$name" --minimal)" ] || fail "a VM called $name already exists"
[ -f "$img" ] || fail "image $img missing on dom0"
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
xe vif-create vm-uuid=$VM network-uuid=$net device=0 mac=$mac >/dev/null || fail "VIF"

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
vmvbd=$(xe vbd-create vm-uuid=$VM vdi-uuid=$VDI device=0 bootable=true mode=RW type=Disk) || fail "attach VDI to VM"
# other-config:owner marks the disk as the VM's own, as template-made disks are: without it
# `xe vm-uninstall` removes the VM but LEAVES the disk behind (found 2026-11-29).
xe vbd-param-set uuid=$vmvbd other-config:owner=true || fail "mark disk as owned by the VM"
xe vm-cd-add uuid=$VM cd-name="$seed" device=3 || fail "insert seed ISO"
echo "DOM0_OK $VM $VDI"
