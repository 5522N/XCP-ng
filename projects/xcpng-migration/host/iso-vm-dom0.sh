#!/bin/bash
# iso-vm-dom0.sh: the host half of scripts/iso-vm.sh (a VM installed from an installer ISO). Runs on vmh000's dom0, sent
# over SSH as   ssh root@<SITE_DOM0> bash -s -- <args> < host/iso-vm-dom0.sh   so nothing needs installing on the host.
# It creates (does not start) a VM from an XCP-ng template with an EMPTY disk, the installer ISO in one CD drive and the
# unattended-install seed (a small ISO labelled cidata) in a second CD drive.
#
# Arguments (all required, positional):
#   name template secureboot(true|false) vcpus memGiB diskGiB mac installer-iso seed-iso network-uuid os-tag iso-key description
#   (installer-iso and seed-iso are file names in the "Local ISOs" SR; os-tag e.g. os:omarchy; iso-key the catalogue key)
#
# Why two CD drives and not a seed disk: an empty CD drive can always be ejected from a running VM, so the seed (which
# holds the disk passphrase) can be taken away once the installed system has unlocked, whatever the guest is doing. The
# installer ISO sits in device 3 (as the cloud-init seed does in new-vm-dom0.sh), the seed in device 1; both are emulated
# IDE CD drives, which the Linux PV unplug leaves in place (it unplugs emulated DISKS only).
# Boot order: the firmware tries the disk first; an empty disk has no boot entry, so the first boot falls through to the
# CD, and the installed system boots from the disk ever after (the installer reboots by itself when it is done).
#
# Tags: agent-built (the agent's own VMs), the os tag, iso:<key> (what it was installed from) and no-auto-patch (the
# monthly patch run must not touch it: the distribution updates itself with its own tool, and a reboot stops at the disk
# passphrase prompt until it is typed). Safety: refuses an existing name; a half-built VM is left halted for a look,
# and the output says which uuids exist.
# Output: progress lines, then "DOM0_OK <vm-uuid> <vdi-uuid>" or "DOM0_FAILED <reason>".
set -u
name=$1 tmpl=$2 sb=$3 vcpus=$4 memg=$5 diskg=$6 mac=$7 iso=$8 seed=$9 net=${10} ostag=${11} isokey=${12} desc=${13:?description}
VM= VDI=
fail() { echo "DOM0_FAILED $* (vm=${VM:-none} vdi=${VDI:-none})"; exit 1; }
case $sb in true|false) ;; *) fail "secureboot must be true or false" ;; esac
SR=$(xe sr-list name-label='Local storage' --minimal)
ISOSR=$(xe sr-list name-label='Local ISOs' --minimal)
[ -n "$SR" ] && [ -n "$ISOSR" ] || fail "storage repositories not found"
[ -z "$(xe vm-list name-label="$name" --minimal)" ] || fail "a VM called $name already exists"
xe sr-scan uuid=$ISOSR
[ -n "$(xe vdi-list sr-uuid=$ISOSR name-label="$iso" --minimal)" ] || fail "installer ISO $iso not in Local ISOs"
[ -n "$(xe vdi-list sr-uuid=$ISOSR name-label="$seed" --minimal)" ] || fail "seed ISO $seed not in Local ISOs"

VM=$(xe vm-install template="$tmpl" new-name-label="$name" sr-uuid=$SR) || fail "vm-install"
echo "VM $VM from template '$tmpl'"
for v in $(xe vbd-list vm-uuid=$VM type=Disk params=vdi-uuid --minimal | tr , ' '); do xe vdi-destroy uuid=$v; done
# A template may bring its own empty CD drive: removed, so ours are the only ones and sit where we put them.
for b in $(xe vbd-list vm-uuid=$VM type=CD --minimal | tr , ' '); do xe vbd-destroy uuid=$b; done
xe vm-param-set uuid=$VM name-description="$desc"
xe vm-param-set uuid=$VM HVM-boot-params:firmware=uefi platform:secureboot=$sb || fail "firmware settings"
xe vm-memory-limits-set uuid=$VM static-min=${memg}GiB dynamic-min=${memg}GiB dynamic-max=${memg}GiB static-max=${memg}GiB || fail "memory"
xe vm-param-set uuid=$VM VCPUs-max=$vcpus && xe vm-param-set uuid=$VM VCPUs-at-startup=$vcpus || fail "vCPUs"
for t in agent-built "$ostag" "iso:$isokey" no-auto-patch; do xe vm-param-add uuid=$VM param-name=tags param-key="$t"; done
xe vif-create vm-uuid=$VM network-uuid=$net device=0 mac=$mac >/dev/null || fail "VIF"

VDI=$(xe vdi-create sr-uuid=$SR name-label="$name disk 0" virtual-size=${diskg}GiB type=user) || fail "vdi-create"
vmvbd=$(xe vbd-create vm-uuid=$VM vdi-uuid=$VDI device=0 bootable=true mode=RW type=Disk) || fail "attach VDI to VM"
# other-config:owner: without it `xe vm-uninstall` removes the VM but leaves the disk behind (found 2026-11-29).
xe vbd-param-set uuid=$vmvbd other-config:owner=true || fail "mark disk as owned by the VM"
xe vm-cd-add uuid=$VM cd-name="$iso" device=3 || fail "insert the installer ISO"
xe vm-cd-add uuid=$VM cd-name="$seed" device=1 || fail "insert the seed ISO in a second CD drive"
# Read back: exactly two CD drives, holding exactly these two ISOs.
cds=$(for b in $(xe vbd-list vm-uuid=$VM type=CD --minimal | tr , ' '); do xe vdi-param-get uuid=$(xe vbd-param-get uuid=$b param-name=vdi-uuid) param-name=name-label; done | sort | tr '\n' ' ')
want=$(printf '%s\n' "$iso" "$seed" | sort | tr '\n' ' ')
[ "$cds" = "$want" ] || fail "CD drives hold '$cds', expected '$want'"
echo "DOM0_OK $VM $VDI"
