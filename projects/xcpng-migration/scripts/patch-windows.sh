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
#
# Time limits (security finding F15, 2026-12-02), as in patch-linux.sh: the run holds patch.lock while it lives, and an
# Administrator on the guest could keep an SSH command open for ever (a shell that never exits while sshd answers the
# keep-alives). Now every guest command has its own limit and every loop a fixed number of rounds, so the script always
# ends; no step had its old allowance cut (the Windows Update wait keeps its 360 rounds of 30 s):
#   T_SHORT 300 s  one PowerShell command over SSH (build, boot time, Arc status, folder, task registration);
#   T_COPY  600 s  the scp of wu-run.ps1;
#   T_PROBE  30 s  one poll inside a wait loop (the result file, the boot time after a reboot); a cut poll is a retry;
#   XO calls keep xo-api.sh's own limits (300 s, 3600 s for the snapshot and the clean reboot).
# A command stopped by its limit exits 142 (perl's alarm); it is noted, and any such stop ends the run with PATCH_FAILED
# (before the snapshot when nothing has changed; snapshot KEPT after it). The script then exits, ending its hold on
# patch.lock, and patch-monthly.sh goes on with the next VM. Worst case for one VM: `patch-windows.sh --budget` (about
# 25 h, nearly all of it the three Windows Update waits running every poll into its limit; see budget()).
# The limits can be lowered for the stubbed test (PATCH_T_SHORT, PATCH_T_COPY, PATCH_T_PROBE).
set -u
here=${0:A:h}
T_SHORT=${PATCH_T_SHORT:-300} T_COPY=${PATCH_T_COPY:-600} T_PROBE=${PATCH_T_PROBE:-30}
for t in $T_SHORT $T_COPY $T_PROBE; do [[ $t == <1-> ]] || { print -r -- "patch-windows.sh: a PATCH_T_* limit is not a whole number of seconds"; exit 2; }; done
# budget: the most seconds one run can take when every step uses its whole limit: 12 quick commands (identity, build,
# boot time, Arc, folder, three task registrations, sshd, Arc, task removal, build), the copy, three Windows Update waits
# of 360 polls each after 30 s, two reboots (XO's 3600 s, 60 polls after 10 s, the 300 s settle, 60 more polls and
# 10 s pauses), and three more XO calls (list 300, snapshot 3600, snapshot delete 300). Checked by patch-scripts-test.sh.
budget() { print -r -- $(( 12 * T_SHORT + T_COPY + 3 * 360 * (30 + T_PROBE) + 2 * (3600 + 60 * (10 + T_PROBE) + 300 + 60 * (T_PROBE + 10)) + 300 + 3600 + 300 )); }
[[ ${1-} == --budget ]] && { budget; exit 0; }
vmname=${1:?usage: patch-windows.sh <vm-name> [--keep-snapshot] [--unattended] [--expect-uuid=<uuid>]}; shift
# Every option is checked, as in patch-linux.sh: a mistyped one used to be ignored, so the run went ahead and deleted
# the snapshot that was meant to be kept (review item E122).
keep=0 unattended=0 expect=
for a in "$@"; do case $a in --keep-snapshot) keep=1 ;; --unattended) unattended=1 ;; --expect-uuid=*) expect=${a#*=} ;; *) print -r -- "unknown option $a"; exit 2 ;; esac; done
K=~/.ssh/vmh000_xcpng_ed25519
# print -r, never echo: the text can hold guest output, and echo would turn a literal "\n" into a line break (F20).
# Each message is ONE line (review of F20, 2026-12-02): it can hold guest text with real line breaks (/etc/os-release's
# ID, several "Agent Status" lines, update titles), and patch-monthly.sh reads this script's LAST line, so a break let a
# guest end a failed run on a line of its own choosing ("PATCH_OK …"). Control characters, line breaks included, become "?".
log() { local m="$*"; print -r -- "$(date +%T) $vmname: ${m//[[:cntrl:]]/?}"; }
die() { local m="$*"; print -r -- "PATCH_FAILED $vmname: ${m//[[:cntrl:]]/?}"; exit 1; }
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
W=(ssh -o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K Administrator@$ip)
# PS <script>: run a PowerShell script on the guest (sent on stdin) and print its output without carriage returns.
# Its exit status is ssh's own (255 = no connection, otherwise PowerShell's exit code). It used to pipe into tr, whose
# status (always 0) hid an unreachable guest: the run went on to take a snapshot and left it behind (review item E123).
# F15: each call is stopped after its limit (perl's alarm survives the exec and ends ssh itself: exit 142). PSX <seconds>
# <script> notes a stop in $tmark (it then fails the run); PS uses T_SHORT; PP is a poll inside a wait loop (T_PROBE,
# not noted: a cut poll is only a retry).
tmark=$(mktemp "${TMPDIR:-/tmp}/patch-windows-limits.XXXXXX") || die "could not create a temporary file"
trap 'command rm -f -- $tmark' EXIT
PSX() {
  local n=$1 o rc
  o=$(perl -e 'alarm shift; exec @ARGV' $n $W 'powershell -NoProfile -NonInteractive -Command -' <<< "$2"); rc=$?
  if (( rc == 142 )); then print -r -- "$n" >> $tmark; print -u2 -r -- "$(date +%T) $vmname: a guest command was stopped by its time limit ($n s)"; fi
  (( rc == 0 )) || return $rc
  print -r -- "${o//$'\r'/}"
}
PS() { PSX $T_SHORT "$1"; }
PP() { local o; o=$(perl -e 'alarm shift; exec @ARGV' $T_PROBE $W 'powershell -NoProfile -NonInteractive -Command -' <<< "$1") || return; print -r -- "${o//$'\r'/}"; }
# GX <seconds> <command…>: for scp only. scp is not the connection: it starts an ssh child that inherits its output, so
# ending scp alone (the plain alarm above) would leave that ssh, kept open by the guest, holding this script's output
# pipe, and patch-monthly.sh's $( ) would wait for it for ever (found in review, 2026-12-02). So the command runs in a
# process group of its own, and on the alarm the whole group gets TERM, then KILL 2 s later; the exit code is 142 as
# above. Only scp and its ssh are in that group (never a patch script, so patch.lock's rule is not affected).
GX() {
  perl -e 'my $n = shift; my $pid = fork; die "fork: $!\n" unless defined $pid;
    if (!$pid) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV; exit 127 }
    $SIG{ALRM} = sub { kill "TERM", -$pid; sleep 2; kill "KILL", -$pid; waitpid($pid, 0); exit 142 };
    alarm $n; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@"
}
# limit_hit <what>: stop with PATCH_FAILED when any guest command so far was stopped by its time limit.
limit_hit() { [[ -s $tmark ]] && die "a guest command did not finish within its time limit ($(sort -un $tmark | tr '\n' ' ' | sed 's/ $//') s) $1"; return 0; }

build()  { PS '$k = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion"; "$($k.CurrentBuild).$($k.UBR)"'; }
booted() { PS '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("s")'; }
boot_poll() { PP '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("s")'; }   # inside the reboot waits
arc()    { PS '$a = "$env:ProgramFiles\AzureConnectedMachineAgent\azcmagent.exe"; if (Test-Path $a) { (& $a show | Select-String "Agent Status") -replace ".*:\s*", "" } else { "none" }'; }
# Run wu-run.ps1 through the SYSTEM task and wait (360 polls, 30 s apart: about 3 h) for its result file.
wu() {   # $1 = "" or "-SearchOnly"
  PS "Unregister-ScheduledTask -TaskName vmh000-wu -Confirm:\$false -ErrorAction SilentlyContinue
      Remove-Item C:\\Windows\\vmh000\\wu-result.json -ErrorAction SilentlyContinue
      \$a = New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -ExecutionPolicy Bypass -File C:\\Windows\\vmh000\\wu-run.ps1 $1'
      Register-ScheduledTask -TaskName vmh000-wu -Action \$a -User SYSTEM -RunLevel Highest -Force | Out-Null
      Start-ScheduledTask -TaskName vmh000-wu" >/dev/null || return 2   # 2 = the task was not registered or started
  local i r
  for i in {1..360}; do
    sleep 30
    r=$(PP 'Get-Content C:\Windows\vmh000\wu-result.json -ErrorAction SilentlyContinue') 2>/dev/null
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
limit_hit "before the update (nothing was changed)"   # F15: every read so far answered within its limit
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
GX $T_COPY scp -q -o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K $here/../win/wu-run.ps1 "Administrator@$ip:C:/Windows/vmh000/wu-run.ps1" ||
  { rc=$?; (( rc == 142 )) && die "copy wu-run.ps1 did not finish within $T_COPY s (snapshot $snapid kept)"; die "copy wu-run.ps1 failed (snapshot $snapid kept)"; }

reboots=0
for pass in 1 2; do
  res=$(wu "") || { (( $? == 2 )) && { limit_hit "(registering the update task; snapshot $snapid kept)"; die "install pass $pass: could not register or start the Windows Update task (snapshot $snapid kept)"; }
                    die "install pass $pass gave no result within 3 h (snapshot $snapid kept)"; }
  log "pass $pass: $(jq -r '"found \(.found), download \(.download // "-"), install \(.install // "-"), reboot \(.rebootRequired), pending \(.pendingReboot)"' <<< $res)"
  jq -r '.titles[]? // empty' <<< $res | sed 's/^/    /'
  [[ $(jq -r .ok <<< $res) == true ]] || die "Windows Update error: $(jq -r .error <<< $res) (snapshot $snapid kept)"
  [[ $(jq -r '.install // 2' <<< $res) == [23] ]] || die "install result code $(jq -r .install <<< $res) (snapshot $snapid kept)"
  if [[ $(jq -r '.rebootRequired or .pendingReboot' <<< $res) == true ]]; then
    xo "vms/$uuid/actions/clean_reboot?sync=true" -X POST -o /dev/null || die "clean_reboot failed (snapshot $snapid kept)"
    reboots=$((reboots+1))
    for i in {1..60}; do sleep 10; nb=$(boot_poll 2>/dev/null) && [[ -n $nb && $nb != $boot0 ]] && break; nb=; done
    [[ -n $nb ]] || die "no SSH after reboot within 10 min (snapshot $snapid kept)"
    log "rebooted (boot $nb); waiting 5 min for any restart Windows does by itself"
    sleep 300
    for i in {1..60}; do nb2=$(boot_poll 2>/dev/null) && [[ -n $nb2 ]] && break; nb2=; sleep 10; done
    # No answer for the whole settle wait: stop here. Going on would set boot0 to nothing, so any later boot time would
    # pass for a "new boot" in pass 2 (review item E124).
    [[ -n $nb2 ]] || die "no SSH after the settle wait (snapshot $snapid kept)"
    [[ $nb2 != $nb ]] && log "Windows restarted again by itself (boot $nb2)"
    boot0=$nb2
  fi
  [[ $(jq -r .found <<< $res) == 0 ]] && break
done

res=$(wu "-SearchOnly") || { (( $? == 2 )) && { limit_hit "(registering the search task; snapshot $snapid kept)"; die "search pass: could not register or start the Windows Update task (snapshot $snapid kept)"; }
                            die "search pass gave no result (snapshot $snapid kept)"; }
fails=()
[[ $(jq -r .found <<< $res) == 0 ]] || fails+="still missing: $(jq -r '.titles | join("; ")' <<< $res)"
[[ $(jq -r .pendingReboot <<< $res) == false ]] || fails+="a reboot is still pending"
[[ $(PS '(Get-Service sshd).Status') == Running ]] || fails+="sshd not running"
arc1=$(arc); [[ $arc0 == none || $arc1 == Connected ]] || fails+="Azure Arc agent status '$arc1'"
PS 'Unregister-ScheduledTask -TaskName vmh000-wu -Confirm:$false -ErrorAction SilentlyContinue' >/dev/null
b1=$(build)
log "after: build $b1, reboots $reboots, Arc $arc1"
[[ -s $tmark ]] && fails+="a guest command did not finish within its time limit ($(sort -un $tmark | tr '\n' ' ' | sed 's/ $//') s)"   # F15
(( ${#fails} == 0 )) || die "${(j:; :)fails} (snapshot $snapid kept)"
if (( keep )); then log "snapshot kept on request: $snapid"
else xo "vm-snapshots/$snapid" -X DELETE -o /dev/null && log "snapshot deleted" || log "WARNING: could not delete snapshot $snapid"; fi
# Patch-OK record (2026-12-12): one JSON line appended to the state folder's patch-ok.jsonl, so a patch run by hand
# (with --news-read after an Arch news stop, or after a failed monthly run) is known to the broker: /v1/patch-status
# (retried_ok, news_cleared), the inventory and the autopilot's retry read it (broker.ts readPatchOkRecords). Built from
# this script's own values (the name it matched in XO, the uuid it checked on the guest, the Mac's clock), never from
# guest output; jq quotes the name (it may hold spaces or brackets). One `print >>` is one O_APPEND write of a short
# line, so runs appending at once do not interleave. Written BEFORE the PATCH_OK line and never fatal: a failed write
# warns on stderr (patch-monthly.sh captures it with stdout, so the warning lands above PATCH_OK, which stays last) and
# leaves the exit code and the last line as they were. PATCH_OK_FILE overrides the file (tests only).
okf=${PATCH_OK_FILE:-$HOME/.local/share/vmh000-xcpng/patch-ok.jsonl}
okrec=$(jq -cn --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg vm "$vmname" --arg uuid "$uuid" '{at: $at, vm: $vm, uuid: $uuid, kind: "windows"}' 2>/dev/null)
if [[ -z $okrec ]] || ! { mkdir -p -- ${okf:h} && print -r -- "$okrec" >> $okf; } 2>/dev/null; then
  print -ru2 -- "$(date +%T) $vmname: WARNING: could not append the patch-OK record to ${okf//[[:cntrl:]]/?}"
fi
print -r -- "PATCH_OK $vmname $uuid build ${b1//[[:cntrl:]]/?}"
