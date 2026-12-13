# host-cycle.zsh: the host cycle shared by firmware-apply.sh (phase 13) and host-maintenance.sh (roadmap 2.1): record
# the running guests, autopilot off, guests down, host reboot or power-off, wait for the host, guests up, checks.
# Design: docs/superpowers/specs/2026-12-11-host-maintenance-design.md, "Shared library". Every function was lifted from
# firmware-apply.sh (bcb4766) with its behaviour unchanged; the only edits are the cycle_* renames and, where a function
# used to end the job with fail/undo_and_fail, "CYCLE_CODE=…; CYCLE_DETAIL=…; return N" instead, so each caller adds its
# own suffix and final line. New here: cycle_ilo_power, cycle_host_poweroff, the state helpers (cycle_state_*).
#
# Use: source $here/lib/host-cycle.zsh   Sourcing runs nothing: it defines functions, a few constants (SSHO, DSSH,
# UUID_RE) and declares the globals below. Before calling ANY function the caller sets:
#   here (the scripts folder), P (its parent, the project folder), the time limits T_HALT T_SHUT T_DOM0_BACK T_XO
#   T_HEALTH T_ADDR T_ARC T_CALL (plus T_OFF for cycle_host_poweroff), DRY (1 = dry run), stop_req (1 = a stop was
#   requested; set by the caller's Stop trap: USR1 in host-maintenance.sh, TERM/HUP/INT in firmware-apply.sh),
#   CYCLE_ACTOR (autopilot-ctl.sh's VMH000_ACTOR text), CYCLE_WHAT (the word in "autopilot switched off for the <what>"), and site.conf loaded through scripts/site.sh.
# Optional hooks the caller may define (before or after sourcing): cycle_on_gone (cycle_wait_boot: the host was seen
# going down or back, called once), cycle_on_back (cycle_host_reboot: dom0 and XO are back, before host-health),
# cycle_pre_power (cycle_host_poweroff: the last word before the shutdown is sent; non-zero = do not send it).
# Every message is one line through say(), control characters replaced; a PUSH line carries no site value.

# ----- globals owned by the library (typeset -g: the caller's EXIT handler reads them, and the library may be sourced
# from inside a function). Never declare one of these "local" in a caller: zsh's dynamic scope would then make the
# library write the caller's local and leave the global empty.
typeset -ga run_uuids down_uuids  # guests running at the start (recorded order); guests this cycle shut down
typeset -gA vname                 # uuid -> name (for messages only)
typeset -g xo_uuid="" agw_uuid="" boot0="" boot1="" went_away=0
typeset -g ap_prior="" ap_changed=0 ap_restore_failed=0 rebooting=0 back_missing="" arc_bad=""
typeset -g CYCLE_CODE="" CYCLE_DETAIL=""   # set by every failing function: a code word, the base text (no suffix)
typeset -g CYCLE_STATE=""                  # the state file of this cycle ("" = no state file: helpers do nothing)
typeset -g cs_last="" cs_job="" cs_mode="" cs_plan="" cs_final=0 cs_reached_down=0 cs_host_off_epoch=""
typeset -g cs_fw_key="" cs_fw_component="" cs_fw_version="" cs_pkg_name="" cs_up_dir=""
typeset -g CYCLE_HEALTH_OUT=""             # cycle_health_wait's private output file while it runs ("" = none)
# Roadmap 2.7 final review I5 (Ruling O): restore-test copies (tag restore-test) are never guests of a cycle. copy_run: the
# copies that were Running when the guests were recorded (cycle_guests_down pauses them first, instead of a shutdown);
# copy_left: how many copies were left out in all (any state). Not part of the state file (its shape is unchanged).
typeset -ga copy_run
typeset -g copy_left=0

# ----- output -----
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

# ops_lock_mine <plan id or ""> <pid> [kind]: the live guard shared by the broker's jobs (firmware-apply.sh,
# host-maintenance.sh, restore-test.sh, restore-cleanup.sh; one rule, kept in step here). The ops lock record
# (~/.local/share/vmh000-xcpng/ops.lock/owner.json; HOME is the only override) must be a broker plan's (holder
# broker-plan:…), exactly broker-plan:<plan id> when a plan id is given, of <kind> when one is given (e.g. maintenance), and
# its pid must be <pid> (the caller passes $PPID: plans.ts startJob runs `zsh -c '…; zsh <script> …; …'` and lockSetPid
# records that wrapper's pid). lockSetPid runs just after the spawn, so the record is read again for up to 5 s.
# Prints "ok" (status 0) or the reason (status 1). Reads only.
ops_lock_mine() {
  local plan=$1 pid=$2 kind=${3-} why="no ops lock record" t0=$SECONDS
  while (( SECONDS - t0 < 5 )); do
    why=$(/usr/bin/python3 -I -c 'import json,sys
try:
    r = json.load(open(sys.argv[1]))
except Exception:
    print("no readable ops lock record"); sys.exit()
pid, plan, kind = r.get("pid"), sys.argv[3], sys.argv[4]
holder = str(r.get("holder", ""))
if not holder.startswith("broker-plan:"): print("the ops lock is not held by a broker plan")
elif plan and holder != "broker-plan:" + plan: print("the ops lock is held by another plan than this one")
elif kind and r.get("kind") != kind: print("the ops lock is not a " + kind + " lock")
elif type(pid) is not int or str(pid) != sys.argv[2]: print("the ops lock belongs to another process")
else: print("ok")' ~/.local/share/vmh000-xcpng/ops.lock/owner.json "$pid" "$plan" "$kind" 2>/dev/null)
    [[ $why == ok ]] && { print ok; return 0; }
    sleep 0.5
  done
  print -r -- "${why:-ops lock unreadable}"
  return 1
}

# ----- autopilot (the switch file is read directly: autopilot-ctl.sh status needs the live broker) -----
AP_FILE=~/.local/share/vmh000-xcpng/autopilot.json
# ap_read: prints on | off | unreadable (reads AP_FILE; changes nothing)
ap_read() {
  /usr/bin/python3 -I -c 'import json,sys
try:
    v = json.load(open(sys.argv[1])).get("enabled")
except Exception:
    v = None
print("on" if v is True else "off" if v is False else "unreadable")' $AP_FILE 2>/dev/null || print unreadable
}
# cycle_autopilot_off: switch the autopilot off if it is on, remembering the prior state.
#   reads CYCLE_ACTOR, CYCLE_WHAT, T_CALL, here; sets ap_prior (on|off|unreadable) and ap_changed (1 = this cycle switched it off)
#   returns 0 (off now, or already off), 1 (the switch could not be read or switched off: nothing changed)
cycle_autopilot_off() {
  ap_prior=$(ap_read)
  [[ $ap_prior == unreadable ]] && return 1
  [[ $ap_prior == on ]] || { say "autopilot was already off: left off"; return 0; }
  VMH000_ACTOR="$CYCLE_ACTOR" lim $T_CALL zsh $here/autopilot-ctl.sh off >/dev/null 2>&1 || return 1
  ap_changed=1
  say "autopilot switched off for the $CYCLE_WHAT"
}
# cycle_autopilot_restore: switch the autopilot back on if THIS cycle switched it off (ap_changed); safe to call twice.
#   sets ap_changed=0 on success, ap_restore_failed=1 (and a WARNING line) when it could not; always returns 0
cycle_autopilot_restore() {
  (( ap_changed )) || return 0
  if VMH000_ACTOR="$CYCLE_ACTOR" lim $T_CALL zsh $here/autopilot-ctl.sh on >/dev/null 2>&1; then
    ap_changed=0; say "autopilot switched back on"
  else
    ap_restore_failed=1; say "WARNING could not switch the autopilot back on: switch it on by hand (autopilot-ctl.sh on)"
  fi
}

# ----- dom0, XO and guests -----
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
# power_state <uuid>: the VM's power state as dom0 reports it (lower-case letters only; empty when dom0 did not answer)
power_state() { dom0 $T_CALL "xe vm-param-get uuid=$1 param-name=power-state" 2>/dev/null | tr -cd 'a-z'; }
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# xo_wait <seconds>: wait until XO's REST API lists VMs; status 1 when it did not within the limit (or at once when a
# stop was requested: stop_req)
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

# cycle_bring_back: start every guest this job shut down (XO first if it is not running, then the agent gateway, then the rest
# in recorded order) and wait for them to run with an address. Sets back_missing (names). Never fails the job by itself.
#   reads down_uuids run_uuids vname xo_uuid agw_uuid, T_SHUT T_XO T_ADDR T_CALL; sets back_missing ("" = all back); returns 0
cycle_bring_back() {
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

# cycle_arc_check: Azure Arc "Connected" on the Arc guests that were running. Prints the names not Connected (empty = all).
# Output from a guest is data: only the exact word Connected counts.
#   reads run_uuids vname, SITE_LINUX_GUEST(_ADDR) SITE_WINDOWS_GUEST, T_ARC T_CALL; returns 0 (all Connected or none to
#   check) or 1 (the names not Connected after T_ARC printed on stdout)
arc_linux()   { lim $T_CALL ssh -n $SSHO -o StrictHostKeyChecking=yes \
                  -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_LINUX_GUEST_ADDR 'azcmagent show 2>/dev/null' 2>/dev/null | awk -F': *' '/Agent Status/{print $2; exit}' | tr -cd 'A-Za-z'; }
arc_windows() {
  local ip=$1
  lim $T_CALL ssh $SSHO \
    -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_xcpng_ed25519 Administrator@$ip 'powershell -NoProfile -NonInteractive -Command -' \
    <<< '$a = "$env:ProgramFiles\AzureConnectedMachineAgent\azcmagent.exe"; if (Test-Path $a) { (& $a show | Select-String "Agent Status") -replace ".*:\s*", "" } else { "none" }' 2>/dev/null | tr -cd 'A-Za-z'
}
cycle_arc_check() {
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

# cycle_guests_up: cycle_bring_back, then cycle_arc_check into arc_bad.
#   sets back_missing, arc_bad; returns a bit mask: 0 all good, 1 addresses missing, 2 Arc not Connected, 3 both
cycle_guests_up() {
  local m=0
  cycle_bring_back
  [[ -n $back_missing ]] && m=$(( m | 1 ))
  arc_bad=$(cycle_arc_check) || m=$(( m | 2 ))
  return $m
}

# cycle_health_wait [NAME=value…]: host-health.sh (each run limited, process group ended) until it exits 0; status 1 after
# T_HEALTH. The assignments, if any, reach host-health.sh through env (e.g. HOST_HEALTH_OFF_S=<s>, plan ruling 16); an
# argument that is not NAME=value is refused (status 1) before anything runs. The output of each run goes to a private
# temporary file of its own (firmware-apply.sh used its $tmp; the library depends on no caller folder).
# That file is removed on every way out (Task 1 review M7) by the "always" block: zsh 5.9 runs it for every return
# and also while the function unwinds from an "exit", including an exit made by a signal trap (measured; host-cycle-test
# case health-tmp with healthterm). As a second line, in case a later zsh behaves as its manual's narrower wording
# suggests, the name is kept in the global CYCLE_HEALTH_OUT and each caller's EXIT handler calls cycle_tmp_cleanup.
cycle_health_wait() {
  local t0=$SECONDS rc a out
  local -a pre=()
  for a in "$@"; do [[ $a =~ '^[A-Z_][A-Z0-9_]*=[A-Za-z0-9._/-]*$' ]] || { say "host-health: refused a malformed setting"; return 1; }; done
  (( $# )) && pre=(env "$@")
  cycle_tmp_cleanup   # one left by an earlier call that never returned (none today; cheap)
  CYCLE_HEALTH_OUT=$(mktemp "${TMPDIR:-/tmp}/hostcycle-health.XXXXXX") || { CYCLE_HEALTH_OUT=""; say "host-health: no private temporary file"; return 1; }
  out=$CYCLE_HEALTH_OUT
  {
    while :; do
      lim 300 $pre zsh $here/host-health.sh > $out 2>&1; rc=$?
      (( rc == 0 )) && return 0
      (( SECONDS - t0 >= T_HEALTH )) && { say "host-health: last run exit $rc: $(grep -m3 '^FAIL' $out | tr '\n' ';' | tr -cd '[:print:]')"; return 1; }
      sleep 30
    done
  } always {
    cycle_tmp_cleanup
  }
}
# cycle_tmp_cleanup: remove cycle_health_wait's output file if one is left (a signal trap's exit ended the job inside
# it). Prints nothing, always returns 0, safe to call twice; the callers' EXIT handlers call it first.
cycle_tmp_cleanup() {
  [[ -n ${CYCLE_HEALTH_OUT-} ]] && command rm -f -- $CYCLE_HEALTH_OUT
  CYCLE_HEALTH_OUT=""
  return 0
}

# ----- the cycle -----
# cycle_fail <code> <detail> <status>: set CYCLE_CODE and CYCLE_DETAIL, return <status> (a helper for the returns below)
cycle_fail() { CYCLE_CODE=$1 CYCLE_DETAIL=$2; return $3; }

# cycle_record_guests: the running guests from XO (refusing if any VM is Paused or Suspended: phase 13 R6) and dom0's boot id.
#   Restore-test copies (roadmap 2.7 final review I5, Ruling O) are NEVER guests: never recorded, never shut down, started
#   or waited for. A VM counts as a copy only with the XO tag restore-test (an exact list element) AND the name prefix
#   "[restore test] " (re-review N1; cycle_guests_down also requires zero VIFs on dom0 before it pauses one). A VM that
#   carries the tag without the prefix refuses the cycle here (guests-state), naming it: never guessed either way. This
#   function leaves a Paused or Suspended copy out, but the BROKER's host_maintenance and host_firmware gates refuse a
#   cycle while any VM is Paused (naming it, copies included), so in practice kept copies are cleaned up first
#   (restore_cleanup). A Running copy goes into copy_run (cycle_guests_down pauses it: it has no network and is disposable,
#   and a clean shutdown that hangs would back the whole cycle out). A paused domain does not keep the host from rebooting (probably: XAPI's host-reboot checks for
#   RUNNING VMs; set, not tested live); the reboot ends its domain and the copy comes back halted (auto_poweron removed).
#   reads SITE_XO_UUID, T_CALL; sets run_uuids (recorded order) vname xo_uuid agw_uuid boot0 copy_run copy_left (all reset first)
#   returns 0, or 1 with CYCLE_CODE/CYCLE_DETAIL: xo (SITE_XO_UUID unset; no VM list; the XO VM not running),
#   guests-state (a VM is Paused or Suspended; a VM tagged restore-test without the copy name prefix), prepare (no boot id
#   from dom0). Changes nothing either way.
cycle_record_guests() {
  run_uuids=() vname=() xo_uuid="" agw_uuid="" boot0="" copy_run=() copy_left=0
  # 3. what runs now, and the checks that need no change
  [[ ${SITE_XO_UUID-} =~ $UUID_RE ]] || { cycle_fail xo "SITE_XO_UUID is not set in site.conf: the XO VM cannot be told apart" 1; return; }
  xo_uuid=$SITE_XO_UUID
  local o l u st n cp r
  o=$(xo 'vms?fields=uuid,name_label,power_state,tags')
  [[ $o == \[* ]] || { cycle_fail xo "XO did not answer with the VM list" 1; return; }
  # Each line: uuid, power state, tagged (1 = the tags LIST holds exactly "restore-test"; a tags string never counts), name
  # (last: it may hold anything but a tab).
  for l in ${(f)"$(print -r -- "$o" | jq -r '.[] | [.uuid, .power_state, (if ((.tags | type) == "array" and (.tags | index("restore-test")) != null) then "1" else "0" end), .name_label] | @tsv' 2>/dev/null)"}; do
    u=${(L)${l%%$'\t'*}} r=${l#*$'\t'}
    st=${r%%$'\t'*} r=${r#*$'\t'}
    cp=${r%%$'\t'*} n=${r#*$'\t'}
    [[ $u =~ $UUID_RE ]] || continue
    if [[ $cp == 1 ]]; then
      # N1: the tag alone never makes a copy (an owner may tag a real guest by mistake, or keep a proven copy as the
      # replacement): without the prefix, refuse the cycle with the VM named, before anything changes.
      [[ $n == "[restore test] "* ]] || { cycle_fail guests-state "a VM tagged restore-test is not a restore copy (${${n//[[:cntrl:]]/ }[1,60]}: no '[restore test] ' name prefix): remove the tag in XO, or clean the copy up, before a host cycle" 1; return; }
      copy_left=$(( copy_left + 1 ))
      [[ $st == Running ]] && copy_run+=$u
      continue
    fi
    [[ $st == (Paused|Suspended) ]] && { cycle_fail guests-state "a VM is $st (${n//[[:cntrl:]]/ }): a host reboot with it is not a clean path" 1; return; }
    [[ $st == Running ]] || continue
    run_uuids+=$u
    vname[$u]=${${n//[[:cntrl:]]/ }[1,60]}
    [[ $n == agent-gw ]] && agw_uuid=$u
  done
  (( ${run_uuids[(Ie)$xo_uuid]} )) || { cycle_fail xo "the XO VM (SITE_XO_UUID) is not in XO's running list" 1; return; }
  say "running guests recorded: ${#run_uuids} (XO VM included)"
  (( copy_left )) && say "restore-test copies left out of the cycle: $copy_left (never shut down, started or waited for; ${#copy_run} running, paused by the cycle instead of shut down)"
  o=$(fwd $T_CALL bootid 2>/dev/null | grep -m1 '^BOOTID ')
  boot0=${o#BOOTID }
  [[ $boot0 =~ '^[0-9a-f-]{36}$' ]] || { cycle_fail prepare "dom0 did not give its boot id" 1; return; }
  return 0
}

# cycle_guests_down: clean-shut every recorded guest: the others through XO in recorded order, then the agent gateway,
# the XO VM last from dom0 (xe vm-shutdown); then dom0 must show no running VM but the control domain.
#   reads run_uuids vname xo_uuid agw_uuid stop_req, T_HALT T_SHUT T_CALL; adds each guest to down_uuids as its
#   shutdown is sent (counted as ours from then: cycle_bring_back starts only what is not running)
#   returns 0, or, after it has ALREADY called cycle_bring_back (the back-out; the caller restores the autopilot):
#     1 a guest did not halt (CODE guest-halt), 2 stop requested at the top of a guest iteration (CODE stopped),
#     3 the running-VM check failed (CODE running-vm, DETAIL from cycle_assert_none_running).
#   CODE/DETAIL are set BEFORE the back-out, so they name the cause even if the back-out says more.
cycle_guests_down() {
  local u st t0
  # Final review I5 (Ruling O): a RUNNING restore-test copy is paused first (xe vm-pause from dom0; it is no guest of this
  # cycle). Re-review N1: in the SAME dom0 call, the copy must have zero VIFs (xe vif-list empty; an xe error refuses), or it
  # is not paused and the cycle backs out (exit 4 = a VIF, 3 = the list unreadable). A copy that will not pause, or fails that
  # check, backs the cycle out before any guest goes down (CODE guest-halt), the copy named.
  local prc
  for u in $copy_run; do
    dom0 $T_CALL "v=\$(xe vif-list vm-uuid=$u --minimal) || exit 3; [ -z \"\$v\" ] || exit 4; xe vm-pause uuid=$u" >/dev/null 2>&1; prc=$?
    (( prc == 4 )) && { cycle_fail guest-halt "a VM tagged restore-test ($u) has a network interface: not treated as a restore copy, not paused; clean it up or remove the tag before a host cycle; no guest went down" 1; cycle_bring_back; return 1; }
    (( prc == 3 )) && { cycle_fail guest-halt "the network interfaces of a restore-test copy ($u) could not be read on dom0: not paused; no guest went down" 1; cycle_bring_back; return 1; }
    st=$(power_state $u)
    [[ $st == (paused|halted) ]] || { cycle_fail guest-halt "a restore-test copy ($u) could not be paused (state '${st:-unknown}'); no guest went down" 1; cycle_bring_back; return 1; }
    say "restore-test copy $u paused by the cycle (not shut down; never started again by it)"
  done
  # 5. guests down (the gateway last but one, XO last from dom0)
  local -a order=()
  for u in $run_uuids; do [[ $u == $xo_uuid || $u == $agw_uuid ]] || order+=$u; done
  [[ -n $agw_uuid ]] && order+=$agw_uuid
  for u in $order $xo_uuid; do
    (( stop_req )) && { cycle_fail stopped "stop requested while shutting the guests down" 2; cycle_bring_back; return 2; }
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
    [[ $st == halted ]] || { cycle_fail guest-halt "${vname[$u]} did not halt cleanly (state '${st:-unknown}')" 1; cycle_bring_back; return 1; }
    say "halted ${vname[$u]}"
  done

  # 6. nothing but the control domain may run
  cycle_assert_none_running || { CYCLE_CODE=running-vm; cycle_bring_back; return 3; }
  return 0
}

# cycle_assert_none_running: dom0 must list no running VM but the control domain.
#   returns 0, or 1 with CYCLE_DETAIL "could not list running VMs on dom0 (exit N)" or "a VM is still running on the host"
#   (CYCLE_CODE running-vm). Changes nothing.
cycle_assert_none_running() {
  local o rc
  o=$(dom0 $T_CALL 'xe vm-list power-state=running is-control-domain=false --minimal' 2>/dev/null); rc=$?
  (( rc == 0 )) || { cycle_fail running-vm "could not list running VMs on dom0 (exit $rc)" 1; return; }
  [[ -z ${o//[[:space:]]/} ]] || { cycle_fail running-vm "a VM is still running on the host" 1; return; }
  return 0
}

# Default hooks: no-ops, defined only when the caller has not defined its own (sourcing must not replace a caller's).
(( $+functions[cycle_on_gone] )) || cycle_on_gone() { return 0; }
(( $+functions[cycle_on_back] )) || cycle_on_back() { return 0; }
# cycle_pre_power (cycle_host_poweroff, after its running-VM check, just before the shutdown is sent): status 0 = send it,
# anything else = do not (return 2 "stopped"). The default always sends.
(( $+functions[cycle_pre_power] )) || cycle_pre_power() { return 0; }

# cycle_host_reboot_send: xe host-disable + host-reboot on dom0 (the caller has checked that no VM runs).
#   sets rebooting=1 (an EXIT handler must not start guests against a rebooting host); returns 0 (the ssh status is only
#   reported: a refused reboot shows as "never rebooted" in cycle_wait_boot)
cycle_host_reboot_send() {
  rebooting=1
  dom0 120 'h=$(xe host-list --minimal) && xe host-disable uuid=$h && xe host-reboot uuid=$h' >/dev/null 2>&1
  say "host-reboot sent (ssh exit $?); waiting for a new dom0 boot id (at most ${T_DOM0_BACK} s)"
  return 0
}

# cycle_wait_boot <boot0> <limit_s>: wait (60 s first, then a read every 15 s, for <limit_s> in all) for dom0 to answer
# with a boot id other than <boot0>.
#   sets boot1 (the new id, or ""), went_away (1 = a read found dom0 silent), rebooting (0 on returns 0 and 10)
#   calls cycle_on_gone once, at the first silent read or the first new id
#   returns 0 (new id; says "dom0 back (new boot id)"), 10 (dom0 answered with the OLD id on every read, the last one
#   included, and was never silent: the reboot never happened; it has run xe host-enable), 11 (dom0 went away and no new
#   id came by the deadline: it touches nothing, neither the host nor the guests)
cycle_wait_boot() {
  local b0=$1 lim_s=$2 o t0 last_read="" gone_called=0
  boot1="" went_away=0
  t0=$SECONDS
  # Progress is read from the boot id alone, over the FULL limit: a NEW id = rebooted and back. "Never rebooted" is
  # concluded only when dom0 answered with the OLD id on every read of the window, the last one included, and was never
  # silent: a single silent read (dom0 going down) means the host is rebooting, and if no new id appears by the
  # deadline the job ends dom0-timeout without touching the host or the guests (a host that went down and stayed down
  # must not be "re-enabled" or have guests started against it; final review, Important 2).
  sleep 60
  while (( SECONDS - t0 < lim_s )); do
    o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
    boot1=${o#BOOTID }
    if [[ $boot1 =~ '^[0-9a-f-]{36}$' ]]; then last_read=$boot1; else last_read=""; went_away=1; fi
    if (( ! gone_called )) && [[ -z $last_read || $last_read != $b0 ]]; then gone_called=1; cycle_on_gone; fi
    [[ -n $last_read && $last_read != $b0 ]] && break
    boot1=""
    sleep 15
  done
  if [[ -z $boot1 ]] && (( ! went_away )) && [[ $last_read == $b0 ]]; then
    # dom0 answered with the OLD boot id throughout: the reboot never happened (host-disable or host-reboot refused).
    # Enable the host again; the caller brings the guests back.
    rebooting=0
    say "dom0 never rebooted (same boot id after ${lim_s} s): enabling the host again"
    dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-enable uuid=$h' >/dev/null 2>&1 || say "WARNING xe host-enable failed"
    return 10
  fi
  [[ -z $boot1 ]] && return 11
  rebooting=0
  say "dom0 back (new boot id)"
  return 0
}

# cycle_wait_xo: after the reboot, the XO VM running (it starts by itself, auto_poweron; started from dom0 if still
# halted after a second look) and XO's REST API answering.
#   reads xo_uuid, T_XO T_SHUT T_CALL, stop_req (xo_wait gives up at once on a stop)
#   returns 0, or 1 with CYCLE_CODE xo, CYCLE_DETAIL "XO's API did not answer within T_XO s after the reboot"
cycle_wait_xo() {
  # XO starts by itself (auto_poweron); start it from dom0 if it is still halted after the first check.
  if [[ $(power_state $xo_uuid) != running ]]; then
    sleep 60
    [[ $(power_state $xo_uuid) == running ]] || dom0 $T_SHUT "xe vm-start uuid=$xo_uuid" >/dev/null 2>&1
  fi
  xo_wait $T_XO || { cycle_fail xo "XO's API did not answer within ${T_XO} s after the reboot" 1; return; }
  return 0
}

# cycle_host_reboot [NAME=value…]: the whole reboot under the spec's name: cycle_host_reboot_send, cycle_wait_boot
# $boot0 $T_DOM0_BACK, cycle_wait_xo, the hook cycle_on_back, then cycle_health_wait with the assignments.
#   returns the first failure's status (10 or 11 from cycle_wait_boot, 1 from cycle_wait_xo), or 4 when only host-health
#   failed (CYCLE_CODE health). Callers that join the sequence midway (a resume, a power-off) call the parts instead.
cycle_host_reboot() {
  local rc
  cycle_host_reboot_send
  cycle_wait_boot $boot0 $T_DOM0_BACK; rc=$?
  case $rc in
    0)  ;;
    10) cycle_fail reboot "the host did not reboot (same dom0 boot id after ${T_DOM0_BACK} s); host enabled again" 10; return ;;
    *)  cycle_fail dom0-timeout "dom0 did not come back with a new boot id within ${T_DOM0_BACK} s" $rc; return ;;
  esac
  cycle_wait_xo || return 1
  cycle_on_back
  cycle_health_wait "$@" || { cycle_fail health "host-health.sh did not pass within ${T_HEALTH} s" 4; return; }
  return 0
}

# ----- power-off (new for host_maintenance) -----
# cycle_ilo_power: the host's power as the iLO reports it (Redfish Systems/1/ PowerState), read with the read-only
# monitor account only (never the admin account, never a POST or PATCH: the job never takes an iLO power action).
#   prints On, Off, or nothing (no answer, a TLS pin mismatch, any other value); returns 0
cycle_ilo_power() {
  local o
  o=$(ILO_USER_ITEM=ILO_MONITOR_USER ILO_PW_ITEM=ILO_MONITOR_PASSWORD lim 45 zsh $here/ilo-redfish.sh Systems/1/ 2>/dev/null) || return 0
  print -r -- "$o" | /usr/bin/python3 -I -c 'import json,sys
try: v = json.loads(sys.stdin.read()).get("PowerState")
except Exception: v = None
print(v if v in ("On", "Off") else "")' 2>/dev/null
  return 0
}

# cycle_host_poweroff: dom0 must run no VM but the control domain; then xe host-disable + host-shutdown; then the iLO
# is read every 15 s for up to T_OFF s until PowerState reads Off.
#   reads boot0, T_OFF T_CALL
#   sets rebooting=1 (the host-down guard, as cycle_host_reboot_send does) once the shutdown is about to be sent, so an
#   EXIT handler never starts guests against a host that is off or going off; back to 0 only on return 20
#   returns 0 (the iLO reads Off), or with CYCLE_CODE/CYCLE_DETAIL set:
#     1  running-vm: the running-VM check failed (nothing was sent)
#     2  stopped: the caller's hook cycle_pre_power refused after that check (a Stop arrived during it; nothing was
#        sent, rebooting stays 0; host_maintenance Task 3, Task 2 review m1)
#     20 not-off: the iLO never read Off and dom0 still answers with boot0 (the shutdown did not happen): it has run
#        xe host-enable; the caller brings the guests back (plan ruling 5)
#     21 not-off: the iLO never read Off and dom0 does not answer, or answers with ANOTHER boot id (the host restarted;
#        the detail says which): it touches nothing more
cycle_host_poweroff() {
  local t0 o b
  cycle_assert_none_running || { CYCLE_CODE=running-vm; return 1; }
  # The LAST look before the power action: the check above is one ssh call, and a Stop that arrives during it must
  # still keep the shutdown from being sent. The hook (default: always go on) decides; nothing has been sent yet.
  cycle_pre_power || { cycle_fail stopped "stop requested before the power action was sent" 2; return; }
  rebooting=1
  dom0 120 'h=$(xe host-list --minimal) && xe host-disable uuid=$h && xe host-shutdown uuid=$h' >/dev/null 2>&1
  say "host-shutdown sent (ssh exit $?); waiting for the iLO to read the power Off (at most ${T_OFF} s)"
  t0=$SECONDS
  while (( SECONDS - t0 < T_OFF )); do
    sleep 15
    [[ $(cycle_ilo_power) == Off ]] && { say "the iLO reads the host's power Off"; return 0; }
  done
  o=$(fwd 30 bootid 2>/dev/null | grep -m1 '^BOOTID ')
  b=${o#BOOTID }
  if [[ $b =~ '^[0-9a-f-]{36}$' && $b == $boot0 ]]; then
    rebooting=0
    say "the host did not power off (same dom0 boot id after ${T_OFF} s): enabling the host again"
    dom0 $T_CALL 'h=$(xe host-list --minimal) && xe host-enable uuid=$h' >/dev/null 2>&1 || say "WARNING xe host-enable failed"
    cycle_fail not-off "the iLO did not read the power Off within ${T_OFF} s and dom0 still answers with its old boot id; host enabled again" 20
    return
  fi
  if [[ $b =~ '^[0-9a-f-]{36}$' ]]; then
    cycle_fail not-off "the iLO did not read the power Off within ${T_OFF} s and dom0 answers with a NEW boot id (the host restarted instead); guests not started" 21
    return
  fi
  cycle_fail not-off "the iLO did not read the power Off within ${T_OFF} s and dom0 does not answer" 21
}

# ----- state file (JSON Lines; the only writer is lib/cycle-state.py; plan ruling 1) -----
# Every helper below is a no-op returning 0 when CYCLE_STATE is empty or DRY is 1 (a dry run writes nothing), except
# where its header says otherwise. Failures print the writer's one-line reason through say() and return 1.

# cycle_state_path <plan id>: prints ~/.local/share/vmh000-xcpng/maintenance/<plan id>.json and makes the folder
# (mode 700; not in a dry run). Returns 1 for a malformed plan id (nothing printed) or a folder it cannot make private.
cycle_state_path() {
  [[ ${1-} =~ '^p-[a-z0-9]{10,40}$' ]] || return 1
  local d=$HOME/.local/share/vmh000-xcpng/maintenance
  if (( ! DRY )); then
    mkdir -p -m 700 $d 2>/dev/null && chmod 700 $d 2>/dev/null || return 1
  fi
  print -r -- "$d/$1.json"
}

# cycle_cs <args…>: run cycle-state.py; on refusal say its ERROR line and return 1
cycle_cs() {
  local o
  o=$(/usr/bin/python3 -I $here/lib/cycle-state.py "$@" 2>&1) && return 0
  say "state file: ${${o%%$'\n'*}:-cycle-state.py failed}"
  return 1
}

# cycle_state_init <job> <mode> <plan id> [<key> <component> <version> <pkg_name> <up_dir>]: writes the "recorded" line
# (O_EXCL, mode 600) from the globals boot0 xo_uuid agw_uuid ap_prior run_uuids vname; the five firmware fields only
# for job "firmware" (pkg_name and up_dir may be "" until the package is on dom0). Returns 1 if the file exists or a
# field fails its shape.
cycle_state_init() {
  [[ -z $CYCLE_STATE ]] || (( DRY )) && return 0
  local u js
  local -a g=()
  for u in $run_uuids; do g+=($u "${vname[$u]-}"); done
  js=$(jq -cn --arg job "$1" --arg mode "$2" --arg plan "$3" --arg boot0 "$boot0" --arg xo "$xo_uuid" \
         --arg agw "$agw_uuid" --arg ap "$ap_prior" --arg key "${4-}" --arg comp "${5-}" --arg ver "${6-}" \
         --arg pkg "${7-}" --arg up "${8-}" '
    {job: $job, mode: $mode, plan: $plan, boot0: $boot0, xo_uuid: $xo, agw_uuid: $agw, ap_prior: $ap,
     guests: ($ARGS.positional as $p | [range(0; $p | length; 2) as $i | {uuid: $p[$i], name: $p[$i + 1]}])}
    + (if $job == "firmware" then {key: $key, component: $comp, version: $ver, pkg_name: $pkg, up_dir: $up} else {} end)' \
       --args -- "${g[@]}" 2>/dev/null) || { say "state file: the recorded line could not be built"; return 1; }
  cycle_cs init $CYCLE_STATE "$js"
}

# cycle_state_step <step> [key=value…]: appends a step line (names and keys: cycle-state.py step)
cycle_state_step() {
  [[ -z $CYCLE_STATE ]] || (( DRY )) && return 0
  cycle_cs step $CYCLE_STATE "$@"
}

# cycle_state_run: appends this script's run line (its pid, $$, and that process's start time as ps reads it)
cycle_state_run() {
  [[ -z $CYCLE_STATE ]] || (( DRY )) && return 0
  cycle_cs run $CYCLE_STATE $$
}

# cycle_state_load [<file>]: reads and validates a state file (default CYCLE_STATE) and sets run_uuids vname xo_uuid
# agw_uuid boot0 ap_prior, cs_last cs_job cs_mode cs_plan cs_final cs_reached_down cs_host_off_epoch ("" when no
# host_off step) and, for firmware, cs_fw_key cs_fw_component cs_fw_version cs_pkg_name cs_up_dir ("" for "-").
# On success CYCLE_STATE is set to the file. Returns 1 (nothing set) when cycle-state.py refuses the file; a no-op
# returning 0 when DRY is 1 or neither a file nor CYCLE_STATE is given.
# A load also restores the cycle's working state (controller's ruling, Task 1 fix round 1):
#   down_uuids = every recorded guest, on EVERY load (not only once guests_down is written: a job can die half-way
#     through the shutdown loop with some guests already halted; cycle_bring_back skips the ones that run);
#   rebooting = 1 when the last step is host_off, host_rebooting or flashed (the host is off, rebooting or not yet
#     checked: no EXIT handler may start guests against it; the caller clears it once host_back is proven), else 0;
#   ap_changed = 1 when the recorded prior state was on and the last step is not done (the old run may have ended
#     without restoring it), else 0. A caller that ends held_unhealthy or stopped (with the host off) must set
#     ap_changed=0 before it exits (plan ruling 7), first run or resumed alike. Residual: the file does not record
#     whether a restore already happened, so a resume of a "failed" cycle switches the autopilot on again even if the
#     owner switched it off by hand since.
cycle_state_load() {
  local f=${1:-$CYCLE_STATE} o l
  [[ -z $f ]] || (( DRY )) && return 0
  o=$(/usr/bin/python3 -I $here/lib/cycle-state.py load $f 2>&1) || { say "state file: ${${o%%$'\n'*}:-unreadable}"; return 1; }
  local -a ru=() k=()
  local -A vn=() kv=()
  for l in ${(f)o}; do
    if [[ $l =~ '^GUEST ([0-9a-f-]{36}) (.+)$' ]]; then ru+=$match[1]; vn[$match[1]]=$match[2]
    elif [[ $l =~ '^FW ([^ ]+) ([^ ]+) (.+) ([^ ]+) ([^ ]+)$' ]]; then k=("${match[@]}")
    elif [[ $l =~ '^([A-Z_0-9]+) ([^ ]+)$' ]]; then kv[$match[1]]=$match[2]
    else say "state file: unexpected line from the reader"; return 1; fi
  done
  local n
  for n in LAST JOB MODE PLAN BOOT0 XO AGW AP FINAL REACHED_DOWN HOSTOFF; do
    [[ -n ${kv[$n]-} ]] || { say "state file: the reader gave no $n"; return 1; }
  done
  [[ ${kv[JOB]} != firmware ]] || (( ${#k} == 5 )) || { say "state file: the reader gave no FW line"; return 1; }
  run_uuids=($ru) vname=("${(@kv)vn}") down_uuids=($ru)
  xo_uuid=${kv[XO]} agw_uuid=${kv[AGW]#-} boot0=${kv[BOOT0]} ap_prior=${kv[AP]}
  cs_last=${kv[LAST]} cs_job=${kv[JOB]} cs_mode=${kv[MODE]} cs_plan=${kv[PLAN]} cs_final=${kv[FINAL]}
  cs_reached_down=${kv[REACHED_DOWN]} cs_host_off_epoch=${kv[HOSTOFF]#-}
  cs_fw_key="" cs_fw_component="" cs_fw_version="" cs_pkg_name="" cs_up_dir=""
  (( ${#k} == 5 )) && cs_fw_key=$k[1] cs_fw_component=$k[2] cs_fw_version=$k[3] cs_pkg_name=${k[4]#-} cs_up_dir=${k[5]#-}
  rebooting=0; [[ $cs_last == (host_off|host_rebooting|flashed) ]] && rebooting=1
  ap_changed=0; [[ $ap_prior == on && $cs_last != done ]] && ap_changed=1
  CYCLE_STATE=$f
  return 0
}

# ----- resume helpers (lifted from host-maintenance.sh in roadmap 2.2, behaviour unchanged; used by host-maintenance.sh and
# bios-apply.sh). resume_ap_gate reads the CALLER's global rec_epoch (the cycle's recorded time, from rec_epoch_of), and
# ap_changed / AP_FILE as cycle_autopilot_restore does.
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

