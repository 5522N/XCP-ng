#!/bin/zsh
# write-sdcard.sh: write the used part of the SD card's partition-1 FAT32 image to the card in the
# ESXi host, at partition 1's offset (1 MiB = sector 2048; ESXi refuses writes to the partition
# node itself), then read the same range back and compare SHA-256. Log: ~/VMs/xcpng-iso/sdwrite.log
# Usage: write-sdcard.sh <image> <MiB-to-write>
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
img=$1; mib=$2; LOG=~/VMs/xcpng-iso/sdwrite.log
SSH=(ssh -o BatchMode=yes -c aes128-gcm@openssh.com -i ~/.ssh/esxi_vmh000_rsa root@$SITE_DOM0)
DEV=/vmfs/devices/disks/mpx.vmhba32:C0:T0:L0
echo "$(date +%T) writing $mib MiB of $img" >> $LOG
l=$(head -c $((mib*1048576)) $img | tee >($SSH "dd of=$DEV bs=1M seek=1 conv=notrunc 2>/dev/null") | shasum -a 256 | awk '{print $1}')
sleep 5
r=$($SSH "dd if=$DEV bs=1M skip=1 count=$mib 2>/dev/null | sha256sum" 2>/dev/null | awk '{print $1}')
[[ "$l" == "$r" ]] && echo "$(date +%T) SDWRITE OK $mib MiB sha256 $l" >> $LOG || echo "$(date +%T) SDWRITE FAIL local=$l card=$r" >> $LOG
