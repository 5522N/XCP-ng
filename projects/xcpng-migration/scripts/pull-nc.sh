#!/bin/zsh
# pull-nc.sh: copy VM files from ESXi vmh000 to the Mac at disk speed.
# Why: ESXi's sshd caps a stream at ~12 MB/s, while the disks read at ~150 MB/s.
# Large flat VMDKs go over a raw TCP stream (ESXi `nc -l` serves the file, the Mac
# connects and stops after exactly the file's byte count). Small files go over SSH.
# The ESXi firewall must be off for the raw stream; it is turned back on by the EXIT trap
# whatever happens. Integrity: nc has no checksum of its own, so every file is hashed on
# ESXi (sha256sum) and on the Mac (shasum -a 256) and the two must match, plus sizes.
set -u
H=root@192.0.2.7
SSH=(ssh -o BatchMode=yes -c aes128-gcm@openssh.com -i ~/.ssh/esxi_vmh000_rsa $H)
DS=/vmfs/volumes/datastore1
OUT=~/VMs/vmh000-export
LOG=$OUT/pull.log
PORT=9000
fail=0
log() { echo "$(date +%T) $*" >> $LOG; }
restore_fw() { $SSH "esxcli network firewall set --enabled true; esxcli network firewall get | grep Enabled" >> $LOG 2>&1; log "firewall restored"; }
trap restore_fw EXIT
verify() {  # verify <vm> <file>: compare size and SHA-256 on both ends
  local vm=$1 f=$2 dst=$OUT/$1/$2
  local r=$($SSH "sha256sum '$DS/$vm/$f'" 2>/dev/null | awk '{print $1}')
  local l=$(shasum -a 256 "$dst" | awk '{print $1}')
  if [[ -n "$r" && "$r" == "$l" ]]; then log "OK   $vm/$f $l"; else log "FAIL $vm/$f remote=$r local=$l"; fail=1; fi
}
small() {  # small <vm> <file>: copy over SSH
  local vm=$1 f=$2; mkdir -p $OUT/$vm
  $SSH "test -e '$DS/$vm/$f'" 2>/dev/null || { log "skip $vm/$f (absent)"; return; }
  $SSH "cat '$DS/$vm/$f'" > "$OUT/$vm/$f" 2>/dev/null; verify $vm $f
}
big() {  # big <vm> <file>: copy over a raw TCP stream
  local vm=$1 f=$2 dst=$OUT/$1/$2; mkdir -p $OUT/$vm
  local rsize=$($SSH "stat -c %s '$DS/$vm/$f'" 2>/dev/null)
  log "copy $vm/$f ($rsize bytes, raw TCP)"
  # Serve the file once; the ssh session stays open in the background while nc runs.
  $SSH "nc -l $PORT < '$DS/$vm/$f'" >/dev/null 2>&1 &
  local srv=$!
  sleep 3
  nc 192.0.2.7 $PORT | head -c $rsize > "$dst"
  kill $srv 2>/dev/null; $SSH "pkill -f 'nc -l $PORT'" >/dev/null 2>&1
  local lsize=$(stat -f %z "$dst")
  [[ "$lsize" == "$rsize" ]] || { log "FAIL $vm/$f size $lsize/$rsize"; fail=1; return; }
  verify $vm $f
}
# Every VM must be off before its disk is read.
for vm in win-01 rhel-01; do
  st=$($SSH "vim-cmd vmsvc/getallvms | awk '\$2==\"$vm\"{print \$1}' | xargs -I{} vim-cmd vmsvc/power.getstate {} | tail -1" 2>/dev/null)
  [[ "$st" == "Powered off" ]] || { log "ABORT $vm state '$st'"; exit 1; }
done
$SSH "esxcli network firewall set --enabled false" >/dev/null 2>&1; log "firewall disabled for transfer"
rm -f $OUT/win-01/win-01-flat.vmdk   # partial copy from the slow SSH attempt
big win-01 win-01-flat.vmdk
small win-01 vmware.log
for f in rhel-01.vmx rhel-01.vmsd rhel-01.nvram rhel-01.vmdk vmware.log; do small rhel-01 $f; done
big rhel-01 rhel-01-flat.vmdk
[[ $fail == 0 ]] && log "ALL DONE: verified" || log "ALL DONE: WITH FAILURES"
