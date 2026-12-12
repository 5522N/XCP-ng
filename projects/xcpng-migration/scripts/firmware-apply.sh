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
# FWAPPLY_PLAN_ID=<plan id> (roadmap 2.1; set by the broker for a host_firmware plan): the plan this job runs for, shape
#   ^p-[a-z0-9]{10,40}$ (anything else is refused, "args"). With it, a live run also requires the ops lock's holder to be
#   exactly broker-plan:<plan id>, and the dom0-rpm method keeps the cycle's state file
#   ~/.local/share/vmh000-xcpng/maintenance/<plan id>.json (JSON Lines, written only by lib/cycle-state.py; folder 700,
#   file 600). Steps: recorded (after the autopilot is off; with key, component, version, pkg_name, up_dir), a run line,
#   guests_down, flashed rc=<n> (only after a cleanly read RC 0 or 1), host_rebooting (the host seen going down),
#   host_back (XO answering after the reboot, or at once after flashed when RC is 0), guests_up, checks_ok, and last
#   done or failed (with guests_held). Nothing is ever written after that final line. The iLO method writes no state.
#   WITHOUT FWAPPLY_PLAN_ID nothing of this happens: no state file, no folder, exactly the phase 13 behaviour.
# FWAPPLY_RESUME=1 (with FWAPPLY_PLAN_ID; never with FWAPPLY_DRYRUN=1; any other value is refused, "args"): the broker
#   restarts the job after a Mac restart, with the same two arguments. After the catalogue entry and the R5 check it
#   skips the package step and reads the state file, which must name this key and version, never have ended (no final
#   line anywhere in it) and be whole. Then, by the last step:
#     recorded                      the guests were going down and nothing was flashed: back out (guests started again,
#                                   package removed from dom0, autopilot restored), FIRMWARE_FAILED <key> resumed: …;
#     host_back, guests_up, checks_ok  the firmware is flashed and the host is back: host-health, the version read back,
#                                   package removed, guests started, Arc checked: the same ending as step 8 below;
#     anything else (guests_down, flashed, host_rebooting)  the flash state is unknown: FIRMWARE_FAILED <key> resume: …
#                                   with no host, guest, XO or autopilot call and nothing appended (plan ruling 8: a
#                                   firmware cycle is never resumed through a flash; the owner looks).
#   Every refusal of a resume (no file, torn, ended, another update, unknown flash state) is inert in the same way.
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
# Common end: autopilot back on if it was on (also on every unexpected exit: the EXIT trap), EXCEPT while guests are
# held down because the host went down and did not come back (dom0-timeout, an exit during the reboot: final review I4),
# where it stays off and the final line ends "; autopilot left off"; a LOG.md entry and, when
# firmware was written, a CHANGES.md row; PUSH lines (see below); the final line.
#
# Final-line codes: args, catalogue, changed (R5), package, hash, extract, network (SITE_MAC_LAN), current (already at
# the target), autopilot, pin, ilo-post, not-fetched, ilo-timeout, ilo-version, monitor-read, xo, guests-state,
# prepare, guest-halt, running-vm, install, nothing-applied, reboot, dom0-timeout, version, health, addresses, arc,
# stopped (TERM/HUP/INT), aborted (unexpected exit), state (the state file could not be written before the flash),
# resume (a resume refused, nothing done), resumed (a resume that backed out). Codes after the flash say "firmware
# applied" in their detail.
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
# The host cycle (guests down, reboot, guests up, Arc) lives in the shared library since roadmap 2.1; sourcing it only
# defines functions and declares its globals (run_uuids, down_uuids, vname, xo_uuid, rebooting, back_missing, …).
# If it is missing, or does not load whole (a cut copy stops part-way), the job is refused below, once refuse() exists
# (nothing has been read or changed by then).
hc_missing=0
if [[ -r $here/lib/host-cycle.zsh ]]; then source $here/lib/host-cycle.zsh || hc_missing=1; else hc_missing=1; fi
(( $+functions[cycle_state_load] && $+functions[cycle_bring_back] && $+functions[cycle_autopilot_restore] )) || hc_missing=1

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
final_done=0 stop_req=0 flashed=0
# The broker's resume switches (header). Their shapes are checked in section 1, before anything else is read.
PLAN_ID=${FWAPPLY_PLAN_ID-}
RESUME=0; [[ ${FWAPPLY_RESUME-} == 1 ]] && RESUME=1
cs_end_done=0   # 1 once the state file's final step (done/failed) was written or tried: never a second one
# run_uuids, down_uuids, vname, xo_uuid, agw_uuid, ap_prior, ap_changed, ap_restore_failed, rebooting: declared by the
# library (lib/host-cycle.zsh), early, because the EXIT trap reads them.
tmp="" serve_pid="" up_dir="" pkg_name="" component="" version=""
# A printable copy of the key for messages (the real one is checked against FW_KEY_RE before any use).
key_safe=${${key//[^a-z0-9.-]/?}[1,41]}
# What the library's autopilot calls say: the actor named in the autopilot's records, and "switched off for the update".
CYCLE_ACTOR="firmware-apply.sh (broker job, $key_safe)" CYCLE_WHAT=update

# say, push [-e], lim, ap_read, cycle_autopilot_off and cycle_autopilot_restore: lib/host-cycle.zsh (lifted from here
# unchanged; push prints nothing in a dry run, the autopilot calls name CYCLE_ACTOR).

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

# cs_end <done|failed>: the state file's final step (roadmap 2.1), at most once per run (cs_end_done) and only when this
# run has a state file (CYCLE_STATE; a refused resume clears it, so nothing is ever written after an earlier final line).
# guests_held = guests this job shut down are still down because the host went down and did not come back (rebooting
# still set: dom0-timeout, or an exit during the reboot). A failed write is only the writer's warning line: the job's
# own final line still follows. Controller ruling (Task 7 review): after a TERM/HUP/INT (stop_req) NO final step is
# written, done included: a clean Mac shutdown TERMs every process, and the broker resumes a firmware cycle on restart
# only while the file has no final line (and only from host_back onwards, never through a flash).
cs_end() {
  [[ -n $CYCLE_STATE ]] && (( ! cs_end_done )) || return 0
  cs_end_done=1
  if (( stop_req )); then say "stop signal received: the state file is left without a final step (the broker decides on restart)"; return 0; fi
  local held=0
  (( ${#down_uuids} && rebooting )) && held=1
  cycle_state_step $1 guests_held=$held
  return 0
}
# cycle_on_gone (the library's hook, called once by cycle_wait_boot when dom0 is first seen silent or with a new boot
# id): the host is rebooting. A failed write only warns: the state then stays at flashed, which is never resumed.
cycle_on_gone() { cycle_state_step host_rebooting; return 0; }

# ap_end: the autopilot at an ending. Final review I4 (controller's ruling; phase 13 behaviour changed to match
# host-maintenance.sh's keep rule): while guests this job shut down are held down because the host went down and did not
# come back (the same test as cs_end's guests_held: dom0-timeout, an exit during the reboot), the autopilot is NOT
# switched back on, or it would start its keep-running guests on a host nobody has checked when it returns. ap_changed
# is cleared so nothing later switches it either; ap_sfx (the final line's "; autopilot left off") is set when this job
# had switched it off. Otherwise cycle_autopilot_restore as before. The owner's 'start guests' plan (host_guests_up)
# restores it from the recorded prior state, or the owner by hand (autopilot-ctl.sh on).
ap_sfx=""
ap_end() {
  if (( ${#down_uuids} && rebooting )); then
    if (( ap_changed )); then
      ap_sfx="; autopilot left off"
      say "autopilot left off: guests are held down (the owner's 'start guests' plan, or autopilot-ctl.sh on, switches it back on)"
    fi
    ap_changed=0
    return 0
  fi
  cycle_autopilot_restore
}

# finish <ok|failed> [<code> <detail>]: restore, record, push, then the final line, then exit. Never call it inside $( ).
finish() {
  local st=$1 code=${2:-} detail=${3:-}
  # The ending's lines go to the job's real stdout (job_out, see on_exit), even if finish was reached from inside a
  # function call whose output is redirected.
  exec 1>&${job_out:-1} 2>&1
  [[ -n $serve_pid ]] && { kill $serve_pid 2>/dev/null; serve_pid=""; }
  ap_end
  if [[ $st == ok ]] && (( ap_restore_failed )); then st=failed code=autopilot detail="firmware applied, but the autopilot could not be switched back on"; fi
  [[ -n $tmp && -d $tmp ]] && command rm -rf -- $tmp
  tmp=""
  if [[ $st == ok ]]; then
    cs_end done
    records ok "now ${version}; ${detail:-verified}"
    push "Firmware ${component} now ${version}: update finished"
    final_done=1
    print -r -- "FIRMWARE_OK ${key} ${version}"
    exit 0
  fi
  # The "autopilot left off" suffix (I4) is kept whole: the detail is cut to make room for it.
  detail="${${detail//[[:cntrl:]]/ }[1,$(( 400 - ${#ap_sfx} ))]}$ap_sfx"
  cs_end failed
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
  # The library's health output file, if a trap's exit ended the job inside cycle_health_wait (silent; every ending).
  (( $+functions[cycle_tmp_cleanup] )) && cycle_tmp_cleanup
  (( final_done )) && return
  # Task 10 (as host-maintenance.sh, Task 2): the ending's lines go to the job's real stdout (job_out). A plain exit
  # inside a redirected function call is safe without this (zsh 5.9 undoes the call's redirection while unwinding;
  # exittest C4), but an exit made by a TRAP that runs inside such a call is not (host-maintenance.sh lost its last line
  # that way). This script's traps do not exit today; the line keeps that from silently breaking if one ever does.
  exec 1>&${job_out:-1} 2>&1
  [[ -n $serve_pid ]] && kill $serve_pid 2>/dev/null
  # Guests this job shut down come back (bounded: cycle_bring_back's own limits) unless the host is mid-reboot, where they
  # cannot; the line says which.
  local gnote=""
  if (( ${#down_uuids} )); then
    if (( rebooting )); then gnote="; guests NOT started (the host was rebooting)"
    else cycle_bring_back; gnote="; guests started again${back_missing:+, not back: $back_missing}"; fi
  fi
  ap_end
  gnote+=$ap_sfx
  [[ -n $tmp && -d $tmp ]] && command rm -rf -- $tmp
  cs_end failed
  # Re-review N2 (incident reports): this ending used to print no PUSH line, so after the job's "update started" push the
  # owner heard nothing of a failure that may have left the firmware applied and the guests down; the agent's report
  # takes a plan whose record shows a push sent as already pushed. One emergency push, fixed text (no site value), just
  # before the last line as in finish(). push() is the library's (nothing in a dry run); guarded in case the library
  # never loaded (the job is then refused before this trap could matter, but the check costs nothing).
  (( $+functions[push] )) && push -e "Firmware ${component:-update} FAILED (aborted): see the plan"
  final_done=1
  print -r -- "FIRMWARE_FAILED ${key_safe} aborted: the script stopped unexpectedly (exit $rc)$( (( flashed )) && print -r -- '; firmware may be applied' )${gnote}"
  exit 1
}
# job_out: a copy of the job's real stdout, taken before the EXIT trap is set. The traps, on_exit and finish write there,
# never to wherever the current command's output goes (see the TERM traps below).
job_out=1; exec {job_out}>&1
trap on_exit EXIT
# TERM/HUP/INT: noted, and acted on at the next checkpoint (between steps and inside every wait), never in the middle of
# a step: a flash or a shutdown cut half-way is worse than finishing it. Returning 0 makes zsh carry on.
# The trap can run while a FUNCTION's redirection is in force (dom0 … >/dev/null 2>&1 around host-reboot, lim … >/dev/null
# around the autopilot switch): its line then went to /dev/null (Task 10; exittest C1 now asserts it), so it goes to job_out.
TRAPTERM() { stop_req=1; say "stop requested (TERM): stopping at the next safe point" >&$job_out; return 0; }
TRAPHUP()  { stop_req=1; say "stop requested (HUP): stopping at the next safe point" >&$job_out; return 0; }
TRAPINT()  { stop_req=1; say "stop requested (INT): stopping at the next safe point" >&$job_out; return 0; }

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
(( hc_missing )) && refuse args "lib/host-cycle.zsh is missing"
# Only the exact value 1 means a dry run; any OTHER non-empty value is refused, never taken as a live run ("true", "yes"
# and " 1" were all live flashes before this check).
[[ -z ${FWAPPLY_DRYRUN-} || $FWAPPLY_DRYRUN == 1 ]] || refuse args "FWAPPLY_DRYRUN must be exactly 1 (a dry run) or unset; nothing was run"
# The resume switches (roadmap 2.1), checked here, before the lock check, so a bad value is always "args" (a live
# FWAPPLY_RESUME=yes must not get as far as the lock and read as a lock problem). Empty counts as unset, as above.
[[ -z ${FWAPPLY_RESUME-} || $FWAPPLY_RESUME == 1 ]] || refuse args "FWAPPLY_RESUME must be exactly 1 (a resume) or unset; nothing was run"
[[ -z $PLAN_ID || $PLAN_ID =~ '^p-[a-z0-9]{10,40}$' ]] || refuse args "FWAPPLY_PLAN_ID is malformed (p- then 10 to 40 lower-case letters or digits); nothing was run"
(( RESUME && DRY )) && refuse args "FWAPPLY_RESUME=1 cannot be combined with FWAPPLY_DRYRUN=1; nothing was run"
(( RESUME )) && [[ -z $PLAN_ID ]] && refuse args "FWAPPLY_RESUME=1 needs FWAPPLY_PLAN_ID; nothing was run"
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
holder = str(r.get("holder", ""))
if not holder.startswith("broker-plan:"): print("the ops lock is not held by a broker plan")
elif sys.argv[3] and holder != "broker-plan:" + sys.argv[3]: print("the ops lock is held by another plan than FWAPPLY_PLAN_ID")
elif r.get("kind") != "maintenance": print("the ops lock is not a maintenance lock")
elif type(pid) is not int or str(pid) != sys.argv[2]: print("the ops lock belongs to another process")
else: print("ok")' ~/.local/share/vmh000-xcpng/ops.lock/owner.json $PPID "$PLAN_ID" 2>/dev/null)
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

# ================= 1b. a resume (FWAPPLY_RESUME=1; roadmap 2.1, plan ruling 8): the checks, all inert =================
# resume_refuse <detail>: the resume ends here with no host, guest, XO or autopilot call and nothing appended to the
# state file. cycle_state_load has filled the cycle's working state (CYCLE_STATE, down_uuids, ap_changed=1 when the
# autopilot was on before, rebooting); all of it is cleared first, so finish() and the EXIT trap neither switch the
# autopilot on (it would start keep-running guests while the flash state is unknown) nor start guests nor write a step.
resume_refuse() {
  CYCLE_STATE="" ap_changed=0 down_uuids=() rebooting=0
  fail resume "$1"
}
if (( RESUME )); then
  say "resume of plan $PLAN_ID requested (FWAPPLY_RESUME=1)"
  [[ $E[E_METHOD] == dom0-rpm ]] || resume_refuse "only a host-rebooting (dom0-rpm) update keeps a state to resume from; not resumed"
  sf=$(cycle_state_path $PLAN_ID) || resume_refuse "the state folder could not be made private; not resumed"
  [[ -f $sf ]] || resume_refuse "no state file for this plan; not resumed"
  cycle_state_load $sf || resume_refuse "the state file is unreadable, torn or malformed; not resumed"
  # A cycle that has EVER written a final line is never resumed, even if later lines follow it (the broker's reader
  # treats such a file as ended too: maintenance.ts "ended"). cycle-state.py's FINAL looks at the last step only.
  n_final=$(jq -rs '[.[] | .step // empty | select(. == "done" or . == "failed" or . == "stopped" or . == "held_unhealthy")] | length' $sf 2>/dev/null)
  [[ $n_final == 0 ]] || resume_refuse "the cycle has already ended (last step ${cs_last}); not resumed"
  [[ $cs_job == firmware && $cs_plan == $PLAN_ID && $cs_fw_key == $key && $cs_fw_version == $version && $cs_fw_component == $component ]] ||
    resume_refuse "the state file names another update than this catalogue entry; not resumed"
  case $cs_last in
    recorded|host_back|guests_up|checks_ok) ;;
    *) resume_refuse "the flash state is unknown (${cs_last}); not resumed" ;;
  esac
  # This run's own line next, before any host or guest call: the broker proves a job dead by the last run line's pid.
  cycle_state_run || resume_refuse "the state file could not record this run; not resumed"
  pkg_name=$cs_pkg_name up_dir=$cs_up_dir
  say "resuming from step ${cs_last}"
fi

# ================= 2. the package: cache, download, size and SHA-256 =================
# Skipped by a resume (the package is on dom0 already, or never needed again): the whole section sits in this if.
if (( ! RESUME )); then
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
fi   # (( ! RESUME )), section 2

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

  cycle_autopilot_off || fail autopilot "the autopilot switch could not be read or switched off; nothing was changed"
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
# SSHO, DSSH, dom0, fwd, xo, power_state, UUID_RE, xo_wait, cycle_bring_back (was bring_back), cycle_arc_check (was
# arc_check), arc_linux, arc_windows and cycle_health_wait (was health_wait): lib/host-cycle.zsh, lifted unchanged.

# fw_cleanup_and_fail <code> <detail>: the package removed from dom0, then fail, the guests NOT brought back again (for a
# failure after which the library has already done that: cycle_guests_down's back-out). Adds back_missing as before.
fw_cleanup_and_fail() {
  [[ -n $pkg_name || -n $up_dir ]] && { fwd $T_CALL cleanup "$pkg_name" "$up_dir" 2>/dev/null | grep -q '^CLEANED' || say "WARNING the package could not be removed from dom0"; }
  fail $1 "$2${back_missing:+; not back: $back_missing}"
}

# undo_and_fail <code> <detail>: the failure path before or instead of a reboot: guests back, package removed, fail.
undo_and_fail() {
  cycle_bring_back
  fw_cleanup_and_fail "$1" "$2"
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

  # 3. what runs now (cycle_record_guests: guests, the XO VM, dom0's boot id), and the checks that need no change
  cycle_record_guests || fail $CYCLE_CODE "$CYCLE_DETAIL; nothing was changed"
  local o rc l u st n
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

  # 5. autopilot off, guests down (cycle_guests_down: the gateway last but one, XO last from dom0; then dom0 must run no
  # VM but the control domain). Its failures have already brought the halted guests back: only the package and the
  # final line are left (fw_cleanup_and_fail; the autopilot comes back in finish).
  cycle_autopilot_off || { fwd $T_CALL cleanup "$pkg_name" "$up_dir" >/dev/null 2>&1; fail autopilot "the autopilot switch could not be read or switched off; nothing was shut down"; }
  # The cycle's state file (roadmap 2.1), only for a broker plan (FWAPPLY_PLAN_ID): line 1 "recorded" (the guests, boot
  # id, autopilot's prior state, the firmware fields), then at once this job's run line (the broker's proof of a live
  # job), both before any guest goes down. Without them a Mac restart would leave the guests down with nothing to
  # resume from, so a failed write stops the job here. An existing file (the same plan run before) is never appended
  # to: init refuses it, and CYCLE_STATE is cleared so finish() writes nothing into it.
  if [[ -n $PLAN_ID ]]; then
    CYCLE_STATE=$(cycle_state_path $PLAN_ID) || CYCLE_STATE=""
    if [[ -z $CYCLE_STATE ]] || ! cycle_state_init firmware firmware $PLAN_ID $key $component $version $pkg_name $up_dir; then
      CYCLE_STATE=""
      fwd $T_CALL cleanup "$pkg_name" "$up_dir" >/dev/null 2>&1
      fail state "the cycle state file could not be created; nothing was shut down"
    fi
    cycle_state_run || { fwd $T_CALL cleanup "$pkg_name" "$up_dir" >/dev/null 2>&1; fail state "the state file could not record this run; nothing was shut down"; }
  fi
  push "Firmware update started: ${component} to ${version}; every guest goes down and the host reboots (about 25 min)"
  cycle_guests_down; rc=$?
  case $rc in
    0) ;;
    1) fw_cleanup_and_fail guest-halt "$CYCLE_DETAIL; nothing was flashed, the host was not rebooted" ;;
    2) fw_cleanup_and_fail stopped "$CYCLE_DETAIL; nothing was flashed" ;;
    *) fw_cleanup_and_fail running-vm "$CYCLE_DETAIL; nothing was flashed" ;;
  esac
  # guests_down must be on disk BEFORE the flash: otherwise a restart mid-flash would read "recorded" and back out
  # (start guests, remove the package) under a running flasher. So a failed write backs out here, nothing flashed.
  cycle_state_step guests_down || undo_and_fail state "the state file could not record guests_down; nothing was flashed"

  # 6. then flash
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
  # Only a cleanly read RC 0 or 1 gets here: flashed rc=<n>; with RC 0 the host never goes down, so host_back follows at
  # once. A failed write only warns (the writer's line): the state then stops at an earlier step, which the broker never
  # resumes through (the owner looks), the safe side.
  cycle_state_step flashed rc=$hrc
  [[ $hrc == 0 ]] && cycle_state_step host_back

  # 7. reboot (only on a cleanly read RC 1)
  if [[ $hrc == 1 ]]; then
    (( stop_req )) && undo_and_fail stopped "stop requested after the flash (exit 1, reboot needed): the host was NOT rebooted; the new firmware activates at the next reboot"
    say "smart component exit 1: done, reboot needed"
    # Up to 30 min passed since the last check: nothing but the control domain may run now either.
    cycle_assert_none_running ||
      undo_and_fail running-vm "a VM is running (or the list failed) after the flash: the host was NOT rebooted; the firmware is flashed and activates at the next reboot"
    say "xe host-disable + host-reboot"
    push "Firmware ${component} flashed; the host is rebooting"
    cycle_host_reboot_send
    # cycle_wait_boot: 0 = a new boot id; 10 = dom0 answered with the OLD id throughout (the reboot never happened; the
    # host is enabled again); 11 = dom0 went away and no new id came (nothing touched: no host-enable, no guest start).
    cycle_wait_boot $boot0 $T_DOM0_BACK; rc=$?
    if (( rc == 10 )); then
      # Bring the guests back; the flashed firmware activates at the next reboot.
      undo_and_fail reboot "the host did not reboot (same dom0 boot id after ${T_DOM0_BACK} s); host enabled again; the firmware is flashed and activates at the next reboot"
    fi
    if (( rc != 0 )); then
      push -e "Firmware ${component}: host did not come back after the reboot; check the iLO"
      fail dom0-timeout "dom0 did not come back with a new boot id within ${T_DOM0_BACK} s (firmware applied; guests NOT started; check the host from the iLO)"
    fi
    cycle_wait_xo || undo_and_fail xo "$CYCLE_DETAIL (firmware applied)"
    cycle_state_step host_back
    say "XO API answering; host-health until all PASS (at most ${T_HEALTH} s)"
  fi
  fw_after_back $(( hrc == 1 ))
}

# fw_after_back <run host-health: 0|1>: the end of step 7 (host-health until all PASS) and step 8, shared by the first
# run (health only after a reboot, as before) and a resume from host_back onwards (health always runs again). Writes
# guests_up once the guests were started and checks_ok when every check passed; finish() then writes done or failed.
fw_after_back() {
  local health_ok=1
  if (( $1 )); then cycle_health_wait || health_ok=0; fi
  (( health_ok )) && (( $1 )) && say "host-health: all PASS"

  # 8. version back, package removed, guests back, Arc
  local now_v=$(read_version)
  fwd $T_CALL cleanup "$pkg_name" "$up_dir" 2>/dev/null | grep -q '^CLEANED' && say "package removed from dom0" || say "WARNING the package could not be removed from dom0"
  pkg_name="" up_dir=""
  cycle_bring_back
  cycle_state_step guests_up
  local -a fails=()
  ver_same "$now_v" "$version" || fails+="version: the ${component} reports '${now_v:-nothing}', not ${version}"
  (( health_ok )) || fails+="health: host-health.sh did not pass within ${T_HEALTH} s"
  [[ -z $back_missing ]] || fails+="addresses: not back with an address: $back_missing"
  arc_bad=$(cycle_arc_check) || fails+="arc: Azure Arc not Connected after ${T_ARC} s on $arc_bad"
  if (( ${#fails} )); then
    local code=${fails[1]%%:*}
    (( ${#fails} > 1 )) && code=${code}+
    fail $code "firmware applied (${component} ${version} written); ${(j:; :)fails}"
  fi
  cycle_state_step checks_ok
  finish ok "" "${component} reports ${now_v}; host-health PASS; ${#down_uuids} guests back; Arc Connected"
}

# fw_resume: the resumed job after the section 1b checks passed (state loaded, last step recorded, host_back, guests_up
# or checks_ok; this run's line written). Never calls fw-dom0.sh install, prepare or a host reboot.
fw_resume() {
  if [[ $cs_last == recorded ]]; then
    # The old job died while the guests were going down (or just before): nothing was flashed, the host was not touched.
    # cycle_bring_back starts every recorded guest that is not running (XO first), then the package goes and the
    # autopilot comes back (finish; ap_changed from the state's prior state).
    say "resume from recorded: nothing was flashed; backing out"
    undo_and_fail resumed "the job was interrupted while the guests were going down (Mac restart); nothing was flashed, the host was not rebooted; guests started again"
  fi
  # host_back, guests_up or checks_ok: the firmware is flashed and the host has been back; finish the cycle as step 8.
  flashed=1
  say "resume from ${cs_last}: the firmware is flashed and the host is back; host-health, version, guests, Arc"
  fw_after_back 1
}

(( RESUME )) && { fw_resume; fail aborted "the resume returned without a result"; }
case $E[E_METHOD] in
  ilo-uri)  ilo_uri ;;
  dom0-rpm) dom0_rpm ;;
  *)        fail catalogue "unknown method" ;;
esac
fail aborted "the method returned without a result"
