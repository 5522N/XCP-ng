#!/bin/zsh
# bios-apply.sh: the host_bios job (roadmap 2.2; design docs/superpowers/specs/2026-12-13-host-bios-design.md, "Job" and
# rulings A-H): a BIOS cooling experiment under one owner Touch ID. Set the value pending, a clean host cycle, prove the
# value ACTIVE, watch the RAID controller for the catalogue's window, and back out by itself (the previous value and a
# second clean host cycle) when the rule trips. Built on lib/host-cycle.zsh (the cycle) and lib/bios-lib.zsh (the rule, the
# catalogue reader, the A1 reader, the quiet-hours test; shared with bios-apply-test.sh).
#
# Usage: bios-apply.sh <setting> <value> <plan id>
#   Run by the broker as the job of an approved host_bios plan (owner's Touch ID only), under the plan's operation lock of
#   kind "maintenance" held by this script's parent (plans.ts startJob's zsh -c wrapper; the same ops_lock_mine rule as
#   host-maintenance.sh and firmware-apply.sh). The SAME command run again (the broker's resume after the job died, e.g. a
#   Mac restart) finds this plan's state file and goes on from its phase (Ruling F, below). The broker (re)starts the job
#   under a maintenance lock every time (Task 4 contract).
#   Last line, exactly one of (exit 0 ONLY with BIOS_OK):
#     BIOS_OK <setting> <value>                                      the value is active and the watch passed
#     BIOS_BACKED_OUT <setting> <value> -> <previous> (<reason>)      backed out; the previous value is active again
#     BIOS_FAILED <step> <reason>                                     anything else (reason at most 400 characters)
#   reasons of a back-out: ctrl, slot, blind (the rule), a1 (an overheat episode, or guests going down while one is open),
#   guests (guests going down without this job and with no A1 record open),
#   stop (the owner's Stop), lock (the lock did not become a job lock within T_KIND), not-active (the value was not active
#   after the boot, or on a resume of the watch: not active, or pending differs), checks (XO or host-health failed after the experiment's reboot), late (a resumed watch could no longer
#   end before 21:30).
#   TERM, HUP or INT (the Mac shutting down, the broker gone): exit 143 with NO final line; the state files stay as they are
#   and the broker runs the same command again (resume).
#
# Progress lines for the broker (Task 4), each one line, control characters replaced:
#   STEP <name> <detail>      previous, patched, cycle-begin, active, watch-begin, watch-end, a1-wait, backout-begin,
#                             stop-refused. On "STEP watch-begin" the broker changes this plan's lock record from kind
#                             maintenance to job IN PLACE (Ruling B, broker.ts lockSetKind), so the hardware monitor can act
#                             during the watch; on "STEP backout-begin" back to maintenance. The job only prints the line and
#                             waits (reading ~/.local/share/vmh000-xcpng/ops.lock/owner.json) until the record shows the
#                             kind with holder broker-plan:<plan id>, for at most T_KIND: the watch then backs out (lock);
#                             the back-out goes on anyway (the safe direction), with a WARNING.
#   READING <epoch> <ctrl|-> <slot|->   one per watch sample (every T_SAMPLE): the controller as ssacli reports it on dom0
#                             (host/hw-read.sh, the hardware monitor's own read: hw.ctrl) and the iLO slot sensor (Chassis/1/
#                             Thermal/, the sensor whose name ends "PCI <slot>", hw-rules.ts controllerSlotSensor: hw.ctrl.slot);
#                             "-" = no reading. The slot number is learnt from ssacli at the start and kept in the state
#                             file, so a dead ssacli later does not also blind the slot sensor (Review Focus 2).
#   PUSH <text> / PUSH! <text>  for the owner's phone (as the cycle library: fixed texts, no address or guest name): at the
#                             start, at a back-out (PUSH!), at the end (PUSH! when failed).
#
# HOSTBIOS_DRYRUN=1 (exactly 1; any other non-empty value is refused): checks the arguments and the catalogue, reads the A1
#   state and the active and pending values with the BIOS account (Keychain ILO_BIOS_USER / ILO_BIOS_PASSWORD), prints what
#   it would do and ends "BIOS_DRYRUN <setting> <value> nothing changed" (exit 0; never BIOS_OK, so it can never complete a
#   plan). No PATCH, no cycle, no lock, no state file, no push.
#
# Order of a first run:
#   gates  the lock; site.conf; the catalogue entry (value one of its values); no open A1 episode; ACTIVE and PENDING read
#          live with the BIOS account (unreadable, pending != active, or value = active: refused, Ruling E); the controller
#          read once on dom0 (its slot learnt; no slot: refused, the watch could not see the slot sensor). Refusals change
#          nothing and write no state file.
#   STEP previous <active>; state file (phase experiment, previous); PATCH value; read back pending = value (patched);
#   the host cycle (as host-maintenance.sh reboot; its own state file through lib/cycle-state.py, unchanged, at
#   bios/<plan>.experiment.json); prove the value ACTIVE (T_ACTIVE); phase watch; STEP watch-begin, lock kind job; the watch
#   (T_SAMPLE readings for the catalogue's watch_min; the rule after each); BIOS_OK.
#   Back-out (any reason): phase backout written FIRST (from then the experiment is never applied again); PUSH!; PATCH
#   previous and read it back; wait (T_A1WAIT, polling) while an A1 episode is open (the lock is still a job lock, so the
#   monitor can act; never two host actions at once); STEP backout-begin, lock kind maintenance; if the previous value is
#   already active (e.g. not-active) no reboot is needed; else a second cycle (bios/<plan>.backout-<n>.json), prove the
#   previous value active; BIOS_BACKED_OUT. A refused back-out PATCH is BIOS_FAILED backout-patch with a PUSH!: the
#   Administrator account is never used (Ruling A).
#
# Outcome table (what each ending leaves; every one prints its final line and records phase done):
#   gate refusal                      nothing changed                                   BIOS_FAILED gate|a1|lock|site|state
#   PATCH refused                     pending still previous (re-set if not)            BIOS_FAILED patch
#   experiment cycle ends before the reboot (guest-halt, running-vm, never rebooted, Stop, record/autopilot refusal):
#                                     guests started again, previous set pending again  BIOS_FAILED <code> (stopped: stopped)
#   experiment cycle: dom0 did not come back (or its state file is unreadable on resume): best effort, the previous value
#                                     set pending again (said in the detail and the PUSH!)  BIOS_FAILED dom0-timeout|state
#   an unexpected exit after the experiment's write (any phase before the back-out's write): the same best effort,
#                                     BIOS_FAILED aborted
#   experiment cycle: XO or host-health failed after the reboot   back-out (checks)
#   experiment cycle: only addresses or Azure Arc failed          a WARNING line; the experiment goes on (they say
#                                     nothing about the BIOS value; the guests run)
#   value not active after the boot   back-out (not-active): previous pending, normally no reboot needed
#   watch: rule, A1, guests, Stop, lock  back-out (ctrl|slot|blind|a1|guests|stop|lock); a Stop during the prove-active
#                                     polls after the reboot also backs out (stop)
#   watch passed                      value active                                      BIOS_OK
#   back-out: previous active         BIOS_BACKED_OUT (addresses/Arc/health failures of its cycle are WARNING lines and a PUSH!)
#   back-out: cycle ends before the reboot, dom0 timeout, previous not active, A1 still open after T_A1WAIT
#                                     previous pending (applies at the next reboot)     BIOS_FAILED backout-<code> (PUSH!)
#
# Stop (SIGUSR1, the broker's Stop; Ruling C): before anything changed: BIOS_FAILED stopped; in the experiment cycle as
#   host-maintenance.sh (before the reboot is sent: the guests come back, and the previous value is set pending again;
#   after it: the cycle finishes, then the job backs out with reason stop instead of watching); in the watch: back out now
#   (reason stop); in the back-out: refused ("STEP stop-refused …"), the back-out goes on (a half back-out is worse).
#
# Resume (Ruling F; the state file ~/.local/share/vmh000-xcpng/bios/<plan id>.state.json, one JSON object, written
#   atomically: temp file, fsync, rename, mode 600):
#   experiment  the experiment's write not recorded, or no cycle file yet: the previous value is set pending again (never
#               the experiment's write a second time) and BIOS_FAILED resumed; a cycle file: the cycle goes on from its last
#               step as host-maintenance.sh resume does (before the power action is proven: no power action; the old boot
#               id: the guests back, previous pending again, BIOS_FAILED resumed; a new boot id: on as after host_back); a
#               cycle that had already ENDED after its reboot with XO or host-health failed (its final line carries rc=3)
#               backs out (checks) as a fresh run would; one that ended well goes on with that cycle's guests watched.
#               When such a resume reaches the watch, the same late test as below applies first (final review item 4);
#   watch       the watch starts again from zero (more watching, never less), after the value is read active again; if
#               the watch + ONE BUDGET_S (a full window plus a back-out cycle) could no longer end before 21:30 (or it is
#               quiet hours) the job backs out at once (late; final review item 3). BUDGET_S is a fixed 20 min here
#               (bios.ts BUDGET_DEFAULT_MS): the broker's measured budget, and its stricter rule (two cycles and the
#               watch), gate only the START of a plan;
#   backout     the back-out goes on (never the experiment): the previous value set pending if not yet recorded, a cycle
#               resumed from its file or started again (a new numbered file), the previous value proven active;
#   done        the recorded final line is printed again, with its exit status.
#
# A1 (the hardware monitor's overheat action; Review Focus 5): an episode is open when hardware-state.json has st.a1 and
#   a1Closed is not true (bios-lib.zsh bios_a1_state). An open one refuses the start; during the watch it, or any guest the
#   experiment's cycle recorded found not running on dom0, ends the watch as a back-out (a1 when an A1 record is open, else
#   guests). An unreadable file refuses the
#   start, does not end the watch (one WARNING) and does not hold the back-out (the safe direction).
#
# Records: LOG.md lines per phase (local file, not tracked) and one CHANGES.md row at the end once a BIOS value was written.
# Time limits: every external call is bounded (lim), every wait by a clock.
set -u
umask 077
zmodload zsh/datetime 2>/dev/null   # EPOCHSECONDS, strftime
here=${0:A:h}
P=${here:h}

# ----- time limits (seconds; bios-apply-test.sh pins them; the stub test shortens the cycle's in its copy) -----
T_HALT=300         # one guest to reach "halted" after its clean shutdown was sent
T_SHUT=660         # one clean_shutdown call
T_DOM0_BACK=1200   # dom0 answering with a new boot id after host-reboot
T_XO=900           # XO's REST API answering
T_HEALTH=900       # host-health.sh all PASS
T_ADDR=600         # restarted guests running with an address
T_ARC=600          # Azure Arc Connected
T_CALL=60          # one ordinary ssh or XO call
T_READ=45          # one hardware read on dom0, or one iLO call
T_SAMPLE=30        # one watch sample every 30 s (the design allows 30-60 s)
T_PIECE=5          # every wait sleeps in 5 s pieces: zsh runs a signal's trap only once the foreground sleep ends
T_KIND=60          # the broker's change of the lock kind must show within 60 s (Ruling B)
T_A1WAIT=7200      # a back-out waits at most 2 h for an open overheat episode (A1) to close before its cycle
T_A1POLL=60        # how often that wait reads the hardware monitor's state
T_ACTIVE=300       # after a boot, the iLO may need a while to show a new BIOS value as active
T_ACTIVE_POLL=30
BUDGET_S=1200      # Ruling F: one host cycle, for the resume's "too late" test (bios.ts BUDGET_DEFAULT_MS, 20 min)

# The clock of every wait and of the readings. One function, so the stub test can replace it in its copy (nothing in the
# live script reads a test override).
bios_now() { print -r -- $EPOCHSECONDS; }

# ----- this job's globals (the library's are declared when it is sourced; never redeclare one of them) -----
setting="" value="" plan_id="" previous=""
phase=gate              # gate | experiment | watch | backout | done (the state file's phase; also what a Stop means)
patched=0               # the experiment's value was written and read back as pending
watch_started=""        # epoch the current watch began (the rule's start)
bo_reason="" bo_patched=0 bo_attempt=0
ctrl_slot=""            # the controller's PCI slot, learnt from ssacli at the start
fin_line="" fin_code=""
cyc_phase=before        # before | finishing: inside a cycle, whether the reboot was sent (what a Stop means)
stop_req=0 stop_late=0 stop_watch=0
final_done=0 ending=0 ext_term=0 in_exit=0
g_down=0                # guests are down and this job has not brought them back
bc_final=0 bc_code="" bc_detail="" bc_warn="" resumed=0 rec_epoch=""
job_resumed=0           # this run is a resume of the plan's job (its state file existed): the late test applies at the watch
R_WATCH="" R_CTRL="" R_SLOT="" R_CONS="" R_BLIND=""
typeset -ga VALUES watch_guests BR_AT BR_CTRL BR_SLOT
DRY=0; [[ ${HOSTBIOS_DRYRUN:-} == 1 ]] && DRY=1
BIOS_DIR=$HOME/.local/share/vmh000-xcpng/bios
A1F=$HOME/.local/share/vmh000-xcpng/hardware-state.json
LOCKF=$HOME/.local/share/vmh000-xcpng/ops.lock/owner.json

# The library's gone hook (cycle_wait_boot: dom0 seen going down or back): the reboot's marker, once per cycle file.
cycle_on_gone() { bc_step_once host_rebooting || say "WARNING the host_rebooting step could not be written (the cycle goes on)"; return 0; }

hc_missing=0
if [[ -r $here/lib/host-cycle.zsh && -r $here/lib/bios-lib.zsh ]]; then
  { source $here/lib/host-cycle.zsh && source $here/lib/bios-lib.zsh; } || hc_missing=1
else
  hc_missing=1
fi
(( $+functions[cycle_state_load] && $+functions[cycle_bring_back] && $+functions[bios_rule] && $+functions[bios_cat_read] )) || hc_missing=1

# ----- output -----
# step_line <name> <detail…>: one STEP line for the broker (no time prefix: the broker matches the line's start)
step_line() { local n=$1; shift; local m="$*"; print -r -- "STEP $n ${${m//[[:cntrl:]]/ }[1,300]}"; }
# in_quiet: status 0 inside quiet hours (21:30-09:00 local), for the back-out's notes (Ruling D: said in LOG.md and the push)
in_quiet() { local hm; strftime -s hm %H%M $(bios_now); (( 10#$hm >= 2130 || 10#$hm < 900 )); }

# ----- records -----
bios_log() {
  (( DRY )) && return 0
  local m="**$(date +%H:%M) BIOS experiment $1** (bios-apply.sh, broker job of an approved host_bios plan $plan_id): $setting $previous -> $value: $2"
  print -r -- "${m//[[:cntrl:]]/ }" | /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F) >/dev/null 2>&1 ||
    say "WARNING could not append to LOG.md"
}
bios_changes() {
  (( DRY )) && return 0
  (( patched || bo_patched )) || return 0
  [[ -f $P/CHANGES.md ]] || return 0
  local r=${${1//[[:cntrl:]]/ }//|//}
  print -r -- "| $(date '+%F %H:%M') (bios-apply.sh, approved plan $plan_id) | ${SITE_HOST_NAME:-host} BIOS | $setting $previous -> $value: ${r[1,300]} | Set $setting back to $previous (Systems/1/bios/Settings) and reboot cleanly (a host_bios or host_maintenance plan) |" >> $P/CHANGES.md ||
    say "WARNING could not append to CHANGES.md"
}

# ----- the job's state file (one JSON object; Ruling F) -----
# bs_save: write every field atomically (temp file in the same folder, fsync, rename, mode 600). Returns 1 (and says why)
# when it could not. A no-op in a dry run.
bs_save() {
  (( DRY )) && return 0
  local o
  o=$(/usr/bin/python3 -I -c 'import json, os, sys, tempfile
f = sys.argv[1]
r = {"v": 1}
for kv in sys.argv[2:]:
    k, _, v = kv.partition("=")
    if k in ("patched", "backout_patched"): r[k] = v == "1"
    elif k in ("watch_started", "backout_attempt", "ctrl_slot", "code"): r[k] = None if v == "-" else int(v)
    else: r[k] = None if v == "-" else v
d = os.path.dirname(f)
fd, tmp = tempfile.mkstemp(dir=d, prefix=".state.")
try:
    os.fchmod(fd, 0o600)
    os.write(fd, (json.dumps(r, separators=(",", ":")) + "\n").encode())
    os.fsync(fd)
    os.close(fd)
    os.replace(tmp, f)
    dd = os.open(d, os.O_RDONLY); os.fsync(dd); os.close(dd)
except Exception as e:
    try: os.unlink(tmp)
    except Exception: pass
    print("ERROR the state file could not be written: " + type(e).__name__); sys.exit(1)' $JSF \
    plan=$plan_id setting=$setting value=$value previous=${previous:--} phase=$phase patched=$patched \
    watch_started=${watch_started:--} backout_reason=${bo_reason:--} backout_patched=$bo_patched backout_attempt=$bo_attempt \
    ctrl_slot=${ctrl_slot:--} final=${fin_line:--} code=${fin_code:--} 2>&1) && return 0
  say "${${o%%$'\n'*}:-ERROR the state file could not be written}"
  return 1
}
# bs_load: read and validate the state file (private to this user, not a link, every field of the right shape, the plan
# id its own); sets the globals. Returns 1 (and says why) otherwise, setting nothing.
bs_load() {
  local o l
  o=$(/usr/bin/python3 -I -c 'import json, os, re, sys
f, plan = sys.argv[1], sys.argv[2]
VAL = re.compile(r"[A-Za-z][A-Za-z0-9]{0,39}")
def die(w):
    print("ERROR " + w); sys.exit(1)
try:
    fd = os.open(f, os.O_RDONLY | os.O_NOFOLLOW)
    st = os.fstat(fd)
    if st.st_uid != os.getuid() or st.st_mode & 0o077: die("the state file is not private to this user")
    r = json.loads(os.fdopen(fd, encoding="utf-8").read())
except SystemExit: raise
except Exception: die("the state file cannot be read")
want = {"v", "plan", "setting", "value", "previous", "phase", "patched", "watch_started", "backout_reason", "backout_patched", "backout_attempt", "ctrl_slot", "final", "code"}
if not isinstance(r, dict) or set(r) != want or r["v"] != 1: die("the state file has another shape")
if r["plan"] != plan: die("the state file names another plan")
for k in ("setting", "value", "previous"):
    if not (isinstance(r[k], str) and VAL.fullmatch(r[k])): die("the state file field " + k + " is malformed")
if r["phase"] not in ("experiment", "watch", "backout", "done"): die("the state file phase is unknown")
if not isinstance(r["patched"], bool) or not isinstance(r["backout_patched"], bool): die("the state file flags are malformed")
def nat(x, hi): return isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= hi
if r["watch_started"] is not None and not nat(r["watch_started"], 10**11): die("watch_started is malformed")
if not nat(r["backout_attempt"], 9): die("backout_attempt is malformed")
if r["ctrl_slot"] is not None and not nat(r["ctrl_slot"], 99): die("ctrl_slot is malformed")
if r["backout_reason"] is not None and r["backout_reason"] not in ("ctrl", "slot", "blind", "a1", "guests", "stop", "lock", "not-active", "checks", "late"): die("backout_reason is unknown")
fin = r["final"]
if r["phase"] == "done":
    if not (isinstance(fin, str) and re.fullmatch(r"BIOS_(OK|BACKED_OUT|FAILED) [ -~]{1,600}", fin)) or r["code"] not in (0, 1): die("the recorded final line is malformed")
    if (r["code"] == 0) != fin.startswith("BIOS_OK "): die("the recorded final line and its status disagree")
for k in ("setting", "value", "previous", "phase", "backout_reason"):
    print(k.upper() + " " + (r[k] or "-"))
print("PATCHED %d" % r["patched"]); print("BOPATCHED %d" % r["backout_patched"]); print("BOATTEMPT %d" % r["backout_attempt"])
print("WATCHSTARTED " + ("-" if r["watch_started"] is None else str(r["watch_started"])))
print("CTRLSLOT " + ("-" if r["ctrl_slot"] is None else str(r["ctrl_slot"])))
print("CODE " + ("-" if r["code"] is None else str(r["code"])))
print("FINAL " + (fin or "-"))' $JSF $plan_id 2>&1) || { say "state file: ${${o%%$'\n'*}:-unreadable}"; return 1; }
  local -A kv
  for l in ${(f)o}; do [[ $l =~ '^([A-Z_]+) (.*)$' ]] && kv[$match[1]]=$match[2]; done
  [[ ${kv[SETTING]-} == $setting && ${kv[VALUE]-} == $value ]] || { say "state file: it records another setting or value than this run's arguments"; return 1; }
  previous=${kv[PREVIOUS]} phase=${kv[PHASE]} patched=${kv[PATCHED]} bo_patched=${kv[BOPATCHED]} bo_attempt=${kv[BOATTEMPT]}
  bo_reason=${kv[BACKOUT_REASON]#-} watch_started=${kv[WATCHSTARTED]#-} ctrl_slot=${kv[CTRLSLOT]#-}
  fin_code=${kv[CODE]#-} fin_line=${kv[FINAL]}; [[ $fin_line == - ]] && fin_line=""
  return 0
}

# ----- the iLO, with the BIOS account only (Ruling A: never the Administrator account) -----
ilo_bios() { ILO_USER_ITEM=ILO_BIOS_USER ILO_PW_ITEM=ILO_BIOS_PASSWORD lim $T_READ zsh $here/ilo-redfish.sh "$@" 2>/dev/null; }
# bios_get <active|pending>: the setting's value from Systems/1/Bios/ (active) or Systems/1/bios/Settings/ (pending);
# empty when unreadable (no answer, a 401 body, no such field, an odd value).
bios_get() {
  local rel=Systems/1/Bios/ o
  [[ $1 == pending ]] && rel=Systems/1/bios/Settings/
  o=$(ilo_bios $rel) || return 0
  print -r -- "$o" | /usr/bin/python3 -I -c 'import json, re, sys
try: v = json.loads(sys.stdin.read()).get(sys.argv[1])
except Exception: v = None
print(v if isinstance(v, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9]{0,39}", v) else "")' $setting 2>/dev/null
}
# bios_set_pending <value>: PATCH Systems/1/bios/Settings/ {setting: value}, judged by the HTTP status (a 401 still exits 0),
# then the pending value read back (three tries). Returns 0 when pending reads <value>; 1 with bp_why set otherwise.
bios_set_pending() {
  local want=$1 body code p i
  bp_why=""
  body=$(/usr/bin/python3 -I -c 'import json, sys; print(json.dumps({sys.argv[1]: sys.argv[2]}))' $setting $want)
  code=$(ilo_bios Systems/1/bios/Settings/ -X PATCH -H 'Content-Type: application/json' -d "$body" -o /dev/null -w '%{http_code}')
  [[ $code == 20[0-9] ]] || { bp_why="the iLO answered HTTP ${code:-nothing} to the BIOS write"; return 1; }
  for i in 1 2 3; do
    p=$(bios_get pending)
    [[ $p == $want ]] && return 0
    sleep 2
  done
  bp_why="the write was accepted but the pending value reads ${p:-nothing}"
  return 1
}
# bios_prove_active <value>: the active value reads <value> within T_ACTIVE (status 0), else 1 (pa_last = the last read).
bios_prove_active() {
  local t0=$(bios_now)
  pa_last=""
  while :; do
    pa_last=$(bios_get active)
    [[ $pa_last == $1 ]] && return 0
    (( $(bios_now) - t0 >= T_ACTIVE )) && return 1
    psleep $T_ACTIVE_POLL   # in T_PIECE pieces: a Stop's trap runs between them
  done
}

# ----- the hardware reads of the watch -----
# hw_ctrl_read: host/hw-read.sh on dom0 (sent on stdin, as the hardware monitor runs it), parsed as hw-rules.ts parseDom0:
# the controller counts only with a slot and a Controller Status in ssacli-detail. Sets hr_ctrl (whole degrees or "-")
# and hr_slot (the slot number or "").
hw_ctrl_read() {
  local o sec="" line slot="" st="" tc=""
  hr_ctrl=- hr_slot=""
  o=$(lim $T_READ ssh $SSHO -o StrictHostKeyChecking=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 'bash -s' < $P/host/hw-read.sh 2>/dev/null) || return 0
  for line in ${(f)o}; do
    if [[ $line =~ '^### ([^ ]+) *$' ]]; then sec=$match[1]; continue; fi
    [[ $sec == ssacli-detail ]] || continue
    [[ -z $slot && $line =~ '^[[:space:]]*Slot:[[:space:]]*([0-9]+)[[:space:]]*$' ]] && slot=$match[1]
    [[ -z $slot && $line =~ ' in Slot ([0-9]+)( |$)' ]] && slot=$match[1]
    [[ -z $st && $line =~ '^[[:space:]]*Controller Status:[[:space:]]*(.+)$' ]] && st=$match[1]
    [[ -z $tc && $line =~ '^[[:space:]]*Controller Temperature \(C\):[[:space:]]*([0-9]+)[[:space:]]*$' ]] && tc=$match[1]
  done
  [[ -n $slot && -n $st ]] || return 0
  hr_slot=$(( 10#$slot ))
  [[ -n $tc ]] && hr_ctrl=$(( 10#$tc ))
  return 0
}
# hw_slot_read <slot>: the iLO slot sensor (Chassis/1/Thermal/, read with the BIOS account): the first sensor that is not
# Absent and whose name ends "PCI <slot>" (the "PCI <slot> Zone" sensor is another), CurrentReading (or ReadingCelsius); 0
# or a non-number is no reading (hw-rules.ts parseThermal). Prints the number or "-".
hw_slot_read() {
  local o
  [[ $1 == <-> ]] || { print -- -; return 0; }
  o=$(ilo_bios Chassis/1/Thermal/) || { print -- -; return 0; }
  print -r -- "$o" | /usr/bin/python3 -I -c 'import json, re, sys
try: d = json.loads(sys.stdin.read())
except Exception: d = None
out = "-"
for t in (d.get("Temperatures") if isinstance(d, dict) and isinstance(d.get("Temperatures"), list) else []):
    if not isinstance(t, dict) or (t.get("Status") or {}).get("State") == "Absent": continue
    if not re.search(r"PCI " + sys.argv[1] + r"$", str(t.get("Name", ""))): continue
    raw = t.get("CurrentReading", t.get("ReadingCelsius"))
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw != 0:
        out = str(int(raw)) if float(raw).is_integer() else str(raw)
    break
print(out)' $1 2>/dev/null || print -- -
}
# guests_missing: the guests the experiment's cycle recorded that dom0 does not list as running (names joined); empty when
# all run, or when dom0 did not answer (no conclusion from silence).
guests_missing() {
  local o u miss=""
  (( ${#watch_guests} )) || return 0
  o=$(dom0 $T_CALL 'xe vm-list power-state=running is-control-domain=false --minimal' 2>/dev/null) || return 0
  for u in $watch_guests; do [[ ",$o," == *",$u,"* ]] || miss+="${miss:+, }${vname[$u]:-$u}"; done
  print -r -- "$miss"
}

# ----- the lock hand-over (Ruling B): the broker changes the kind; the job only waits for it -----
# wait_kind <job|maintenance>: status 0 once owner.json shows holder broker-plan:<plan id> and that kind, 1 after T_KIND.
wait_kind() {
  local t0=$(bios_now) o
  while :; do
    o=$(/usr/bin/python3 -I -c 'import json, sys
try: r = json.load(open(sys.argv[1]))
except Exception: r = {}
print("yes" if r.get("holder") == "broker-plan:" + sys.argv[2] and r.get("kind") == sys.argv[3] else "no")' $LOCKF $plan_id $1 2>/dev/null)
    [[ $o == yes ]] && return 0
    (( $(bios_now) - t0 >= T_KIND )) && return 1
    sleep 1
  done
}

# psleep <seconds> [flag name]: sleep in T_PIECE pieces; returns early once the named flag (a global) is set.
psleep() {
  local n=$1 f=${2-} i
  for (( i = 0; i < n; i += T_PIECE )); do
    [[ -n $f ]] && (( ${(P)f} )) && return 0
    sleep $(( n - i < T_PIECE ? n - i : T_PIECE ))
  done
}

# ----- the cycle (lib/host-cycle.zsh, used as host-maintenance.sh reboot uses it; its state through cycle-state.py) -----
cyc_file() { print -r -- "$BIOS_DIR/$plan_id.$1.json"; }
has_step() { [[ -n $(jq -c --arg s $2 'select(.step? == $s)' $1 2>/dev/null) ]]; }
bc_step() {
  [[ -z $CYCLE_STATE ]] && return 0
  (( bc_final )) && { say "state file: not appending $1 after the cycle's final line"; return 1; }
  cycle_state_step "$@"
}
# bc_step_once <step>: append the step unless the cycle file already has it (a resume never writes a step twice)
bc_step_once() { [[ -n $CYCLE_STATE ]] && has_step $CYCLE_STATE $1 && return 0; bc_step "$@"; }
bc_final_step() { bc_step "$@" || say "WARNING the cycle's final line could not be written"; bc_final=1; }
bc_reset() {
  CYCLE_STATE="" bc_final=0 bc_code="" bc_detail="" bc_warn="" resumed=0 rec_epoch=""
  down_uuids=() g_down=0 rebooting=0 ap_changed=0 ap_restore_failed=0 ap_prior="" cyc_phase=before
}
# bc_ap_restore: the autopilot back on if this cycle switched it off (a resumed cycle only through resume_ap_gate)
bc_ap_restore() {
  (( resumed )) && resume_ap_gate
  cycle_autopilot_restore
  (( ap_restore_failed )) && bc_warn+="autopilot: it could not be switched back on (autopilot-ctl.sh on); "
  return 0
}
# bc_end_before <code> <detail>: a cycle that ended before its reboot, guests already back: final line (stopped or
# failed, guests_held false), autopilot restored, bc_code/bc_detail set.
bc_end_before() {
  g_down=0
  if [[ $1 == stopped ]]; then bc_final_step stopped guests_held=0; else bc_final_step failed guests_held=0; fi
  bc_ap_restore
  bc_code=$1 bc_detail=$2
}
# Return codes of bc_fresh and bc_resume:
#   0 the host rebooted and came back; XO and host-health passed; guests started (address/Arc failures in bc_warn)
#   1 the cycle ended before the reboot; guests are back (bc_code: a cycle code, stopped or resumed)
#   2 the host went down and did not come back (or dom0 never answered on a resume): guests NOT started, autopilot left off
#   3 the host came back but XO or host-health failed (bc_code xo|health); guests were started
#   4 the cycle's state file could not be read (nothing was done)
bc_fresh() {
  local tag=$1 rc
  bc_reset
  step_line cycle-begin "$tag"
  cycle_record_guests || { bc_code=$CYCLE_CODE bc_detail="$CYCLE_DETAIL; nothing was shut down"; return 1; }
  (( stop_req )) && { bc_code=stopped bc_detail="stop requested before any guest went down; nothing was shut down"; return 1; }
  cycle_autopilot_off || { bc_code=autopilot bc_detail="the autopilot switch could not be read or switched off; nothing was shut down"; return 1; }
  CYCLE_STATE=$(cyc_file $tag)
  cycle_state_init maintenance reboot $plan_id || { CYCLE_STATE=""; cycle_autopilot_restore; bc_code=state bc_detail="the cycle's state file could not be created; nothing was shut down"; return 1; }
  cycle_state_run || { bc_end_before state "the cycle's run line could not be written; nothing was shut down"; return 1; }
  (( stop_req )) && { bc_end_before stopped "stop requested before any guest went down; nothing was shut down"; return 1; }
  g_down=1
  cycle_guests_down; rc=$?
  case $rc in
    0) ;;
    1) bc_end_before guest-halt "$CYCLE_DETAIL; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"; return 1 ;;
    2) bc_end_before stopped "stop requested while shutting the guests down; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"; return 1 ;;
    *) bc_end_before running-vm "$CYCLE_DETAIL; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"; return 1 ;;
  esac
  bc_step guests_down || { cycle_bring_back; bc_end_before state "the guests_down step could not be written: the host was not touched, the guests were started again"; return 1; }
  # The phase changes FIRST, then the last before-check: a Stop from here on finishes the cycle (stop_late).
  cyc_phase=finishing
  if (( stop_req )); then
    cyc_phase=before; stop_req=0; cycle_bring_back
    bc_end_before stopped "stop requested before the host went down; the guests were started again${back_missing:+; not back: $back_missing}"; return 1
  fi
  cycle_host_reboot_send
  bc_reboot_wait || return $?
  bc_after_boot
}
# bc_reboot_wait: a new dom0 boot id (0); the host never rebooted: guests back (1, reboot); dom0 gone (2, dom0-timeout)
bc_reboot_wait() {
  local rc
  cycle_wait_boot $boot0 $T_DOM0_BACK; rc=$?
  case $rc in
    0)  return 0 ;;
    10) cyc_phase=before; stop_req=0; cycle_bring_back
        bc_end_before reboot "the host did not reboot (same dom0 boot id after ${T_DOM0_BACK} s); host enabled again; the guests were started again${back_missing:+; not back: $back_missing}"
        return 1 ;;
    *)  bc_final_step failed guests_held=1; ap_changed=0
        bc_code=dom0-timeout bc_detail="dom0 did not come back with a new boot id within ${T_DOM0_BACK} s; the guests were NOT started; autopilot left off; check the host from the iLO"
        return 2 ;;
  esac
}
# bc_after_boot: dom0 is back with a new boot id: XO, host_back, host-health, the guests, the checks, the autopilot.
bc_after_boot() {
  local health_ok=1 m
  rebooting=0
  if ! cycle_wait_xo; then
    stop_req=0; cycle_bring_back; g_down=0
    # rc=3 marks "ended after the reboot with a failed check" (XO here, host-health below) in the cycle file itself, so a
    # resume of the finished cycle backs out as this run does (final review item 5); an address or Arc miss carries no rc.
    bc_final_step failed guests_held=0 rc=3; bc_ap_restore
    bc_code=xo bc_detail="$CYCLE_DETAIL; the guests were started from dom0${back_missing:+; not back: $back_missing}"
    return 3
  fi
  bc_step_once host_back || say "WARNING the host_back step could not be written (the cycle goes on)"
  say "XO API answering; host-health until all PASS (at most ${T_HEALTH} s)"
  cycle_health_wait || health_ok=0
  (( health_ok )) && say "host-health: all PASS"
  cycle_guests_up; m=$?
  g_down=0
  bc_step_once guests_up || say "WARNING the guests_up step could not be written"
  (( m & 1 )) && bc_warn+="addresses: not back with an address: $back_missing; "
  (( m & 2 )) && bc_warn+="arc: Azure Arc not Connected after ${T_ARC} s on $arc_bad; "
  if (( ! health_ok )); then
    bc_final_step failed guests_held=0 rc=3; bc_ap_restore
    bc_code=health bc_detail="host-health.sh did not pass within ${T_HEALTH} s after the reboot (the guests were started)"
    return 3
  fi
  (( m == 0 )) && { bc_step_once checks_ok || say "WARNING the checks_ok step could not be written"; }
  bc_ap_restore
  if (( m == 0 )); then bc_final_step done; else bc_final_step failed guests_held=0; fi
  [[ -n $bc_warn ]] && say "WARNING after the cycle: ${bc_warn%; }"
  return 0
}
# state_peek, rec_epoch_of and resume_ap_gate: lib/host-cycle.zsh (shared with host-maintenance.sh).
# bc_resume <tag>: go on with a cycle whose job died (same return codes as bc_fresh). A cycle whose final line is already
# written is classified from the file: done -> 0; guests held -> 2; the host rebooted (a host_rebooting or host_back step,
# or dom0 answering with another boot id than the recorded one: the XO-failed ending writes no host_back) -> 0; else -> 1
# (dom0 on the recorded boot id, or silent with no reboot step: the cycle ended before its reboot).
bc_resume() {
  local f=$(cyc_file $1) pk
  local -a w
  bc_reset
  pk=$(state_peek $f); w=(${=pk})
  [[ $w[1] == ok && ${#w} == 5 && $w[2] == maintenance && $w[3] == reboot ]] || { bc_code=state bc_detail="the cycle's state file ($1) cannot be read or is not a reboot cycle: not continuing blind"; return 4; }
  if [[ $w[5] == 1 ]]; then
    # Final review item 5: the finished cycle's recorded guests (run_uuids, vname) are this run's too, so the watch that may
    # follow checks that they stay up (watch_guests). Loaded for the names only: everything a load would let this run act
    # on (the file as CYCLE_STATE, the autopilot flag, guests down, rebooting) is cleared again, and no step is ever
    # appended to a finished file (bc_final).
    if cycle_state_load $f >/dev/null 2>&1; then
      CYCLE_STATE="" ap_changed=0 down_uuids=() rebooting=0 g_down=0 bc_final=1
    else
      say "WARNING the $1 cycle's guests could not be read again: the watch cannot tell if they go down"
    fi
    # Every return-0 path below means the host went down: a Stop from now on is a late one (review round 2, item 1).
    [[ $w[4] == done ]] && { cyc_phase=finishing; say "the $1 cycle had already finished"; return 0; }
    if [[ -n $(jq -c 'select(.guests_held? == true)' $f 2>/dev/null) ]]; then
      bc_code=dom0-timeout bc_detail="the $1 cycle had ended with the guests held down (the host did not come back)"; return 2
    fi
    # Ended after its reboot with XO or host-health failed (rc=3 on the final line, as bc_after_boot writes it): the same
    # outcome as that run's (3: the experiment backs out, reason checks), never a watch on a host that failed its checks.
    if [[ -n $(jq -c 'select(.step? == "failed" and .rc? == 3)' $f 2>/dev/null) ]]; then
      cyc_phase=finishing
      if has_step $f host_back; then bc_code=health bc_detail="the $1 cycle had ended with host-health failing after the reboot"
      else bc_code=xo bc_detail="the $1 cycle had ended with the XO API not answering after the reboot"; fi
      say "the $1 cycle had ended after the reboot with a failed check ($bc_code)"
      return 3
    fi
    local b0 bn o
    b0=$(head -1 $f | jq -r '.boot0 // ""' 2>/dev/null)
    o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID '); bn=${o#BOOTID }
    if has_step $f host_rebooting || has_step $f host_back || [[ $bn =~ '^[0-9a-f-]{36}$' && -n $b0 && $bn != $b0 ]]; then
      cyc_phase=finishing; say "the $1 cycle had ended after the host rebooted: going on"; return 0
    fi
    bc_code=resumed bc_detail="the $1 cycle had ended before the host went down; the host was not touched"
    return 1
  fi
  cycle_state_load $f || { CYCLE_STATE=""; ap_changed=0; down_uuids=(); bc_code=state bc_detail="the cycle's state file could not be loaded"; return 4; }
  resumed=1 g_down=1
  rec_epoch=$(rec_epoch_of $f)
  case $cs_last in
    recorded|guests_down) cyc_phase=before; rebooting=1 ;;
    *)                    cyc_phase=finishing ;;
  esac
  cycle_state_run || say "WARNING this run's line could not be written to the cycle's state file (going on)"
  say "resuming the $1 cycle of plan $plan_id from the step $cs_last"
  case $cs_last in
    recorded|guests_down) bc_resume_backout; return $? ;;
    host_rebooting)       bc_reboot_wait || return $?; bc_after_boot; return $? ;;
    host_back|guests_up)  bc_after_boot; return $? ;;
    checks_ok)            rebooting=0 g_down=0; bc_ap_restore; bc_final_step done; return 0 ;;
  esac
  bc_code=state bc_detail="the cycle's last step ($cs_last) is not one a reboot cycle resumes from"
  return 4
}
# bc_resume_backout: the cycle died before its power action was proven (recorded or guests_down). Never SENDS a power
# action (host-maintenance.sh maint_resume_backout's rule): dom0 silent after guests_down = the reboot is in flight (wait
# for it); a NEW boot id = it landed (on as after host_back); the OLD id with the host enabled = it was never sent: host
# enabled, the guests started again (1, resumed); nothing within T_DOM0_BACK = nothing started (2).
# Not shared with host-maintenance.sh's maint_resume_backout / maint_resume_inflight on purpose (Task 3 review item 4):
# those end the job themselves (maint_finish with MAINT_* lines and pushes) and interleave the power-off mode's iLO reads
# inside the same wait loop; this job has only the reboot mode and needs a return code so it can go on (watch or back-out).
# Lifting a common core would mean restructuring maint_resume_backout's loop, a tested live path, for no behaviour gain.
# The rules are the same (never send a power action on resume; old boot id + host enabled = never sent; new id = landed).
bc_resume_backout() {
  local o b t0=$SECONDS en stopped
  say "the cycle stopped before its power action was proven: waiting for dom0 (at most ${T_DOM0_BACK} s)"
  while :; do
    o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
    b=${o#BOOTID }
    [[ $b =~ '^[0-9a-f-]{36}$' ]] && break
    [[ $cs_last == guests_down ]] && { bc_inflight "dom0 does not answer after guests_down"; return $?; }
    if (( SECONDS - t0 >= T_DOM0_BACK )); then
      bc_final_step failed guests_held=1; ap_changed=0
      bc_code=resumed bc_detail="dom0 did not answer; guests not started; autopilot left off"
      return 2
    fi
    sleep 15
  done
  if [[ $b != $boot0 ]]; then
    say "dom0 answers with a NEW boot id: the host went down and came back without being checked; going on as after host_back"
    cyc_phase=finishing
    (( stop_req )) && { stop_req=0 stop_late=1; say "stop requested after the host went down: finishing the cycle"; }
    bc_after_boot; return $?
  fi
  if [[ $cs_last == guests_down ]]; then
    en=$(dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-param-get uuid=$h param-name=enabled' 2>/dev/null | tr -cd 'a-z')
    [[ $en == true ]] || { bc_inflight "dom0 answers on its old boot id but the host reads disabled (${en:-no answer})"; return $?; }
  fi
  rebooting=0
  dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-enable uuid=$h' >/dev/null 2>&1 || say "WARNING xe host-enable failed"
  down_uuids=($run_uuids)
  stopped=$stop_req; stop_req=0
  cycle_bring_back
  if (( stopped )); then
    bc_end_before stopped "stop requested while the resumed job backed out; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"
  else
    bc_end_before resumed "the job was interrupted before the host went down; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"
  fi
  return 1
}
bc_inflight() {
  say "resumed with the reboot probably sent ($1): no host-enable, no guest start until the host is proven"
  cyc_phase=finishing
  (( stop_req )) && { stop_req=0 stop_late=1; say "stop requested after the host went down: finishing the cycle"; }
  bc_reboot_wait || return $?
  bc_after_boot
}

# ----- the end -----
# bios_finish <ok|backed|failed> [<code> <detail>]: phase done with the final line recorded, the records, the push, then
# the last line, then exit (0 only for ok). Never call it inside $( ).
bios_finish() {
  ending=1
  local kind=$1 code=${2:-} detail=${3:-} q=""
  case $kind in
    ok)     fin_line="BIOS_OK $setting $value" fin_code=0 ;;
    backed) fin_line="BIOS_BACKED_OUT $setting $value -> $previous ($bo_reason)" fin_code=1 ;;
    *)      detail=${${detail//[[:cntrl:]]/ }[1,400]}
            fin_line="BIOS_FAILED ${code:-aborted} $detail" fin_code=1 ;;
  esac
  [[ $phase == (gate|done) ]] || { phase=done; bs_save || say "WARNING the final line could not be recorded in the state file"; }
  case $kind in
    ok)     bios_log OK "the watch passed; $value stays active"
            bios_changes "kept: $value active, the watch passed"
            push "BIOS experiment done: $setting $value kept" ;;
    backed) in_quiet && q=" (inside quiet hours)"
            bios_log "BACKED OUT" "reason $bo_reason; $previous active again$q${detail:+; $detail}"
            bios_changes "backed out ($bo_reason): $previous active again$q"
            push "BIOS experiment backed out ($bo_reason): $setting $previous active again$q" ;;
    *)      bios_log FAILED "${code:-aborted}: $detail"
            bios_changes "FAILED ${code:-aborted}: $detail"
            push -e "BIOS experiment FAILED: ${code:-aborted}${pr_note:+; $pr_note}" ;;
  esac
  final_done=1
  print -r -- "$fin_line"
  exit $fin_code
}
# gate_refuse <code> <detail>: a refusal before anything changed: no state file, no push, the LOG line and the final line.
gate_refuse() {
  phase=gate
  bios_log REFUSED "$1: $2; nothing was changed"
  final_done=1 ending=1
  print -r -- "BIOS_FAILED $1 ${${2//[[:cntrl:]]/ }[1,360]}; nothing was changed"
  exit 1
}
# refuse <code> <detail>: the final line only, for refusals before anything is read (arguments, dry-run switch, lock).
refuse() { final_done=1; local d=${2//[[:cntrl:]]/ }; print -r -- "BIOS_FAILED $1 ${d[1,400]}"; exit 1; }

# prev_restore: best effort, set the previous value pending again (bios_set_pending is idempotent). Prints one fragment
# for the final detail and sets pr_note for the failed push (Task 3 review items 2 and 3).
pr_note=""
prev_restore() {
  if bios_set_pending $previous; then
    pr_note="the previous value is pending for the next reboot"
    print -r -- "the previous value $previous was set pending again (it applies at the next reboot)"
  else
    pr_note="the previous value could NOT be set pending"
    print -r -- "WARNING the previous value $previous could not be set pending ($bp_why): $value may stay or become active; set $previous back by hand"
  fi
}
# revert_and_fail <code> <detail>: an experiment that ended before its reboot: the previous value is set pending again
# (the experiment must never wait for the next unrelated reboot), then BIOS_FAILED <code>.
revert_and_fail() {
  local code=$1 detail=$2
  local note
  if (( patched )); then
    note=$(prev_restore)
    [[ $note == WARNING* ]] && pr_note="the previous value could NOT be set pending" || { pr_note="the previous value is pending again"; step_line patched "$previous (the experiment's write undone)"; }
    detail+="; $note"
  fi
  bios_finish failed $code "$detail"
}

# ----- the back-out (phase backout: the experiment is never applied again) -----
backout() {
  local reason=$1 detail=${2:-} q=""
  phase=backout bo_reason=$reason stop_watch=0 stop_req=0 stop_late=0
  bs_save || say "WARNING the back-out could not be recorded in the state file (it goes on)"
  in_quiet && q=" (inside quiet hours: a back-out runs at any hour, Ruling D)"
  say "backing out: $reason${detail:+ ($detail)}$q"
  bios_log "BACK-OUT" "reason $reason${detail:+: $detail}$q"
  push -e "BIOS experiment: backing out ($reason)"
  backout_run
}
# backout_run: also the resume entry of phase backout.
backout_run() {
  local rc act t0 a1 waited=0 tag
  # 1. the previous value pending (it applies at the next boot; a PATCH restarts nothing)
  if (( ! bo_patched )); then
    bios_set_pending $previous || bios_finish failed backout-patch "the previous value $previous could not be set pending ($bp_why); the host may still be on $value; set it back by hand (never with this job's account widened)"
    bo_patched=1
    bs_save || say "WARNING the back-out's write could not be recorded (it goes on)"
    step_line patched "$previous (back-out)"
  fi
  # 2. never a host cycle while an overheat episode (A1) is open. Only a back-out that starts in the watch waits under a job
  #    lock (the monitor can act, A1b included); one that starts from the experiment phase or a resume waits under the
  #    maintenance lock, where the monitor refuses to act, so an episode cannot normally open then (one left open from
  #    before still holds the cycle back).
  t0=$(bios_now)
  while :; do
    a1=$(bios_a1_state $A1F)
    [[ $a1 == unreadable ]] && say "WARNING the hardware monitor's state cannot be read: the back-out does not wait on it"
    [[ $a1 == open ]] || break
    if (( ! waited )); then waited=1; step_line a1-wait "an overheat episode (A1) is open: the back-out cycle waits for it to close (at most $(( T_A1WAIT / 60 )) min)"; fi
    (( $(bios_now) - t0 >= T_A1WAIT )) &&
      bios_finish failed backout-a1 "an overheat episode (A1) stayed open for $(( T_A1WAIT / 60 )) min: the back-out cycle was not started; the previous value $previous is pending (it applies at the next reboot)"
    say "waiting for the overheat episode (A1) to close before the back-out cycle"
    psleep $T_A1POLL
  done
  (( waited )) && say "the overheat episode (A1) is closed: the back-out cycle may start"
  # 3. the lock back to a maintenance lock (the hardware monitor then refuses to act during the cycle)
  step_line backout-begin "$bo_reason"
  wait_kind maintenance || say "WARNING the lock did not change back to a maintenance lock within ${T_KIND} s: the back-out goes on (the safe direction)"
  # 4. the cycle: resume this attempt's file if it is open; otherwise, unless the previous value is already active, a new one
  tag=backout-$bo_attempt
  rc=-1
  if (( bo_attempt > 0 )) && [[ -e $(cyc_file $tag) ]]; then
    bc_resume $tag; rc=$?
    if (( rc == 1 )); then say "the interrupted back-out cycle ended before the reboot: starting it again"; rc=-1; fi
  fi
  if (( rc == -1 )); then
    act=$(bios_get active)
    if [[ $act == $previous ]]; then
      say "the previous value $previous is already active: no reboot needed"
      bios_finish backed "" "no reboot was needed (the experimental value never became active)"
    fi
    (( bo_attempt >= 3 )) && bios_finish failed backout-cycle "three back-out cycles were started without success; the previous value $previous is pending"
    bo_attempt=$(( bo_attempt + 1 )) tag=backout-$bo_attempt
    bs_save || say "WARNING the back-out attempt could not be recorded (it goes on)"
    bc_fresh $tag; rc=$?
  fi
  case $rc in
    0|3) ;;
    2)   bios_finish failed backout-$bc_code "$bc_detail; the previous value $previous is pending and applies when the host comes back" ;;
    4)   bios_finish failed backout-state "$bc_detail; the previous value $previous is pending" ;;
    *)   bios_finish failed backout-$bc_code "$bc_detail; the host still runs $value; the previous value $previous is pending (it applies at the next reboot)" ;;
  esac
  if ! bios_prove_active $previous; then
    bios_finish failed backout-not-active "after the back-out's reboot the active value reads ${pa_last:-nothing}, not $previous"
  fi
  step_line active "$previous"
  if (( rc == 3 )) || [[ -n $bc_warn ]]; then
    say "WARNING the back-out's cycle did not pass every check: ${bc_code:+$bc_code: $bc_detail; }${bc_warn%; }"
    push -e "BIOS back-out done but checks failed: ${bc_code:-addresses or arc}"
  fi
  bios_finish backed "" ""
}

# ----- the watch (phase watch) -----
watch_run() {
  local now at v a1 miss c s warned_a1=0
  # A late Stop noted before the phase became watch counts as a Stop in the watch (Task 3 review item 1).
  (( stop_late || stop_req )) && { stop_watch=1; stop_late=0; stop_req=0; }
  phase=watch watch_started=$(bios_now)
  bs_save || say "WARNING the watch could not be recorded in the state file (it goes on)"
  step_line watch-begin "$R_WATCH min; the lock becomes a job lock so the hardware monitor can act"
  wait_kind job || backout lock "the lock did not become a job lock within ${T_KIND} s: no watch without the hardware monitor"
  watch_started=$(bios_now)
  bs_save || say "WARNING the watch's start could not be recorded (it goes on)"
  bios_log WATCH "$value active; watching for $R_WATCH min (controller >= $R_CTRL C or slot >= $R_SLOT C on $R_CONS readings, or blind for $R_BLIND min: back out)"
  say "watching for $R_WATCH min: a sample every ${T_SAMPLE} s"
  BR_AT=() BR_CTRL=() BR_SLOT=()
  while :; do
    now=$(bios_now)
    (( now - watch_started >= R_WATCH * 60 )) && break
    (( stop_watch )) && backout stop "the owner's Stop during the watch"
    a1=$(bios_a1_state $A1F)
    [[ $a1 == open ]] && backout a1 "the hardware monitor opened an overheat episode (A1)"
    [[ $a1 == unreadable ]] && (( ! warned_a1 )) && { warned_a1=1; say "WARNING the hardware monitor's state cannot be read (the watch goes on; the rule still applies)"; }
    hw_ctrl_read
    c=$hr_ctrl
    [[ -n $hr_slot && $hr_slot != $ctrl_slot ]] && say "WARNING ssacli now reports the controller in slot $hr_slot (the slot sensor read stays on slot $ctrl_slot)"
    s=$(hw_slot_read $ctrl_slot)
    at=$(bios_now)
    print -r -- "READING $at $c $s"
    BR_AT+=$at BR_CTRL+=$c BR_SLOT+=$s
    v=$(bios_rule $at $watch_started $R_CTRL $R_SLOT $R_CONS $R_BLIND)
    case $v in
      ctrl\ *) backout ctrl "controller at or over $R_CTRL C on $R_CONS readings in a row (highest ${v#ctrl } C)" ;;
      slot\ *) backout slot "slot sensor at or over $R_SLOT C on $R_CONS readings in a row (highest ${v#slot } C)" ;;
      blind)   backout blind "no usable controller or slot reading for $R_BLIND min" ;;
    esac
    miss=$(guests_missing)
    if [[ -n $miss ]]; then
      # An open A1 record makes it the monitor's overheat action; otherwise someone or something else took them down.
      [[ $(bios_a1_state $A1F) == open ]] && backout a1 "guests went down during an overheat episode (A1): $miss"
      backout guests "guests went down without this job: $miss"
    fi
    (( stop_watch )) && backout stop "the owner's Stop during the watch"
    psleep $T_SAMPLE stop_watch
  done
  step_line watch-end "$R_WATCH min passed within the rule (${#BR_AT} samples)"
  bios_finish ok
}

# ----- the experiment after its cycle -----
# exp_after_cycle <bc rc>: the outcome table's experiment rows.
exp_after_cycle() {
  local note
  case $1 in
    0) ;;
    1) if [[ $bc_code == stopped ]]; then revert_and_fail stopped "$bc_detail"; else revert_and_fail $bc_code "$bc_detail"; fi ;;
    2) note=$(prev_restore); [[ $note == WARNING* ]] && pr_note="the previous value could NOT be set pending" || pr_note="the previous value is pending for the next reboot"
       bios_finish failed $bc_code "$bc_detail; $note" ;;
    3) say "WARNING the experiment's cycle failed a check after the reboot ($bc_code: $bc_detail): backing out"
       backout checks "$bc_code after the experiment's reboot" ;;
    *) note=$(prev_restore); [[ $note == WARNING* ]] && pr_note="the previous value could NOT be set pending" || pr_note="the previous value is pending for the next reboot"
       bios_finish failed state "$bc_detail; $note" ;;
  esac
  # From here the host has rebooted (rc 0): any Stop, early or late, now means "back out" (review round 2, item 1)
  cyc_phase=finishing
  (( stop_req )) && { stop_req=0; stop_late=1; }
  (( stop_late )) && backout stop "the owner's Stop during the experiment's cycle (after the reboot was sent)"
  if ! bios_prove_active $value; then backout not-active "after the reboot the active value reads ${pa_last:-nothing}, not $value"; fi
  # A Stop that came during the prove-active polls (stop_late: the cycle's phase was still "finishing") backs out too
  (( stop_late || stop_req )) && backout stop "the owner's Stop after the experiment's reboot"
  step_line active "$value"
  watch_guests=($run_uuids)
  # Final review item 4: a RESUMED job that reaches the watch from the experiment phase gets Ruling F's late test too (a full
  # window plus a back-out cycle must end before 21:30); a fresh run was already gated by the broker's start rule.
  if (( job_resumed )) && bios_too_late $(bios_now) $BUDGET_S $R_WATCH; then
    backout late "a full watch plus a back-out cycle could no longer end before 21:30"
  fi
  watch_run
}

# ----- signals -----
on_exit() {
  local rc=$?
  (( $+functions[cycle_tmp_cleanup] )) && cycle_tmp_cleanup
  (( final_done )) && return
  in_exit=1
  exec 1>&${job_out:-1} 2>&1
  if (( ext_term )); then
    final_done=1
    say "terminated from outside: no final line; the state files stay as they are and the same command resumes the job"
    exit 143
  fi
  if [[ $phase == experiment && $cyc_phase == before ]] && (( g_down && ! rebooting )); then
    stop_req=0; cycle_bring_back; g_down=0
    [[ -n $CYCLE_STATE ]] && (( ! bc_final )) && bc_final_step failed guests_held=0
    revert_and_fail aborted "the script stopped unexpectedly (exit $rc) before the reboot; the guests were started again"
  fi
  # Anywhere else with the experiment written and no back-out write yet (after the reboot, in the watch): best effort, the
  # previous value pending, so the next reboot does not keep $value with nobody watching (Task 3 review item 3).
  local note=""
  if [[ $phase == (experiment|watch|backout) ]] && (( patched && ! bo_patched )); then
    note=$(prev_restore); [[ $note == WARNING* ]] && pr_note="the previous value could NOT be set pending" || pr_note="the previous value is pending for the next reboot"
  fi
  bios_finish failed aborted "the script stopped unexpectedly (exit $rc) in phase $phase; look at the host: it may run $value with nobody watching${note:+; $note}"
}
job_out=1; exec {job_out}>&1
trap on_exit EXIT
# The owner's Stop is SIGUSR1 (as host-maintenance.sh): noted by phase, acted on at the next safe point. The line goes to a
# copy of the job's real stdout (a trap can run inside a function whose output is redirected).
bios_trap() {
  (( final_done )) && return 0
  case $phase in
    gate)       stop_req=1; say "stop requested: nothing has changed yet; ending before the first change" >&$job_out ;;
    experiment) if [[ $cyc_phase == before ]]; then
                  stop_req=1; say "stop requested: stopping at the next safe point (guests already down are started again, the previous value set pending again)" >&$job_out
                else
                  stop_late=1; say "stop requested after the host went down: finishing the cycle, then backing out" >&$job_out
                fi ;;
    watch)      stop_watch=1; say "stop requested during the watch: backing out now" >&$job_out ;;
    backout)    step_line stop-refused "the back-out is under way and finishes (a half back-out is worse than a finished one)" >&$job_out ;;
  esac
  return 0
}
TRAPUSR1() { bios_trap; return 0; }
bios_ext() {
  (( final_done || ending )) && return 0
  (( in_exit )) && return 0
  ext_term=1; exit 143
}
TRAPTERM() { bios_ext; return 0; }
TRAPHUP()  { bios_ext; return 0; }
TRAPINT()  { bios_ext; return 0; }

# ================= the arguments =================
(( hc_missing )) && refuse args "lib/host-cycle.zsh or lib/bios-lib.zsh is missing or did not load"
[[ -z ${HOSTBIOS_DRYRUN-} || $HOSTBIOS_DRYRUN == 1 ]] || refuse args "HOSTBIOS_DRYRUN must be exactly 1 (a dry run) or unset; nothing was run"
(( $# == 3 )) || refuse args "usage: bios-apply.sh <setting> <value> <plan id>"
[[ $1 =~ $BIOS_VALUE_RE && $2 =~ $BIOS_VALUE_RE ]] || refuse args "the setting or the value is not plain letters and digits"
[[ $3 =~ '^p-[a-z0-9]{10,40}$' ]] || refuse args "the plan id is not p-<10 to 40 lower-case letters or digits>"
setting=$1 value=$2 plan_id=$3
JSF=$BIOS_DIR/$plan_id.state.json
cat_out=$(bios_cat_read $P/bios-catalogue.json $setting) || refuse args "${${cat_out#ERROR }:-the catalogue cannot be read}"
for l in ${(f)cat_out}; do
  case $l in
    VALUES\ *) VALUES=(${=l#VALUES }) ;;
    RULE\ *)   rl=(${=l#RULE }); R_WATCH=$rl[1] R_CTRL=$rl[2] R_SLOT=$rl[3] R_CONS=$rl[4] R_BLIND=$rl[5] ;;
  esac
done
[[ -n $R_BLIND ]] || refuse args "the catalogue's back-out rule could not be read"
(( ${VALUES[(Ie)$value]} )) || refuse args "$value is not one of the catalogue's values for $setting (${(j:, :)VALUES})"
CYCLE_ACTOR="bios-apply.sh (broker job, $plan_id)" CYCLE_WHAT="BIOS experiment"

# ================= the dry run (reads only) =================
if (( DRY )); then
  say "DRY host_bios $setting -> $value for plan $plan_id: reads only; nothing is written, nothing is rebooted"
  a1=$(bios_a1_state $A1F)
  say "DRY the hardware monitor's overheat episode (A1): $a1$( [[ $a1 == (none|closed) ]] || print ': a live run would refuse')"
  act=$(bios_get active); pend=$(bios_get pending)
  say "DRY read with the BIOS account: active ${act:-unreadable}, pending ${pend:-unreadable}"
  if [[ -z $act || -z $pend ]]; then say "DRY a live run would refuse: the BIOS cannot be read"
  elif [[ $pend != $act ]]; then say "DRY a live run would refuse: a change is already pending ($pend)"
  elif [[ $act == $value ]]; then say "DRY a live run would refuse: $value is already active"
  else say "DRY a live run would set $value pending (previous $act), reboot the host cleanly, prove $value active and watch for $R_WATCH min"; fi
  say "DRY the watch: a sample every ${T_SAMPLE} s; back out when the controller is at or over $R_CTRL C or the slot sensor at or over $R_SLOT C on $R_CONS readings in a row, or nothing usable for $R_BLIND min"
  say "DRY a back-out sets the previous value pending, waits for an open overheat episode to close, then a second clean reboot; it runs at any hour"
  final_done=1
  print -r -- "BIOS_DRYRUN $setting $value nothing changed"
  exit 0
fi

# ================= the lock, site.conf =================
lock_ok=0; lock_why=$(ops_lock_mine "$plan_id" $PPID maintenance) && lock_ok=1
(( lock_ok )) || refuse lock "${lock_why:-ops lock unreadable}: a live BIOS experiment runs only as the broker's job of an owner-approved host_bios plan (use HOSTBIOS_DRYRUN=1 for a dry run); nothing was changed"
source $here/site.sh >/dev/null 2>&1 || refuse site "site.conf could not be read (scripts/site.sh); nothing was changed"

# ================= resume: this plan's state file exists =================
if [[ -e $JSF || -L $JSF ]]; then
  bs_load || { phase=gate; final_done=1; push -e "BIOS experiment FAILED: state"; print -r -- "BIOS_FAILED state the job's state file cannot be read: not continuing blind; look at the host and the BIOS by hand"; exit 1; }
  if [[ $phase == done ]]; then
    final_done=1
    say "this plan's job already ended; its final line follows"
    print -r -- "$fin_line"
    exit $fin_code
  fi
  job_resumed=1
  bios_log RESUMED "the job was resumed in phase $phase (its earlier run is gone)"
  say "resuming the BIOS experiment of plan $plan_id in phase $phase"
  case $phase in
    experiment)
      if (( ! patched )); then
        # The write may or may not have landed (an unreadable pending value proves nothing): always set the previous
        # value pending (idempotent), never the experiment's.
        patched=1
        revert_and_fail resumed "the job was interrupted before the experiment's write was recorded; no guest or host action was taken"
      fi
      [[ -e $(cyc_file experiment) ]] || revert_and_fail resumed "the job was interrupted before the experiment's cycle began; the host was not touched"
      bc_resume experiment; rc=$?
      exp_after_cycle $rc ;;
    watch)
      # The guests of the experiment's cycle, for the A1 check (read only; nothing is appended to that file).
      cycle_state_load $(cyc_file experiment) >/dev/null 2>&1 && watch_guests=($run_uuids)
      CYCLE_STATE="" ap_changed=0 down_uuids=() rebooting=0 g_down=0
      if bios_too_late $(bios_now) $BUDGET_S $R_WATCH; then
        backout late "a full watch plus a back-out cycle could no longer end before 21:30"
      fi
      act=$(bios_get active); pend=$(bios_get pending)
      [[ $act == $value ]] || backout not-active "on resume the active value reads ${act:-nothing}, not $value"
      # A pending value other than the active one would apply at the next reboot unwatched: back out (review minor).
      [[ $pend == $act ]] || backout not-active "on resume the pending value reads ${pend:-nothing} while $act is active"
      say "restarting the watch from zero (Ruling F: more watching, never less)"
      watch_run ;;
    backout)
      say "the back-out goes on (reason $bo_reason); the experiment is never applied again"
      backout_run ;;
  esac
  bios_finish failed aborted "the resume returned without a result"
fi

# ================= the gates (nothing changes before they pass) =================
(( stop_req )) && gate_refuse stopped "stop requested before the first change"
a1=$(bios_a1_state $A1F)
[[ $a1 == (none|closed) ]] || gate_refuse a1 "the hardware monitor's overheat episode (A1) is $a1: never a host cycle while one may be open"
act=$(bios_get active); pend=$(bios_get pending)
[[ -n $act && -n $pend ]] || gate_refuse gate "cannot read the BIOS (active ${act:-unreadable}, pending ${pend:-unreadable}) with the BIOS account"
[[ $pend == $act ]] || gate_refuse gate "a BIOS change is already pending ($pend while $act is active): someone else is mid-change"
[[ $act != $value ]] || gate_refuse gate "$value is already the active value"
hw_ctrl_read
[[ -n $hr_slot ]] || gate_refuse gate "the controller could not be read on dom0 (ssacli): its slot is needed to watch the slot sensor"
ctrl_slot=$hr_slot
(( stop_req )) && gate_refuse stopped "stop requested before the first change"

# ================= the experiment =================
mkdir -p -m 700 $BIOS_DIR 2>/dev/null && chmod 700 $BIOS_DIR 2>/dev/null || gate_refuse state "the folder for the state files could not be made private"
previous=$act phase=experiment patched=0
bs_save || gate_refuse state "the job's state file could not be written"
step_line previous "$previous"
bios_log STARTED "$previous active, $value to be tried; controller in slot $ctrl_slot reads $hr_ctrl C"
push "BIOS experiment started: $setting $previous -> $value; the host reboots"
(( stop_req )) && bios_finish failed stopped "stop requested before the first change; nothing was changed"
if ! bios_set_pending $value; then
  p=$(bios_get pending)
  [[ $p == $previous ]] && bios_finish failed patch "$bp_why; the pending value still reads $previous: nothing was changed"
  patched=1
  revert_and_fail patch "$bp_why (the pending value reads ${p:-nothing})"
fi
patched=1
bs_save || say "WARNING the experiment's write could not be recorded (it goes on)"
step_line patched "$value"
bc_fresh experiment; rc=$?
exp_after_cycle $rc
bios_finish failed aborted "the experiment returned without a result"
