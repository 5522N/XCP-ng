#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced; kept only as a record of the migration
# (owner's decision: not deleted, not moved). site.conf's SITE_DOM0 now names the XCP-ng dom0, so it would aim ESXi
# commands at the wrong system.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125 / H21); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# pull-flats.sh: copy the two large flat VMDK extents from ESXi vmh000 to the Mac,
# reading each source file only ONCE (the host's disks are the bottleneck).
# Integrity: SSH's per-packet MAC protects the stream in transit; the stream's SHA-256
# is computed on the Mac as it arrives (tee), then the written file is hashed again and
# compared, and its byte size is compared with the size ESXi reports.
# The small files (vmx, nvram, descriptors) were already copied and verified by pull-vms.sh;
# The Linux guest's small files are copied here with the same stream check.
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
H=root@$SITE_DOM0
SSH=(ssh -o BatchMode=yes -c aes128-gcm@openssh.com -i ~/.ssh/esxi_vmh000_rsa $H)
DS=/vmfs/volumes/datastore1
OUT=~/VMs/vmh000-export
LOG=$OUT/pull.log
fail=0
pull() {  # pull <vm> <file>: stream one file, verify size and hash
  local vm=$1 f=$2 dst=$OUT/$1/$2
  mkdir -p $OUT/$vm
  local rsize=$($SSH "stat -c %s '$DS/$vm/$f'" 2>/dev/null)
  [[ -n "$rsize" ]] || { echo "$(date +%T) skip $vm/$f (absent)" >> $LOG; return; }
  echo "$(date +%T) copy $vm/$f ($rsize bytes)" >> $LOG
  local shash=$($SSH "dd if='$DS/$vm/$f' bs=4M 2>/dev/null" | tee "$dst" | shasum -a 256 | awk '{print $1}')
  local lsize=$(stat -f %z "$dst")
  local lhash=$(shasum -a 256 "$dst" | awk '{print $1}')
  if [[ "$lsize" == "$rsize" && "$shash" == "$lhash" ]]; then echo "$(date +%T) OK   $vm/$f $lhash" >> $LOG
  else echo "$(date +%T) FAIL $vm/$f size $lsize/$rsize stream=$shash file=$lhash" >> $LOG; fail=1; fi
}
# Every VM must be off before its disk is read.
for vm in $SITE_WINDOWS_GUEST $SITE_LINUX_GUEST; do
  st=$($SSH "vim-cmd vmsvc/getallvms | awk '\$2==\"$vm\"{print \$1}' | xargs -I{} vim-cmd vmsvc/power.getstate {} | tail -1" 2>/dev/null)
  [[ "$st" == "Powered off" ]] || { echo "$(date +%T) ABORT $vm state '$st'" >> $LOG; exit 1; }
done
# Small files were already copied and verified (pull-vms.sh / pull-nc.sh); only the two
# flat extents remain. The ESXi-to-Mac path measured ~12 MB/s even for /dev/zero over raw
# TCP, i.e. a 100 Mbit/s link somewhere between them, so SSH costs nothing extra here.
pull $SITE_WINDOWS_GUEST $SITE_WINDOWS_GUEST-flat.vmdk
pull $SITE_LINUX_GUEST $SITE_LINUX_GUEST-flat.vmdk
[[ $fail == 0 ]] && echo "$(date +%T) ALL DONE: verified" >> $LOG || echo "$(date +%T) ALL DONE: WITH FAILURES" >> $LOG
