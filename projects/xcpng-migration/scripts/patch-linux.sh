#!/bin/zsh
# patch-linux.sh: the routine patch run for ONE Linux VM on vmh000 (Rocky/RHEL with dnf, Arch with
# pacman). Pre-authorised by the owner on 2026-11-29 for inventoried guests: OS packages and the
# Azure Arc agent. Not for dom0, XO itself or firmware (those still need a go-ahead).
#
# Usage: patch-linux.sh <vm-name> [--news-read] [--keep-snapshot] [--unattended] [--expect-uuid=<uuid>]
#   --unattended     a run nobody approved for this VM (the monthly run, the autopilot's retry): refuse a VM tagged
#                    no-auto-patch or sandbox, before any SSH or snapshot (F37, 2026-12-02). Without it (a patch the
#                    owner approved with Touch ID, patch_vm) the tags are the owner's business, as before.
#   --expect-uuid=<uuid>  the VM must be this one: refuse when the VM now called <vm-name> has another uuid (renamed,
#                    rebuilt, or a new VM given the old name since the run that failed; F37, 2026-12-02).
#   --news-read      Arch only: confirms the Arch news items printed by a previous run were read and
#                    any manual step they ask for was done. Without it the run stops when there is
#                    news newer than the VM's last upgrade (Arch's own rule for rolling upgrades).
#   --keep-snapshot  keep the pre-patch snapshot even when every check passes.
#
# Steps:
#   1. find the VM in XO (uuid, IP, tags); login user is `ops` for VMs tagged agent-built, else root; the host
#      that answers at that IP must show this VM's uuid (Xen/SMBIOS) before anything else runs on it;
#   2. record the before state (OS, kernel, Arc agent status if installed);
#   3. snapshot through the XO API ("pre-patch <date>");
#   4. update: Rocky/RHEL `dnf -y upgrade --refresh` (azcmagent comes from the Microsoft repo and is
#      included); Arch: news check, then `pacman -Sy --needed archlinux-keyring` FIRST (stale keys
#      are the classic failure of a long-unpatched Arch), then `pacman -Su` (a full upgrade: never a
#      partial one), and list any new .pacnew files to merge;
#   5. reboot via XO clean_reboot when needed (dnf needs-restarting -r, or on Arch when the installed
#      kernel differs from the running one), wait for SSH and a new boot id;
#   6. checks: no unit failed that was not already failed before the update (older failures are noted in the
#      log, not counted: since 2026-12-01), guest agent active, a second update pass finds nothing, the running
#      kernel is the newest installed, Arc agent "Connected" if installed;
#   7. delete the snapshot when everything passed (unless --keep-snapshot); keep it on any failure.
# Output: a log of what happened, last line PATCH_OK <vm> … or PATCH_FAILED <vm>: <reason>.
#
# Time limits (security finding F15, 2026-12-02). The run holds patch.lock (through patch-monthly.sh or the broker's job)
# for as long as this script lives, and while it does the guard treats every VM as busy and the broker refuses plans. A
# guest whose command never returned (root there replaces dnf or sudo with something that waits for ever; sshd keeps
# answering the keep-alives) used to keep it alive for ever. Now EVERY guest command has its own limit, and every loop a
# fixed number of rounds, so the script always ends; no step had its old allowance cut:
#   T_SHORT    300 s  a quick guest command (cat, uname, systemctl, azcmagent show, find): seconds when healthy;
#   T_DNF      900 s  dnf needs-restarting / check-update and pacman -Qu (may refresh repository metadata);
#   T_UPGRADE 10800 s the upgrade itself (dnf upgrade --refresh / pacman -Syu); unbounded before;
#   T_PROBE     30 s  one SSH probe inside the reboot wait (60 rounds as before; a cut probe is only a retry);
#   XO calls keep xo-api.sh's own limits (300 s, 3600 s for sync=true actions: the snapshot and the clean reboot).
# A command stopped by its limit exits 142 (perl's alarm, SIGALRM); it is noted in a marker file, and any such stop ends
# the run with PATCH_FAILED (before the snapshot when nothing has changed yet; with the snapshot KEPT after it); it never
# passes for an answer (a stopped "needs-restarting" is not "reboot needed", a stopped "pacman -Qu" is not "nothing
# pending"). The script then exits, which ends its hold on patch.lock, and patch-monthly.sh goes on with the next VM.
# Worst case for one VM, every step running into its limit: `patch-linux.sh --budget` prints it (about 8 h: see budget()).
# The limits can be lowered for the stubbed test (PATCH_T_SHORT, PATCH_T_DNF, PATCH_T_UPGRADE, PATCH_T_PROBE).
set -u
here=${0:A:h}
T_SHORT=${PATCH_T_SHORT:-300} T_DNF=${PATCH_T_DNF:-900} T_UPGRADE=${PATCH_T_UPGRADE:-10800} T_PROBE=${PATCH_T_PROBE:-30}
for t in $T_SHORT $T_DNF $T_UPGRADE $T_PROBE; do [[ $t == <1-> ]] || { print -r -- "patch-linux.sh: a PATCH_T_* limit is not a whole number of seconds"; exit 2; }; done
# budget: the most seconds one run can take when every step uses its whole limit, from the limits above and the most
# calls of each kind on any path through this script (counted for the Arch path, the longer one: 18 quick commands;
# the dnf path has 3 T_DNF commands): 2 XO calls of 300 s (list, snapshot delete), 2 of 3600 s (snapshot, reboot), the
# upgrade, 60 reboot probes each after 5 s, the 10 s settle and the 20 s Arch news download. The stubbed test
# (patch-scripts-test.sh) checks that the limits used on its longest path stay within it.
budget() { print -r -- $(( 18 * T_SHORT + 3 * T_DNF + T_UPGRADE + 60 * (5 + T_PROBE) + 10 + 20 + 2 * 300 + 2 * 3600 )); }
[[ ${1-} == --budget ]] && { budget; exit 0; }
vmname=${1:?usage: patch-linux.sh <vm-name> [--news-read] [--keep-snapshot] [--unattended] [--expect-uuid=<uuid>]}; shift
newsread=0 keep=0 unattended=0 expect=
for a in "$@"; do case $a in --news-read) newsread=1 ;; --keep-snapshot) keep=1 ;; --unattended) unattended=1 ;; --expect-uuid=*) expect=${a#*=} ;; *) print -r -- "unknown option $a"; exit 2 ;; esac; done
K=~/.ssh/vmh000_xcpng_ed25519
# print -r, never echo: the text can hold guest output (uname -r, unit names), and echo would turn a literal "\n" in it
# into a line break, so a guest could write this run's last line itself (F20, 2026-12-02).
# Each message is ONE line (review of F20, 2026-12-02): it can hold guest text with real line breaks (/etc/os-release's
# ID, several "Agent Status" lines, update titles), and patch-monthly.sh reads this script's LAST line, so a break let a
# guest end a failed run on a line of its own choosing ("PATCH_OK …"). Control characters, line breaks included, become "?".
log() { local m="$*"; print -r -- "$(date +%T) $vmname: ${m//[[:cntrl:]]/?}"; }
die() { local m="$*"; print -r -- "PATCH_FAILED $vmname: ${m//[[:cntrl:]]/?}"; exit 1; }
xo() { zsh $here/xo-api.sh "$@"; }

# All VMs are listed and the name is matched by jq alone: put raw into the URL filter, a name with spaces, brackets or
# & (restored VMs carry "(…)" and spaces) broke the curl request or cut the query short (review item E117).
vm=$(xo "vms?fields=uuid,name_label,mainIpAddress,tags,power_state" | jq -c --arg n $vmname '[.[] | select(.name_label == $n)]')
[[ $(jq length <<< $vm) == 1 ]] || die "expected exactly one VM called $vmname in XO"
uuid=$(jq -r '.[0].uuid' <<< $vm); ip=$(jq -r '.[0].mainIpAddress // empty' <<< $vm)
# A VM tagged contained was paused or cut off by the guard or by hand (vm-contain.sh): never patch it. runbook.sh and
# sandbox-op.sh refuse it already; the patch scripts did not (F08, H11, 2026-12-01). Fail closed: tags that cannot be
# read as a list refuse as well. The check is before any SSH or snapshot, and the refusal is an ordinary PATCH_FAILED.
jq -e '.[0].tags | type == "array"' <<< $vm >/dev/null || die "could not read the VM's tags from XO: not patching it"
jq -e '.[0].tags | index("contained")' <<< $vm >/dev/null && die "tagged contained (paused by the guard or by hand): not patching it"
# >>> unattended checks (F37, 2026-12-02)
# An unattended run (no Touch ID for this VM) never patches a VM the owner excluded or a sandbox, and only the VM it was
# meant for: the autopilot's retry names the VM by the name in the monthly log, and that name can belong to another VM
# by now. The broker checks the same before it starts the job (plans.ts execute); this is the last check, at the moment
# of acting. Before any SSH or snapshot; a refusal is an ordinary PATCH_FAILED.
if (( unattended )); then
  jq -e '.[0].tags | (index("no-auto-patch") or index("sandbox"))' <<< $vm >/dev/null && die "tagged no-auto-patch or sandbox: an unattended run does not patch it"
fi
if [[ -n $expect && ${(L)uuid} != ${(L)expect} ]]; then die "the VM called $vmname is not the one this patch was meant for (uuid $uuid, expected $expect): not patching it"; fi
# <<< unattended checks
[[ $(jq -r '.[0].power_state' <<< $vm) == Running && -n $ip ]] || die "VM not running or no IP reported"
user=root; jq -e '.[0].tags | index("agent-built")' <<< $vm >/dev/null && user=ops
# ServerAlive (E139, H12, 2026-12-01): a guest that stops answering (network loss, hung or paused VM) ends the ssh after
# about 60 s (4 unanswered keep-alives, 15 s apart) instead of blocking the unattended monthly run for ever. A silent but
# healthy command is not affected: the guest's sshd answers the keep-alives itself.
G=(ssh -o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K $user@$ip)
# Legacy VMs (imported from ESXi, not agent-built) have their host key in the normal known_hosts file.
[[ $user == root ]] && G=(ssh -o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -i $K $user@$ip)
# SX <seconds> <command>: run <command> as root on the guest (sudo is a no-op for root), stopped after <seconds> (F15).
# perl's alarm survives the exec, so SIGALRM ends ssh itself (exit 142) and with it the session; it is noted in $tmark.
# S <command>: the same with T_SHORT. SP <command>: a probe inside a retry loop, T_PROBE, NOT noted (a cut probe is a retry).
tmark=$(mktemp "${TMPDIR:-/tmp}/patch-linux-limits.XXXXXX") || die "could not create a temporary file"
trap 'command rm -f -- $tmark' EXIT
SX() {
  local n=$1 rc
  perl -e 'alarm shift; exec @ARGV' $n $G "sudo -n sh -c $(printf %q "$2")"; rc=$?
  if (( rc == 142 )); then print -r -- "$n" >> $tmark; print -u2 -r -- "$(date +%T) $vmname: a guest command was stopped by its time limit ($n s)"; fi
  return $rc
}
S()  { SX $T_SHORT "$1"; }
SP() { perl -e 'alarm shift; exec @ARGV' $T_PROBE $G "sudo -n sh -c $(printf %q "$1")"; }
# limit_hit <what>: stop the run with PATCH_FAILED when any guest command so far was stopped by its time limit.
limit_hit() { [[ -s $tmark ]] && die "a guest command did not finish within its time limit ($(sort -un $tmark | tr '\n' ' ' | sed 's/ $//') s) $1"; return 0; }

# >>> identity check
# The host that answers at $ip must be THIS VM before anything else runs on it (F28/F81, 2026-12-02). $ip is XO's
# mainIpAddress, which the guest's own agent reports through xenstore, so root in a patched guest could point it at
# ANOTHER VM that trusts the admin key and whose host key is pinned for that address: the upgrade would run there as
# root, without that VM's no-auto-patch or contained tag ever being read, while the snapshot and reboot went to this VM.
# The check: the uuid the hypervisor gives the answering guest (/sys/hypervisor/uuid, from Xen's domain handle, and the
# SMBIOS system UUID /sys/class/dmi/id/product_uuid, which Xen's firmware fills from the same handle; XAPI sets the
# handle to the VM's uuid) must be the uuid XO gave for $vmname. A guest cannot change what ANOTHER VM reports there.
# Either value may match, and the first three fields count in either byte order (firmware that declares SMBIOS 2.6 or
# later has the kernel print them little-endian: probably the UEFI guests). Fail closed: no readable uuid refuses too.
# One check is enough: $ip is read once, and every later ssh of this run goes to that same address, where the pinned
# host key (known_hosts) stands for the host checked here. SET, NOT TESTED on a live guest: a VM that shows its uuid in
# neither place and neither order is now refused here, before any snapshot (PATCH_FAILED, retried by the autopilot).
uuidre='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
vu=${(L)uuid}
[[ $vu =~ $uuidre ]] || die "XO gave no usable uuid for the VM: not patching it"
vu_le="${vu[7,8]}${vu[5,6]}${vu[3,4]}${vu[1,2]}-${vu[12,13]}${vu[10,11]}-${vu[17,18]}${vu[15,16]}-${vu[20,36]}"
ids=$(S 'cat /sys/hypervisor/uuid /sys/class/dmi/id/product_uuid 2>/dev/null; true'); rc=$?
(( rc == 255 )) && die "SSH to $user@$ip failed"
(( rc == 0 )) || die "could not read the system UUID of the host at $ip (exit $rc): not patching it"
seen=() same=0                             # not "match": zsh's =~ overwrites the array of that name on every test
for l in ${(f)ids}; do
  l=${(L)l//[[:space:]]/}
  [[ $l =~ $uuidre ]] || continue          # only a well-formed uuid is compared, or shown in a refusal
  (( ${seen[(Ie)$l]} )) || seen+=$l          # each value once (both files usually print the same uuid)
  [[ $l == $vu || $l == $vu_le ]] && same=1
done
(( ${#seen} )) || die "could not read the system UUID of the host at $ip: not patching it"
(( same )) || die "the host at $ip is not this VM (its uuid ${seen[*]}, XO's $uuid; the address is the guest's own report): not patching it"
# <<< identity check

id=$(S '. /etc/os-release; echo $ID') || { limit_hit "(nothing was changed)"; die "SSH to $user@$ip failed"; }
# The supported distributions. patch-monthly.sh selects its targets with the same list (linux_distros there): change both.
case $id in rocky|rhel|almalinux) fam=dnf ;; arch) fam=pacman ;; *) die "unsupported distribution '$id'" ;; esac
arc=0; S 'command -v azcmagent' >/dev/null && arc=1
log "before: $(S '. /etc/os-release; echo $PRETTY_NAME') kernel $(S 'uname -r')$( ((arc)) && print -r -- ", Arc $(S 'azcmagent show 2>/dev/null' | awk -F': *' '/Agent Status/{print $2}')")"

# Arch news gate: items published since the last full upgrade may need a manual step first.
if [[ $fam == pacman ]]; then
  last=$(S "grep -E 'starting full system upgrade' /var/log/pacman.log | tail -1 | sed -E 's/^\[([^]]+)\].*/\1/'")
  [[ -n $last ]] || last=$(S "stat -c %w / 2>/dev/null")   # never upgraded: since install (birth time, with its offset)
  # A read stopped by its limit must not pass for "time unknown" (which ends as a news wait, not a failure; F15).
  limit_hit "(reading the time of the last upgrade; nothing was changed)"
  # The time is read WITH its UTC offset (pacman.log writes "2026-12-01T10:00:00+0200"; stat "… 10:00:00.123 +0200"); it
  # used to be cut to 19 characters and taken as UTC, so on a guest whose clock is not UTC news within the offset was
  # missed or shown twice. A time without an offset (the old pacman.log format) is still taken as UTC. When there is no
  # usable time at all (no upgrade logged and no birth time: stat prints "-"), every item in the feed counts as new,
  # so the run stops for --news-read instead of dying with "could not read the feed" (review item E118).
  if [[ ! $last =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}' ]]; then
    log "time of the last upgrade unknown ('$last'): every item in the news feed counts as new"; last=
  fi
  news=$(curl -fsSL --max-time 20 https://archlinux.org/feeds/news/ | python3 -I -c '
import re, sys, email.utils, datetime, xml.etree.ElementTree as ET
utc = datetime.timezone.utc
m = re.match(r"(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$", sys.argv[1].strip())
if m:
    y, mo, dd, hh, mi, ss, tz = m.groups()
    off = datetime.timedelta(0)
    if tz and tz != "Z":
        t = tz.replace(":", "")
        off = datetime.timedelta(hours=int(t[1:3]), minutes=int(t[3:5])) * (1 if t[0] == "+" else -1)
    since = datetime.datetime(int(y), int(mo), int(dd), int(hh), int(mi), int(ss or 0), tzinfo=datetime.timezone(off))
else:
    since = datetime.datetime(1970, 1, 1, tzinfo=utc)   # unknown: every item counts as new
for it in ET.parse(sys.stdin).getroot().iter("item"):
    d = email.utils.parsedate_to_datetime(it.findtext("pubDate"))
    if d.tzinfo is None: d = d.replace(tzinfo=utc)
    if d > since: print(d.date(), it.findtext("title"), it.findtext("link"))' "$last") || die "could not read the Arch news feed"
  if [[ -n $news ]]; then
    log "Arch news since the last upgrade ($last):"; print -r -- "$news" | sed 's/^/    /'
    (( newsread )) || die "read the news above (and do any manual step) then re-run with --news-read"
  else log "no Arch news since the last upgrade ($last)"; fi
fi

# >>> failed-units: before
# The units that are ALREADY failed, read before anything changes. The check after the update fails the run only for
# units that are newly failed: a guest with one long-standing failed unit used to fail every monthly run, keep its
# snapshot and be retried for nothing (review of 2026-12-01). The read ends with an END line; without it the read
# itself did not work (ssh, sudo or systemctl), and that is never taken for "no failed units".
units_failed() { S 'u=$(systemctl --failed --no-legend --plain) || exit 1; printf "%s\n" "$u" | awk "{print \$1}"; echo END'; }
f0=$(units_failed)
[[ ${f0##*$'\n'} == END ]] || die "could not read the failed units before the update (nothing was changed)"
failed0=(${(f)f0}); failed0=(${failed0:#END})
limit_hit "before the update (nothing was changed)"   # F15: every read so far answered within its limit
(( ${#failed0} )) && log "already failed before the update: ${failed0[*]}"
# <<< failed-units: before

snapname="pre-patch $(date +%F)"
# With sync=true XO answers {"id": "<snapshot uuid>"} (an href string in some versions: handle both).
snapid=$(xo "vms/$uuid/actions/snapshot?sync=true" -X POST -H 'Content-Type: application/json' -d "{\"name_label\":\"$snapname\"}" |
         jq -r 'if type == "object" then .id else . end' | sed 's#.*/##')
[[ $snapid =~ '^[0-9a-f-]{36}$' ]] || snapid=
[[ -n $snapid ]] || die "snapshot failed"
log "snapshot '$snapname' $snapid"

boot0=$(S 'cat /proc/sys/kernel/random/boot_id')
# Without the boot id before the update, any later boot id would pass for "rebooted" (F15 review of the call sites).
[[ -n $boot0 ]] || die "could not read the boot id before the update (snapshot $snapid kept)"
if [[ $fam == dnf ]]; then
  # On failure the last lines of dnf's own output go into the log (the monthly log keeps all of this script's output),
  # so a failed upgrade says why; they used to be thrown away (review item E118).
  upout=$(SX $T_UPGRADE 'dnf -y -q upgrade --refresh' 2>&1) || { print -r -- "$upout" | tail -n 20 | sed 's/^/    /'; limit_hit "(the upgrade; snapshot $snapid kept)"; die "dnf upgrade failed (snapshot $snapid kept)"; }
  # needs-restarting -r: 0 = no reboot needed, 1 = reboot needed. Anything else (255 = ssh failed, a missing plugin, a
  # dnf error) is NOT taken for "reboot needed" any more: the run stops and says so, snapshot kept (review item E118).
  SX $T_DNF 'dnf -q needs-restarting -r >/dev/null 2>&1'; need=$?
  (( need == 0 || need == 1 )) || limit_hit "(asking whether a reboot is needed; snapshot $snapid kept)"
  (( need == 0 || need == 1 )) || die "could not tell whether a reboot is needed (dnf needs-restarting exit $need) (snapshot $snapid kept)"
else
  upout=$(SX $T_UPGRADE 'pacman -Sy --needed --noconfirm archlinux-keyring >/dev/null && pacman -Su --noconfirm >/dev/null' 2>&1) ||
    { print -r -- "$upout" | tail -n 20 | sed 's/^/    /'; limit_hit "(the upgrade; snapshot $snapid kept)"; die "pacman upgrade failed (snapshot $snapid kept)"; }
  # Reboot when the installed kernel's modules directory is not the running kernel's.
  S '[ -d /usr/lib/modules/$(uname -r) ]'; need=$?
  pacnew=$(S 'find /etc -name "*.pacnew" 2>/dev/null')
  [[ -n $pacnew ]] && log "configuration files to merge by hand (.pacnew): ${pacnew//$'\n'/ }"
fi
# A stopped modules check (Arch) or pacnew search must not decide the reboot: stop here, snapshot kept (F15).
limit_hit "(after the upgrade, before deciding on a reboot; snapshot $snapid kept)"
log "packages updated; reboot needed: $( ((need)) && print yes || print no)"

if (( need )); then
  xo "vms/$uuid/actions/clean_reboot?sync=true" -X POST -o /dev/null || die "clean_reboot failed (snapshot $snapid kept)"
  for i in {1..60}; do sleep 5; b=$(SP 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null) && [[ -n $b && $b != $boot0 ]] && break; b=; done
  [[ -n $b ]] || die "VM did not come back over SSH within 5 min (snapshot $snapid kept)"
  log "rebooted (new boot id) after ~$((i*5)) s"
  sleep 10   # let services settle before judging failed units
fi

# Checks: each is the effect itself, not a command's exit code alone.
fails=()
# >>> failed-units: after
f1=$(units_failed)
if [[ ${f1##*$'\n'} != END ]]; then fails+="could not read the failed units after the update"
else
  failed1=(${(f)f1}); failed1=(${failed1:#END})
  newfailed=(${failed1:|failed0})                 # failed now, not failed before
  stillfailed=(${failed1:*failed0})               # failed before and now: the owner's to look at, not this run's doing
  (( ${#newfailed} )) && fails+="failed units since the update: ${newfailed[*]}"
  (( ${#stillfailed} )) && log "note: failed before the update and still failed (not counted): ${stillfailed[*]}"
fi
# <<< failed-units: after
[[ $(S 'systemctl is-active xe-linux-distribution') == active ]] || fails+="guest agent not active"
if [[ $fam == dnf ]]; then
  SX $T_DNF 'dnf -q check-update >/dev/null 2>&1' || fails+="updates still pending after the run"
  SX $T_DNF 'dnf -q needs-restarting -r >/dev/null 2>&1'; nr=$?          # 0 no, 1 yes, anything else: could not tell (E118)
  case $nr in 0) ;; 1) fails+="still needs a restart" ;; *) fails+="could not tell whether a restart is still needed (dnf needs-restarting exit $nr)" ;; esac
else
  [[ -z $(SX $T_DNF 'pacman -Qu 2>/dev/null') ]] || fails+="updates still pending after the run"
  S '[ -d /usr/lib/modules/$(uname -r) ]' || fails+="running kernel is not the installed one"
fi
if (( arc )); then
  st=$(S 'azcmagent show 2>/dev/null' | awk -F': *' '/Agent Status/{print $2}')
  [[ $st == Connected ]] || fails+="Azure Arc agent status '$st'"
fi
log "after: kernel $(S 'uname -r')$( ((arc)) && print -r -- ", Arc $st")"
# F15: an empty answer from a stopped check (pacman -Qu above) must not pass; any stop fails the run, snapshot kept.
[[ -s $tmark ]] && fails+="a guest command did not finish within its time limit ($(sort -un $tmark | tr '\n' ' ' | sed 's/ $//') s)"
(( ${#fails} == 0 )) || die "${(j:; :)fails} (snapshot $snapid kept)"

if (( keep )); then log "snapshot kept on request: $snapid"
else xo "vm-snapshots/$snapid" -X DELETE -o /dev/null && log "snapshot deleted" || log "WARNING: could not delete snapshot $snapid"; fi
kfinal=$(S 'uname -r')
# Patch-OK record (2026-12-12): one JSON line appended to the state folder's patch-ok.jsonl, so a patch run by hand
# (with --news-read after an Arch news stop, or after a failed monthly run) is known to the broker: /v1/patch-status
# (retried_ok, news_cleared), the inventory and the autopilot's retry read it (broker.ts readPatchOkRecords). Built from
# this script's own values (the name it matched in XO, the uuid it checked on the guest, the Mac's clock), never from
# guest output; jq quotes the name (it may hold spaces or brackets). One `print >>` is one O_APPEND write of a short
# line, so runs appending at once do not interleave. Written BEFORE the PATCH_OK line and never fatal: a failed write
# warns on stderr (patch-monthly.sh captures it with stdout, so the warning lands above PATCH_OK, which stays last) and
# leaves the exit code and the last line as they were. PATCH_OK_FILE overrides the file (tests only).
okf=${PATCH_OK_FILE:-$HOME/.local/share/vmh000-xcpng/patch-ok.jsonl}
okrec=$(jq -cn --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg vm "$vmname" --arg uuid "$uuid" '{at: $at, vm: $vm, uuid: $uuid, kind: "linux"}' 2>/dev/null)
if [[ -z $okrec ]] || ! { mkdir -p -- ${okf:h} && print -r -- "$okrec" >> $okf; } 2>/dev/null; then
  print -ru2 -- "$(date +%T) $vmname: WARNING: could not append the patch-OK record to ${okf//[[:cntrl:]]/?}"
fi
print -r -- "PATCH_OK $vmname $uuid kernel ${kfinal//[[:cntrl:]]/?}"
