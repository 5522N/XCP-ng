#!/bin/zsh
# firmware-apply.sh: apply ONE firmware package from the reviewed catalogue to the host (phase 13; design in
# docs/superpowers/specs/2026-12-10-firmware-updates-design.md, "The job").
#
# Usage: firmware-apply.sh <catalogue-key> <approved-sha256>
#   Run by the broker as the job of an approved host_firmware plan (owner's Touch ID only). The broker already holds the
#   operation lock with kind "maintenance" for the job's whole life (the hardware monitor then refuses to act and does
#   not count the host's silence) and releases it when this script exits: this script never takes a lock itself.
#   The broker calls the plan done ONLY on exit 0 AND a last non-empty output line of exactly
#       FIRMWARE_OK <key> <catalogue version>
#   Every other ending prints, as its very last line,  FIRMWARE_FAILED <key> <code>: <detail>  and exits non-zero.
#   NOTHING is printed after that line (the job's stdout and stderr share one log, and the broker reads its last line).
#
# FWAPPLY_DRYRUN=1: reads the catalogue, downloads and verifies the package (size, SHA-256) and, for the iLO, extracts the
#   image; then prints every step it would take and ends with "FIRMWARE_DRYRUN <key> …" (exit 0). It touches nothing on
#   the iLO, dom0 or any guest, never calls XO, the broker, the Keychain or autopilot-ctl.sh, and writes no records.
#   That last line is deliberately NOT FIRMWARE_OK, so a dry run can never complete a plan.
#
# Test overrides (environment, honoured in a DRY RUN ONLY): FW_CATALOGUE (catalogue file), FW_FINGERPRINTS (trusted key
# list), FW_CACHE (package cache folder). Defaults (always used by a live run): ../firmware-catalogue.json, ../firmware-keys/fingerprints.txt, ~/.local/share/vmh000-xcpng/firmware.
#
# Common start (both methods), on the Mac:
#   1. argument shapes; the catalogue entry by key, re-validated here (two layers, as for the ISO catalogue); R5: the
#      entry's SHA-256 must equal the approved one, else refuse before any download or change;
#   2. the package: owner-supplied ones are taken from the cache folder, others downloaded from HPE's SDR repository
#      over HTTPS; size and SHA-256 must match the entry (that pins the bytes whose HPE signature was checked when the
#      entry was added: macOS has no rpm). The cache (mode 700) keeps every package: the previous one is the undo.
# Method ilo-uri (iLO 4, no host reboot):
#   3. the image named by the entry is extracted from the RPM with bsdtar (libarchive reads RPM payloads);
#   4. SITE_MAC_LAN (site.conf) must be set and held by one of this Mac's interfaces; the running iLO version is read
#      (admin account, Managers/1/) and must not already be the target;
#   5. autopilot off (if it was on); fw-serve-once.py serves the image once on SITE_MAC_LAN at a random path, answering
#      only the iLO's address, for at most 600 s; POST InstallFromURI with the admin account;
#   6. wait for the fetch, then up to 15 min for the iLO to restart and report the target version (Managers/1/,
#      admin). The service root is polled WITHOUT credentials to see it go and come back; every TLS call checks
#      SITE_ILO_PIN and a mismatch (curl 90) fails the job at once ("pin"), never accepted;
#   7. the read-only monitor account must read the iLO again (the hardware monitor depends on it).
# Method dom0-rpm (H240, system ROM; host reboot), the 2026-12-08 hand procedure made into a script:
#   3. record the running guests from XO (refuse if any VM is Paused or Suspended: R6), dom0's boot id, the running
#      component version (must not already be the target);
#   4. copy the package to a private folder on dom0; host/fw-dom0.sh prepare: rpm -K against dom0's rpm keys, signing
#      key id = the pinned signer's, rpm -i --noscripts (files only, nothing flashed). A refusal here changes nothing;
#   5. autopilot off; clean-shut every running guest through XO, the agent gateway last but one, the XO VM last from dom0
#      (xe vm-shutdown). Any guest that does not halt cleanly: NOTHING is flashed and the host is not rebooted; the
#      guests that halted are started again (XO first, then the gateway), the package is removed, autopilot restored;
#   6. just before flashing, dom0 must show no running VM except the control domain; then `setup -s` (fw-dom0.sh
#      install, at most 30 min). Its exit code decides: 0 = done, no reboot; 1 = done, reboot; 2 = FAILED "nothing
#      applied"; 3 and above, a timeout or no readable code = FAILED. Only a cleanly read "RC 1" reboots the host;
#   7. reboot: xe host-disable + host-reboot; wait for a NEW dom0 boot id (20 min), the XO API (15 min), then
#      host-health.sh until all PASS (15 min, each run limited);
#   8. read the version back (ssacli for the H240, Redfish BiosVersion with the monitor account for the ROM); remove the
#      package from dom0; start the guests that were running (XO first if it is not up, then the gateway, then the rest
#      in recorded order), wait for their addresses (10 min); check Azure Arc "Connected" on the Arc guests
#      (SITE_LINUX_GUEST and SITE_WINDOWS_GUEST, the site's Arc list) that were running (10 min).
# Common end: autopilot back on if it was on (also on every unexpected exit: the EXIT trap), a LOG.md entry and, when
# firmware was written, a CHANGES.md row; PUSH lines (see below); the final line.
#
# Final-line codes: args, catalogue, changed (R5), package, hash, extract, network (SITE_MAC_LAN), current (already at
# the target), autopilot, pin, ilo-post, not-fetched, ilo-timeout, ilo-version, monitor-read, xo, guests-state,
# prepare, guest-halt, running-vm, install, nothing-applied, reboot, dom0-timeout, version, health, addresses, arc,
# stopped (TERM/HUP/INT), aborted (unexpected exit). Codes after the flash say "firmware applied" in their detail.
# After dom0-timeout the job exits and the broker releases the maintenance lock; the hardware monitor's hung-host clock
# (A2) starts only then. If the hung scope is in "act" and dom0 stays silent, A2 may send an NMI and then a ForceRestart
# about 15 min later (probably the wanted recovery; the owner should know it can follow a failed flash; final review, minor 7).
# Arc ruling (controller, 2026-12-10): an Arc guest not Connected after 10 min fails the plan ("arc") even though the
# firmware IS applied; the detail says so. An Arc failure is named alone only when it is the only failure.
#
# Pushes: no script-side push sender exists (the broker's push.ts is not reachable from a script), so the job prints
# lines for the broker to forward (plans.ts forwardPushes, R8; host_firmware jobs only, at most 10 per job): "PUSH <text>"
# at normal priority, "PUSH! <text>" at emergency priority (push -e: a failure, a host that did not come back). Only lines
# that START that way are pushes. Push texts carry no site values:
# component, versions, counts and the failure code only.
#
# Time limits (R7: a hung job would hold a maintenance lock that silences the hardware monitor). Every external call is
# bounded: curl by --max-time, ssh by ConnectTimeout/ServerAlive AND lim() below, which ends the whole process group;
# every wait loop by SECONDS. The values are the T_* constants below. The dom0 path's theoretical worst case is
# about 3 h plus up to 27 min per guest (shutdown call, halt wait, start call; typical total about 25 min): long, but
# finite, and each limit is a point where the job fails rather than hangs.
set -u
umask 077
here=${0:A:h}
P=${here:h}

# ----- time limits (seconds) -----
T_DL=1800          # package download
T_SERVE=600        # the one-shot server's own life (fw-serve-once.py caps it at 600)
T_ILO_BACK=900     # iLO restart and target version after the fetch
T_HALT=300         # one guest to reach "halted" after its clean shutdown was sent
T_SHUT=660         # one clean_shutdown call (XO waits for the guest with sync=true)
T_INSTALL=1800     # the smart component (remote-side limit in fw-dom0.sh; local limit 120 s more)
T_DOM0_BACK=1200   # dom0 answering with a new boot id after host-reboot
T_XO=900           # XO's REST API answering
T_HEALTH=900       # host-health.sh all PASS
T_ADDR=600         # restarted guests running with an address
T_ARC=600          # Azure Arc Connected
T_CALL=60          # one ordinary ssh or XO call

key=${1:-} want_sha=${2:-}
DRY=0; [[ ${FWAPPLY_DRYRUN:-} == 1 ]] && DRY=1   # only the exact value 1 means a dry run
final_done=0 stop_req=0 rebooting=0
typeset -a run_uuids down_uuids   # guests running at the start; guests this job shut down (declared early: the EXIT trap reads them)
typeset -A vname                  # uuid -> name (for messages only)
xo_uuid="" agw_uuid="" ap_prior="" ap_changed=0 ap_restore_failed=0 flashed=0
tmp="" serve_pid="" up_dir="" pkg_name="" component="" version=""
# A printable copy of the key for messages (the real one is checked against FW_KEY_RE before any use).
key_safe=${${key//[^a-z0-9.-]/?}[1,41]}

# say <text…>: one progress line with the time, control characters replaced.
say() { local m="$*"; print -r -- "$(date +%T) ${m//[[:cntrl:]]/ }"; }
# push [-e] <text>: a line for the owner's phone (the broker forwards it; see the header); -e = emergency ("PUSH! ").
# No site values in <text>. None in a dry run.
push() {
  (( DRY )) && return 0
  local tag=PUSH; [[ $1 == -e ]] && { tag='PUSH!'; shift; }
  local m="$*"; print -r -- "$tag ${m//[[:cntrl:]]/ }"
}

# lim <seconds> <command…>: run a command, end its WHOLE process group after <seconds> (TERM, then KILL 2 s later) and
# return 142 then; otherwise its own status. The process group matters: ending only a zsh helper would leave its ssh or
# curl child holding this script's output pipe (patch-windows.sh GX, found in review 2026-12-02).
lim() {
  perl -e 'my $n = shift; my $pid = fork; die "fork: $!\n" unless defined $pid;
    if (!$pid) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV; exit 127 }
    $SIG{ALRM} = sub { kill "TERM", -$pid; sleep 2; kill "KILL", -$pid; waitpid($pid, 0); exit 142 };
    alarm $n; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@"
}

# ----- autopilot (the switch file is read directly: autopilot-ctl.sh status needs the live broker) -----
AP_FILE=~/.local/share/vmh000-xcpng/autopilot.json
ap_read() {   # prints on | off | unreadable
  /usr/bin/python3 -I -c 'import json,sys
try:
    v = json.load(open(sys.argv[1])).get("enabled")
except Exception:
    v = None
print("on" if v is True else "off" if v is False else "unreadable")' $AP_FILE 2>/dev/null || print unreadable
}
ap_off() {
  ap_prior=$(ap_read)
  [[ $ap_prior == unreadable ]] && return 1
  [[ $ap_prior == on ]] || { say "autopilot was already off: left off"; return 0; }
  VMH000_ACTOR="firmware-apply.sh (broker job, $key_safe)" lim $T_CALL zsh $here/autopilot-ctl.sh off >/dev/null 2>&1 || return 1
  ap_changed=1
  say "autopilot switched off for the update"
}
ap_restore() {
  (( ap_changed )) || return 0
  if VMH000_ACTOR="firmware-apply.sh (broker job, $key_safe)" lim $T_CALL zsh $here/autopilot-ctl.sh on >/dev/null 2>&1; then
    ap_changed=0; say "autopilot switched back on"
  else
    ap_restore_failed=1; say "WARNING could not switch the autopilot back on: switch it on by hand (autopilot-ctl.sh on)"
  fi
}

# ----- records -----
records() {   # records <ok|failed> <text>
  (( DRY )) && return 0
  local who="firmware-apply.sh, broker job of an approved host_firmware plan"
  print -r -- "**$(date +%H:%M) Firmware ${component:-?} ${(U)1}** ($who): $2" |
    /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F) >/dev/null 2>&1 || say "WARNING could not append to LOG.md"
  if (( flashed )) && [[ -f $P/CHANGES.md ]]; then
    local undo="a downgrade is the owner's own decision (not automated); previous packages are kept in $CACHE"
    print -r -- "| $(date '+%F %H:%M') (firmware-apply.sh, approved plan) | ${SITE_HOST_NAME:-host} | Firmware ${component} -> ${version} (catalogue ${key_safe}): $2 | ${undo} |" >> $P/CHANGES.md ||
      say "WARNING could not append to CHANGES.md"
  fi
}

# finish <ok|failed> [<code> <detail>]: restore, record, push, then the final line, then exit. Never call it inside $( ).
finish() {
  local st=$1 code=${2:-} detail=${3:-}
  [[ -n $serve_pid ]] && { kill $serve_pid 2>/dev/null; serve_pid=""; }
  ap_restore
  if [[ $st == ok ]] && (( ap_restore_failed )); then st=failed code=autopilot detail="firmware applied, but the autopilot could not be switched back on"; fi
  [[ -n $tmp && -d $tmp ]] && command rm -rf -- $tmp
  tmp=""
  if [[ $st == ok ]]; then
    records ok "now ${version}; ${detail:-verified}"
    push "Firmware ${component} now ${version}: update finished"
    final_done=1
    print -r -- "FIRMWARE_OK ${key} ${version}"
    exit 0
  fi
  detail=${detail//[[:cntrl:]]/ }
  records failed "${code}: ${detail}"
  push -e "Firmware ${component:-update} FAILED (${code}): see the plan"
  final_done=1
  print -r -- "FIRMWARE_FAILED ${key_safe} ${code}: ${detail[1,400]}"
  exit 1
}
fail() { finish failed "$1" "$2"; }

# The EXIT trap (top level, per the zsh rule): an exit that did not go through finish() still restores the autopilot,
# removes the private folder and prints a final line. After finish() it prints NOTHING (the final line must stay last).
on_exit() {
  local rc=$?
  (( final_done )) && return
  [[ -n $serve_pid ]] && kill $serve_pid 2>/dev/null
  # Guests this job shut down come back (bounded: bring_back's own limits) unless the host is mid-reboot, where they
  # cannot; the line says which.
  local gnote=""
  if (( ${#down_uuids} )); then
    if (( rebooting )); then gnote="; guests NOT started (the host was rebooting)"
    else bring_back; gnote="; guests started again${back_missing:+, not back: $back_missing}"; fi
  fi
  ap_restore
  [[ -n $tmp && -d $tmp ]] && command rm -rf -- $tmp
  final_done=1
  print -r -- "FIRMWARE_FAILED ${key_safe} aborted: the script stopped unexpectedly (exit $rc)$( (( flashed )) && print -r -- '; firmware may be applied' )${gnote}"
  exit 1
}
trap on_exit EXIT
# TERM/HUP/INT: noted, and acted on at the next checkpoint (between steps and inside every wait), never in the middle of
# a step: a flash or a shutdown cut half-way is worse than finishing it. Returning 0 makes zsh carry on.
TRAPTERM() { stop_req=1; say "stop requested (TERM): stopping at the next safe point"; return 0; }
TRAPHUP()  { stop_req=1; say "stop requested (HUP): stopping at the next safe point"; return 0; }
TRAPINT()  { stop_req=1; say "stop requested (INT): stopping at the next safe point"; return 0; }

# ----- version compare: the first dotted number in each text, field by field (2.82 = "iLO 4 v2.82" = "2.82 Feb 06 2023") -----
vnum() { [[ $1 =~ '[0-9]+(\.[0-9]+)+' ]] && print -r -- $MATCH; }
ver_same() {
  local a=$(vnum "$1") b=$(vnum "$2") i n
  [[ -n $a && -n $b ]] || return 1
  local -a x=(${(s:.:)a}) y=(${(s:.:)b})
  n=$(( ${#x} > ${#y} ? ${#x} : ${#y} ))
  for (( i = 1; i <= n; i++ )); do (( 10#${x[i]:-0} == 10#${y[i]:-0} )) || return 1; done
  return 0
}

# ================= 1. arguments and the catalogue entry =================
# refuse <code> <detail>: the final line and nothing else (no record, no push, no autopilot change), for refusals that
# come before anything is read or changed: a hand run, a bad argument, a dry-run switch that is not exactly "1".
refuse() { final_done=1; local d=${2//[[:cntrl:]]/ }; print -r -- "FIRMWARE_FAILED ${key_safe} $1: ${d[1,300]}"; exit 1; }
# Only the exact value 1 means a dry run; any OTHER non-empty value is refused, never taken as a live run ("true", "yes"
# and " 1" were all live flashes before this check).
[[ -z ${FWAPPLY_DRYRUN-} || $FWAPPLY_DRYRUN == 1 ]] || refuse args "FWAPPLY_DRYRUN must be exactly 1 (a dry run) or unset; nothing was run"
[[ $key =~ '^[a-z0-9][a-z0-9.-]{1,40}$' ]] || refuse args "the catalogue key is missing or malformed"
[[ $want_sha =~ '^[0-9a-f]{64}$' ]] || refuse args "the approved SHA-256 (second argument) is missing or malformed"

# A LIVE run happens only as the broker's job for an approved host_firmware plan (owner's Touch ID). Proof: the ops lock
# record (~/.local/share/vmh000-xcpng/ops.lock/owner.json; the broker and with-ops-lock.sh use that path, HOME being the
# only override) is a broker plan's ("holder" broker-plan:…), of kind "maintenance", and its pid is THIS script's
# parent: plans.ts startJob runs `zsh -c '…; zsh <script> …; …'` and lockSetPid records that wrapper's pid (the script
# is not the wrapper's last command, so it is a child, never exec'd). lockSetPid runs just after the spawn, so the
# record may still carry the broker's own pid for a moment: it is read again for up to 5 s. A hand run, from any session,
# is refused here before anything is read, downloaded or changed; a dry run (FWAPPLY_DRYRUN=1) needs no lock.
if (( ! DRY )); then
  lock_ok=0 lock_why="no ops lock record"
  t_lock=$SECONDS
  while (( SECONDS - t_lock < 5 )); do
    lock_why=$(/usr/bin/python3 -I -c 'import json,sys
try:
    r = json.load(open(sys.argv[1]))
except Exception:
    print("no readable ops lock record"); sys.exit()
pid = r.get("pid")
if not str(r.get("holder", "")).startswith("broker-plan:"): print("the ops lock is not held by a broker plan")
elif r.get("kind") != "maintenance": print("the ops lock is not a maintenance lock")
elif type(pid) is not int or str(pid) != sys.argv[2]: print("the ops lock belongs to another process")
else: print("ok")' ~/.local/share/vmh000-xcpng/ops.lock/owner.json $PPID 2>/dev/null)
    [[ $lock_why == ok ]] && { lock_ok=1; break; }
    sleep 0.5
  done
  (( lock_ok )) || refuse lock "${lock_why:-ops lock unreadable}: a live firmware update runs only as the broker's job of an owner-approved host_firmware plan (use FWAPPLY_DRYRUN=1 for a dry run); nothing was changed"
fi
source $here/site.sh >/dev/null 2>&1 || fail args "site.conf could not be read (scripts/site.sh)"
CAT=$P/firmware-catalogue.json FPR=$P/firmware-keys/fingerprints.txt CACHE=$HOME/.local/share/vmh000-xcpng/firmware
# The test overrides count in a dry run ONLY: a live run always reads the reviewed catalogue and key list beside this
# script (an environment variable leaking into the broker must not be able to point the flash at another trust list).
if (( DRY )); then CAT=${FW_CATALOGUE:-$CAT} FPR=${FW_FINGERPRINTS:-$FPR} CACHE=${FW_CACHE:-$CACHE}; fi

# The entry, re-validated with the broker's rules (firmwarecatalogue.ts); printed as KEY=value lines whose values
# already passed strict shapes, so nothing in them can be read as shell syntax.
entry=$(/usr/bin/python3 -I - $CAT $FPR $key <<'PYEOF' 2>&1
import json, re, sys
cat_f, fpr_f, key = sys.argv[1:4]
def out(msg):
    print("ERROR " + msg); sys.exit(1)
try:
    entries = json.load(open(cat_f, encoding="utf-8"))["entries"]
except Exception as e:
    out("catalogue unreadable: %s" % type(e).__name__)
if not isinstance(entries, dict): out("catalogue: entries is not an object")
e = entries.get(key)
if e is None: out("no catalogue entry for this key (known: %s)" % (", ".join(sorted(entries)[:10]) or "none"))
p = []
comp, meth, reb = e.get("component"), e.get("method"), e.get("reboot")
if comp not in ("ilo4", "h240", "system-rom"): p.append("component")
if (meth, reb) not in (("ilo-uri", "none"), ("dom0-rpm", "host")): p.append("method/reboot")
if comp == "ilo4" and meth != "ilo-uri": p.append("ilo4 needs ilo-uri")
ver = e.get("version")
if not isinstance(ver, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._ -]{0,29}", ver): p.append("version")
k = e.get("package") or {}
fil, fol, sha, size = k.get("file"), k.get("folder"), k.get("sha256"), k.get("size")
if not isinstance(fil, str) or not re.fullmatch(r"firmware-[a-z0-9._-]+\.rpm", fil): p.append("package.file")
if not isinstance(fol, str) or not re.fullmatch(r"owner-supplied|fwpp-gen9/[a-z0-9.]+", fol): p.append("package.folder")
if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha): p.append("package.sha256")
if not isinstance(size, int) or isinstance(size, bool) or size <= 0: p.append("package.size")
img = e.get("image")
if meth == "ilo-uri" and not (isinstance(img, str) and re.fullmatch(r"[A-Za-z0-9._-]+\.bin", img)): p.append("image")
if meth == "dom0-rpm" and img is not None: p.append("image (dom0-rpm takes none)")
for t in (comp, fil, e.get("description")):
    if isinstance(t, str) and "nic" in t.lower(): p.append("NIC firmware is refused")
sig = e.get("signer")
try:
    known = {l.strip().lower() for l in open(fpr_f, encoding="utf-8") if l.strip() and not l.lstrip().startswith("#")}
except Exception:
    out("the trusted key list is unreadable")
if not isinstance(sig, str) or not re.fullmatch(r"[0-9A-Fa-f]{40}", sig) or sig.lower() not in known: p.append("signer not in the trusted key list")
if p: out("catalogue entry invalid: " + ", ".join(p))
print("E_COMPONENT=%s\nE_METHOD=%s\nE_REBOOT=%s\nE_VERSION=%s\nE_FILE=%s\nE_FOLDER=%s\nE_SHA=%s\nE_SIZE=%d\nE_IMAGE=%s\nE_KEYID=%s"
      % (comp, meth, reb, ver, fil, fol, sha, size, img or "", sig.lower()[-16:]))
PYEOF
)
[[ $entry == ERROR\ * ]] && fail catalogue "${entry#ERROR }"
typeset -A E
for l in ${(f)entry}; do
  [[ $l =~ '^(E_[A-Z]+)=(.*)$' ]] || fail catalogue "unexpected output from the catalogue reader"
  E[$match[1]]=$match[2]
done
(( ${#E} == 10 )) || fail catalogue "the catalogue reader gave an incomplete entry"
component=$E[E_COMPONENT] version=$E[E_VERSION]
# R5: the bytes the owner approved, and no other. Checked before any download or change.
[[ $E[E_SHA] == $want_sha ]] || fail changed "the catalogue entry names other bytes (SHA-256) than the approved plan: propose it again"
say "firmware ${component} -> ${version} (catalogue ${key}, method $E[E_METHOD], host reboot $E[E_REBOOT])$( (( DRY )) && print ' DRY RUN' )"

# ================= 2. the package: cache, download, size and SHA-256 =================
mkdir -p $CACHE && chmod 700 $CACHE || fail package "the package cache folder could not be made private"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/fwapply.XXXXXX") || fail package "no private temporary folder"
pkg=$CACHE/$E[E_FILE]
sha_of()  { shasum -a 256 -- "$1" 2>/dev/null | awk '{print $1}'; }
size_of() { stat -f %z -- "$1" 2>/dev/null; }
if [[ $E[E_FOLDER] == owner-supplied ]]; then
  [[ -f $pkg ]] || fail package "owner-supplied package $E[E_FILE] is not in the firmware cache folder"
  say "package: owner-supplied file from the cache"
elif [[ -f $pkg && $(size_of $pkg) == $E[E_SIZE] && $(sha_of $pkg) == $E[E_SHA] ]]; then
  say "package: verified copy already in the cache"
else
  url="https://downloads.linux.hpe.com/SDR/repo/$E[E_FOLDER]/$E[E_FILE]"
  say "downloading $E[E_FILE] from HPE's SDR repository"
  part=$tmp/download.part
  lim $(( T_DL + 30 )) curl -s --fail --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time $T_DL \
    --max-filesize $(( E[E_SIZE] + 1 )) -o $part -- $url
  rc=$?
  (( rc == 0 )) || fail package "download failed (curl exit $rc)"
  [[ $(size_of $part) == $E[E_SIZE] ]] || fail hash "the downloaded package has the wrong size; nothing was changed"
  [[ $(sha_of $part) == $E[E_SHA] ]] || fail hash "the downloaded package does not match the catalogue SHA-256; nothing was changed"
  command mv -f -- $part $pkg || fail package "could not store the package in the cache"
  chmod 600 $pkg
fi
# Checked again on the file that will be used (also covers the owner-supplied and cached cases).
[[ $(size_of $pkg) == $E[E_SIZE] ]] || fail hash "the package $E[E_FILE] has the wrong size; nothing was changed"
[[ $(sha_of $pkg) == $E[E_SHA] ]] || fail hash "the package $E[E_FILE] does not match the catalogue SHA-256; nothing was changed"
say "package verified: size $E[E_SIZE], SHA-256 matches the catalogue (HPE signature checked when the entry was added)"

# =====================================================================================================================
# Method ilo-uri
# =====================================================================================================================
ilo_uri() {
  # 3. the image, from the verified RPM (bsdtar reads RPM payloads; macOS has no rpm2cpio)
  local members m img
  members=(${(f)"$(bsdtar -tf $pkg 2>/dev/null)"})
  members=(${(M)members:#*/$E[E_IMAGE]})
  (( ${#members} == 1 )) || fail extract "the package does not hold exactly one $E[E_IMAGE] (found ${#members})"
  m=${members[1]}
  [[ $m != *..* ]] || fail extract "unexpected member path in the package"
  bsdtar -xf $pkg -C $tmp -- $m 2>/dev/null || fail extract "bsdtar could not extract $E[E_IMAGE]"
  img=$tmp/${m#./}
  [[ -s $img ]] || fail extract "the extracted image is empty"
  say "image extracted: $E[E_IMAGE] ($(size_of $img) bytes)"

  # 4. the Mac's wired LAN address must be set and really on this Mac
  [[ -n ${SITE_MAC_LAN-} ]] || fail network "SITE_MAC_LAN is not set in site.conf: the iLO image cannot be served"
  ifconfig 2>/dev/null | grep -qF "inet $SITE_MAC_LAN " || fail network "SITE_MAC_LAN is not assigned to any interface of this Mac"

  if (( DRY )); then
    say "DRY would read the running iLO version (Managers/1/, admin account) and refuse if it is already ${version}"
    say "DRY would switch the autopilot off (if on), and back on at the end"
    say "DRY would serve $E[E_IMAGE] once from this Mac's LAN address on a random path, only to the iLO, for at most ${T_SERVE} s"
    say "DRY would POST Managers/1/UpdateService/Actions/HpiLOFirmwareUpdate.InstallFromURI/ with the admin account"
    say "DRY would wait up to ${T_ILO_BACK} s for the iLO to restart and report ${version}; a TLS pin mismatch fails at once"
    say "DRY would check that the read-only monitor account reads the iLO again, then write LOG.md and CHANGES.md"
    final_done=1
    command rm -rf -- $tmp; tmp=""
    print -r -- "FIRMWARE_DRYRUN ${key} ${version} package verified; nothing changed"
    exit 0
  fi

  source $here/ilo-pin.sh 2>/dev/null || fail pin "SITE_ILO_PIN is missing or malformed in site.conf"
  # mgr_version <admin|monitor>: Managers/1/ FirmwareVersion; status 90 = pin mismatch, other non-zero = no answer
  ilo_get() {   # ilo_get <admin|monitor> <path> -> JSON on stdout
    local rc o
    if [[ $1 == monitor ]]; then
      o=$(ILO_USER_ITEM=ILO_MONITOR_USER ILO_PW_ITEM=ILO_MONITOR_PASSWORD lim 45 zsh $here/ilo-redfish.sh $2 2>/dev/null); rc=$?
    else
      o=$(lim 45 zsh $here/ilo-redfish.sh $2 2>/dev/null); rc=$?
    fi
    print -r -- "$o"; return $rc
  }
  jfield() { /usr/bin/python3 -I -c 'import json,sys
try: v = json.loads(sys.stdin.read()).get(sys.argv[1])
except Exception: v = None
print(v if isinstance(v, str) else "")' $1 2>/dev/null; }

  local o rc cur
  o=$(ilo_get admin Managers/1/); rc=$?
  (( rc == 90 )) && fail pin "the iLO did not show the pinned TLS key (SITE_ILO_PIN); nothing was sent or changed"
  (( rc == 0 )) || fail ilo-post "the iLO did not answer before the update (exit $rc); nothing was changed"
  cur=$(print -r -- "$o" | jfield FirmwareVersion)
  [[ -n $cur ]] || fail ilo-post "the iLO's running version could not be read; nothing was changed"
  ver_same "$cur" "$version" && fail current "the iLO already runs ${version}; nothing was changed"
  say "iLO running ${cur//[^A-Za-z0-9. -]/?}"
  (( stop_req )) && fail stopped "stop requested before any change"

  ap_off || fail autopilot "the autopilot switch could not be read or switched off; nothing was changed"
  push "Firmware update started: iLO 4 to ${version} (the iLO restarts; the host keeps running)"

  # 5. serve (a few GETs at most), POST. Only SITE_ILO may fetch: the iLO PROBABLY fetches from its own management address (it has no
  # other on this host); if the first live run shows a 403 in the server's log, that assumption was wrong.
  /usr/bin/python3 -I $here/fw-serve-once.py $img $SITE_MAC_LAN 0 $SITE_ILO > $tmp/serve.out 2> $tmp/serve.err &
  serve_pid=$!
  local ready="" t0=$SECONDS
  while (( SECONDS - t0 < 10 )); do
    ready=$(head -1 $tmp/serve.out 2>/dev/null)
    [[ -n $ready ]] && break
    sleep 0.2
  done
  [[ $ready =~ '^READY ([0-9]+) (/[0-9a-f]{32}/[A-Za-z0-9._-]+)$' ]] || fail ilo-post "the one-shot server did not start ($(tail -1 $tmp/serve.err 2>/dev/null))"
  local uri="http://$SITE_MAC_LAN:$match[1]$match[2]"
  # The body key FirmwareURI is PROBABLY right for this action on iLO 4 (HPE's iLO 4 examples post {"FirmwareURI": …};
  # the action target was seen live on 2026-12-10). If the first live run is refused, read the iLO's reply in the log.
  local body="{\"FirmwareURI\":\"$uri\"}" code
  o=$(lim 60 zsh $here/ilo-redfish.sh 'Managers/1/UpdateService/Actions/HpiLOFirmwareUpdate.InstallFromURI/' \
        -X POST -H 'Content-Type: application/json' -d "$body" -o $tmp/post.json -w '%{http_code}' 2>/dev/null); rc=$?
  (( rc == 90 )) && fail pin "the iLO did not show the pinned TLS key at the POST; nothing was sent"
  code=${o//[^0-9]/}
  if (( rc != 0 )) || [[ $code != 2[0-9][0-9] ]]; then
    fail ilo-post "InstallFromURI refused (curl exit $rc, HTTP ${code:-none}): $(head -c 200 $tmp/post.json 2>/dev/null | tr -cd '[:print:]')"
  fi
  say "InstallFromURI accepted (HTTP $code); waiting for the iLO to fetch the image"

  # 6. the fetch (the server ends itself once the whole file is sent, after 5 GETs, or after its 600 s), then the iLO's restart and new version
  t0=$SECONDS
  while kill -0 $serve_pid 2>/dev/null && (( SECONDS - t0 < T_SERVE + 30 )); do sleep 2; done
  kill $serve_pid 2>/dev/null
  wait $serve_pid 2>/dev/null; rc=$?
  serve_pid=""
  # Every server line goes to the job log (since 2026-12-10: the first live run failed with only the last line shown).
  local sl
  while IFS= read -r sl; do say "server: ${sl//[^[:print:]]/?}"; done < <(tail -20 $tmp/serve.err 2>/dev/null)
  (( rc == 0 )) && flashed=1   # the iLO has the whole image: from here the firmware may change
  (( rc == 0 )) || fail not-fetched "the iLO did not fetch the whole image (server exit $rc; see the server lines above); the iLO probably keeps its old firmware"
  say "image fetched; waiting up to ${T_ILO_BACK} s for the iLO to flash, restart and report ${version}"
  local gone=0 last_admin=$(( SECONDS - 30 )) now_v=""   # the first admin read may come at once
  t0=$SECONDS
  while (( SECONDS - t0 < T_ILO_BACK )); do
    # The service root needs no credentials: it shows the iLO going away and coming back without sending a password.
    o=$(lim 20 curl -sk --max-time 10 --pinnedpubkey "$ILO_PIN" -o /dev/null -w '%{http_code}' "https://$SITE_ILO/redfish/v1/" 2>/dev/null); rc=$?
    (( rc == 90 )) && fail pin "after the update the iLO shows another TLS key: NOT accepted automatically (firmware probably applied; re-take SITE_ILO_PIN by hand after checking)"
    if (( rc != 0 )) || [[ $o != 200 ]]; then
      (( gone )) || say "iLO not answering (restarting)"
      gone=1
    elif (( SECONDS - last_admin >= 30 )); then
      last_admin=$SECONDS
      o=$(ilo_get admin Managers/1/); rc=$?
      (( rc == 90 )) && fail pin "after the update the iLO shows another TLS key: NOT accepted automatically (firmware probably applied)"
      if (( rc == 0 )); then
        now_v=$(print -r -- "$o" | jfield FirmwareVersion)
        ver_same "$now_v" "$version" && break
      fi
    fi
    sleep 10
  done
  ver_same "$now_v" "$version" || fail ilo-timeout "the iLO did not report ${version} within ${T_ILO_BACK} s (last read '${now_v//[^A-Za-z0-9. -]/?}', seen restarting: $gone); the host was not touched"
  say "iLO reports ${now_v//[^A-Za-z0-9. -]/?}$( (( gone )) || print ' (no restart was seen)')"

  # 7. the hardware monitor's read-only account must work again
  local okm=0
  t0=$SECONDS
  while (( SECONDS - t0 < 180 )); do
    o=$(ilo_get monitor Managers/1/); rc=$?
    (( rc == 90 )) && fail pin "the monitor account's read saw another TLS key (firmware applied)"
    (( rc == 0 )) && [[ -n $(print -r -- "$o" | jfield FirmwareVersion) ]] && { okm=1; break; }
    sleep 15
  done
  (( okm )) || fail monitor-read "firmware applied (${version}), but the read-only monitor account cannot read the iLO: the hardware monitor is blind until this is fixed"
  say "monitor account reads the iLO again"
  finish ok "" "iLO reports ${version}; monitor account reads it"
}

# =====================================================================================================================
# Method dom0-rpm
# =====================================================================================================================
# One option set for every ssh and scp (as patch-windows.sh): no ProxyCommand/ProxyJump or connection sharing from
# ~/.ssh/config, so no background ssh master can escape lim()'s process group and hold this script's output pipe.
SSHO=(-o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR
      -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
DSSH=(ssh -n $SSHO -o StrictHostKeyChecking=yes -i ~/.ssh/vmh000_xcpng_ed25519)
# dom0 <seconds> <remote command>: one bounded ssh call to dom0 (the command is fixed text built here, never guest data)
dom0() { local n=$1; shift; lim $n $DSSH root@$SITE_DOM0 "$@"; }
# fwd <seconds> <fw-dom0.sh command> <args…>: run host/fw-dom0.sh on dom0 (sent on stdin, arguments quoted with (qq))
fwd() {
  local n=$1; shift
  lim $n ssh $SSHO -o StrictHostKeyChecking=yes \
    -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 "bash -s -- ${(j: :)${(qq)@}}" < $P/host/fw-dom0.sh
}
# xo <path> [curl args]: one bounded XO REST call (xo-api.sh pins XO's key; --max-time here overrides its 3600 s default)
xo() { local r=$1; shift; XO_API_MAX_TIME=$T_CALL lim $(( T_CALL + 15 )) zsh $here/xo-api.sh $r "$@" 2>/dev/null; }
power_state() { dom0 $T_CALL "xe vm-param-get uuid=$1 param-name=power-state" 2>/dev/null | tr -cd 'a-z'; }
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'


# xo_wait <seconds>: wait until XO's REST API lists VMs; status 1 when it did not within the limit
xo_wait() {
  local t0=$SECONDS o
  while (( SECONDS - t0 < $1 )); do
    o=$(xo 'vms?fields=uuid,power_state')
    [[ $o == \[* ]] && return 0
    (( stop_req )) && return 1
    sleep 15
  done
  return 1
}

# bring_back: start every guest this job shut down (XO first if it is not running, then the agent gateway, then the rest
# in recorded order) and wait for them to run with an address. Sets back_missing (names). Never fails the job by itself.
back_missing=""
bring_back() {
  local u st t0 o
  if [[ -n $xo_uuid ]] && (( ${down_uuids[(Ie)$xo_uuid]} )); then
    st=$(power_state $xo_uuid)
    if [[ $st != running ]]; then
      say "starting the XO VM from dom0"
      dom0 $T_SHUT "xe vm-start uuid=$xo_uuid" >/dev/null 2>&1 || say "WARNING xe vm-start of the XO VM failed"
    fi
    xo_wait $T_XO && say "XO API answering" || say "WARNING XO API not answering after ${T_XO} s"
  fi
  local -a order=()
  [[ -n $agw_uuid ]] && (( ${down_uuids[(Ie)$agw_uuid]} )) && order+=$agw_uuid
  for u in $run_uuids; do [[ $u == $xo_uuid || $u == $agw_uuid ]] || { (( ${down_uuids[(Ie)$u]} )) && order+=$u; }; done
  for u in $order; do
    st=$(power_state $u)
    [[ $st == running ]] && { say "already running: $vname[$u]"; continue; }
    dom0 $T_SHUT "xe vm-start uuid=$u" >/dev/null 2>&1 && say "started $vname[$u]" || say "WARNING could not start $vname[$u]"
  done
  # Addresses: every guest this job brought down must be Running with an address in XO.
  t0=$SECONDS
  while :; do
    o=$(xo 'vms?fields=uuid,power_state,mainIpAddress')
    back_missing=""
    for u in $down_uuids; do
      [[ $u == $xo_uuid ]] && continue
      print -r -- "$o" | jq -e --arg u $u 'any(.[]; .uuid == $u and .power_state == "Running" and ((.mainIpAddress // "") != ""))' >/dev/null 2>&1 ||
        back_missing+="${back_missing:+, }$vname[$u]"
    done
    [[ -z $back_missing ]] && break
    (( SECONDS - t0 >= T_ADDR )) && break
    sleep 15
  done
  [[ -z $back_missing ]] && say "every guest is running with an address" || say "WARNING without address or not running after ${T_ADDR} s: $back_missing"
}

# undo_and_fail <code> <detail>: the failure path before or instead of a reboot: guests back, package removed, fail.
undo_and_fail() {
  bring_back
  [[ -n $pkg_name || -n $up_dir ]] && { fwd $T_CALL cleanup "$pkg_name" "$up_dir" 2>/dev/null | grep -q '^CLEANED' || say "WARNING the package could not be removed from dom0"; }
  fail $1 "$2${back_missing:+; not back: $back_missing}"
}

# arc_check: Azure Arc "Connected" on the Arc guests that were running. Prints the names not Connected (empty = all).
# Output from a guest is data: only the exact word Connected counts.
arc_linux()   { lim $T_CALL ssh -n $SSHO -o StrictHostKeyChecking=yes \
                  -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_LINUX_GUEST_ADDR 'azcmagent show 2>/dev/null' 2>/dev/null | awk -F': *' '/Agent Status/{print $2; exit}' | tr -cd 'A-Za-z'; }
arc_windows() {
  local ip=$1
  lim $T_CALL ssh $SSHO \
    -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_xcpng_ed25519 Administrator@$ip 'powershell -NoProfile -NonInteractive -Command -' \
    <<< '$a = "$env:ProgramFiles\AzureConnectedMachineAgent\azcmagent.exe"; if (Test-Path $a) { (& $a show | Select-String "Agent Status") -replace ".*:\s*", "" } else { "none" }' 2>/dev/null | tr -cd 'A-Za-z'
}
arc_check() {
  local -a want=() bad=()
  local u n t0 o ip
  for u in $run_uuids; do
    [[ $vname[$u] == "${SITE_LINUX_GUEST-}" || $vname[$u] == "${SITE_WINDOWS_GUEST-}" ]] && want+=$vname[$u]
  done
  (( ${#want} )) || return 0
  t0=$SECONDS
  while :; do
    bad=()
    o=$(xo 'vms?fields=name_label,mainIpAddress')
    for n in $want; do
      if [[ $n == "$SITE_LINUX_GUEST" ]]; then
        [[ $(arc_linux) == Connected ]] || bad+=$n
      else
        ip=$(print -r -- "$o" | jq -r --arg n $n '[.[] | select(.name_label == $n)][0].mainIpAddress // ""' 2>/dev/null)
        [[ $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] && [[ $(arc_windows $ip) == Connected ]] || bad+=$n
      fi
    done
    (( ${#bad} == 0 )) && return 0
    (( SECONDS - t0 >= T_ARC )) && { print -r -- "${(j:, :)bad}"; return 1; }
    sleep 30
  done
}

# health_wait: host-health.sh (each run limited, process group ended) until it exits 0; status 1 after T_HEALTH.
health_wait() {
  local t0=$SECONDS rc
  while :; do
    lim 300 zsh $here/host-health.sh > $tmp/health.out 2>&1; rc=$?
    (( rc == 0 )) && return 0
    (( SECONDS - t0 >= T_HEALTH )) && { say "host-health: last run exit $rc: $(grep -m3 '^FAIL' $tmp/health.out | tr '\n' ';' | tr -cd '[:print:]')"; return 1; }
    sleep 30
  done
}

# read_version: the component's running version from the hardware
read_version() {
  local o
  if [[ $component == h240 ]]; then
    o=$(fwd $T_CALL ctrl-version 2>/dev/null | grep -m1 '^VERSION ')
    print -r -- "${o#VERSION }"
  else
    o=$(ILO_USER_ITEM=ILO_MONITOR_USER ILO_PW_ITEM=ILO_MONITOR_PASSWORD lim 45 zsh $here/ilo-redfish.sh Systems/1/ 2>/dev/null) || return 1
    print -r -- "$o" | /usr/bin/python3 -I -c 'import json,sys
try: v = json.loads(sys.stdin.read()).get("BiosVersion")
except Exception: v = None
print(v if isinstance(v, str) else "")' 2>/dev/null | tr -cd '[:alnum:]._ ()/-'
  fi
}

dom0_rpm() {
  if (( DRY )); then
    say "DRY would record the running guests from XO and refuse if any VM is Paused or Suspended (SITE_XO_UUID required)"
    say "DRY would read dom0's boot id and the running ${component} version, and refuse if it is already ${version}"
    say "DRY would copy $E[E_FILE] to a private folder on dom0; fw-dom0.sh prepare: rpm -K, signing key id $E[E_KEYID], rpm -i --noscripts (no flash)"
    say "DRY would switch the autopilot off (if on); clean-shut every running guest through XO (agent gateway last but one), the XO VM last from dom0"
    say "DRY would stop without flashing if any guest does not halt: guests restarted (XO first, then the gateway), package removed"
    say "DRY would check dom0 runs no VM but the control domain, then run setup -s (at most ${T_INSTALL} s); 0 = no reboot, 1 = reboot, 2 = FAILED nothing applied, 3+ = FAILED"
    say "DRY would, on exit code 1 only: xe host-disable + host-reboot; wait for a new boot id (${T_DOM0_BACK} s), XO (${T_XO} s), host-health all PASS (${T_HEALTH} s)"
    say "DRY would read the version back ($( [[ $component == h240 ]] && print ssacli || print 'Redfish BiosVersion, monitor account')), remove the package from dom0"
    say "DRY would start the guests (XO if needed, agent gateway first), wait for addresses (${T_ADDR} s), check Azure Arc (${T_ARC} s), autopilot back, LOG.md and CHANGES.md"
    final_done=1
    command rm -rf -- $tmp; tmp=""
    print -r -- "FIRMWARE_DRYRUN ${key} ${version} package verified; nothing changed"
    exit 0
  fi

  # 3. what runs now, and the checks that need no change
  [[ ${SITE_XO_UUID-} =~ $UUID_RE ]] || fail xo "SITE_XO_UUID is not set in site.conf: the XO VM cannot be told apart; nothing was changed"
  xo_uuid=$SITE_XO_UUID
  local o rc l u st n
  o=$(xo 'vms?fields=uuid,name_label,power_state')
  [[ $o == \[* ]] || fail xo "XO did not answer with the VM list; nothing was changed"
  for l in ${(f)"$(print -r -- "$o" | jq -r '.[] | [.uuid, .power_state, .name_label] | @tsv' 2>/dev/null)"}; do
    u=${(L)${l%%$'\t'*}} st=${${l#*$'\t'}%%$'\t'*} n=${l#*$'\t'*$'\t'}
    [[ $u =~ $UUID_RE ]] || continue
    [[ $st == (Paused|Suspended) ]] && fail guests-state "a VM is $st (${n//[[:cntrl:]]/ }): a host reboot with it is not a clean path; nothing was changed"
    [[ $st == Running ]] || continue
    run_uuids+=$u
    vname[$u]=${${n//[[:cntrl:]]/ }[1,60]}
    [[ $n == agent-gw ]] && agw_uuid=$u
  done
  (( ${run_uuids[(Ie)$xo_uuid]} )) || fail xo "the XO VM (SITE_XO_UUID) is not in XO's running list; nothing was changed"
  say "running guests recorded: ${#run_uuids} (XO VM included)"
  o=$(fwd $T_CALL bootid 2>/dev/null | grep -m1 '^BOOTID ')
  local boot0=${o#BOOTID }
  [[ $boot0 =~ '^[0-9a-f-]{36}$' ]] || fail prepare "dom0 did not give its boot id; nothing was changed"
  local cur=$(read_version)
  [[ -n $cur ]] || fail prepare "the running ${component} version could not be read; nothing was changed"
  ver_same "$cur" "$version" && fail current "the ${component} already runs ${version}; nothing was changed"
  say "${component} running ${cur}"

  # 4. package to dom0, verified there, installed without flashing
  o=$(fwd $T_CALL mkdir 2>/dev/null | grep -m1 '^DIR ')
  up_dir=${o#DIR }
  [[ $up_dir =~ '^/tmp/fwapply\.[A-Za-z0-9]+$' ]] || fail prepare "no private folder on dom0; nothing was changed"
  lim 600 scp -q $SSHO -o StrictHostKeyChecking=yes \
    -i ~/.ssh/vmh000_xcpng_ed25519 -- $pkg "root@$SITE_DOM0:$up_dir/$E[E_FILE]" 2>/dev/null ||
    { fwd $T_CALL cleanup "" "$up_dir" >/dev/null 2>&1; fail prepare "copying the package to dom0 failed; nothing was changed"; }
  o=$(fwd 300 prepare "$up_dir/$E[E_FILE]" "$E[E_KEYID]" 2>&1)
  l=$(print -r -- "$o" | grep -m1 -E '^(PREPARED|ERROR) ')
  if [[ $l =~ '^PREPARED (firmware-[a-z0-9._-]+) (/usr/lib/[^/ ]+/firmware-[^/ ]+)$' ]]; then
    pkg_name=$match[1]; local scdir=$match[2]
  else
    fwd $T_CALL cleanup "" "$up_dir" >/dev/null 2>&1
    fail prepare "on dom0: ${${l#ERROR }:-no answer}; nothing was flashed or shut down"
  fi
  say "dom0: signature checked (key id $E[E_KEYID]), smart component installed at $scdir (not flashed)"
  (( stop_req )) && { fwd $T_CALL cleanup "$pkg_name" "$up_dir" >/dev/null 2>&1; fail stopped "stop requested before any guest went down"; }

  # 5. autopilot off, guests down (the gateway last but one, XO last from dom0)
  ap_off || { fwd $T_CALL cleanup "$pkg_name" "$up_dir" >/dev/null 2>&1; fail autopilot "the autopilot switch could not be read or switched off; nothing was shut down"; }
  push "Firmware update started: ${component} to ${version}; every guest goes down and the host reboots (about 25 min)"
  local -a order=()
  for u in $run_uuids; do [[ $u == $xo_uuid || $u == $agw_uuid ]] || order+=$u; done
  [[ -n $agw_uuid ]] && order+=$agw_uuid
  local t0
  for u in $order $xo_uuid; do
    (( stop_req )) && undo_and_fail stopped "stop requested while shutting the guests down; nothing was flashed"
    down_uuids+=$u     # counted as ours from the moment its shutdown is sent (bring_back starts only what is not running)
    if [[ $u == $xo_uuid ]]; then
      dom0 $T_SHUT "xe vm-shutdown uuid=$u" >/dev/null 2>&1
    else
      XO_API_MAX_TIME=$(( T_SHUT - 30 )) lim $T_SHUT zsh $here/xo-api.sh "vms/$u/actions/clean_shutdown?sync=true" -X POST >/dev/null 2>&1
    fi
    t0=$SECONDS st=""
    while (( SECONDS - t0 < T_HALT )); do
      st=$(power_state $u)
      [[ $st == halted ]] && break
      sleep 10
    done
    [[ $st == halted ]] || undo_and_fail guest-halt "${vname[$u]} did not halt cleanly (state '${st:-unknown}'); nothing was flashed, the host was not rebooted"
    say "halted ${vname[$u]}"
  done

  # 6. nothing but the control domain may run; then flash
  o=$(dom0 $T_CALL 'xe vm-list power-state=running is-control-domain=false --minimal' 2>/dev/null); rc=$?
  (( rc == 0 )) || undo_and_fail running-vm "could not list running VMs on dom0 (exit $rc); nothing was flashed"
  [[ -z ${o//[[:space:]]/} ]] || undo_and_fail running-vm "a VM is still running on the host; nothing was flashed"
  (( stop_req )) && undo_and_fail stopped "stop requested before the flash; nothing was flashed"
  say "flashing: setup -s on dom0 (at most ${T_INSTALL} s)"
  o=$(fwd $(( T_INSTALL + 120 )) install "$scdir" "$up_dir" "$T_INSTALL" 2>&1); rc=$?
  for l in ${(f)o}; do [[ $l == LOG\ * ]] && say "setup: ${l#LOG }"; done
  l=$(print -r -- "$o" | grep -m1 -E '^(RC|ERROR) ')
  local hrc=""
  [[ $l =~ '^RC ([0-9]+)$' ]] && hrc=$match[1]
  if [[ $hrc == 1 ]]; then
    flashed=1
  elif [[ $hrc == 0 ]]; then
    flashed=1
    say "smart component exit 0: done, no reboot needed"
  elif [[ $hrc == 2 ]]; then
    undo_and_fail nothing-applied "the smart component applied nothing (exit 2: not attempted, probably already current); no reboot"
  elif [[ -n $hrc ]]; then
    undo_and_fail install "the smart component failed (exit $hrc); no reboot (its last log lines are above in this job's log)"
  elif [[ $l == "RC timeout" ]]; then
    # The flasher is NOT killed (a half-written firmware is worse) and the host is not rebooted. The guests come back:
    # HPE flashes the controller online and activates at the next reboot, so running guests are probably safe. The package
    # stays on dom0 (cleanup refuses while the flasher runs).
    flashed=1
    undo_and_fail install "the smart component did not finish within ${T_INSTALL} s; it was left running, the host was NOT rebooted: the owner must check it"
  else
    undo_and_fail install "no exit code from the smart component (ssh exit $rc: ${${l#ERROR }:-no answer}); the host was NOT rebooted"
  fi

  # 7. reboot (only on a cleanly read RC 1)
  if [[ $hrc == 1 ]]; then
    (( stop_req )) && undo_and_fail stopped "stop requested after the flash (exit 1, reboot needed): the host was NOT rebooted; the new firmware activates at the next reboot"
    say "smart component exit 1: done, reboot needed"
    # Up to 30 min passed since the last check: nothing but the control domain may run now either.
    o=$(dom0 $T_CALL 'xe vm-list power-state=running is-control-domain=false --minimal' 2>/dev/null); rc=$?
    (( rc == 0 )) && [[ -z ${o//[[:space:]]/} ]] ||
      undo_and_fail running-vm "a VM is running (or the list failed) after the flash: the host was NOT rebooted; the firmware is flashed and activates at the next reboot"
    say "xe host-disable + host-reboot"
    push "Firmware ${component} flashed; the host is rebooting"
    rebooting=1
    dom0 120 'h=$(xe host-list --minimal) && xe host-disable uuid=$h && xe host-reboot uuid=$h' >/dev/null 2>&1
    say "host-reboot sent (ssh exit $?); waiting for a new dom0 boot id (at most ${T_DOM0_BACK} s)"
    t0=$SECONDS
    # Progress is read from the boot id alone, over the FULL limit: a NEW id = rebooted and back. "Never rebooted" is
    # concluded only when dom0 answered with the OLD id on every read of the window, the last one included, and was never
    # silent: a single silent read (dom0 going down) means the host is rebooting, and if no new id appears by the
    # deadline the job ends dom0-timeout without touching the host or the guests (a host that went down and stayed down
    # must not be "re-enabled" or have guests started against it; final review, Important 2).
    local boot1="" went_away=0 last_read=""
    sleep 60
    while (( SECONDS - t0 < T_DOM0_BACK )); do
      o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
      boot1=${o#BOOTID }
      if [[ $boot1 =~ '^[0-9a-f-]{36}$' ]]; then last_read=$boot1; else last_read=""; went_away=1; fi
      [[ -n $last_read && $last_read != $boot0 ]] && break
      boot1=""
      sleep 15
    done
    if [[ -z $boot1 ]] && (( ! went_away )) && [[ $last_read == $boot0 ]]; then
      # dom0 answered with the OLD boot id throughout: the reboot never happened (host-disable or host-reboot refused).
      # Enable the host again and bring the guests back; the flashed firmware activates at the next reboot.
      rebooting=0
      say "dom0 never rebooted (same boot id after ${T_DOM0_BACK} s): enabling the host again"
      dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-enable uuid=$h' >/dev/null 2>&1 || say "WARNING xe host-enable failed"
      undo_and_fail reboot "the host did not reboot (same dom0 boot id after ${T_DOM0_BACK} s); host enabled again; the firmware is flashed and activates at the next reboot"
    fi
    if [[ -z $boot1 ]]; then
      push -e "Firmware ${component}: host did not come back after the reboot; check the iLO"
      fail dom0-timeout "dom0 did not come back with a new boot id within ${T_DOM0_BACK} s (firmware applied; guests NOT started; check the host from the iLO)"
    fi
    rebooting=0
    say "dom0 back (new boot id)"
    # XO starts by itself (auto_poweron); start it from dom0 if it is still halted after the first check.
    if [[ $(power_state $xo_uuid) != running ]]; then
      sleep 60
      [[ $(power_state $xo_uuid) == running ]] || dom0 $T_SHUT "xe vm-start uuid=$xo_uuid" >/dev/null 2>&1
    fi
    xo_wait $T_XO || undo_and_fail xo "XO's API did not answer within ${T_XO} s after the reboot (firmware applied)"
    say "XO API answering; host-health until all PASS (at most ${T_HEALTH} s)"
  fi
  local health_ok=1
  if [[ $hrc == 1 ]]; then health_wait || health_ok=0; fi
  (( health_ok )) && [[ $hrc == 1 ]] && say "host-health: all PASS"

  # 8. version back, package removed, guests back, Arc
  local now_v=$(read_version)
  fwd $T_CALL cleanup "$pkg_name" "$up_dir" 2>/dev/null | grep -q '^CLEANED' && say "package removed from dom0" || say "WARNING the package could not be removed from dom0"
  pkg_name="" up_dir=""
  bring_back
  local -a fails=()
  ver_same "$now_v" "$version" || fails+="version: the ${component} reports '${now_v:-nothing}', not ${version}"
  (( health_ok )) || fails+="health: host-health.sh did not pass within ${T_HEALTH} s"
  [[ -z $back_missing ]] || fails+="addresses: not back with an address: $back_missing"
  local arc_bad
  arc_bad=$(arc_check) || fails+="arc: Azure Arc not Connected after ${T_ARC} s on $arc_bad"
  if (( ${#fails} )); then
    local code=${fails[1]%%:*}
    (( ${#fails} > 1 )) && code=${code}+
    fail $code "firmware applied (${component} ${version} written); ${(j:; :)fails}"
  fi
  finish ok "" "${component} reports ${now_v}; host-health PASS; ${#down_uuids} guests back; Arc Connected"
}

case $E[E_METHOD] in
  ilo-uri)  ilo_uri ;;
  dom0-rpm) dom0_rpm ;;
  *)        fail catalogue "unknown method" ;;
esac
fail aborted "the method returned without a result"
