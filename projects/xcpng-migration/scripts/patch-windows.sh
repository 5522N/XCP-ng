#!/bin/zsh
# patch-windows.sh: the routine patch run for ONE Windows VM on vmh000, over OpenSSH (key only, as
# Administrator; set up on the Windows guest 2026-11-29). Pre-authorised like patch-linux.sh: guest OS updates,
# Defender definitions and the Azure Arc agent, with snapshot, clean reboot and checks.
#
# Usage: patch-windows.sh <vm-name> [--keep-snapshot] [--unattended] [--expect-uuid=<uuid>]
#   --unattended and --expect-uuid=<uuid>: as in patch-linux.sh (F37, 2026-12-02): refuse a VM tagged no-auto-patch or
#   sandbox, and a VM whose uuid is not the expected one, before any SSH or snapshot.
# Steps:
#   1. find the VM in XO (uuid, IP); the host that answers at that IP must show this VM's uuid (SMBIOS) before
#      anything else runs on it; record build (CurrentBuild.UBR), last boot, Arc agent status;
#   2. snapshot through XO ("pre-patch <date>");
#   3. copy win/wu-run.ps1 to C:\Windows\vmh000\, register the one-off scheduled task "vmh000-wu"
#      as SYSTEM (Windows Update will not install from a remote logon) and wait for wu-result.json;
#      the folder sits under C:\Windows because only administrators may create or change anything there
#      (see the comment at the copy step below);
#   4. if a reboot is needed: XO clean_reboot, wait for SSH and a new boot time, then give Windows time
#      for its own second restart (it did one by itself on 2026-11-29) before judging anything;
#   5. a second install pass if the first left updates (cumulative updates often bring follow-ons),
#      then a search-only pass that must find 0;
#   6. checks: search finds 0, no reboot pending, sshd running, Arc "Connected" if installed; then the
#      snapshot is deleted (kept on any failure).
# Output: last line PATCH_OK <vm> … or PATCH_FAILED <vm>: <reason> (same contract as patch-linux.sh).
set -u
here=${0:A:h}
vmname=${1:?usage: patch-windows.sh <vm-name> [--keep-snapshot] [--unattended] [--expect-uuid=<uuid>]}; shift
# Every option is checked, as in patch-linux.sh: a mistyped one used to be ignored, so the run went ahead and deleted
# the snapshot that was meant to be kept (review item E122).
keep=0 unattended=0 expect=
for a in "$@"; do case $a in --keep-snapshot) keep=1 ;; --unattended) unattended=1 ;; --expect-uuid=*) expect=${a#*=} ;; *) print -r -- "unknown option $a"; exit 2 ;; esac; done
K=~/.ssh/vmh000_xcpng_ed25519
log() { echo "$(date +%T) $vmname: $*"; }
die() { echo "PATCH_FAILED $vmname: $*"; exit 1; }
xo() { zsh $here/xo-api.sh "$@"; }

# All VMs are listed and the name is matched by jq alone (as in patch-linux.sh; review item E117): a raw name in the
# URL filter broke on spaces, brackets and &.
vm=$(xo "vms?fields=uuid,name_label,mainIpAddress,power_state,tags" | jq -c --arg n $vmname '[.[] | select(.name_label == $n)]')
[[ $(jq length <<< $vm) == 1 ]] || die "expected exactly one VM called $vmname in XO"
uuid=$(jq -r '.[0].uuid' <<< $vm); ip=$(jq -r '.[0].mainIpAddress // empty' <<< $vm)
# A VM tagged contained was paused or cut off by the guard or by hand (vm-contain.sh): never patch it. runbook.sh and
# sandbox-op.sh refuse it already; the patch scripts did not (F08, H11, 2026-12-01). Fail closed: tags that cannot be
# read as a list refuse as well. The check is before any SSH or snapshot, and the refusal is an ordinary PATCH_FAILED.
jq -e '.[0].tags | type == "array"' <<< $vm >/dev/null || die "could not read the VM's tags from XO: not patching it"
jq -e '.[0].tags | index("contained")' <<< $vm >/dev/null && die "tagged contained (paused by the guard or by hand): not patching it"
# >>> unattended checks (F37, 2026-12-02): as in patch-linux.sh.
if (( unattended )); then
  jq -e '.[0].tags | (index("no-auto-patch") or index("sandbox"))' <<< $vm >/dev/null && die "tagged no-auto-patch or sandbox: an unattended run does not patch it"
fi
if [[ -n $expect && ${(L)uuid} != ${(L)expect} ]]; then die "the VM called $vmname is not the one this patch was meant for (uuid $uuid, expected $expect): not patching it"; fi
# <<< unattended checks
[[ $(jq -r '.[0].power_state' <<< $vm) == Running && -n $ip ]] || die "VM not running or no IP reported"
# ServerAlive (E139, H12, 2026-12-01): a guest that stops answering ends the ssh (and the scp below) after about 60 s
# (4 unanswered keep-alives, 15 s apart) instead of blocking the unattended monthly run for ever; a silent but healthy
# command is not affected, because the guest's sshd answers the keep-alives itself.
W=(ssh -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K Administrator@$ip)
# PS <script>: run a PowerShell script on the guest (sent on stdin) and print its output without carriage returns.
# Its exit status is ssh's own (255 = no connection, otherwise PowerShell's exit code). It used to pipe into tr, whose
# status (always 0) hid an unreachable guest: the run went on to take a snapshot and left it behind (review item E123).
PS() { local o; o=$($W 'powershell -NoProfile -NonInteractive -Command -' <<< "$1") || return; print -r -- "${o//$'\r'/}"; }

build()  { PS '$k = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion"; "$($k.CurrentBuild).$($k.UBR)"'; }
booted() { PS '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("s")'; }
arc()    { PS '$a = "$env:ProgramFiles\AzureConnectedMachineAgent\azcmagent.exe"; if (Test-Path $a) { (& $a show | Select-String "Agent Status") -replace ".*:\s*", "" } else { "none" }'; }
# Run wu-run.ps1 through the SYSTEM task and wait (up to 3 h) for its result file.
wu() {   # $1 = "" or "-SearchOnly"
  PS "Unregister-ScheduledTask -TaskName vmh000-wu -Confirm:\$false -ErrorAction SilentlyContinue
      Remove-Item C:\\Windows\\vmh000\\wu-result.json -ErrorAction SilentlyContinue
      \$a = New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -ExecutionPolicy Bypass -File C:\\Windows\\vmh000\\wu-run.ps1 $1'
      Register-ScheduledTask -TaskName vmh000-wu -Action \$a -User SYSTEM -RunLevel Highest -Force | Out-Null
      Start-ScheduledTask -TaskName vmh000-wu" >/dev/null || return 2   # 2 = the task was not registered or started
  local i r
  for i in {1..360}; do
    sleep 30
    r=$(PS 'Get-Content C:\Windows\vmh000\wu-result.json -ErrorAction SilentlyContinue') 2>/dev/null
    [[ -n $r ]] && { print -r -- $r; return 0; }
  done
  return 1
}

# >>> identity check
# The host that answers at $ip must be THIS VM before anything else runs on it (F28/F81, 2026-12-02), as in
# patch-linux.sh. $ip is XO's mainIpAddress, which the guest's own agent reports, so an Administrator in a patched guest
# could point it at ANOTHER Windows VM that trusts the admin key and whose host key is pinned for that address: Windows
# Update would run there as SYSTEM, without that VM's tags ever being read, while the snapshot and reboot went to this
# VM. The check: the SMBIOS system UUID the answering guest reports (Win32_ComputerSystemProduct.UUID; Xen's firmware
# fills it from the domain handle, which XAPI sets to the VM's uuid, and a guest cannot change what ANOTHER VM reports)
# must be the uuid XO gave for $vmname, case aside, with the first three fields in either byte order (Windows prints
# them little-endian, probably always). Fail closed: no readable uuid refuses too. One check is enough: $ip is read
# once, and every later ssh/scp of this run goes to that same address, where the pinned host key stands for the host
# checked here. SET, NOT TESTED on a live guest: a VM whose uuid matches in neither order is now refused here, before
# any snapshot (PATCH_FAILED, retried by the autopilot).
uuidre='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
vu=${(L)uuid}
[[ $vu =~ $uuidre ]] || die "XO gave no usable uuid for the VM: not patching it"
vu_le="${vu[7,8]}${vu[5,6]}${vu[3,4]}${vu[1,2]}-${vu[12,13]}${vu[10,11]}-${vu[17,18]}${vu[15,16]}-${vu[20,36]}"
gu=$(PS '(Get-CimInstance Win32_ComputerSystemProduct).UUID'); rc=$?
(( rc == 255 )) && die "SSH to Administrator@$ip failed"
gu=${(L)gu//[[:space:]]/}
[[ $rc == 0 && $gu =~ $uuidre ]] || die "could not read the system UUID of the host at $ip (exit $rc): not patching it"
[[ $gu == $vu || $gu == $vu_le ]] || die "the host at $ip is not this VM (its uuid $gu, XO's $uuid; the address is the guest's own report): not patching it"
# <<< identity check

# Nothing is snapshotted until the guest has answered: an empty build or boot time means no working SSH.
b0=$(build) && [[ -n $b0 ]] || die "SSH to Administrator@$ip failed"
boot0=$(booted) && [[ -n $boot0 ]] || die "could not read the last boot time over SSH"
arc0=$(arc)
log "before: build $b0, booted $boot0, Arc $arc0"

snapid=$(xo "vms/$uuid/actions/snapshot?sync=true" -X POST -H 'Content-Type: application/json' -d "{\"name_label\":\"pre-patch $(date +%F)\"}" |
         jq -r 'if type == "object" then .id else . end' | sed 's#.*/##')
[[ $snapid =~ '^[0-9a-f-]{36}$' ]] || die "snapshot failed"
log "snapshot $snapid"

# The work folder holds the script that the SYSTEM task runs and the result file this run trusts, so no one but an
# administrator may be able to create or change anything in it. It used to be C:\ProgramData\vmh000: ordinary users may
# create folders and files under C:\ProgramData, so a local non-admin account could create that folder (or a file in it)
# before the first run, own it, swap wu-run.ps1 between the copy and the task start (code run as SYSTEM), forge
# wu-result.json (a false PATCH_OK) or plant links for SYSTEM's writes (security finding F7, 2026-12-02). Ordinary users
# may only read and run in C:\Windows, never create in it, so no one else can create C:\Windows\vmh000 first, and what
# an administrator creates there inherits that read-only access for users. New-Item -Force can therefore keep accepting a
# folder that already exists: only an administrator could have made it. The old C:\ProgramData\vmh000 on each guest is
# left alone (nothing runs from it any more; remove it by hand if wanted).
PS 'New-Item -ItemType Directory -Force C:\Windows\vmh000 | Out-Null' >/dev/null || die "could not create the folder C:/Windows/vmh000 (snapshot $snapid kept)"
scp -q -o BatchMode=yes -o LogLevel=ERROR -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K $here/../win/wu-run.ps1 "Administrator@$ip:C:/Windows/vmh000/wu-run.ps1" || die "copy wu-run.ps1 failed (snapshot $snapid kept)"

reboots=0
for pass in 1 2; do
  res=$(wu "") || { (( $? == 2 )) && die "install pass $pass: could not register or start the Windows Update task (snapshot $snapid kept)"
                    die "install pass $pass gave no result within 3 h (snapshot $snapid kept)"; }
  log "pass $pass: $(jq -r '"found \(.found), download \(.download // "-"), install \(.install // "-"), reboot \(.rebootRequired), pending \(.pendingReboot)"' <<< $res)"
  jq -r '.titles[]? // empty' <<< $res | sed 's/^/    /'
  [[ $(jq -r .ok <<< $res) == true ]] || die "Windows Update error: $(jq -r .error <<< $res) (snapshot $snapid kept)"
  [[ $(jq -r '.install // 2' <<< $res) == [23] ]] || die "install result code $(jq -r .install <<< $res) (snapshot $snapid kept)"
  if [[ $(jq -r '.rebootRequired or .pendingReboot' <<< $res) == true ]]; then
    xo "vms/$uuid/actions/clean_reboot?sync=true" -X POST -o /dev/null || die "clean_reboot failed (snapshot $snapid kept)"
    reboots=$((reboots+1))
    for i in {1..60}; do sleep 10; nb=$(booted 2>/dev/null) && [[ -n $nb && $nb != $boot0 ]] && break; nb=; done
    [[ -n $nb ]] || die "no SSH after reboot within 10 min (snapshot $snapid kept)"
    log "rebooted (boot $nb); waiting 5 min for any restart Windows does by itself"
    sleep 300
    for i in {1..60}; do nb2=$(booted 2>/dev/null) && [[ -n $nb2 ]] && break; nb2=; sleep 10; done
    # No answer for the whole settle wait: stop here. Going on would set boot0 to nothing, so any later boot time would
    # pass for a "new boot" in pass 2 (review item E124).
    [[ -n $nb2 ]] || die "no SSH after the settle wait (snapshot $snapid kept)"
    [[ $nb2 != $nb ]] && log "Windows restarted again by itself (boot $nb2)"
    boot0=$nb2
  fi
  [[ $(jq -r .found <<< $res) == 0 ]] && break
done

res=$(wu "-SearchOnly") || { (( $? == 2 )) && die "search pass: could not register or start the Windows Update task (snapshot $snapid kept)"
                            die "search pass gave no result (snapshot $snapid kept)"; }
fails=()
[[ $(jq -r .found <<< $res) == 0 ]] || fails+="still missing: $(jq -r '.titles | join("; ")' <<< $res)"
[[ $(jq -r .pendingReboot <<< $res) == false ]] || fails+="a reboot is still pending"
[[ $(PS '(Get-Service sshd).Status') == Running ]] || fails+="sshd not running"
arc1=$(arc); [[ $arc0 == none || $arc1 == Connected ]] || fails+="Azure Arc agent status '$arc1'"
PS 'Unregister-ScheduledTask -TaskName vmh000-wu -Confirm:$false -ErrorAction SilentlyContinue' >/dev/null
b1=$(build)
log "after: build $b1, reboots $reboots, Arc $arc1"
(( ${#fails} == 0 )) || die "${(j:; :)fails} (snapshot $snapid kept)"
if (( keep )); then log "snapshot kept on request: $snapid"
else xo "vm-snapshots/$snapid" -X DELETE -o /dev/null && log "snapshot deleted" || log "WARNING: could not delete snapshot $snapid"; fi
echo "PATCH_OK $vmname $uuid build $b1"
