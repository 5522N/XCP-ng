#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced; kept only as a record of the migration
# (owner's decision: not deleted, not moved). site.conf's SITE_DOM0 now names the XCP-ng dom0, so it would aim ESXi
# commands at the wrong system.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125 / H21); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# esxi-rehash.sh: PLAN gate 2.1. Independently hash both flat disks ON ESXi (a fresh read of
# the source) and compare with the hashes of the Mac copies recorded in pull.log.
# Result lines go to ~/VMs/vmh000-export/rehash.log.
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
SSH=(ssh -o BatchMode=yes -i ~/.ssh/esxi_vmh000_rsa root@$SITE_DOM0)
LOG=~/VMs/vmh000-export/rehash.log; PULL=~/VMs/vmh000-export/pull.log
for f in $SITE_WINDOWS_GUEST/$SITE_WINDOWS_GUEST-flat.vmdk $SITE_LINUX_GUEST/$SITE_LINUX_GUEST-flat.vmdk; do
  mac=$(grep "OK   $f " $PULL | tail -1 | awk '{print $4}')
  echo "$(date +%T) hashing $f on ESXi" >> $LOG
  esx=$($SSH "sha256sum /vmfs/volumes/datastore1/$f" 2>/dev/null | awk '{print $1}')
  if [[ -n "$esx" && "$esx" == "$mac" ]]; then echo "$(date +%T) REHASH OK $f $esx" >> $LOG
  else echo "$(date +%T) REHASH MISMATCH $f esxi=$esx mac=$mac" >> $LOG; fi
done
echo "$(date +%T) REHASH DONE" >> $LOG
