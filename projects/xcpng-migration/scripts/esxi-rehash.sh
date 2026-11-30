#!/bin/zsh
# esxi-rehash.sh: PLAN gate 2.1. Independently hash both flat disks ON ESXi (a fresh read of
# the source) and compare with the hashes of the Mac copies recorded in pull.log.
# Result lines go to ~/VMs/vmh000-export/rehash.log.
set -u
SSH=(ssh -o BatchMode=yes -i ~/.ssh/esxi_vmh000_rsa root@192.0.2.7)
LOG=~/VMs/vmh000-export/rehash.log; PULL=~/VMs/vmh000-export/pull.log
for f in win-01/win-01-flat.vmdk rhel-01/rhel-01-flat.vmdk; do
  mac=$(grep "OK   $f " $PULL | tail -1 | awk '{print $4}')
  echo "$(date +%T) hashing $f on ESXi" >> $LOG
  esx=$($SSH "sha256sum /vmfs/volumes/datastore1/$f" 2>/dev/null | awk '{print $1}')
  if [[ -n "$esx" && "$esx" == "$mac" ]]; then echo "$(date +%T) REHASH OK $f $esx" >> $LOG
  else echo "$(date +%T) REHASH MISMATCH $f esxi=$esx mac=$mac" >> $LOG; fi
done
echo "$(date +%T) REHASH DONE" >> $LOG
