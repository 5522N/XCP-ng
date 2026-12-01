#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced; kept only as a record of the migration
# (owner's decision: not deleted, not moved). site.conf's SITE_DOM0 now names the XCP-ng dom0, so it would aim ESXi
# commands at the wrong system.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125 / H21); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# pull-one.sh: copy ONE powered-off VM from ESXi vmh000 to the Mac and verify it end to end.
# Usage: pull-one.sh <vm-name> <output-root>      e.g. pull-one.sh <vm-name> ~/VMs/vmh000-export/post-tools
#
# Copies the files needed to rebuild or import the VM (.vmx, .nvram, disk descriptor, flat disk,
# vmware.log). Each file is read once over SSH; its stream is hashed on the Mac (tee | shasum) and
# compared with a hash of the written file and with the size ESXi reports. Then ESXi re-hashes the
# source (sha256sum) for an independent check. Results go to <output-root>/pull.log.
set -u
vm=$1; root=$2
source ${0:A:h}/site.sh || exit 1   # addresses from site.conf
H=root@$SITE_DOM0
SSH=(ssh -o BatchMode=yes -c aes128-gcm@openssh.com -i ~/.ssh/esxi_vmh000_rsa $H)
DS=/vmfs/volumes/datastore1
mkdir -p $root/$vm
LOG=$root/pull.log
log() { echo "$(date +%T) $*" >> $LOG; }
fail=0
st=$($SSH "vim-cmd vmsvc/getallvms | awk '\$2==\"$vm\"{print \$1}' | xargs -I{} vim-cmd vmsvc/power.getstate {} | tail -1" 2>/dev/null)
[[ "$st" == "Powered off" ]] || { log "ABORT $vm state '$st'"; exit 1; }
for f in $vm.vmx $vm.nvram $vm.vmdk vmware.log $vm-flat.vmdk; do
  rsize=$($SSH "stat -c %s '$DS/$vm/$f'" 2>/dev/null)
  [[ -n "$rsize" ]] || { log "skip $vm/$f (absent)"; continue; }
  log "copy $vm/$f ($rsize bytes)"
  shash=$($SSH "dd if='$DS/$vm/$f' bs=4M 2>/dev/null" | tee "$root/$vm/$f" | shasum -a 256 | awk '{print $1}')
  lsize=$(stat -f %z "$root/$vm/$f"); lhash=$(shasum -a 256 "$root/$vm/$f" | awk '{print $1}')
  rhash=$($SSH "sha256sum '$DS/$vm/$f'" 2>/dev/null | awk '{print $1}')
  if [[ "$lsize" == "$rsize" && "$shash" == "$lhash" && "$lhash" == "$rhash" ]]; then log "OK   $vm/$f $lhash"
  else log "FAIL $vm/$f size $lsize/$rsize stream=$shash file=$lhash esxi=$rhash"; fail=1; fi
done
[[ $fail == 0 ]] && log "VM DONE $vm: verified" || log "VM DONE $vm: WITH FAILURES"
