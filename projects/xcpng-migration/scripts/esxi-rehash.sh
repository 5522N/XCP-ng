#!/bin/zsh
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
