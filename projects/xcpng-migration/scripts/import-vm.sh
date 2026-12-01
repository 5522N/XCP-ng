#!/bin/zsh
# import-vm.sh: create a VM on XCP-ng host vmh000 from a template and fill its disk from a VMware
# flat VMDK (a raw disk image) on the Mac, keeping the VM's original MAC address. Leaves it powered off.
# Usage:
#   import-vm.sh <name> <template> <firmware bios|uefi> <secureboot true|false> <vcpus> <mem-GiB> \
#                <mac> <flat-vmdk> <expected-sha256> "<description>"
#
# How the disk is filled (faster than XAPI's import handler, which managed ~24 MB/s here):
#   1. create an empty VDI of exactly the image size on "Local storage" (EXT, thin);
#   2. attach it to dom0 (vbd on the control domain) so it appears as a local block device;
#   3. stream the image over SSH into it with `dd conv=sparse` (zero blocks are skipped, so the
#      VHD stays thin);
#   4. hash the block device on dom0 and compare with the expected SHA-256 of the image;
#   5. detach from dom0 and attach to the VM as its boot disk.
# Progress and the verdict are printed; the last line is IMPORT_OK or IMPORT_FAILED.
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
name=$1 tmpl=$2 fw=$3 sb=$4 vcpus=$5 memg=$6 mac=$7 img=$8 want=$9 desc=${10}
K=~/.ssh/vmh000_xcpng_ed25519
SSH=(ssh -o BatchMode=yes -c aes128-gcm@openssh.com -i $K root@$SITE_DOM0)
size=$(stat -f %z "$img")
fail() { echo "IMPORT_FAILED: $*"; exit 1; }
echo "$(date +%T) $name: creating VM from '$tmpl' ($fw, secureboot=$sb, ${vcpus} vCPU, ${memg} GiB, MAC $mac)"
# The dom0 script is sent on stdin (bash -s) and every value goes as a separate argument, quoted for the remote
# shell with ${(qq)…}: since 2026-12-01 (E115) a name, template or description holding an apostrophe can neither
# break the script nor run the rest of it as shell on dom0 (they used to be pasted inside '…' in the script text).
out=$($SSH "bash -s -- ${(qq)name} ${(qq)tmpl} ${(qq)fw} ${(qq)sb} ${(qq)vcpus} ${(qq)memg} ${(qq)mac} ${(qq)size} ${(qq)desc}" <<'DOM0'
set -e
name=$1 tmpl=$2 fw=$3 sb=$4 vcpus=$5 memg=$6 mac=$7 size=$8 desc=$9
SR=$(xe sr-list name-label='Local storage' --minimal)
[ -z "$(xe vm-list name-label="$name" --minimal)" ] || { echo 'VM exists'; exit 3; }
VM=$(xe vm-install template="$tmpl" new-name-label="$name" sr-uuid="$SR")
for v in $(xe vbd-list vm-uuid="$VM" type=Disk params=vdi-uuid --minimal | tr , ' '); do xe vdi-destroy uuid="$v"; done
xe vm-param-set uuid="$VM" name-description="$desc"
xe vm-param-set uuid="$VM" HVM-boot-params:firmware="$fw" platform:secureboot="$sb"
xe vm-memory-limits-set uuid="$VM" static-min="${memg}GiB" dynamic-min="${memg}GiB" dynamic-max="${memg}GiB" static-max="${memg}GiB"
xe vm-param-set uuid="$VM" VCPUs-max="$vcpus"; xe vm-param-set uuid="$VM" VCPUs-at-startup="$vcpus"
NET=$(xe pif-list device=eth0 params=network-uuid --minimal)
xe vif-create vm-uuid="$VM" network-uuid="$NET" device=0 mac="$mac" >/dev/null
VDI=$(xe vdi-create sr-uuid="$SR" name-label="$name disk 0" virtual-size="$size" type=user)
DOM0=$(xe vm-list is-control-domain=true --minimal)
VBD=$(xe vbd-create vm-uuid="$DOM0" vdi-uuid="$VDI" device=autodetect)
xe vbd-plug uuid="$VBD"
DEV=/dev/$(xe vbd-param-get uuid="$VBD" param-name=device)
echo "$VM $VDI $VBD $DEV"
DOM0
) || fail "VM/VDI creation: $out"
read vm vdi vbd dev <<< "${out##*$'\n'}"
echo "$(date +%T) $name: VM $vm, VDI $vdi attached to dom0 as $dev; streaming $size bytes"
$SSH "dd of=$dev bs=4M conv=sparse,fsync iflag=fullblock 2>&1 | tail -1" < "$img" || fail "dd stream"
echo "$(date +%T) $name: hashing $dev on dom0"
got=$($SSH "sha256sum $dev" | awk '{print $1}')
$SSH "xe vbd-unplug uuid=$vbd && xe vbd-destroy uuid=$vbd && xe vbd-create vm-uuid=$vm vdi-uuid=$vdi device=0 bootable=true mode=RW type=Disk >/dev/null && xe vm-cd-add uuid=$vm cd-name=guest-tools.iso device=3" || fail "re-attach to VM"
if [[ "$got" == "$want" ]]; then echo "$(date +%T) $name: disk SHA-256 matches ($got)"; echo "IMPORT_OK $name $vm"
else echo "$(date +%T) $name: SHA-256 MISMATCH got=$got want=$want"; echo "IMPORT_FAILED $name"; exit 1; fi
