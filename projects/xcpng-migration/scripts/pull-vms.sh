#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced; kept only as a record of the migration
# (owner's decision: not deleted, not moved). site.conf's SITE_DOM0 now names the XCP-ng dom0, so it would aim ESXi
# commands at the wrong system.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125 / H21); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# pull-vms.sh: copy two powered-off VMs from the ESXi host (SITE_DOM0 in site.conf) to the Mac and
# verify every file with SHA-256 on both ends. Progress and the final verdict go to
# ~/VMs/vmh000-export/pull.log so a Monitor can follow it.
# Only the files needed to rebuild/import each VM are copied: config (.vmx/.vmxf/.vmsd),
# EFI variable store (.nvram), disk descriptor + flat extent, and the latest vmware.log.
# Swap files (.vswp), lock files and old logs are skipped.
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
H=root@$SITE_DOM0
K=~/.ssh/esxi_vmh000_rsa
SSH=(ssh -o BatchMode=yes -i $K $H)
DS=/vmfs/volumes/datastore1
OUT=~/VMs/vmh000-export
LOG=$OUT/pull.log
fail=0
for vm in $SITE_WINDOWS_GUEST $SITE_LINUX_GUEST; do
  mkdir -p $OUT/$vm
  # Refuse to copy a running VM: its disk would be inconsistent.
  st=$($SSH "vim-cmd vmsvc/getallvms | awk '\$2==\"$vm\"{print \$1}' | xargs -I{} vim-cmd vmsvc/power.getstate {} | tail -1" 2>/dev/null)
  echo "$(date +%T) $vm state: $st" >> $LOG
  [[ "$st" == "Powered off" ]] || { echo "$(date +%T) ABORT $vm not powered off" >> $LOG; fail=1; continue; }
  files=($vm.vmx $vm.vmxf $vm.vmsd $vm.nvram $vm.vmdk $vm-flat.vmdk vmware.log)
  for f in $files; do
    $SSH "test -e '$DS/$vm/$f'" 2>/dev/null || { echo "$(date +%T) skip $vm/$f (absent)" >> $LOG; continue; }
    echo "$(date +%T) copy $vm/$f" >> $LOG
    scp -q -o BatchMode=yes -c aes128-gcm@openssh.com -i $K "$H:$DS/$vm/$f" "$OUT/$vm/$f" 2>>$LOG || { echo "$(date +%T) FAIL copy $vm/$f" >> $LOG; fail=1; continue; }
    # Checksum both sides; a mismatch means the copy cannot be trusted before the wipe.
    r=$($SSH "sha256sum '$DS/$vm/$f'" 2>/dev/null | awk '{print $1}')
    l=$(shasum -a 256 "$OUT/$vm/$f" | awk '{print $1}')
    if [[ -n "$r" && "$r" == "$l" ]]; then echo "$(date +%T) OK   $vm/$f $l" >> $LOG
    else echo "$(date +%T) FAIL checksum $vm/$f remote=$r local=$l" >> $LOG; fail=1; fi
  done
done
[[ $fail == 0 ]] && echo "$(date +%T) ALL DONE: verified" >> $LOG || echo "$(date +%T) ALL DONE: WITH FAILURES" >> $LOG
