#!/bin/zsh
# host-maintenance.sh: one whole host maintenance cycle (roadmap 2.1; design in
# docs/superpowers/specs/2026-12-11-host-maintenance-design.md, "The job"): every running guest down, the host rebooted
# or powered off, the host back, the guests back, the checks. Built on the shared library lib/host-cycle.zsh.
#
# Usage: host-maintenance.sh <reboot|poweroff> <plan id>
#        host-maintenance.sh resume <plan id>                      (the broker, after the job died: see "Resume" below)
#        host-maintenance.sh guests-up <cycle plan id> <plan id>   (the owner's 'start guests' plan: see "guests-up")
#   Run by the broker as the job of an approved host_maintenance plan (owner's Touch ID only). The broker holds the
#   operation lock with kind "maintenance" for the job's whole life (the hardware monitor then refuses to act and does
#   not count the host's silence) and releases it when this script exits: this script never takes a lock itself.
#   The broker calls the plan done ONLY on exit 0 AND a last non-empty output line of exactly
#       MAINT_OK <mode>
#   Every other ending prints, as its very last line,  MAINT_FAILED <mode> <code>: <detail>  (detail at most 400
#   characters, control characters replaced) and exits 1. NOTHING is printed after that line (the job's stdout and
#   stderr share one log, and the broker reads its last line). <mode> is the literal first argument (made printable).
#
# HOSTMAINT_DRYRUN=1 (exactly 1; any other non-empty value is refused in one line): checks the arguments, prints every
#   step it would take and ends with "MAINT_DRYRUN <mode> nothing changed" (exit 0). It reads no site.conf, calls
#   nothing (no XO, dom0, iLO, broker, Keychain or autopilot-ctl.sh), needs no lock and writes no state file or record.
#   That last line is deliberately NOT MAINT_OK, so a dry run can never complete a plan. It is the only way to run the
#   script by hand.
#
# Steps (both modes), each appended to the state file ~/.local/share/vmh000-xcpng/maintenance/<plan id>.json (JSON
# Lines, mode 600, folder 700; the only writer is lib/cycle-state.py; the broker reads it with maintenance.ts):
#   1. HOSTMAINT_DRYRUN, the arguments, the lock (the broker's maintenance lock for THIS plan, held by this script's
#      parent: plans.ts startJob's zsh -c wrapper); then site.conf (scripts/site.sh);
#   2. refuse if a state file for this plan already exists (a second run would repeat the cycle; a resume is the
#      broker's "resume <plan id>", below);
#   2b. poweroff only (final review I3): the iLO must read PowerState On with the monitor account before anything
#      changes, else MAINT_FAILED poweroff prepare (nothing changed): the power-off wait depends on that read;
#   3. cycle_record_guests: the running guests from XO (refuse if any VM is Paused or Suspended, or the XO VM,
#      SITE_XO_UUID, is not running) and dom0's boot id;
#   4. cycle_autopilot_off; then the state file's "recorded" line (guests, boot id, the autopilot's prior state) and a
#      run line (this script's pid and start time: the broker's proof that a cycle is still alive);
#   5. push "maintenance: guests shutting down"; cycle_guests_down (the others through XO, the agent gateway last but
#      one, the XO VM last from dom0; then dom0 must run no VM but the control domain); step "guests_down";
#   reboot:   6. xe host-disable + host-reboot; step "host_rebooting" (and push "host rebooting") once dom0 is seen going
#                down or back (cycle_on_gone: the effect, not the call); wait for a NEW dom0 boot id (T_DOM0_BACK);
#   poweroff: 6. xe host-disable + host-shutdown; the iLO must read PowerState Off within T_OFF (read-only monitor
#                account; the job NEVER sends an iLO power action); step "host_off"; push "host is off: safe to work on
#                it"; then wait with NO time limit for the owner to power the host on: the iLO is read every T_POLL,
#                reminders "host still off: guests are down" after T_REMIND_FIRST and every T_REMIND_EVERY after that
#                (at most T_REMIND_MAX, counted from the host_off time); every OFFWAIT_DOM0_EVERY-th poll dom0's boot id
#                is read too, and a NEW boot id counts as On (final review I3: an iLO read path that breaks after
#                host_off must not keep the guests down for ever); once the iLO reads On, a new dom0 boot id is
#                awaited, again with no time limit (one emergency push if none within T_DOM0_BACK; plan ruling 4);
#   7. (maint_back) XO's API answering (T_XO); step "host_back"; host-health.sh all PASS (T_HEALTH; after a power-off
#      with HOST_HEALTH_OFF_S = the seconds the host was off, so the SD config backup's age limit allows for it);
#      poweroff only: a health failure HOLDS the guests down (step held_unhealthy, the owner's 'start guests' plan
#      starts them later); push "host back: starting guests"; cycle_guests_up (XO first if needed, the gateway, the
#      rest in recorded order; addresses T_ADDR; Azure Arc T_ARC); step "guests_up"; step "checks_ok" when every check
#      passed; the autopilot back on if this job switched it off; final step "done"; MAINT_OK <mode>.
#   Every ending writes one final step (done, failed, held_unhealthy or stopped, with guests_held true when guests are
#   left down) and nothing after it; a LOG.md line per phase (STARTED, GUESTS DOWN, HOST OFF, HOST REBOOTING, HOST BACK,
#   then OK, FAILED, HELD or STOPPED) and, once guests_down was reached, one CHANGES.md row.
#
# Stop (SIGUSR1 from the broker's Stop; controller ruling: TERM is the Mac's shutdown, see below; noted by the trap,
# acted on at the next safe point, by phase):
#   before   (until the power action is sent; for a power-off that includes the library's LAST running-VM check: the
#            hook cycle_pre_power looks at stop_req after it and only then moves to off_wait): stop_req; guests already
#            shut are started again, the autopilot is restored, final "stopped"; no push if no guest had gone down, else
#            "maintenance stopped before the host went down: guests restarted" (plan ruling 3);
#   off_wait (power-off sent until the iLO reads On): stop_off; the wait ends at its next check (within about 5 s), final
#            "stopped" with guests_held true, the autopilot stays off, push "maintenance stopped: host is off, guests are
#            down; power on and approve 'start guests' when ready". A Stop that lands during the iLO read that returns On
#            finishes the cycle instead ("stop requested after the host came back: finishing the cycle"; ruling 6);
#   finishing (a reboot sent, or the iLO read On, and everything after): stop_late; says "stop requested after the host
#            went down: finishing the cycle" and changes nothing (plan ruling 6).
#   A resumed run honours a Stop exactly as a first run does, by the phase of the step it resumes from (the broker sends
#   a pending Stop as one USR1 once the resumed run's own run line is in the file; the phase is set before that line).
# TERM, HUP or INT (the Mac shutting down, the broker gone): the job exits at once with status 143 and the last line
#   "MAINT_FAILED <mode> aborted: terminated; the cycle stays resumable"; it writes no final state line, brings no guest
#   back, leaves the autopilot as it is and pushes nothing, so the broker resumes the cycle from the state file (whose
#   run line is written right after the recorded line, before any guest or host action). A TERM during the back-out
#   that follows an unexpected exit is only noted: the back-out finishes and the usual "aborted" last line is printed
#   (zsh does not let a trap's exit end the EXIT handler; stub case S8).
#
# Resume (host-maintenance.sh resume <plan id>; the broker, after the job's process died, e.g. the Mac restarted): the
#   lock as above (holder broker-plan:<plan id>); the plan's state file must exist, read cleanly, be a maintenance cycle
#   and not be final; otherwise MAINT_FAILED <mode> state (<mode> from the file, "resume" when it cannot be read) with no
#   host, guest or autopilot call and the file untouched. Then this run's own run line (before anything acts), and by
#   the last step (whatever step a TERM left it at):
#     recorded, guests_down: never a power action (fix round 1: after guests_down the back-out needs the old boot id,
#       the host enabled and, for a power-off, the iLO On; otherwise the action is in flight: a reboot waits for its new
#       boot id, a power-off for the iLO to read Off and then as host_off; see maint_resume_backout). Wait
#       (T_DOM0_BACK) for dom0 to answer with a boot id. None: nothing
#       is started, final failed with guests_held true, PUSH! "maintenance FAILED: resumed", "MAINT_FAILED <mode>
#       resumed: dom0 did not answer; guests not started" (probably a power-off that landed before its marker). The
#       OLD boot id: xe host-enable, every recorded guest that is halted started (XO first, the gateway, the rest), the
#       autopilot restored, push "maintenance stopped before the host went down: guests restarted", MAINT_FAILED <mode>
#       resumed (or "stopped" when a Stop came meanwhile). A NEW boot id (the power action did land, the host came back,
#       and nothing checked it): the cycle goes on as from host_back (XO, host-health with the power-off hold, the
#       guests, the checks) instead of starting guests on an unchecked host;
#     host_rebooting: wait again (a fresh T_DOM0_BACK) for a new boot id, then as host_back;
#     host_off: the power-off wait, reminders timed from the file's host_off time (overdue slots are skipped), then as
#       host_back with HOST_HEALTH_OFF_S from that time;
#     host_back: XO, host-health (after a power-off a failure holds the guests), the guests, the checks;
#     guests_up: the guests again (a running guest is not started again), the checks;
#     checks_ok: the autopilot, then done.
#   Steps already in the file are not written again (no second host_rebooting, host_back or guests_up, no second "host
#   rebooting" push). The autopilot is restored from the recorded prior state only at an ending with guests_held false,
#   only if it reads off now AND its switch file (AP_FILE) was not changed after the recorded line was written (the
#   first run switched it off BEFORE that line): a later change is the owner's, left as it is and said in one line.
#
# guests-up (host-maintenance.sh guests-up <cycle plan id> <plan id>; the owner's 'start guests' plan, host_guests_up):
#   the lock for <plan id>; the CYCLE's state file readable and its last step not done (else state); dom0 answering with
#   a boot id (else host-off); both refusals touch nothing. Then a run line and the steps go to the CYCLE's state file:
#   the recorded guests started (cycle_guests_up: XO first if halted, the gateway, the rest; a running guest is not
#   started again), addresses and Azure Arc checked (no host-health), guests_up, checks_ok, done (or failed), the
#   autopilot switched on when the recorded prior state was on. Pushes "maintenance done: all guests up" or PUSH!
#   "maintenance FAILED: <code>". Last line MAINT_OK guests-up / MAINT_FAILED guests-up <code>: … . No Stop handling
#   (the broker refuses a Stop of this verb); a TERM exits 143 with no final state line.
#
# Final-line codes: args lock site xo guests-state prepare autopilot guest-halt running-vm stopped reboot dom0-timeout
#   not-off health addresses arc state resumed host-off aborted (resumed: a resume that backed out or could not reach
#   dom0; host-off: guests-up with dom0 not answering). Several
#   check failures are named by the first one with a "+" (as firmware-apply.sh). After a power-off, a health or XO
#   failure ends MAINT_FAILED poweroff health|xo with the guests HELD (final state held_unhealthy).
#
# Pushes: the job prints lines for the broker to forward (plans.ts forwardPushes): "PUSH <text>" at normal priority,
#   "PUSH! <text>" at emergency priority. Only lines that START that way are pushes; every other line starts with the
#   time (say), so no text from a guest, dom0 or the iLO can begin a line with PUSH. Fixed texts, no address, no guest
#   name: "maintenance: guests shutting down", "host rebooting", "host is off: safe to work on it", "host still off:
#   guests are down", "host is on but dom0 is not answering: check the iLO" (!), "host back: starting guests",
#   "maintenance done: all guests up", "maintenance FAILED: <code>" (!), "host back but unhealthy: guests held down" (!),
#   "maintenance stopped: host is off, guests are down; power on and approve 'start guests' when ready", "maintenance
#   stopped before the host went down: guests restarted". None in a dry run.
#
# Autopilot: switched off before any guest goes down (if it was on) and back on ONLY at an ending with guests_held
#   false (plan ruling 7, controller rulings R-a and Task 2). Every ending that leaves guests down (held, stopped with
#   the host off, failed dom0-timeout or not-off, an abort after the power action) leaves it off and its last line ends
#   "autopilot left off": it would start the held keep-running guests; the owner's 'start guests' plan
#   (host_guests_up) restores it from the recorded prior state.
#
# Structure: the wait and back functions (maint_reboot_wait, maint_poweroff_wait, maint_back, maint_up_checks) and the
#   resume and guests-up flows (maint_resume, maint_guests_up) are defined before the argument parsing; the first run
#   (reboot, poweroff) is the top-level code after it. Globals: mode plan_id kind (first | resume | guests-up) cycle_id
#   CYCLE_STATE cyc_phase (before | off_wait | finishing) stop_req stop_off stop_late g_down (1 = guests are down and
#   not brought back) reached_down (1 = guests_down written, or a resume or guests-up acted on guests).
#
# Time limits (a hung job would hold a maintenance lock that silences the hardware monitor): every external call is
# bounded (lim() ends the whole process group; ssh ConnectTimeout/ServerAlive), every wait loop by SECONDS, except the
# power-off wait for the owner, which is unbounded on purpose (the guests stay down until the host returns; the lock
# keeps the monitor quiet meanwhile, and the reminders keep the owner told).
set -u
umask 077
zmodload zsh/datetime 2>/dev/null   # EPOCHSECONDS: the power-off time, the reminder slots
here=${0:A:h}
P=${here:h}

# ----- time limits (seconds; the pinned values of the spec: host-maintenance-test.sh checks them) -----
T_HALT=300         # one guest to reach "halted" after its clean shutdown was sent
T_SHUT=660         # one clean_shutdown call (XO waits for the guest with sync=true)
T_DOM0_BACK=1200   # dom0 answering with a new boot id after host-reboot (or after the iLO reads On)
T_XO=900           # XO's REST API answering
T_HEALTH=900       # host-health.sh all PASS
T_ADDR=600         # restarted guests running with an address
T_ARC=600          # Azure Arc Connected
T_CALL=60          # one ordinary ssh or XO call
T_OFF=600          # the iLO reading PowerState Off after host-shutdown (plan ruling 5)
T_POLL=60          # the power-off wait: one iLO read per minute
OFFWAIT_DOM0_EVERY=5   # the power-off wait: dom0's boot id is also read every 5th poll (final review I3; a count, not seconds)
T_REMIND_FIRST=7200
T_REMIND_EVERY=21600
T_REMIND_MAX=20

# ----- this job's own globals (the library's are declared when it is sourced; never redeclare one of them) -----
mode="" plan_id=""
cyc_phase=before        # before | off_wait | finishing: what a Stop means now (see the header)
stop_req=0 stop_off=0 stop_late=0
final_done=0            # the last line is written (or about to be): on_exit and the traps then do nothing
ending=0                # maint_finish has begun: a TERM no longer interrupts the ending (it would print "resumable" over it)
recorded_ok=0           # this run wrote the state file's recorded line: from then on a TERM leaves a resumable cycle
st_final=0              # a final state line was written: nothing may be appended after it (controller ruling R-b)
g_down=0                # 1 = guests are down and this job has not brought them back (= guests_held at the end)
reached_down=0          # 1 = the guests_down step was written (a CHANGES.md row at the end)
rem_next=0 rem_sent=0   # the next reminder slot (epoch) and the reminders sent or skipped so far
kind=first              # first (reboot | poweroff) | resume | guests-up
cycle_id=""             # guests-up: the cycle plan whose state file is read and appended to
resumed=0               # 1 = this run resumes a cycle (the autopilot gate of resume_ap_gate applies)
rec_epoch=""            # resume: the recorded line's time (seconds since 1970 UTC), for the autopilot gate
in_exit=0               # on_exit has begun (a TERM in its back-out still prints a last line)
fin_push=""             # a failed ending's push text instead of "maintenance FAILED: <code>" (the resume back-out)
DRY=0; [[ ${HOSTMAINT_DRYRUN:-} == 1 ]] && DRY=1   # only the exact value 1 means a dry run
# A printable copy of the first argument for every final line (the real one is matched against fixed words).
mode_safe=${${${1-}//[^a-z-]/?}[1,12]}
[[ -n $mode_safe ]] || mode_safe='?'

# The library's gone hook (cycle_wait_boot: dom0 seen going down or back with a new id; called once): the reboot's
# marker. Defined BEFORE sourcing so the library keeps it (it defines a no-op only when none exists).
cycle_on_gone() {
  [[ $mode == reboot ]] || return 0
  # A resume from host_rebooting already has the marker (and its push and LOG line): never twice.
  (( resumed )) && [[ $cs_last == host_rebooting ]] && return 0
  maint_step host_rebooting || say "WARNING the host_rebooting step could not be written (the cycle goes on)"
  push "host rebooting"
  maint_log "HOST REBOOTING" "dom0 went down after host-reboot; waiting for a new boot id"
  return 0
}
# The library's pre-power hook (cycle_host_poweroff, after its LAST running-VM check, just before host-shutdown is
# sent; Task 2 review m1): the phase stays "before" through that check, so a Stop during it sets stop_req and the
# shutdown is not sent (status 1: the library returns 2, the caller backs out). Otherwise the phase becomes off_wait
# here, at the last moment, and a Stop from now on ends the power-off wait instead.
cycle_pre_power() {
  (( stop_req )) && return 1
  cyc_phase=off_wait
  return 0
}

# The host cycle (guests down, reboot, power-off, guests up, Arc, state file). Sourcing only defines functions and
# declares its globals. Missing or cut part-way: refused below, before anything is read or changed.
hc_missing=0
if [[ -r $here/lib/host-cycle.zsh ]]; then source $here/lib/host-cycle.zsh || hc_missing=1; else hc_missing=1; fi
(( $+functions[cycle_state_load] && $+functions[cycle_bring_back] && $+functions[cycle_autopilot_restore] &&
   $+functions[cycle_host_poweroff] && $+functions[cycle_ilo_power] )) || hc_missing=1

# ----- records -----
# maint_log <PHASE> <text>: one LOG.md line (local file, not tracked; guest names may appear in <text>)
maint_log() {
  (( DRY )) && return 0
  local m="**$(date +%H:%M) Host maintenance $mode $1** (host-maintenance.sh, broker job of an approved host_maintenance plan $plan_id): $2"
  print -r -- "${m//[[:cntrl:]]/ }" | /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F) >/dev/null 2>&1 ||
    say "WARNING could not append to LOG.md"
}
# maint_changes <result>: the CHANGES.md row of a cycle that reached guests_down (pipes would split the table: replaced)
maint_changes() {
  (( DRY || ! reached_down )) && return 0
  [[ -f $P/CHANGES.md ]] || return 0
  local r=${${1//[[:cntrl:]]/ }//|//}
  print -r -- "| $(date '+%F %H:%M') (host-maintenance.sh, approved plan $plan_id) | ${SITE_HOST_NAME:-host} | Host maintenance $mode: ${r[1,300]} | None needed: the cycle restarts what it stopped; guests held down are started by the owner's 'start guests' plan (host_guests_up) |" >> $P/CHANGES.md ||
    say "WARNING could not append to CHANGES.md"
}

# ----- state file -----
# maint_step <step> [key=value…]: append a step line; refused (status 1) once a final line was written (R-b), and a
# no-op without a state file or in a dry run (the library's rule). On a writer refusal the library says why.
maint_step() {
  (( st_final )) && { say "state file: not appending $1 after the final line"; return 1; }
  cycle_state_step "$@"
}

# ----- the end -----
# maint_finish <ok|failed|held|stopped> [<code> <detail>]: the autopilot (restored unless guests are left held by a held
# or stopped ending), the final state line (done | failed | held_unhealthy | stopped, with guests_held), the records,
# the push, then the last line, then exit. Never call it inside $( ).
maint_finish() {
  ending=1
  local st=$1 code=${2:-} detail=${3:-} fstate held=$g_down keep=0
  case $st in
    ok)      fstate=done ;;
    failed)  fstate=failed ;;
    held)    fstate=held_unhealthy held=1 ;;
    stopped) fstate=stopped ;;
    *)       st=failed fstate=failed code=aborted detail="internal: unknown ending" ;;
  esac
  # Ruling 7 / R-a, widened by the controller (Task 2 rulings): the autopilot is restored ONLY when guests_held is
  # false. Any ending that leaves guests down (held, stopped with the host off, failed with dom0-timeout or not-off,
  # an abort after the power action) keeps it OFF (ap_changed=0: nothing, here or in on_exit, switches it back on), so
  # it never starts the held keep-running guests; host_guests_up restores it from the recorded prior state. A stopped
  # ending whose guests were started again (the back-out) restores it, as the spec's Stop list says.
  (( held )) && keep=1
  local sfx=""
  if (( keep )); then
    [[ $ap_prior == on ]] && say "autopilot left off: guests are held down (the owner's 'start guests' plan switches it back on)"
    ap_changed=0
  else
    (( resumed )) && resume_ap_gate
    cycle_autopilot_restore
  fi
  if [[ $st == ok ]] && (( ap_restore_failed )); then st=failed fstate=failed code=autopilot detail="the cycle finished, but the autopilot could not be switched back on"; fi
  # The last line says so whenever the autopilot stays off for held guests (the push texts are fixed). The suffix is
  # kept whole: the detail is cut to make room for it (Task 2 review m7).
  (( keep )) && [[ $ap_prior == on ]] && sfx="; autopilot left off"
  maint_step $fstate guests_held=$held || say "WARNING the final state line could not be written"
  st_final=1
  detail="${${detail//[[:cntrl:]]/ }[1,$(( 400 - ${#sfx} ))]}$sfx"
  case $st in
    ok)
      maint_log OK "${detail:-all guests back, checks passed}"
      maint_changes "done: ${detail:-all guests back, checks passed}"
      push "maintenance done: all guests up"
      final_done=1
      print -r -- "MAINT_OK $mode"
      exit 0 ;;
    held)
      maint_log HELD "$code: $detail"
      maint_changes "HELD $code: $detail"
      push -e "host back but unhealthy: guests held down" ;;
    stopped)
      maint_log STOPPED "$detail"
      maint_changes "STOPPED: $detail"
      if (( held )); then push "maintenance stopped: host is off, guests are down; power on and approve 'start guests' when ready"
      elif (( ${#down_uuids} )); then push "maintenance stopped before the host went down: guests restarted"; fi ;;
    *)
      maint_log FAILED "$code: $detail"
      maint_changes "FAILED $code: $detail"
      # A resume that backed out sends the back-out's own text only (plan ruling 3), never the generic FAILED push.
      # "-" = no push at all (a resume from recorded that found no guest down).
      if [[ $fin_push == - ]]; then :
      elif [[ -n $fin_push ]]; then push "$fin_push"
      else push -e "maintenance FAILED: $code"; fi ;;
  esac
  final_done=1
  print -r -- "MAINT_FAILED $mode $code: ${detail[1,400]}"
  exit 1
}

# back_out: start every guest this job shut down (the library's cycle_bring_back) while the host is still up. stop_req
# is cleared first, so XO gets its full wait (xo_wait gives up at once on a stop). A Stop DURING the back-out sets it
# again and cuts XO's wait short; the guests are still started from dom0 (Task 2 review m8: accepted).
back_out() { stop_req=0; cycle_bring_back; g_down=0; }

# resume_ap_gate: on a resume, ap_changed comes from the file (prior state on, cycle not done), not from this run. The
# autopilot is switched on again only if it reads off now AND its switch file was not modified after the recorded line
# was written (the first run switched it off BEFORE writing that line, so a later modification is someone else's: the
# owner by hand, or the hardware monitor). Otherwise ap_changed=0 and one line says why. Never fails.
resume_ap_gate() {
  (( ap_changed )) || return 0
  local now mt
  now=$(ap_read)
  case $now in
    on) ap_changed=0; say "autopilot already on: left as it is" ;;
    off)
      mt=$(/usr/bin/stat -f %m $AP_FILE 2>/dev/null)
      if [[ $mt == <-> && $rec_epoch == <-> ]] && (( mt <= rec_epoch )); then
        :   # unchanged since the cycle switched it off: cycle_autopilot_restore switches it back on
      elif [[ $mt == <-> && $rec_epoch == <-> ]]; then
        ap_changed=0; say "autopilot left off: its switch was changed after the cycle was recorded (taken as the owner's choice)"
      else
        ap_changed=0; say "autopilot left off: the time of its switch or of the cycle's record could not be read"
      fi ;;
    *) ap_changed=0; say "autopilot left as it is: its switch could not be read" ;;
  esac
}

# The EXIT trap (top level, per the zsh rule): an exit that did not go through maint_finish. Before the power action
# the guests come back and the autopilot is restored; after it, guests left down are recorded as held (and the
# autopilot then stays off, as in maint_finish's held rule). Ends through maint_finish: "aborted".
on_exit() {
  local rc=$?
  # The library's health output file, if a trap's exit ended the job inside cycle_health_wait (silent; every ending).
  (( $+functions[cycle_tmp_cleanup] )) && cycle_tmp_cleanup
  (( final_done )) && return
  in_exit=1
  # This exit may come from inside a function whose output is redirected (a TERM during dom0 … >/dev/null): the
  # ending's lines go to the job's real stdout.
  exec 1>&${job_out:-1} 2>&1
  if (( ext_term )); then
    final_done=1
    if (( ! recorded_ok )); then
      # Terminated before this run wrote its recorded line: there is nothing for the broker to resume, and no guest
      # has gone down (the recorded line comes first). Only the autopilot may have been switched off: switch it back
      # on when it was on before (harmless if the switch had not happened yet; ap_changed may not be set yet).
      [[ $ap_prior == on ]] && { ap_changed=1; cycle_autopilot_restore; }
      # Review m6: a resume or guests-up that is TERM'd before it acts changed nothing, but the cycle is not "unrecorded"
      if [[ $kind == first ]]; then
        print -r -- "MAINT_FAILED ${mode:-$mode_safe} aborted: terminated before the cycle was recorded; nothing to resume, nothing shut down"
      else
        print -r -- "MAINT_FAILED ${mode:-$mode_safe} aborted: terminated before this run acted; nothing changed by it (the cycle's state file is as it was)"
      fi
      exit 143
    fi
    # Terminated from outside: the state file (with its run line, whose pid is now gone) stays as it is, so the broker
    # can prove this run dead and resume the cycle from its last step. A guests-up run is not resumed: the owner
    # approves 'start guests' again (it starts only what is not running).
    if [[ $kind == guests-up ]]; then
      print -r -- "MAINT_FAILED guests-up aborted: terminated; no final state line written (approve 'start guests' again)"
    else
      print -r -- "MAINT_FAILED ${mode:-$mode_safe} aborted: terminated; the cycle stays resumable"
    fi
    exit 143
  fi
  local gnote=""
  if [[ $cyc_phase == before ]] && (( ${#down_uuids} && ! rebooting )); then
    back_out; gnote="; guests started again${back_missing:+, not back: $back_missing}"
  elif (( g_down )); then
    gnote="; guests NOT started (the host is off, rebooting or not yet checked)"
    ap_changed=0
  fi
  maint_finish failed aborted "the script stopped unexpectedly (exit $rc)$gnote"
}
job_out=1; exec {job_out}>&1   # see maint_trap
trap on_exit EXIT
# The Stop (USR1): noted by phase (see the header), acted on at the next checkpoint, never in the middle of a step: a
# shutdown or a host cut half-way is worse than finishing it. Returning 0 makes zsh carry on.
# The trap can run while a FUNCTION's redirection is in force (e.g. dom0 … >/dev/null 2>&1 around host-reboot: zsh
# applies a function call's redirections in this shell), so its line goes to a copy of the job's real stdout (fd
# job_out, taken before the EXIT trap is set), never to wherever the current command's output goes.
maint_trap() {
  (( final_done )) && return 0
  case $cyc_phase in
    before)   stop_req=1; say "stop requested ($1): stopping at the next safe point (guests already down are started again)" >&$job_out ;;
    # Worded neutrally: the read in hand may be the one that returns On, and then the cycle finishes (Task 2 review m2);
    # maint_poweroff_wait says which it is.
    off_wait) stop_off=1; say "stop requested ($1) during the power-off wait: acted on at the next check" >&$job_out ;;
    *)        stop_late=1; say "stop requested after the host went down: finishing the cycle" >&$job_out ;;
  esac
  return 0
}
# The owner's Stop is SIGUSR1 (controller ruling, Task 7 review): macOS sends SIGTERM to every process at a clean
# shutdown or restart, and a TERM read as a Stop would end a power-off wait "stopped", which is never resumed.
TRAPUSR1() { maint_trap USR1; return 0; }
# TERM/HUP/INT = external termination (the Mac shutting down, the broker gone): end promptly, status 143, and leave
# the cycle exactly as it is for the broker's resume: on_exit then writes no final state line, starts no guest, leaves
# the autopilot alone and sends no push (only the last line).
ext_term=0
maint_ext() {
  (( final_done || ending )) && return 0
  if (( in_exit )); then
    # Inside on_exit (the back-out after an unexpected exit; Task 2 review m3). Measured with zsh 5.9 (stub case S8):
    # an "exit" from a trap that runs while the EXIT handler runs does NOT end the handler, which runs on to its own
    # last line. So the TERM is only noted here: the back-out finishes and maint_finish prints the last line (the
    # cycle then ends "failed" with its final state line, as an unexpected exit does).
    say "terminated during the back-out after an unexpected exit: finishing the back-out and the last line first" >&$job_out
    return 0
  fi
  ext_term=1; exit 143
}
TRAPTERM() { maint_ext; return 0; }
TRAPHUP()  { maint_ext; return 0; }
TRAPINT()  { maint_ext; return 0; }

# refuse <code> <detail>: the final line and nothing else (no record, no push, no autopilot change), for refusals that
# come before anything is read or changed: a bad argument, a dry-run switch that is not exactly "1", no lock.
refuse() { final_done=1; local d=${2//[[:cntrl:]]/ }; print -r -- "MAINT_FAILED ${mode_safe} $1: ${d[1,400]}"; exit 1; }

# ----- the waits (Task 3 reuses these) -----
# maint_reboot_wait: the new dom0 boot id after host-reboot (cycle_wait_boot over T_DOM0_BACK; cycle_on_gone writes
# host_rebooting). Returns 0 with dom0 back; ends the job itself otherwise: the host never rebooted (it is enabled again
# and the guests brought back: "reboot"), or it went down and did not come back ("dom0-timeout": nothing is touched,
# the guests stay down). XO is maint_back's first step.
maint_reboot_wait() {
  local rc
  cycle_wait_boot $boot0 $T_DOM0_BACK; rc=$?
  case $rc in
    0)  return 0 ;;
    10) cyc_phase=before; back_out
        maint_finish failed reboot "the host did not reboot (same dom0 boot id after ${T_DOM0_BACK} s); host enabled again; the guests were started again${back_missing:+; not back: $back_missing}" ;;
    *)  maint_finish failed dom0-timeout "dom0 did not come back with a new boot id within ${T_DOM0_BACK} s; the guests were NOT started; check the host from the iLO" ;;
  esac
}

# maint_remind_init: the reminder slots from the host_off time (cs_host_off_epoch): T_REMIND_FIRST after it, then every
# T_REMIND_EVERY. Slots already past (a resume) count as used and are never sent in a burst: the next one is the first
# slot after now. T_REMIND_EVERY 0 (the stub test) means "due at every check" and is never divided by.
maint_remind_init() {
  local now=$EPOCHSECONDS first=$(( ${cs_host_off_epoch:-$EPOCHSECONDS} + T_REMIND_FIRST )) k
  rem_sent=0 rem_next=$first
  if (( now >= first )); then
    if (( T_REMIND_EVERY > 0 )); then k=$(( (now - first) / T_REMIND_EVERY + 1 )); rem_sent=$k rem_next=$(( first + k * T_REMIND_EVERY ))
    else rem_next=$now; fi
  fi
}
# maint_remind: push "host still off: guests are down" when the next slot is due (at most T_REMIND_MAX in all)
maint_remind() {
  (( rem_sent >= T_REMIND_MAX || EPOCHSECONDS < rem_next )) && return 0
  push "host still off: guests are down"
  rem_sent=$(( rem_sent + 1 ))
  if (( T_REMIND_EVERY > 0 )); then
    while (( rem_next <= EPOCHSECONDS )); do rem_next=$(( rem_next + T_REMIND_EVERY )); done
  else
    rem_next=$EPOCHSECONDS
  fi
  say "reminder sent ($rem_sent of at most $T_REMIND_MAX): the host is still off"
}

# maint_poweroff_wait: the host is off (host_off written, cs_host_off_epoch set). Reads the iLO every T_POLL (an empty
# read is "not On yet", never On), with the reminders; a Stop (stop_off) ends the job at once (stopped, guests held,
# autopilot left off). Once the iLO reads On: cyc_phase finishing (a Stop then finishes the cycle; ruling 6) and a wait
# for a new dom0 boot id, with no time limit and one emergency push after T_DOM0_BACK (ruling 4). Returns 0 with dom0
# back; rebooting is then 0 (the host-down guard of the library: the host is proven up).
maint_poweroff_wait() {
  local p o b warned=0 t_on i polls=0
  maint_remind_init
  while :; do
    if (( stop_off )); then
      say "stop: ending the power-off wait now; the guests stay down"
      maint_finish stopped stopped "stop requested while the host was off: the job ended at once; the host is off and the guests are down (power on, then approve 'start guests')"
    fi
    p=$(cycle_ilo_power)
    [[ $p == On ]] && break
    # Final review I3 (controller's ruling): the iLO read is the only thing that ends this wait, and it can break while
    # the host is off (a rotated monitor password, a pin mismatch, an iLO wedged by the hardware work). So every
    # OFFWAIT_DOM0_EVERY-th poll dom0 is asked too: a NEW boot id proves the host was powered on and booted, and counts
    # as On. The old boot id (never expected here: the iLO read Off) or no answer changes nothing.
    polls=$(( polls + 1 ))
    if (( polls % OFFWAIT_DOM0_EVERY == 0 )); then
      o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
      b=${o#BOOTID }
      if [[ $b =~ '^[0-9a-f-]{36}$' && $b != $boot0 ]]; then
        say "dom0 answers with a new boot id while the iLO reads ${p:-nothing}: the host is back on"
        break
      fi
    fi
    maint_remind
    # T_POLL in 5 s pieces: zsh runs the Stop's trap only once the foreground sleep ends, so this bounds its delay.
    for (( i = 0; i < T_POLL; i += 5 )); do (( stop_off )) && break; sleep 5; done
  done
  cyc_phase=finishing
  # A Stop that landed during the read that returned On: the host is coming back, so the cycle finishes (ruling 6).
  (( stop_off )) && { stop_off=0 stop_late=1; say "stop requested after the host came back: finishing the cycle"; }
  [[ $p == On ]] && say "the iLO reads the power On: waiting for dom0 with a new boot id (no time limit)"
  t_on=$SECONDS
  while :; do
    o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
    b=${o#BOOTID }
    [[ $b =~ '^[0-9a-f-]{36}$' && $b != $boot0 ]] && break
    if (( ! warned && SECONDS - t_on >= T_DOM0_BACK )); then
      warned=1
      push -e "host is on but dom0 is not answering: check the iLO"
      say "dom0 has not answered with a new boot id ${T_DOM0_BACK} s after the iLO read On: still waiting"
    fi
    maint_remind
    sleep 15
  done
  rebooting=0
  say "dom0 back (new boot id)"
  return 0
}

# maint_back <host-off epoch or "">: from a host whose dom0 is back with a new boot id: XO's API (T_XO); host_back (not
# written again on a resume from host_back); host-health (after a power-off, HOST_HEALTH_OFF_S = the seconds off, at
# most 2592000); poweroff: a failure holds the guests down; push "host back: starting guests"; then maint_up_checks
# (the guests, guests_up, the checks, checks_ok, maint_finish ok). Ends the job itself on every path.
maint_back() {
  local off_epoch=${1:-} off_s health_ok=1
  if ! cycle_wait_xo; then
    # After a power-off XO not answering is a failed health check too: the guests stay held for the owner. After a
    # reboot the guests are started from dom0 as the firmware job does.
    [[ $mode == poweroff ]] && maint_finish held xo "$CYCLE_DETAIL; the guests are held down: look at the host, then approve 'start guests'"
    back_out
    maint_finish failed xo "$CYCLE_DETAIL; the guests were started from dom0${back_missing:+; not back: $back_missing}"
  fi
  if (( resumed )) && [[ $cs_last == host_back ]]; then :
  else maint_step host_back || say "WARNING the host_back step could not be written (the cycle goes on)"; fi
  maint_log "HOST BACK" "dom0 answers with a new boot id and XO's API answers; host-health next"
  say "XO API answering; host-health until all PASS (at most ${T_HEALTH} s)"
  if [[ -n $off_epoch ]]; then
    off_s=$(( EPOCHSECONDS - off_epoch ))
    (( off_s < 0 )) && off_s=0
    (( off_s > 2592000 )) && off_s=2592000
    cycle_health_wait HOST_HEALTH_OFF_S=$off_s || health_ok=0
  else
    cycle_health_wait || health_ok=0
  fi
  (( health_ok )) && say "host-health: all PASS"
  if (( ! health_ok )) && [[ $mode == poweroff ]]; then
    maint_finish held health "host-health.sh did not pass within ${T_HEALTH} s after the power-off; the guests are held down: look at the host, then approve 'start guests'"
  fi
  push "host back: starting guests"
  maint_up_checks $health_ok "host-health PASS; ${#down_uuids} guests back with addresses; Arc Connected"
}

# maint_up_checks <health_ok 0|1> <ok detail>: start the recorded guests (cycle_guests_up: a running guest is not started
# again), the step guests_up (not written again on a resume from guests_up), then addresses and Arc (with a health
# failure carried in from a reboot), the step checks_ok and maint_finish. Ends the job itself on every path. The caller
# sends any push before it (the first run's "host back: starting guests").
maint_up_checks() {
  local health_ok=$1 okdetail=$2 m
  local -a fails=()
  cycle_guests_up; m=$?
  g_down=0
  if (( resumed )) && [[ $cs_last == guests_up ]]; then :
  else maint_step guests_up || say "WARNING the guests_up step could not be written (the cycle goes on)"; fi
  (( health_ok )) || fails+="health: host-health.sh did not pass within ${T_HEALTH} s (the guests were started)"
  (( m & 1 )) && fails+="addresses: not back with an address: $back_missing"
  (( m & 2 )) && fails+="arc: Azure Arc not Connected after ${T_ARC} s on $arc_bad"
  if (( ${#fails} )); then
    local code=${fails[1]%%:*}
    (( ${#fails} > 1 )) && code=${code}+
    maint_finish failed $code "${(j:; :)fails}"
  fi
  maint_step checks_ok || say "WARNING the checks_ok step could not be written"
  maint_finish ok "" "$okdetail$( (( stop_late )) && print '; a stop requested after the host went down was not acted on')"
}

# state_peek <file>: classify a state file WITHOUT loading it into this shell (a load sets ap_prior, ap_changed,
# down_uuids and CYCLE_STATE, which a refusal must never act on). Prints "ok <job> <mode> <last> <final 0|1>", or
# "bad" when cycle-state.py refuses the file. Run in a subshell: nothing it sets survives.
state_peek() {
  ( cycle_state_load $1 >/dev/null 2>&1 || { print bad; exit 0; }; print -r -- "ok $cs_job $cs_mode $cs_last $cs_final" )
}

# rec_epoch_of <file>: the recorded line's time (line 1's "at", UTC) in seconds since 1970; empty when it cannot be read.
rec_epoch_of() {
  /usr/bin/python3 -I -c 'import calendar,json,sys,time
try:
    with open(sys.argv[1], encoding="utf-8") as h: at = json.loads(h.readline())["at"]
    print(calendar.timegm(time.strptime(at, "%Y-%m-%dT%H:%M:%SZ")))
except Exception:
    pass' $1 2>/dev/null
}

# maint_resume: "resume <plan id>" (see the header's "Resume"). Ends the job itself on every path.
maint_resume() {
  local f=$HOME/.local/share/vmh000-xcpng/maintenance/$plan_id.json pk
  local -a w
  # Refusals first, from a subshell's look at the file: nothing is loaded here until the cycle is known to go on, so a
  # refusal calls no host, guest or autopilot and appends nothing.
  [[ -e $f || -L $f ]] || maint_finish failed state "no state file for this plan: nothing to resume; nothing was changed"
  pk=$(state_peek $f); w=(${=pk})
  [[ $w[1] == ok && ${#w} == 5 ]] || maint_finish failed state "the state file cannot be read (cut or damaged): not continuing blind; nothing was changed"
  [[ $w[3] == (reboot|poweroff) ]] && mode=$w[3]
  [[ $w[2] == maintenance ]] || maint_finish failed state "the state file is not a host maintenance cycle's ($w[2]): not resumed here; nothing was changed"
  [[ $w[5] == 1 ]] && maint_finish failed state "the cycle already ended ($w[4]); nothing to resume"
  [[ $w[4] == (recorded|guests_down|host_rebooting|host_off|host_back|guests_up|checks_ok) ]] ||
    maint_finish failed state "the last step ($w[4]) is not one a host maintenance cycle resumes from; nothing was changed"
  # From here the cycle goes on. recorded_ok and resumed BEFORE the load: a TERM from now on leaves the file resumable
  # (never on_exit's "nothing to resume" branch, which would switch the autopilot on with guests down).
  recorded_ok=1 resumed=1
  cycle_state_load $f || { CYCLE_STATE=""; ap_changed=0; down_uuids=(); maint_finish failed state "the state file could not be loaded a second time; nothing was changed"; }
  mode=$cs_mode
  rec_epoch=$(rec_epoch_of $f)
  # Guests may be down at every resumable step (recorded: a TERM can land half-way through the shutdowns); the phase is
  # set from the step BEFORE the run line is written, because the broker sends a pending Stop once that line is there.
  g_down=1
  [[ $cs_reached_down == 1 ]] && reached_down=1
  case $cs_last in
    recorded|guests_down) cyc_phase=before; rebooting=1 ;;   # rebooting: no back-out in on_exit until dom0 is proven up
    host_off)             cyc_phase=off_wait ;;
    *)                    cyc_phase=finishing ;;
  esac
  cycle_state_run || { CYCLE_STATE=""; ap_changed=0; maint_finish failed state "this run's line could not be written to the state file; the cycle was left as it was"; }
  maint_log RESUMED "the job was resumed from the step $cs_last (its earlier run is gone)"
  say "resuming the $mode cycle of plan $plan_id from the step $cs_last"
  # A Stop already noted under another phase's flag (none expected: the phase was set before the run line) is folded
  # into the flag this phase reads.
  if (( stop_req || stop_off || stop_late )); then
    case $cyc_phase in before) stop_req=1 ;; off_wait) stop_off=1 ;; *) stop_late=1 ;; esac
  fi
  case $cs_last in
    recorded|guests_down) maint_resume_backout ;;
    host_rebooting)
      maint_reboot_wait
      maint_back "" ;;
    host_off)
      maint_poweroff_wait
      maint_back $cs_host_off_epoch ;;
    host_back)
      rebooting=0
      maint_back $( [[ $mode == poweroff ]] && print -r -- "$cs_host_off_epoch" ) ;;
    guests_up)
      rebooting=0
      maint_up_checks 1 "resumed after the guests were started; ${#down_uuids} guests back with addresses; Arc Connected" ;;
    checks_ok)
      rebooting=0 g_down=0
      maint_finish ok "" "resumed after the checks had passed" ;;
  esac
  maint_finish failed aborted "the resume returned without a result"
}

# maint_resume_backout: the cycle died before its power action was proven (last step recorded or guests_down). This run
# never SENDS a power action. Fix round 1 (review I1, controller ruling): after guests_down the first run may already
# have sent host-disable && host-shutdown/host-reboot (one ssh call) and died before the marker, so the back-out runs
# only when the power action is proven NOT sent: dom0 answers with the OLD boot id AND the host reads enabled AND (in
# poweroff mode) the iLO reads On. Anything else is "in flight" (maint_resume_inflight): no host-enable, no vm-start.
#   recorded: nothing can have been sent (the power action needs guests_down written first): the simple back-out.
#   dom0 silent: guests_down in reboot mode is in flight at once; in poweroff mode an iLO reading On or Off is in flight
#     (going down, or off), an unreadable iLO keeps waiting; recorded (or an unreadable iLO to the end) fails closed
#     after T_DOM0_BACK: nothing started, guests held, PUSH! maintenance FAILED: resumed.
#   a NEW boot id: the power action landed and the host came back unchecked: on as from host_back (XO, host-health with
#     the power-off hold, the guests, the checks).
maint_resume_backout() {
  local o b t0=$SECONDS p en n_halted=0 u
  say "the cycle stopped before its power action was proven: waiting for dom0 (at most ${T_DOM0_BACK} s)"
  while :; do
    o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
    b=${o#BOOTID }
    [[ $b =~ '^[0-9a-f-]{36}$' ]] && break
    if [[ $cs_last == guests_down ]]; then
      [[ $mode == reboot ]] && maint_resume_inflight "dom0 does not answer after guests_down"
      p=$(cycle_ilo_power)
      [[ -n $p ]] && maint_resume_inflight "dom0 does not answer after guests_down and the iLO reads $p"
    fi
    (( SECONDS - t0 >= T_DOM0_BACK )) && maint_finish failed resumed "dom0 did not answer; guests not started"
    sleep 15
  done
  if [[ $b != $boot0 ]]; then
    say "dom0 answers with a NEW boot id: the host went down and came back without being checked; going on as after host_back"
    cyc_phase=finishing rebooting=0
    # stop_req cleared too (review m1): xo_wait gives up at once on stop_req, and XO is still booting here
    (( stop_req )) && { stop_req=0 stop_late=1; say "stop requested after the host went down: finishing the cycle"; }
    maint_back $( [[ $mode == poweroff ]] && print -r -- "${cs_host_off_epoch:-$rec_epoch}" )
  fi
  if [[ $cs_last == guests_down ]]; then
    # host-disable rides the same ssh call as the power action, and the first run disables the host nowhere else
    en=$(dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-param-get uuid=$h param-name=enabled' 2>/dev/null | tr -cd 'a-z')
    [[ $en == true ]] || maint_resume_inflight "dom0 answers on its old boot id but the host reads disabled (${en:-no answer})"
    if [[ $mode == poweroff ]]; then
      p=$(cycle_ilo_power)
      [[ $p == On ]] || maint_resume_inflight "dom0 answers on its old boot id but the iLO reads ${p:-nothing}"
    fi
  fi
  rebooting=0
  dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-enable uuid=$h' >/dev/null 2>&1 || say "WARNING xe host-enable failed"
  down_uuids=($run_uuids)
  reached_down=1
  # Review m3: the "guests restarted" push only when a guest was actually down (a resume from recorded may find none)
  for u in $run_uuids; do [[ $(power_state $u) == running ]] || n_halted=$(( n_halted + 1 )); done
  local stopped=$stop_req
  back_out
  (( stopped || stop_req )) && maint_finish stopped stopped "stop requested while the resumed job backed out; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"
  if (( n_halted )); then fin_push="maintenance stopped before the host went down: guests restarted"; else fin_push=-; fi
  maint_finish failed resumed "the job was interrupted before the host went down; the host was not touched, $( (( n_halted )) && print "the guests were started again" || print "no guest had gone down")${back_missing:+; not back: $back_missing}"
}

# maint_resume_inflight <why>: a resume from guests_down whose power action is (probably) on its way. Never host-enable
# or vm-start against a host going down. reboot: the reboot wait (a fresh T_DOM0_BACK; cycle_wait_boot's full-window
# rule decides), then as host_back. poweroff: the iLO read every 15 s for up to T_OFF until Off; Off: host_off written,
# "host is off" pushed, the owner's wait and the health hold as from host_off. Never Off: dom0 on its OLD boot id = the
# shutdown did not happen (Task 2's not-off: host-enable, the guests back); a NEW id = it came back (as host_back);
# silent = fail closed (nothing started, guests held). Ends the job itself.
maint_resume_inflight() {
  local t0 p o b
  say "resumed with the power action probably sent ($1): no host-enable, no guest start until the host is proven"
  if [[ $mode == reboot ]]; then
    cyc_phase=finishing
    (( stop_req )) && { stop_req=0 stop_late=1; say "stop requested after the host went down: finishing the cycle"; }
    maint_reboot_wait
    maint_back ""
  fi
  # A Stop now belongs to the power-off wait (it ends there, with the guests held)
  cyc_phase=off_wait
  (( stop_req )) && { stop_req=0 stop_off=1; }
  t0=$SECONDS p=""
  while (( SECONDS - t0 < T_OFF )); do
    p=$(cycle_ilo_power)
    [[ $p == Off ]] && break
    sleep 15
  done
  if [[ $p == Off ]]; then
    cs_host_off_epoch=$EPOCHSECONDS
    maint_step host_off || say "WARNING the host_off step could not be written (the wait goes on)"
    maint_log "HOST OFF" "the iLO reads the power Off (seen by a resumed job); waiting for the owner to power the host on"
    push "host is off: safe to work on it"
    maint_poweroff_wait
    maint_back $cs_host_off_epoch
  fi
  o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
  b=${o#BOOTID }
  if [[ $b =~ '^[0-9a-f-]{36}$' && $b == $boot0 ]]; then
    cyc_phase=before rebooting=0
    say "the iLO did not read Off within ${T_OFF} s and dom0 answers on its old boot id: enabling the host again"
    dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-enable uuid=$h' >/dev/null 2>&1 || say "WARNING xe host-enable failed"
    down_uuids=($run_uuids) reached_down=1
    back_out
    maint_finish failed not-off "the iLO did not read the power Off within ${T_OFF} s and dom0 still answers with its old boot id; host enabled again; the guests were started again${back_missing:+; not back: $back_missing}"
  fi
  if [[ $b =~ '^[0-9a-f-]{36}$' ]]; then
    cyc_phase=finishing rebooting=0
    (( stop_off )) && { stop_off=0 stop_late=1; say "stop requested after the host came back: finishing the cycle"; }
    say "dom0 answers with a NEW boot id: the host restarted; going on as after host_back"
    maint_back "$rec_epoch"
  fi
  maint_finish failed not-off "the iLO did not read the power Off within ${T_OFF} s (it read ${p:-nothing}) and dom0 does not answer; guests not started; check the host from the iLO"
}

# maint_guests_up: "guests-up <cycle plan id> <plan id>" (see the header's "guests-up"). Ends the job itself on every path.
maint_guests_up() {
  local f=$HOME/.local/share/vmh000-xcpng/maintenance/$cycle_id.json pk o b
  local -a w
  [[ -e $f || -L $f ]] || maint_finish failed state "no state file for the cycle $cycle_id: nothing to start"
  pk=$(state_peek $f); w=(${=pk})
  [[ $w[1] == ok && ${#w} == 5 ]] || maint_finish failed state "the cycle's state file cannot be read (cut or damaged): nothing was started"
  [[ $w[4] == done ]] && maint_finish failed state "the cycle already ended done (its guests are up): nothing to start"
  o=$(fwd $T_CALL bootid 2>/dev/null | grep -m1 '^BOOTID ')
  b=${o#BOOTID }
  [[ $b =~ '^[0-9a-f-]{36}$' ]] || maint_finish failed host-off "dom0 does not answer: the host is off or not back yet; power it on, then approve 'start guests' again; nothing was started"
  recorded_ok=1
  cycle_state_load $f || { CYCLE_STATE=""; ap_changed=0; down_uuids=(); maint_finish failed state "the cycle's state file could not be loaded a second time; nothing was started"; }
  # The autopilot comes back from the recorded prior state (it was left off while the guests were held).
  ap_changed=0; [[ $ap_prior == on ]] && ap_changed=1
  cyc_phase=finishing rebooting=0 g_down=1 reached_down=1
  cycle_state_run || say "WARNING this run's line could not be written to the cycle's state file (going on)"
  maint_log STARTED "start guests of the cycle $cycle_id (its last step $cs_last): ${#run_uuids} recorded guests, a running one is not started again"
  say "starting the recorded guests of the cycle $cycle_id (last step $cs_last)"
  maint_up_checks 1 "${#down_uuids} recorded guests running with addresses; Arc Connected"
}


# ================= 1. HOSTMAINT_DRYRUN, the arguments =================
(( hc_missing )) && refuse args "lib/host-cycle.zsh is missing or did not load"
[[ -z ${HOSTMAINT_DRYRUN-} || $HOSTMAINT_DRYRUN == 1 ]] || refuse args "HOSTMAINT_DRYRUN must be exactly 1 (a dry run) or unset; nothing was run"
PLAN_RE='^p-[a-z0-9]{10,40}$'   # the plan id shape of plans.ts and cycle-state.py
case ${1-} in
  reboot|poweroff)
    (( $# == 2 )) && [[ $2 =~ $PLAN_RE ]] || refuse args "usage: host-maintenance.sh <reboot|poweroff> <plan id> (plan id p-<10 to 40 lower-case letters or digits>)"
    mode=$1 plan_id=$2 ;;
  resume)
    (( $# == 2 )) && [[ $2 =~ $PLAN_RE ]] || refuse args "usage: host-maintenance.sh resume <plan id>"
    # mode stays "resume" until the state file names the cycle's own mode (reboot or poweroff)
    kind=resume mode=resume plan_id=$2 ;;
  guests-up)
    (( $# == 3 )) && [[ $2 =~ $PLAN_RE && $3 =~ $PLAN_RE ]] || refuse args "usage: host-maintenance.sh guests-up <cycle plan id> <plan id>"
    [[ $2 != $3 ]] || refuse args "the cycle plan id and this plan's id must differ"
    kind=guests-up mode=guests-up cycle_id=$2 plan_id=$3 ;;
  *) refuse args "unknown mode (want reboot, poweroff, resume or guests-up)" ;;
esac
# What the library's autopilot calls say: the actor named in the autopilot's records, and "switched off for the <what>".
CYCLE_ACTOR="host-maintenance.sh (broker job, $plan_id)" CYCLE_WHAT="host maintenance"

# ================= the dry run =================
if (( DRY )) && [[ $kind == resume ]]; then
  say "DRY host maintenance resume for plan $plan_id: nothing below is done, nothing is read"
  say "DRY would check the operation lock: the broker's, kind maintenance, holder broker-plan:$plan_id, held by this job's parent"
  say "DRY would read the plan's state file and refuse a missing, unreadable or final one; then write this run's line"
  say "DRY would go on from the last step: recorded or guests_down: wait for dom0 (${T_DOM0_BACK} s), never a power action; the old boot id: start the halted guests again and fail 'resumed'; no answer: start nothing"
  say "DRY would, from host_rebooting, wait for a new dom0 boot id (${T_DOM0_BACK} s); from host_off, wait for the iLO to read On (reminders from the recorded power-off time, overdue ones skipped)"
  say "DRY would then wait for XO's API (${T_XO} s) and host-health.sh (${T_HEALTH} s; after a power-off a failure holds the guests), start the guests and check addresses (${T_ADDR} s) and Azure Arc (${T_ARC} s)"
  say "DRY would switch the autopilot back on only if it reads off and its switch was not changed since the cycle was recorded"
  final_done=1
  print -r -- "MAINT_DRYRUN resume nothing changed"
  exit 0
fi
if (( DRY )) && [[ $kind == guests-up ]]; then
  say "DRY start guests of cycle $cycle_id for plan $plan_id: nothing below is done, nothing is read"
  say "DRY would check the operation lock: the broker's, kind maintenance, holder broker-plan:$plan_id, held by this job's parent"
  say "DRY would read the cycle's state file (refused if unreadable or done) and ask dom0 for its boot id (refused if it does not answer)"
  say "DRY would start the recorded guests (XO first if halted, then the agent gateway, then the rest; a running one is not started again), wait for their addresses (${T_ADDR} s) and check Azure Arc (${T_ARC} s); no host-health"
  say "DRY would switch the autopilot back on if it was on before the cycle, and append guests_up, checks_ok, done to the cycle's state file"
  final_done=1
  print -r -- "MAINT_DRYRUN guests-up nothing changed"
  exit 0
fi
if (( DRY )); then
  say "DRY host maintenance $mode for plan $plan_id: nothing below is done, nothing is read"
  say "DRY would check the operation lock: the broker's, kind maintenance, holder broker-plan:$plan_id, held by this job's parent"
  say "DRY would refuse if a state file for this plan already exists"
  [[ $mode == poweroff ]] && say "DRY would read the iLO PowerState (read-only monitor account) and refuse (prepare) unless it reads On"
  say "DRY would record the running guests from XO and dom0's boot id; refuse if any VM is Paused or Suspended, or the XO VM (SITE_XO_UUID) is not running"
  say "DRY would switch the autopilot off (if on) and write the state file (mode 600)"
  say "DRY would clean-shut every running guest through XO (the agent gateway last but one, each within ${T_HALT} s), the XO VM last from dom0; any that does not halt: the guests are started again and nothing else is done"
  say "DRY would check that dom0 runs no VM but the control domain"
  if [[ $mode == reboot ]]; then
    say "DRY would send xe host-disable + host-reboot on dom0 and wait for a new dom0 boot id (${T_DOM0_BACK} s); a host that never rebooted is enabled again and the guests restarted"
  else
    say "DRY would send xe host-disable + host-shutdown on dom0, then read the iLO PowerState (read-only monitor account, a read only) until it is Off (${T_OFF} s); the job itself never presses the power button"
    say "DRY would then wait with no time limit: you press the power button when done; the iLO PowerState is read every ${T_POLL} s, and dom0's boot id every ${OFFWAIT_DOM0_EVERY}th read (a new boot id counts as On)"
    say "DRY would push a reminder after $(( T_REMIND_FIRST / 3600 )) h and every $(( T_REMIND_EVERY / 3600 )) h after that (at most ${T_REMIND_MAX}); a Stop while the host is off ends the job and leaves the guests down"
    say "DRY would, once the iLO reads On, wait for a new dom0 boot id (one push if none within ${T_DOM0_BACK} s, then waiting on)"
  fi
  say "DRY would wait for XO's API (${T_XO} s), then host-health.sh all PASS (${T_HEALTH} s)$( [[ $mode == poweroff ]] && print ' with HOST_HEALTH_OFF_S = the time the host was off; if it fails the guests are held down for the owner')"
  say "DRY would start the guests (XO first if needed, then the agent gateway, then the rest), wait for their addresses (${T_ADDR} s) and check Azure Arc (${T_ARC} s)"
  say "DRY would switch the autopilot back on (if it was on), write LOG.md and a CHANGES.md row"
  final_done=1
  print -r -- "MAINT_DRYRUN $mode nothing changed"
  exit 0
fi

# ================= the lock =================
# A LIVE run happens only as the broker's job for THIS approved host_maintenance plan. Proof, as firmware-apply.sh: the
# ops lock record (~/.local/share/vmh000-xcpng/ops.lock/owner.json) has holder exactly broker-plan:<plan id>, kind
# "maintenance", and its pid is THIS script's parent (plans.ts startJob's zsh -c wrapper; lockSetPid runs just after
# the spawn, so the record is read again for up to 5 s).
lock_ok=0 lock_why="no ops lock record"
t_lock=$SECONDS
while (( SECONDS - t_lock < 5 )); do
  lock_why=$(/usr/bin/python3 -I -c 'import json,sys
try:
    r = json.load(open(sys.argv[1]))
except Exception:
    print("no readable ops lock record"); sys.exit()
pid = r.get("pid")
if r.get("holder") != "broker-plan:" + sys.argv[3]: print("the ops lock is not held by the broker for this plan")
elif r.get("kind") != "maintenance": print("the ops lock is not a maintenance lock")
elif type(pid) is not int or str(pid) != sys.argv[2]: print("the ops lock belongs to another process")
else: print("ok")' ~/.local/share/vmh000-xcpng/ops.lock/owner.json $PPID $plan_id 2>/dev/null)
  [[ $lock_why == ok ]] && { lock_ok=1; break; }
  sleep 0.5
done
(( lock_ok )) || refuse lock "${lock_why:-ops lock unreadable}: a live host maintenance runs only as the broker's job of an owner-approved host_maintenance plan (use HOSTMAINT_DRYRUN=1 for a dry run); nothing was changed"

# ================= 2. site.conf; an existing state file =================
source $here/site.sh >/dev/null 2>&1 || maint_finish failed site "site.conf could not be read (scripts/site.sh); nothing was changed"
# Resume and guests-up have their own flows (defined above); each ends the job itself.
[[ $kind == resume ]] && maint_resume
[[ $kind == guests-up ]] && maint_guests_up
(( stop_req )) && maint_finish stopped stopped "stop requested before anything changed; nothing was changed"
# R-b: a state file for this plan means a run already began (and may have ended): a fresh run must neither repeat the
# cycle nor append to that file. It is read in a SUBSHELL only to word the refusal: a load in this shell would set
# CYCLE_STATE, down_uuids and ap_changed, and the ending would then write to the file, switch the autopilot or start
# guests.
sfile=$HOME/.local/share/vmh000-xcpng/maintenance/$plan_id.json
if [[ -e $sfile || -L $sfile ]]; then
  sw=$(cycle_state_load $sfile >/dev/null 2>&1 || { print torn; exit 0; }; (( cs_final )) && print "final $cs_last" || print "open $cs_last")
  case $sw in
    final\ *) maint_finish failed state "the state file of this plan is already final (${sw#final }): it is never run again; nothing was changed" ;;
    open\ *)  maint_finish failed state "a state file for this plan already exists (last step ${sw#open }): a second run would repeat the cycle (a resume is the broker's); nothing was changed" ;;
    *)        maint_finish failed state "a state file for this plan exists but cannot be read (cut or damaged): not continuing blind; nothing was changed" ;;
  esac
fi

# ================= 2b. poweroff: the iLO read must work before anything changes =================
# Final review I3 (controller's ruling): the power-off wait sees the host go Off, and come back On, only through the
# monitor account's iLO read (cycle_ilo_power; the hardware monitor reads the iLO by another path, so its health proves
# nothing here). A read path that is already broken must refuse now, with nothing changed, not after host_off.
if [[ $mode == poweroff ]]; then
  ilo0=$(cycle_ilo_power)
  [[ $ilo0 == On ]] || maint_finish failed prepare "the iLO did not read the power On with the monitor account (read: ${ilo0:-nothing}); a power-off needs that read to see the host go off and come back; nothing was changed"
fi

# ================= 3. what runs now =================
cycle_record_guests || maint_finish failed $CYCLE_CODE "$CYCLE_DETAIL; nothing was changed"
(( stop_req )) && maint_finish stopped stopped "stop requested before anything changed; nothing was changed"

# ================= 4. autopilot off, the state file =================
cycle_autopilot_off || maint_finish failed autopilot "the autopilot switch could not be read or switched off; nothing was changed"
CYCLE_STATE=$(cycle_state_path $plan_id) || { CYCLE_STATE=""; maint_finish failed state "the state folder could not be made private; nothing was shut down"; }
# init refuses an existing file (O_EXCL): then this run must not write to it at all.
cycle_state_init maintenance $mode $plan_id || { CYCLE_STATE=""; maint_finish failed state "the state file could not be created; nothing was shut down"; }
recorded_ok=1
cycle_state_run || maint_finish failed state "the run line could not be written to the state file; nothing was shut down"
maint_log STARTED "${#run_uuids} running guests recorded (XO VM included); autopilot $ap_prior before; every guest goes down, then the host $( [[ $mode == reboot ]] && print 'reboots' || print 'powers off for the owner')"
(( stop_req )) && maint_finish stopped stopped "stop requested before any guest went down; nothing was shut down"

# ================= 5. guests down =================
push "maintenance: guests shutting down"
g_down=1
cycle_guests_down; rc=$?
case $rc in
  0) ;;
  # The library has already started the halted guests again (its back-out) in each case below.
  1) g_down=0; maint_finish failed guest-halt "$CYCLE_DETAIL; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}" ;;
  2) g_down=0; maint_finish stopped stopped "stop requested while shutting the guests down; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}" ;;
  *) g_down=0; maint_finish failed running-vm "$CYCLE_DETAIL; the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}" ;;
esac
# Never send a power action with guests_down unwritten: a resume would then read "recorded" and back out against a host
# that is going down.
maint_step guests_down || { back_out; maint_finish failed state "the guests_down step could not be written: the host was not touched, the guests were started again${back_missing:+; not back: $back_missing}"; }
reached_down=1
maint_log "GUESTS DOWN" "${#down_uuids} guests halted cleanly (XO VM last); dom0 runs no VM but the control domain"

# ================= 6. the power action =================
if [[ $mode == reboot ]]; then
  # The phase changes FIRST, then the last before-check: a Stop (USR1) from here on means "finish the cycle"
  # (stop_late), and a stop_req left from before still backs out (the reboot is not sent).
  cyc_phase=finishing
  if (( stop_req )); then
    cyc_phase=before; back_out
    maint_finish stopped stopped "stop requested before the host went down; the guests were started again${back_missing:+; not back: $back_missing}"
  fi
  cycle_host_reboot_send
  maint_reboot_wait
  maint_back ""
else
  # The phase stays "before" through the library's last running-VM check: cycle_pre_power (above) moves it to off_wait
  # only once it has seen no Stop, just before host-shutdown is sent (Task 2 review m1).
  if (( stop_req )); then
    back_out
    maint_finish stopped stopped "stop requested before the host went down; the guests were started again${back_missing:+; not back: $back_missing}"
  fi
  cycle_host_poweroff; rc=$?
  case $rc in
    0)  ;;
    1)  cyc_phase=before; back_out
        maint_finish failed running-vm "$CYCLE_DETAIL; nothing was sent; the guests were started again${back_missing:+; not back: $back_missing}" ;;
    2)  cyc_phase=before; back_out
        maint_finish stopped stopped "stop requested during the last check before the power-off; nothing was sent; the guests were started again${back_missing:+; not back: $back_missing}" ;;
    20) cyc_phase=before; back_out
        maint_finish failed not-off "$CYCLE_DETAIL; the guests were started again${back_missing:+; not back: $back_missing}" ;;
    *)  maint_finish failed not-off "$CYCLE_DETAIL; the guests were NOT started; check the host from the iLO" ;;
  esac
  cs_host_off_epoch=$EPOCHSECONDS
  maint_step host_off || say "WARNING the host_off step could not be written (the wait goes on)"
  maint_log "HOST OFF" "the iLO reads the power Off; waiting for the owner to power the host on (reminders after $(( T_REMIND_FIRST / 3600 )) h, then every $(( T_REMIND_EVERY / 3600 )) h)"
  push "host is off: safe to work on it"
  say "the host is off: waiting with no time limit for it to be powered on (the iLO is read every ${T_POLL} s)"
  maint_poweroff_wait
  maint_back $cs_host_off_epoch
fi
maint_finish failed aborted "the cycle returned without a result"
