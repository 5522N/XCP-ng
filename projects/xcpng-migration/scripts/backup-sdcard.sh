#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced; kept only as a record of the migration
# (owner's decision: not deleted, not moved). site.conf's SITE_DOM0 now names the XCP-ng dom0, so it would aim ESXi
# commands at the wrong system.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125 / H21); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# backup-sdcard.sh: image the host's internal SD card (mpx.vmhba32:C0:T0:L0, 8,009,023,488 bytes)
# to the Mac before it is repartitioned. Waits for the VM copy to finish first so the two
# transfers do not compete. Integrity: stream hash = written-file hash, plus an ESXi-side
# sha256sum of the device (the card is small, so the second read is cheap).
# Progress and verdict go to ~/VMs/vmh000-export/sdcard.log.
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
H=root@$SITE_DOM0; SSH=(ssh -o BatchMode=yes -i ~/.ssh/esxi_vmh000_rsa $H)
DEV=/vmfs/devices/disks/mpx.vmhba32:C0:T0:L0
OUT=~/VMs/vmh000-export/sdcard-original.img
LOG=~/VMs/vmh000-export/sdcard.log; PULL=~/VMs/vmh000-export/pull.log
log() { echo "$(date +%T) $*" >> $LOG; }
log "waiting for VM copy to finish"
until sed -n '/restart: SSH stream copy of flat extents/,$p' $PULL | grep -q 'ALL DONE'; do sleep 15; done
log "imaging SD card"
rsize=$($SSH "partedUtil getptbl $DEV | sed -n 2p | awk '{print \$4}'" 2>/dev/null)   # sectors
shash=$($SSH "dd if=$DEV bs=1M 2>/dev/null" 2>/dev/null | tee $OUT | shasum -a 256 | awk '{print $1}')
lhash=$(shasum -a 256 $OUT | awk '{print $1}')
rhash=$($SSH "sha256sum $DEV" 2>/dev/null | awk '{print $1}')
lsize=$(stat -f %z $OUT)
if [[ "$shash" == "$lhash" && "$lhash" == "$rhash" && "$lsize" == "8009023488" ]]; then
  log "SD DONE: verified $lsize bytes sha256 $lhash"
else
  log "SD FAIL: size $lsize stream=$shash file=$lhash esxi=$rhash"
fi
