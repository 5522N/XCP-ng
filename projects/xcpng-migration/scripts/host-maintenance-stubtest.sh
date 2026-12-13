#!/bin/zsh
# host-maintenance-stubtest.sh: runs host-maintenance.sh's LIVE paths (not the dry run) against stubs, to prove both
# cycles (reboot, poweroff), the health hold after a power-off, the back-outs, Stop at each phase, the refusals, the
# state file (steps, mode, never appended after a final line) and the last-line and PUSH contracts.
#
# Nothing real is reached: the script runs from a COPY of the scripts in a temporary tree with the fixture site.conf
# (RFC 5737 addresses), its own LOG.md and CHANGES.md; HOME is a temporary folder (autopilot switch, ops lock, state
# file); xo-api.sh, ilo-redfish.sh, autopilot-ctl.sh and host-health.sh are stubs in the copy; ssh and sleep are shims
# first on PATH. The stubs keep a fake host in a state folder (power state per VM, boot id, iLO power, flags) and log
# every call; the checks read that log, the job's output and the state file. The time limits are shortened in the copy
# with sed (reminders every loop, at most 3). The harness follows host-cycle-test.sh (whose iLO stub logs EVERY
# argument, so a POST or an Actions/ path would show) and firmware-apply-stubtest.sh (the broker-like wrapper).
# A Stop (USR1, the broker's) or an external TERM is delivered deterministically: a stub signals the job's pid (written
# by the broker-like wrapper to the state folder's jobpid) at a chosen call: the older flags (term-on-shutdown,
# term-at-read, term-on-reboot; USR1 unless the flag file "sig" says TERM) or usr1-at=<text> / term-at=<text> (the
# usr1-at-n-th / term-at-n-th call whose log line contains <text>; default the first).
# Task 3 adds resume (state fixtures written by lib/cycle-state.py itself, their run line naming a process that is gone)
# and guests-up (the cycle's state file, the lock held for the guests-up plan's own id).
# Usage: zsh host-maintenance-stubtest.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/hostmaint-stub.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

X=$t/proj/xcpng-migration S=$t/state B=$t/bin H=$t/home
mkdir -p $X/scripts/lib $X/host $S $B $H/.local/share/vmh000-xcpng $t/saved
command cp -f $here/host-maintenance.sh $here/log-append.py $here/site.sh $X/scripts/
command cp -f $here/lib/host-cycle.zsh $here/lib/cycle-state.py $X/scripts/lib/
command cp -f $here/../host/fw-dom0.sh $X/host/
# Short limits (seconds) so every wait runs out quickly; the logic is unchanged. Reminders at every loop of the power-off
# wait (first after 0 s, then every 0 s), at most 3, so the cap shows.
sed -i '' -e 's/^T_HALT=[0-9]*/T_HALT=2/' -e 's/^T_SHUT=[0-9]*/T_SHUT=20/' -e 's/^T_DOM0_BACK=[0-9]*/T_DOM0_BACK=3/' \
  -e 's/^T_XO=[0-9]*/T_XO=3/' -e 's/^T_HEALTH=[0-9]*/T_HEALTH=2/' -e 's/^T_ADDR=[0-9]*/T_ADDR=2/' -e 's/^T_ARC=[0-9]*/T_ARC=2/' \
  -e 's/^T_CALL=[0-9]*/T_CALL=20/' -e 's/^T_OFF=[0-9]*/T_OFF=2/' -e 's/^T_REMIND_FIRST=[0-9]*/T_REMIND_FIRST=0/' \
  -e 's/^T_REMIND_EVERY=[0-9]*/T_REMIND_EVERY=0/' -e 's/^T_REMIND_MAX=[0-9]*/T_REMIND_MAX=3/' $X/scripts/host-maintenance.sh
grep -q '^T_REMIND_MAX=3' $X/scripts/host-maintenance.sh && grep -q '^T_OFF=2' $X/scripts/host-maintenance.sh ||
  { print -r -- "FAIL  the time limits could not be shortened in the copy"; exit 1; }
# Two unexpected exits (an error, not a signal), injected into the COPY only behind flag files, as
# firmware-apply-exittest.sh does: abort-down just after the guests_down record (phase before, guests down, host up),
# abort-off inside the power-off wait (host off). Each sed must change the copy exactly once.
inj() {   # inj <sed address pattern> <a|i> <flag>
  local F=$X/scripts/host-maintenance.sh before=$(cksum < $X/scripts/host-maintenance.sh)
  sed -i '' -e "/$1/$2\\
  [[ -e \$FWT_STATE/$3 ]] \&\& exit 3   # stubtest injection
" $F
  [[ $(cksum < $F) != $before && $(grep -c "FWT_STATE/$3 ]]" $F) == 1 ]]
}
inj '^maint_log "GUESTS DOWN"' a abort-down || { print -r -- "FAIL  injection abort-down"; exit 1; }
inj '# T_POLL in 5 s pieces' i abort-off || { print -r -- "FAIL  injection abort-off"; exit 1; }

XO=00000000-0000-4000-8000-000000000008 AGW=00000000-0000-4000-8000-000000000001
GA=00000000-0000-4000-8000-000000000002 GW=00000000-0000-4000-8000-000000000003 GB=00000000-0000-4000-8000-000000000004
CP=00000000-0000-4000-8000-00000000c0c0
PLAN=p-stubmaint0001 GPLAN=p-stubguests001
SF=$H/.local/share/vmh000-xcpng/maintenance/$PLAN.json
# The fixture site.conf of firmware-apply-stubtest.sh, as it is.
SITECONF="SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_XO_UUID=$XO
SITE_XO_PINNEDPUBKEY=sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
SITE_ILO=127.0.0.1
SITE_ILO_PIN=sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
SITE_AGW=192.0.2.9
SITE_LAN_PREFIX=192.0.2
SITE_LAN_GW=192.0.2.1
SITE_DNS1=192.0.2.1
SITE_DNS2=198.51.100.254
SITE_DOMAIN=lab.example
SITE_SBX_PREFIX=10.99
SITE_GUESTS=\"guest-a guest-w\"
SITE_LINUX_GUEST=guest-a
SITE_LINUX_GUEST_ADDR=192.0.2.17
SITE_WINDOWS_GUEST=guest-w
SITE_MAC_LAN=127.0.0.1"
print -r -- "$SITECONF" > $X/site.conf

# ---------------- stubs (in the copy) ----------------
# job_term (shared by the stubs): a signal to the job, found by the pid in the state file's run line: USR1 (the broker's
# Stop, controller ruling) unless the flag file "sig" names another (TERM = the Mac shutting down).
cat > $S.term.zsh <<'HMEOF'
# The pid comes from the wrapper (jobpid), never from the state file: a resume fixture's file holds an older run line.
job_term() {
  local p; p=$(<$FWT_STATE/jobpid) 2>/dev/null
  local sg=USR1; [[ -e $FWT_STATE/sig ]] && sg=$(<$FWT_STATE/sig)
  [[ -n $p ]] && { print -r -- "SIGNAL $sg $p" >> $FWT_STATE/calls; kill -$sg $p; }
}
# sig_at <logged call line>: the usr1-at / term-at flags. Each counts the calls whose line contains its text and, at the
# count in <flag>-n (default 1), signals the job once (USR1 = the broker's Stop, TERM = the Mac shutting down).
sig_at() {
  local k sg f c want p
  for k sg in usr1-at USR1 term-at TERM; do
    f=$FWT_STATE/$k
    [[ -e $f && ! -e $f.done ]] || continue
    [[ $1 == *"$(<$f)"* ]] || continue
    c=$(( $(cat $f.count 2>/dev/null || print 0) + 1 )); print $c > $f.count
    want=1; [[ -e $f-n ]] && want=$(<$f-n)
    (( c == want )) || continue
    touch $f.done
    p=$(<$FWT_STATE/jobpid) 2>/dev/null
    [[ -n $p ]] && { print -r -- "SIGNAL $sg $p" >> $FWT_STATE/calls; kill -$sg $p; }
  done
}
HMEOF
# xo-api.sh: the VM list from the fake host (paused-<uuid> = Paused); clean_shutdown halts the VM unless stuck-<uuid>;
# term-on-shutdown: the first clean_shutdown also sends the job TERM. XO answers only while the XO VM runs.
cat > $X/scripts/xo-api.sh <<'HMEOF'
#!/bin/zsh
S=$FWT_STATE r=$1
source $S.term.zsh
print -r -- "xo $r" >> $S/calls
sig_at "xo $r"
[[ $(<$S/pw/$FWT_XO) == running ]] || exit 7
# xo-silent: XO's API never answers once the host has rebooted or been powered on again
[[ -e $S/xo-silent && -e $S/rebooted ]] && exit 7
# xo-fail-once: the first call after the host came back fails (XO still booting)
[[ -e $S/xo-fail-once && -e $S/rebooted && ! -e $S/xo-failed ]] && { touch $S/xo-failed; exit 7; }
case $r in
  vms\?fields=*)
    print -n "["; sep="" i=20
    while read -r u nm; do
      st=$(<$S/pw/$u); i=$((i+1))
      if [[ -e $S/paused-$u || $st == paused ]]; then ps=Paused ip=""; elif [[ $st == running ]]; then ps=Running ip=192.0.2.$i; else ps=Halted ip=""; fi
      # tags-<uuid>: the VM's tags as a JSON list (a restore-test copy, final review I5)
      tg=""; [[ -e $S/tags-$u ]] && tg=",\"tags\":$(<$S/tags-$u)"
      print -n "$sep{\"uuid\":\"$u\",\"name_label\":\"$nm\",\"power_state\":\"$ps\",\"mainIpAddress\":\"$ip\"$tg}"; sep=,
    done < $S/vms
    print "]" ;;
  vms/*/actions/clean_shutdown*)
    u=${${r#vms/}%%/*}
    [[ -e $S/stuck-$u ]] || print halted > $S/pw/$u
    [[ -e $S/term-on-shutdown && ! -e $S/termed ]] && { touch $S/termed; job_term; }
    print "{}" ;;
esac
HMEOF
# ilo-redfish.sh: logs the account items and EVERY argument; Systems/1/ gives the fake host's power. While the host is
# off (host-shutdown took effect) each read is counted: off-reads (a number) keeps it Off for that many reads, then the
# "owner presses the button": On, a new boot id, the XO VM running (auto_poweron). term-at-read (a number): the read
# with that count also sends the job TERM. ilo-mute-on (final review I3): the iLO read path breaks when the host comes
# back on: that read and every later one give no answer (dom0's new boot id is then the only sign).
cat > $X/scripts/ilo-redfish.sh <<'HMEOF'
#!/bin/zsh
S=$FWT_STATE
source $S.term.zsh
print -r -- "ilo ${ILO_USER_ITEM:-admin} ${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD} $*" >> $S/calls
sig_at "ilo $*"
[[ -e $S/ilo-dead ]] && exit 0   # ilo-dead: the iLO gives no answer at all
[[ -e $S/ilo-mute-on && -e $S/rebooted ]] && exit 0
case $1 in
  Systems/1/)
    # on-reads=N: a shutdown already in flight: N reads On, then the host goes off by itself (dom0 silent from then)
    if [[ ! -e $S/off && -e $S/on-reads ]]; then
      oc=$(( $(cat $S/oncount 2>/dev/null || print 0) + 1 )); print $oc > $S/oncount
      (( oc > $(<$S/on-reads) )) && { touch $S/off; print '{"PowerState":"Off"}'; exit 0; }
    fi
    if [[ -e $S/off ]]; then
      c=$(( $(cat $S/offcount 2>/dev/null || print 0) + 1 )); print $c > $S/offcount
      [[ -e $S/term-at-read && $(<$S/term-at-read) == $c ]] && job_term
      if [[ -e $S/off-reads ]] && (( c > $(<$S/off-reads) )); then
        command rm -f $S/off; touch $S/rebooted; print running > $S/pw/$FWT_XO
        [[ -e $S/ilo-mute-on ]] && exit 0
        print '{"PowerState":"On"}'
      else
        print '{"PowerState":"Off"}'
      fi
    else
      print '{"PowerState":"On"}'
    fi ;;
esac
HMEOF
cat > $X/scripts/autopilot-ctl.sh <<'HMEOF'
#!/bin/zsh
source $FWT_STATE.term.zsh
print -r -- "autopilot $1 actor=${VMH000_ACTOR-}" >> $FWT_STATE/calls
sig_at "autopilot $1"
print -r -- "{\"enabled\": $([[ $1 == on ]] && print true || print false)}" > ~/.local/share/vmh000-xcpng/autopilot.json
# term-on-autopilot: the first switch-off also sends TERM to the job (this stub <- lim's perl <- the job), before the
# job has written its recorded line
if [[ $1 == off && -e $FWT_STATE/term-on-autopilot ]]; then
  jp=$(ps -o ppid= -p $PPID | tr -d ' ')
  print -r -- "SIGNAL TERM $jp" >> $FWT_STATE/calls; kill -TERM $jp
fi
HMEOF
# host-health.sh: logs HOST_HEALTH_OFF_S; unhealthy = FAIL (exit 1)
cat > $X/scripts/host-health.sh <<'HMEOF'
#!/bin/zsh
source $FWT_STATE.term.zsh
print -r -- "host-health off_s=${HOST_HEALTH_OFF_S-unset}" >> $FWT_STATE/calls
sig_at "host-health"
[[ -e $FWT_STATE/unhealthy ]] && { print "FAIL  SD config backup: fixture"; exit 1; }
print "PASS  all"; exit 0
HMEOF

# ---------------- PATH shims ----------------
# ssh: the fake dom0 (fw-dom0.sh's bootid, xe) and the Arc guests. Flags (files in the state folder):
#   noreboot   host-reboot is refused (dom0 keeps its old id)
#   dies       after host-reboot dom0 answers once more with the old id, then never again
#   ghost      a VM that is not a guest stays running (xe vm-list)
#   never-off  host-shutdown has no effect (the iLO keeps reading On, dom0 keeps its old id)
#   term-on-reboot  host-reboot also sends the job TERM (a Stop after the point of no return)
cat > $B/ssh <<'HMEOF'
#!/bin/zsh
S=$FWT_STATE cmd=${@[-1]}
source $S.term.zsh
print -r -- "ssh $cmd" >> $S/calls
sig_at "ssh $cmd"
case $cmd in
  "bash -s -- "*)
    cat > /dev/null
    a=(${(Q)${(z)${cmd#bash -s -- }}})
    case $a[1] in
      bootid)
        [[ -e $S/off ]] && exit 255
        # silent-reads=N: dom0 silent for N bootid reads (rebooting), then back with the new id
        if [[ -e $S/silent-reads ]]; then
          sc=$(( $(cat $S/silentcount 2>/dev/null || print 0) + 1 )); print $sc > $S/silentcount
          (( sc <= $(<$S/silent-reads) )) && exit 255
          touch $S/rebooted; print running > $S/pw/$FWT_XO
        fi
        if [[ -e $S/dead ]]; then [[ -e $S/answered ]] && exit 255; touch $S/answered; print "BOOTID 11111111-1111-1111-1111-111111111111"
        elif [[ -e $S/rebooted ]]; then print "BOOTID 22222222-2222-2222-2222-222222222222"
        else print "BOOTID 11111111-1111-1111-1111-111111111111"; fi ;;
    esac ;;
  "xe vm-param-get uuid="*) u=${${cmd#xe vm-param-get uuid=}%% *}; cat $S/pw/$u ;;
  "xe vm-shutdown uuid="*) u=${cmd#xe vm-shutdown uuid=}; [[ -e $S/stuck-$u ]] || print halted > $S/pw/$u ;;
  "xe vm-start uuid="*) u=${cmd#xe vm-start uuid=}; print running > $S/pw/$u ;;
  "xe vm-pause uuid="*) u=${cmd#xe vm-pause uuid=}; print paused > $S/pw/$u ;;
  'v=$(xe vif-list vm-uuid='*)
    # re-review N1: the copy's VIF check and pause in one dom0 call (vif-<uuid>: the VM has a VIF -> exit 4)
    u=${${cmd#v=\$\(xe vif-list vm-uuid=}%% *}
    [[ -e $S/vif-$u ]] && exit 4
    [[ -e $S/nopause-$u ]] || print paused > $S/pw/$u ;;
  "xe vm-list power-state=running"*)
    l=""; [[ -e $S/ghost ]] && l="99999999-9999-4999-8999-999999999999,"
    for f in $S/pw/*(N); do [[ $(<$f) == running ]] && l+="${f:t},"; done; print -r -- "${l%,}" ;;
  *host-param-get*enabled*) [[ -e $S/disabled ]] && print false || print true ;;   # disabled: host-disable was sent
  *host-reboot*)
    [[ -e $S/noreboot ]] && exit 1
    [[ -e $S/dies ]] && { touch $S/dead; exit 0; }
    touch $S/rebooted; print running > $S/pw/$FWT_XO
    [[ -e $S/term-on-reboot ]] && job_term ;;
  *host-shutdown*) [[ -e $S/never-off ]] || touch $S/off ;;
  *host-enable*) : ;;
  "azcmagent show"*) print "Agent Status   : Connected" ;;
  powershell*) cat > /dev/null; print "Connected" ;;
esac
exit 0
HMEOF
cat > $B/sleep <<'HMEOF'
#!/bin/zsh
exec /bin/sleep 0.01
HMEOF
chmod +x $B/* $X/scripts/*.sh

# run_scn <case name> <mode> [flags…]: a fresh fake host (all VMs running, autopilot on, no state file), then the live
# script under a broker-like wrapper holding the maintenance lock for broker-plan:p-stubmaint0001. A flag k=v writes v
# into the flag file k; a bare flag creates it. Sets out rc last calls steps final_held; keeps a copy of the state
# file (with its folder mode) under $t/saved/<case name> for the broker reader check at the end.
#   <mode> resume runs "resume p-stubmaint0001"; guests-up runs "guests-up p-stubmaint0001 p-stubguests001" with the lock
#   held for the guests-up plan (the state file read is still the cycle's). LOCKPLAN=<id> holds the lock for another
#   plan instead; HMS=<file name> runs another copy of the script from the same folder.
#   Extra flags read here: all-halted (every VM halted), ap=off (the autopilot switch reads off), ap-new (the switch file
#   is dated one hour AFTER now, i.e. changed since any fixture's recorded line; otherwise it is dated one hour before).
run_scn() {
  local name=$1 mode=$2; shift 2
  local -a jargs=($mode $PLAN); local lp=$PLAN
  # BIOSTAG=<experiment|backout-n> (roadmap 2.2): guests-up of a BIOS experiment's cycle (the 4th argument)
  [[ $mode == guests-up ]] && { jargs=(guests-up $PLAN $GPLAN ${BIOSTAG-}); lp=$GPLAN; }
  [[ -n ${LOCKPLAN-} ]] && lp=$LOCKPLAN
  command rm -rf -- $S $H/.local/share/vmh000-xcpng/maintenance; mkdir -p $S/pw
  print -r -- "$GA guest-a
$AGW agent-gw
$GB guest-b
$GW guest-w
$XO xo" > $S/vms
  local u; for u in $GA $AGW $GB $GW $XO; do print running > $S/pw/$u; done
  : > $S/calls
  local f; for f in "$@"; do [[ $f == *=* ]] && print -r -- ${f#*=} > $S/${f%%=*} || touch $S/$f; done
  [[ -e $S/all-halted ]] && for u in $GA $AGW $GB $GW $XO; do print halted > $S/pw/$u; done
  # restore-copy (final review I5): a running restore-test copy, listed by XO with its tag
  if [[ -e $S/restore-copy ]]; then
    print -r -- "$CP [restore test] guest-a (20261213T110000Z)" >> $S/vms
    print -r -- '["restore-test","no-auto-patch","maintenance"]' > $S/tags-$CP; print running > $S/pw/$CP
  fi
  local apf=$H/.local/share/vmh000-xcpng/autopilot.json
  # ap-keep: the switch file exactly as the previous run left it (content and time: the real ordering, R11)
  if [[ ! -e $S/ap-keep ]]; then
    [[ -e $S/ap && $(<$S/ap) == off ]] && print '{"enabled": false}' > $apf || print '{"enabled": true}' > $apf
    # The switch file's time, set explicitly (a resume compares it with the recorded line's time; never a second boundary)
    if [[ -e $S/ap-new ]]; then touch -t $(date -v+1H +%Y%m%d%H%M.%S) $apf; else touch -t $(date -v-1H +%Y%m%d%H%M.%S) $apf; fi
  fi
  print -r -- "# LOG" > $X/LOG.md
  print -r -- "| When | Where | What | Undo |" > $X/CHANGES.md
  [[ -n ${PRESTATE-} ]] && { mkdir -p -m 700 ${SF:h}; command cp -f $PRESTATE $SF; chmod 600 $SF; }
  out=$(env -u HOSTMAINT_DRYRUN HOME=$H PATH=$B:$PATH FWT_STATE=$S FWT_XO=$XO HMT_PLAN=$lp \
        zsh -c '
          # as the broker: the lock (kind maintenance, holder broker-plan:<plan id>) records THIS wrapper pid, and the
          # job is a child of the wrapper (not its last command, so not exec'"'"'d); its pid goes to jobpid for the stubs
          L=~/.local/share/vmh000-xcpng/ops.lock; rm -rf $L; mkdir -p $L
          print -r -- "{\"holder\":\"broker-plan:$HMT_PLAN\",\"op\":\"x\",\"pid\":$$,\"since\":\"2026-12-11T00:00:00Z\",\"kind\":\"maintenance\"}" > $L/owner.json
          zsh "$@" 2>&1 &
          print $! > $FWT_STATE/jobpid
          wait $!; r=$?; exit $r' job $X/scripts/${HMS:-host-maintenance.sh} $jargs 2>&1); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]
  calls=$(<$S/calls)
  steps="" final_held=""
  if [[ -f $SF ]]; then
    steps=$(jq -r 'select(.step) | .step' $SF 2>/dev/null | paste -sd, -)
    final_held=$(tail -1 $SF | jq -r 'if has("guests_held") then .guests_held else "absent" end' 2>/dev/null)
    mkdir -p -m 700 $t/saved/$name/maintenance && command cp -p $SF $t/saved/$name/maintenance/
  fi
}
has()  { print -r -- "$calls" | grep -qF -- "$1"; }
# first_line_no <text>: line number of the first call containing <text> (0 when none)
first_line_no() { local x=$(print -r -- "$calls" | grep -nF -- "$1" | head -1); print ${x:-0} | cut -d: -f1; }
ap_restored() { has "autopilot off" && has "autopilot on" && (( $(first_line_no "autopilot off") < $(first_line_no "autopilot on") )); }
ap_left_off() { has "autopilot off" && ! has "autopilot on"; }
pushes() { print -r -- "$out" | grep -E '^PUSH!? '; }
# no PUSH line holds an address or a guest name (the fixture's addresses and names)
push_clean() { ! pushes | grep -qE '192\.0\.2|198\.51\.100|127\.0\.0|guest-[a-z]|agent-gw|(^|[^a-z])xo([^a-z]|$)'; }
starts_of() { print -r -- "$calls" | grep -c "xe vm-start uuid=$1"; }

# ---------------- M1 reboot: the whole cycle ----------------
run_scn m1 reboot
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ok "M1 reboot: exit 0, last line exactly MAINT_OK reboot" || bad "M1: rc $rc last '$last'"
(( $(first_line_no "vms/$GB/actions/clean_shutdown") > $(first_line_no "vms/$GA/actions/clean_shutdown") &&
   $(first_line_no "vms/$GW/actions/clean_shutdown") > $(first_line_no "vms/$GB/actions/clean_shutdown") &&
   $(first_line_no "vms/$AGW/actions/clean_shutdown") > $(first_line_no "vms/$GW/actions/clean_shutdown") &&
   $(first_line_no "xe vm-shutdown uuid=$XO") > $(first_line_no "vms/$AGW/actions/clean_shutdown") )) &&
  ok "M1 shutdown order: the others, then the gateway, XO last from dom0" || bad "M1 shutdown order wrong"
has "host-disable" && has "host-reboot" && ! has "host-shutdown" && ok "M1 host-disable + host-reboot sent (no host-shutdown)" || bad "M1 host-disable/host-reboot missing"
[[ $steps == "recorded,guests_down,host_rebooting,host_back,guests_up,checks_ok,done" ]] && ok "M1 state steps exactly recorded,guests_down,host_rebooting,host_back,guests_up,checks_ok,done" || bad "M1 steps: $steps"
[[ $final_held == false ]] && ok "M1 final line done with guests_held false" || bad "M1 final guests_held: $final_held"
[[ $(stat -f %Lp $SF) == 600 && $(stat -f %Lp ${SF:h}) == 700 ]] && ok "M1 state file mode 600, folder 700" || bad "M1 modes: file $(stat -f %Lp $SF) folder $(stat -f %Lp ${SF:h})"
grep -q '"run":{"pid":' $SF && ok "M1 state file holds the run line" || bad "M1 no run line"
[[ "$(pushes)" == "PUSH maintenance: guests shutting down
PUSH host rebooting
PUSH host back: starting guests
PUSH maintenance done: all guests up" ]] && ok "M1 pushes in order: guests shutting down, host rebooting, host back: starting guests, maintenance done: all guests up" || bad "M1 pushes: $(pushes | tr '\n' '|')"
push_clean && ok "M1 no PUSH line holds an address or a guest name" || bad "M1 a PUSH line holds a site value"
ap_restored && ok "M1 autopilot off, then on" || bad "M1 autopilot not off-then-on"
grep -q 'Host maintenance reboot STARTED\*\* (host-maintenance.sh, broker job of an approved host_maintenance plan p-stubmaint0001)' $X/LOG.md &&
  grep -q 'Host maintenance reboot OK\*\*' $X/LOG.md && ok "M1 LOG.md has STARTED … OK" || bad "M1 LOG.md: $(grep -o 'Host maintenance [a-z]* [A-Z ]*\*\*' $X/LOG.md | tr '\n' '|')"
for ph in "GUESTS DOWN" "HOST REBOOTING" "HOST BACK"; do grep -q "Host maintenance reboot $ph\*\*" $X/LOG.md || bad "M1 LOG.md lacks $ph"; done
grep -q "| host-01 | Host maintenance reboot: " $X/CHANGES.md && grep -q "approved plan p-stubmaint0001" $X/CHANGES.md &&
  ok "M1 CHANGES.md row 'Host maintenance reboot'" || bad "M1 no CHANGES.md row"
(( $(starts_of $AGW) == 1 && $(first_line_no "xe vm-start uuid=$AGW") < $(first_line_no "xe vm-start uuid=$GA") )) && ok "M1 gateway started before the other guests" || bad "M1 start order wrong"
print -r -- "$out" | grep -vE '^(PUSH!? |MAINT_)' | grep -qvE '^[0-9]{2}:[0-9]{2}:[0-9]{2} ' && bad "M1 a line is neither a say line, a PUSH nor the last line" || ok "M1 every other output line is a timed say line"

# ---------------- MC reboot with a running restore-test copy (roadmap 2.7 final review I5, Ruling O) ----------------
run_scn mc reboot restore-copy
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ok "MC: a running restore copy does not stop the cycle: MAINT_OK reboot" || bad "MC: rc $rc last '$last'"
has "xe vm-pause uuid=$CP" && (( $(first_line_no "xe vm-pause uuid=$CP") < $(first_line_no "vms/$GA/actions/clean_shutdown") )) && ! has "vms/$CP/actions/clean_shutdown" &&
  ! has "xe vm-shutdown uuid=$CP" && (( $(starts_of $CP) == 0 )) && ok "MC: the copy is paused first, never shut down or started" || bad "MC: copy calls: $(print -r -- "$calls" | grep $CP | tr '\n' '|')"
print -r -- "$out" | grep -q "restore-test copies left out of the cycle: 1" && ! jq -e --arg u $CP '.. | strings | select(. == $u)' $SF >/dev/null 2>&1 &&
  ok "MC: the cycle says it left the copy out, and the state file never records it" || bad "MC: no left-out line or copy in the state file"

# ---------------- M2 poweroff: the owner presses the button after three Off reads ----------------
run_scn m2 poweroff off-reads=3
[[ $rc == 0 && $last == "MAINT_OK poweroff" ]] && ok "M2 poweroff: MAINT_OK poweroff" || bad "M2: rc $rc last '$last'"
has "host-shutdown" && has "host-disable" && ! has "host-reboot" && ok "M2 host-disable + host-shutdown sent, no host-reboot" || bad "M2 power calls wrong"
[[ $out == *$'\n'"PUSH host is off: safe to work on it"$'\n'* ]] && ok "M2 PUSH host is off: safe to work on it" || bad "M2 no 'host is off' push"
[[ $steps == "recorded,guests_down,host_off,host_back,guests_up,checks_ok,done" ]] && ok "M2 steps …,guests_down,host_off,host_back,…,done" || bad "M2 steps: $steps"
print -r -- "$calls" | grep -qE '^host-health off_s=[0-9]+$' && ok "M2 host-health run with HOST_HEALTH_OFF_S set" || bad "M2 host-health without HOST_HEALTH_OFF_S: $(print -r -- "$calls" | grep host-health | head -1)"
print -r -- "$calls" | grep '^ilo ' | grep -qE 'POST|PATCH|Actions/' && bad "M2 an iLO POST or Actions/ call" || ok "M2 the calls log shows no iLO POST and no Actions/ call"
print -r -- "$calls" | grep '^ilo ' | grep -qv '^ilo ILO_MONITOR_USER ILO_MONITOR_PASSWORD Systems/1/$' && bad "M2 an iLO call other than the monitor account's Systems/1/ read" || ok "M2 every iLO call is the monitor account's Systems/1/ read"
ap_restored && ok "M2 autopilot off, then on" || bad "M2 autopilot not restored"
grep -q 'Host maintenance poweroff HOST OFF\*\*' $X/LOG.md && ok "M2 LOG.md has HOST OFF" || bad "M2 LOG.md lacks HOST OFF"
[[ "$(pushes | head -2 | tail -1)" == "PUSH host is off: safe to work on it" && "$(pushes | tail -1)" == "PUSH maintenance done: all guests up" ]] && ok "M2 push order: shutting down, host is off, …, done" || bad "M2 pushes: $(pushes | tr '\n' '|')"
push_clean && ok "M2 no PUSH line holds an address or a guest name" || bad "M2 a PUSH line holds a site value"

# ---------------- M3 reminders while the host is off ----------------
run_scn m3 poweroff off-reads=8
nr=$(pushes | grep -c '^PUSH host still off: guests are down$')
(( nr >= 2 && nr <= 3 )) && ok "M3 reminders: $nr 'host still off: guests are down' (at least two, never more than T_REMIND_MAX=3)" || bad "M3 reminders: $nr"
[[ $rc == 0 && $last == "MAINT_OK poweroff" ]] && ok "M3 poweroff after a long wait: MAINT_OK poweroff" || bad "M3: rc $rc last '$last'"

# ---------------- M4 a guest that will not halt ----------------
run_scn m4 reboot stuck-$GB
[[ $rc == 1 && $last == "MAINT_FAILED reboot guest-halt: "* ]] && ok "M4 stuck guest: MAINT_FAILED reboot guest-halt" || bad "M4: rc $rc last '$last'"
! has "host-disable" && ! has "host-reboot" && ok "M4 no host-disable, no reboot" || bad "M4 host touched"
has "xe vm-start uuid=$GA" && ! has "xe vm-shutdown uuid=$XO" && ok "M4 halted guests started again; XO never shut" || bad "M4 back-out wrong"
ap_restored && ok "M4 autopilot restored" || bad "M4 autopilot not restored"
[[ ${steps##*,} == failed && $final_held == false ]] && ok "M4 final state failed, guests_held false" || bad "M4 steps $steps held $final_held"
[[ $out == *$'\n'"PUSH! maintenance FAILED: guest-halt"* ]] && ok "M4 PUSH! maintenance FAILED: guest-halt" || bad "M4 push: $(pushes | tr '\n' '|')"

# ---------------- M4b a VM still running after the halts ----------------
run_scn m4b reboot ghost
[[ $rc == 1 && $last == "MAINT_FAILED reboot running-vm: "* ]] && ok "M4b ghost VM: MAINT_FAILED reboot running-vm" || bad "M4b: rc $rc last '$last'"
! has "host-disable" && has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$XO" && ok "M4b guests started again (XO too), no host-disable" || bad "M4b back-out wrong"
ap_restored && [[ $final_held == false ]] && ok "M4b autopilot restored, guests_held false" || bad "M4b autopilot/held wrong ($final_held)"

# ---------------- M5 poweroff, then host-health fails: guests held down ----------------
run_scn m5 poweroff off-reads=1 unhealthy
[[ $rc == 1 && $last == "MAINT_FAILED poweroff health: "* ]] && ok "M5 poweroff + unhealthy: MAINT_FAILED poweroff health" || bad "M5: rc $rc last '$last'"
(( $(starts_of $GA) + $(starts_of $GB) + $(starts_of $GW) + $(starts_of $AGW) == 0 )) && ok "M5 no xe vm-start of any recorded guest but XO" || bad "M5 a guest was started"
[[ ${steps##*,} == held_unhealthy && $final_held == true ]] && ok "M5 final state held_unhealthy, guests_held true" || bad "M5 steps $steps held $final_held"
[[ $steps == "recorded,guests_down,host_off,host_back,held_unhealthy" ]] && ok "M5 steps …,host_off,host_back,held_unhealthy" || bad "M5 steps $steps"
[[ $out == *$'\n'"PUSH! host back but unhealthy: guests held down"* && $out != *"maintenance FAILED"* ]] && ok "M5 PUSH! host back but unhealthy: guests held down, no 'maintenance FAILED' push" || bad "M5 pushes: $(pushes | tr '\n' '|')"
ap_left_off && [[ $last == *"; autopilot left off" ]] && ok "M5 autopilot left off, said in the last line" || bad "M5 autopilot switched back on or not said"
grep -q 'Host maintenance poweroff HELD\*\*' $X/LOG.md && grep -q "Host maintenance poweroff: " $X/CHANGES.md && ok "M5 LOG.md HELD and a CHANGES.md row" || bad "M5 records"

# ---------------- M6 reboot, then host-health fails: guests still started ----------------
run_scn m6 reboot unhealthy
[[ $rc == 1 && $last == "MAINT_FAILED reboot health: "* ]] && ok "M6 reboot + unhealthy: MAINT_FAILED reboot health" || bad "M6: rc $rc last '$last'"
has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$AGW" && has "azcmagent show" && ok "M6 guests started, Arc checked" || bad "M6 guests or Arc missing"
[[ $final_held == false && ${steps##*,} == failed ]] && ap_restored && ok "M6 final failed, guests_held false, autopilot restored" || bad "M6 state $steps held $final_held"

# ---------------- M7 the reboot never happens ----------------
run_scn m7 reboot noreboot
[[ $rc == 1 && $last == "MAINT_FAILED reboot reboot: "* ]] && ok "M7 noreboot: MAINT_FAILED reboot reboot" || bad "M7: rc $rc last '$last'"
has "host-enable" && has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$XO" && ok "M7 host-enable, guests back" || bad "M7 host-enable or guests missing"
[[ $steps != *host_rebooting* && $final_held == false ]] && ap_restored && ok "M7 no host_rebooting step, guests_held false, autopilot restored" || bad "M7 state $steps held $final_held"
[[ $out != *"PUSH host rebooting"* ]] && ok "M7 no 'host rebooting' push (the reboot was never seen)" || bad "M7 'host rebooting' pushed"

# ---------------- M8 the host goes down and does not come back ----------------
run_scn m8 reboot dies
[[ $rc == 1 && $last == "MAINT_FAILED reboot dom0-timeout: "* ]] && ok "M8 dies: MAINT_FAILED reboot dom0-timeout" || bad "M8: rc $rc last '$last'"
[[ $out == *$'\n'"PUSH! maintenance FAILED: dom0-timeout"* ]] && ok "M8 PUSH! maintenance FAILED: dom0-timeout" || bad "M8 push: $(pushes | tr '\n' '|')"
! has "host-enable" && ! has "xe vm-start" && ok "M8 no host-enable and no vm-start" || bad "M8 touched the dead host"
[[ $steps == "recorded,guests_down,host_rebooting,failed" && $final_held == true ]] && ok "M8 state host_rebooting then failed guests_held true" || bad "M8 steps $steps held $final_held"
ap_left_off && [[ $last == *"; autopilot left off" ]] && ok "M8 autopilot left off with the guests held, and the last line says so" || bad "M8 autopilot switched back on or not said: '$last'"

# ---------------- M9 the host never powers off, dom0 still answers ----------------
run_scn m9 poweroff never-off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff not-off: "* ]] && ok "M9 never-off: MAINT_FAILED poweroff not-off" || bad "M9: rc $rc last '$last'"
has "host-enable" && has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$XO" && ok "M9 host-enable, guests back" || bad "M9 host-enable or guests missing"
[[ $steps != *host_off* && $final_held == false ]] && ap_restored && ok "M9 no host_off step written, guests_held false, autopilot restored" || bad "M9 state $steps held $final_held"
[[ $out != *"PUSH host is off"* ]] && ok "M9 no 'host is off' push" || bad "M9 'host is off' pushed"

# ---------------- M10 refusals before anything changes ----------------
m10_nothing() {  # m10_nothing <label> <code>
  [[ $rc == 1 && $last == "MAINT_FAILED reboot $2: "* ]] && ok "M10 $1: MAINT_FAILED reboot $2" || bad "M10 $1: rc $rc last '$last'"
  ! has "clean_shutdown" && ! has "vm-shutdown" && ! has "autopilot " && [[ ! -e $SF ]] && ok "M10 $1: no shutdown call, no autopilot change, no state file" || bad "M10 $1: something changed"
}
run_scn m10a reboot paused-$GB
m10_nothing "a Paused VM" guests-state
print -r -- "$SITECONF" | grep -v '^SITE_XO_UUID=' > $X/site.conf
run_scn m10b reboot
m10_nothing "SITE_XO_UUID unset" xo
print -r -- "$SITECONF" > $X/site.conf
# pw/<uuid>=halted: the XO VM halted before the run (XO's API then gives no VM list)
run_scn m10c reboot "pw/$XO=halted"
m10_nothing "XO VM not running" xo

# ---------------- M12b Stop (USR1) during guests down: back-out ----------------
run_scn m12b reboot term-on-shutdown
[[ $rc == 1 && $last == "MAINT_FAILED reboot stopped: "* ]] && ok "M12b Stop during guests down: MAINT_FAILED reboot stopped" || bad "M12b: rc $rc last '$last'"
has "SIGNAL USR1 " && ok "M12b the stub delivered the Stop (USR1)" || bad "M12b no USR1 delivered"
! has "host-disable" && has "xe vm-start uuid=$GA" && ok "M12b guests started again, no host-disable" || bad "M12b back-out wrong"
[[ $out == *$'\n'"PUSH maintenance stopped before the host went down: guests restarted"* && $out != *"maintenance FAILED"* ]] && ok "M12b push 'maintenance stopped before the host went down: guests restarted' (no FAILED push)" || bad "M12b pushes: $(pushes | tr '\n' '|')"
ap_restored && [[ ${steps##*,} == stopped && $final_held == false ]] && ok "M12b autopilot restored, final stopped guests_held false" || bad "M12b state $steps held $final_held"

# ---------------- M11 TERM while the host is off (the Mac shutting down): exit 143, the cycle stays resumable ------
run_scn m11 poweroff off-reads=50 term-at-read=3 sig=TERM
[[ $rc == 143 && $last == "MAINT_FAILED poweroff aborted: "* ]] && ok "M11 TERM in off_wait: exit 143, last line MAINT_FAILED poweroff aborted" || bad "M11: rc $rc last '$last'"
[[ $last == *"the cycle stays resumable" ]] && ok "M11 the last line says the cycle stays resumable" || bad "M11 last '$last'"
[[ $steps == "recorded,guests_down,host_off" ]] && grep -q '"run":{"pid":' $SF && ok "M11 no final line in the state file (last step host_off, run line kept)" || bad "M11 steps $steps"
[[ -z "$(pushes | grep -v -e '^PUSH maintenance: guests shutting down$' -e '^PUSH host is off: safe to work on it$' -e '^PUSH host still off: guests are down$')" ]] && ok "M11 no PUSH after the TERM (only the pushes from before it)" || bad "M11 pushes: $(pushes | tr '\n' '|')"
! has "host-enable" && ! has "xe vm-start" && ok "M11 no host-enable, no vm-start" || bad "M11 touched the host"
ap_left_off && ok "M11 autopilot not touched after the TERM (still off)" || bad "M11 autopilot switched"
! grep -q 'Host maintenance poweroff \(FAILED\|STOPPED\)' $X/LOG.md && ok "M11 no FAILED/STOPPED record" || bad "M11 wrote an ending record"

# ---------------- M12 Stop (USR1) while the host is off: end at once, guests stay down ----------------
run_scn m12 poweroff off-reads=50 term-at-read=3
[[ $rc == 1 && $last == "MAINT_FAILED poweroff stopped: "* ]] && ok "M12 Stop during the power-off wait: MAINT_FAILED poweroff stopped" || bad "M12: rc $rc last '$last'"
[[ $out == *$'\n'"PUSH maintenance stopped: host is off, guests are down; power on and approve 'start guests' when ready"* && $out != *"maintenance FAILED"* ]] &&
  ok "M12 push 'maintenance stopped: host is off, guests are down; …' (no FAILED push)" || bad "M12 pushes: $(pushes | tr '\n' '|')"
! has "xe vm-start" && ok "M12 no guest started" || bad "M12 a guest was started"
ap_left_off && [[ $last == *"; autopilot left off" ]] && ok "M12 autopilot left off (R-a: stopped with the guests held), said in the last line" || bad "M12 autopilot switched back on or not said"
[[ $steps == "recorded,guests_down,host_off,stopped" && $final_held == true ]] && ok "M12 steps …,host_off,stopped guests_held true" || bad "M12 steps $steps held $final_held"
(( $(cat $S/offcount) <= 4 )) && ok "M12 the wait ended at once (iLO read $(cat $S/offcount) times)" || bad "M12 the wait went on after the Stop ($(cat $S/offcount) reads)"

# ---------------- M13 Stop after the reboot was sent: the cycle finishes ----------------
run_scn m13 reboot term-on-reboot
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ok "M13 Stop after host-reboot: the cycle finishes, MAINT_OK reboot" || bad "M13: rc $rc last '$last'"
has "SIGNAL USR1 " && [[ $out == *"stop requested after the host went down: finishing the cycle"* ]] && ok "M13 says 'stop requested after the host went down: finishing the cycle'" || bad "M13 no stop line"
[[ ${steps##*,} == done ]] && ok "M13 final state done" || bad "M13 steps $steps"

# ---------------- M13b TERM while host-reboot runs (inside a redirected call): the last line still reaches the log ----
run_scn m13b reboot term-on-reboot sig=TERM
[[ $rc == 143 && $last == "MAINT_FAILED reboot aborted: terminated; the cycle stays resumable" ]] && ok "M13b TERM during the reboot call: exit 143 and the last line printed (not lost to the call's /dev/null)" || bad "M13b: rc $rc last '$last'"
[[ ${steps##*,} != (done|failed|stopped|held_unhealthy) ]] && ! has "host-enable" && ok "M13b no final state line, nothing touched after the TERM (last step ${steps##*,})" || bad "M13b steps $steps"

# ---------------- M15 XO silent after the power-on: guests held ----------------
run_scn m15 poweroff off-reads=1 xo-silent
[[ $rc == 1 && $last == "MAINT_FAILED poweroff xo: "* ]] && ok "M15 XO silent after a power-off: MAINT_FAILED poweroff xo" || bad "M15: rc $rc last '$last'"
(( $(starts_of $GA) + $(starts_of $GB) + $(starts_of $GW) + $(starts_of $AGW) == 0 )) && ap_left_off && ok "M15 no recorded guest but XO started, autopilot left off" || bad "M15 guests or autopilot wrong"
[[ ${steps##*,} == held_unhealthy && $final_held == true && $out == *$'\n'"PUSH! host back but unhealthy: guests held down"* ]] && ok "M15 final held_unhealthy guests_held true, the unhealthy push" || bad "M15 steps $steps held $final_held"
run_scn m15b reboot xo-silent
[[ $rc == 1 && $last == "MAINT_FAILED reboot xo: "* ]] && ok "M15b XO silent after a reboot: MAINT_FAILED reboot xo" || bad "M15b: rc $rc last '$last'"
has "xe vm-start uuid=$GA" && ap_restored && [[ ${steps##*,} == failed && $final_held == false ]] && ok "M15b guests started from dom0, autopilot restored, failed guests_held false" || bad "M15b steps $steps held $final_held"

# ---------------- M16 unexpected exits (an error, not a signal) ----------------
run_scn m16 reboot abort-down
[[ $rc == 1 && $last == "MAINT_FAILED reboot aborted: "* ]] && ok "M16 error after guests_down (host up): MAINT_FAILED reboot aborted" || bad "M16: rc $rc last '$last'"
has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$XO" && ! has "host-reboot" && ok "M16 guests started again (XO too), no reboot" || bad "M16 back-out wrong"
ap_restored && [[ ${steps##*,} == failed && $final_held == false ]] && ok "M16 autopilot restored, final failed guests_held false" || bad "M16 steps $steps held $final_held"
[[ $out == *$'\n'"PUSH! maintenance FAILED: aborted"$'\n'* ]] && ok "M16 PUSH! maintenance FAILED: aborted before the last line" || bad "M16 pushes: $(pushes | tr '\n' '|')"
run_scn m16b poweroff off-reads=50 abort-off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff aborted: "* ]] && ok "M16b error in the power-off wait: MAINT_FAILED poweroff aborted" || bad "M16b: rc $rc last '$last'"
! has "xe vm-start" && ! has "host-enable" && ap_left_off && ok "M16b no guest started, no host-enable, autopilot left off" || bad "M16b touched something"
[[ $steps == "recorded,guests_down,host_off,failed" && $final_held == true ]] && ok "M16b final failed guests_held true" || bad "M16b steps $steps held $final_held"
[[ $last == *"; autopilot left off" ]] && ok "M16b the last line says autopilot left off" || bad "M16b last '$last'"

# ---------------- M17 TERM before the recorded line: nothing to resume, autopilot back ----------------
run_scn m17 reboot term-on-autopilot
[[ $rc == 143 && $last == "MAINT_FAILED reboot aborted: terminated before the cycle was recorded"* ]] && ok "M17 TERM before the recorded line: exit 143, 'nothing to resume'" || bad "M17: rc $rc last '$last'"
has "SIGNAL TERM" && ap_restored && [[ ! -e $SF ]] && ! has "clean_shutdown" && ok "M17 autopilot switched back on, no state file, no shutdown" || bad "M17 state wrong"

# ---------------- M14 an existing state file is refused, untouched (R-b) ----------------
REC='{"v":1,"step":"recorded","at":"2026-12-11T10:00:00Z","job":"maintenance","mode":"reboot","plan":"'$PLAN'","boot0":"11111111-1111-1111-1111-111111111111","xo_uuid":"'$XO'","agw_uuid":"'$AGW'","ap_prior":"on","guests":[{"uuid":"'$GA'","name":"guest-a"},{"uuid":"'$AGW'","name":"agent-gw"},{"uuid":"'$XO'","name":"xo"}]}'
print -r -- "$REC
{\"step\":\"guests_down\",\"at\":\"2026-12-11T10:02:00Z\"}
{\"step\":\"failed\",\"at\":\"2026-12-11T10:03:00Z\",\"guests_held\":true}" > $t/pre-final.json
print -rn -- "$REC
{\"step\":\"guests_down\",\"at\":\"2026-12-11T10:02:00Z\"}
{\"step\":\"host_reb" > $t/pre-torn.json
print -r -- "$REC
{\"step\":\"guests_down\",\"at\":\"2026-12-11T10:02:00Z\"}" > $t/pre-open.json
for k in final torn open; do
  PRESTATE=$t/pre-$k.json run_scn m14-$k reboot
  [[ $rc == 1 && $last == "MAINT_FAILED reboot state: "* ]] && ok "M14 $k state file present: MAINT_FAILED reboot state" || bad "M14 $k: rc $rc last '$last'"
  [[ $k != final || $last == *"already final"* ]] && ok "M14 $k: the detail names the case" || bad "M14 $k: detail '$last'"
  cmp -s $SF $t/pre-$k.json && ok "M14 $k: the state file is byte-identical afterwards" || bad "M14 $k: the state file changed"
  ! has "autopilot " && ! has "clean_shutdown" && ! has "xe vm-start" && ok "M14 $k: no autopilot call, no shutdown, no start" || bad "M14 $k: something changed"
done

# ================= Task 3: Stop at every step (first runs) =================
# ---------------- S1 Stop while the running guests are being recorded ----------------
run_scn s1 reboot "usr1-at=vms?fields=uuid,name_label"
[[ $rc == 1 && $last == "MAINT_FAILED reboot stopped: "* ]] && ok "S1 Stop during recording: MAINT_FAILED reboot stopped" || bad "S1: rc $rc last '$last'"
has "SIGNAL USR1 " && ! has "clean_shutdown" && ! has "vm-shutdown" && ! has "autopilot " && ok "S1 nothing shut down, the autopilot never switched" || bad "S1 something changed"
# The recorded line comes after the recording, so a Stop there leaves no state file at all (nothing to resume).
[[ ! -e $SF && -z "$(pushes)" ]] && ok "S1 no state file (the Stop came before the recorded line), no push" || bad "S1 state file or push: $(pushes | tr '\n' '|')"

# ---------------- S2 Stop during guests down ----------------
run_scn s2 reboot usr1-at=clean_shutdown
[[ $rc == 1 && $last == "MAINT_FAILED reboot stopped: "* ]] && ok "S2 Stop during guests down: MAINT_FAILED reboot stopped" || bad "S2: rc $rc last '$last'"
! has "host-disable" && has "xe vm-start uuid=$GA" && ok "S2 the halted guest started again, no host-disable" || bad "S2 back-out wrong"
[[ ${steps##*,} == stopped && $final_held == false ]] && ap_restored && ok "S2 final stopped guests_held false, autopilot restored" || bad "S2 steps $steps held $final_held"
[[ "$(pushes)" == "PUSH maintenance: guests shutting down
PUSH maintenance stopped before the host went down: guests restarted" ]] && ok "S2 push 'maintenance stopped before the host went down: guests restarted'" || bad "S2 pushes: $(pushes | tr '\n' '|')"

# ---------------- S3 Stop during the reboot ----------------
run_scn s3 reboot usr1-at=host-reboot
[[ $rc == 0 && $last == "MAINT_OK reboot" && $out == *"stop requested after the host went down: finishing the cycle"* ]] && ok "S3 Stop at host-reboot: the cycle finishes MAINT_OK reboot, 'finishing the cycle' logged" || bad "S3: rc $rc last '$last'"
[[ ${steps##*,} == done ]] && ok "S3 final done" || bad "S3 steps $steps"

# ---------------- S4 Stop in the power-off wait (the first iLO read after host_off) ----------------
run_scn s4 poweroff off-reads=50 term-at-read=2
[[ $rc == 1 && $last == "MAINT_FAILED poweroff stopped: "* ]] && ok "S4 Stop in the power-off wait: MAINT_FAILED poweroff stopped" || bad "S4: rc $rc last '$last'"
[[ ${steps##*,} == stopped && $final_held == true ]] && ok "S4 final stopped guests_held true" || bad "S4 steps $steps held $final_held"
[[ $out == *$'\n'"PUSH maintenance stopped: host is off, guests are down; power on and approve 'start guests' when ready"* ]] && ! has "xe vm-start" && ap_left_off &&
  ok "S4 the 'stopped: host is off' push, no vm-start, autopilot not switched on" || bad "S4 pushes or calls wrong: $(pushes | tr '\n' '|')"
(( $(cat $S/offcount) <= 3 )) && ok "S4 ended at once ($(cat $S/offcount) iLO reads)" || bad "S4 the wait went on ($(cat $S/offcount) reads)"

# ---------------- S5 Stop during guests up ----------------
run_scn s5 reboot "usr1-at=xe vm-start"
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ok "S5 Stop during guests up: MAINT_OK reboot" || bad "S5: rc $rc last '$last'"
(( $(starts_of $AGW) == 1 && $(starts_of $GA) == 1 && $(starts_of $GB) == 1 && $(starts_of $GW) == 1 )) && has "azcmagent show" && ok "S5 every guest started, the checks ran" || bad "S5 guests or checks missing"

# ---------------- S6 (Task 2 review m1) Stop during the LAST running-VM check before host-shutdown ----------------
run_scn s6 poweroff "usr1-at=xe vm-list power-state=running" usr1-at-n=2
[[ $rc == 1 && $last == "MAINT_FAILED poweroff stopped: "* ]] && ok "S6 Stop during the last running-VM check: MAINT_FAILED poweroff stopped" || bad "S6: rc $rc last '$last'"
[[ $(print -r -- "$calls" | grep -c 'xe vm-list power-state=running') == 2 ]] && ! has "host-shutdown" && ! has "host-disable" && ok "S6 the Stop came in the second (last) check and no host-disable/host-shutdown was sent" || bad "S6 power action sent or wrong check"
has "xe vm-start uuid=$XO" && has "xe vm-start uuid=$GA" && [[ ${steps##*,} == stopped && $final_held == false ]] && ap_restored && ok "S6 guests started again, final stopped guests_held false, autopilot restored" || bad "S6 steps $steps held $final_held"
[[ $out == *$'\n'"PUSH maintenance stopped before the host went down: guests restarted"* ]] && ok "S6 push 'stopped before the host went down: guests restarted'" || bad "S6 pushes: $(pushes | tr '\n' '|')"

# ---------------- S7 (m2) Stop during the iLO read that returns On: the cycle finishes ----------------
run_scn s7 poweroff off-reads=2 term-at-read=3
[[ $rc == 0 && $last == "MAINT_OK poweroff" ]] && ok "S7 Stop during the iLO read that reads On: MAINT_OK poweroff" || bad "S7: rc $rc last '$last'"
[[ $out == *"stop requested after the host came back: finishing the cycle"* && $out != *"ending the wait"* ]] && ok "S7 says 'stop requested after the host came back: finishing the cycle', never 'ending the wait'" || bad "S7 wording: $(print -r -- "$out" | grep -i stop | tr '\n' '|')"

# ---------------- S8 (m3) TERM during the back-out after an unexpected exit: a last line is still printed ----------
# zsh runs the EXIT handler on to its end even when a trap inside it exits, so the TERM is noted, the back-out finishes
# and the usual aborted line is the last one (the review's "no last line at all" does not happen).
run_scn s8 reboot abort-down "term-at=xe vm-start"
has "SIGNAL TERM " && [[ $out == *"terminated during the back-out after an unexpected exit: finishing the back-out"* ]] && ok "S8 the TERM reached the job during the error back-out and was noted" || bad "S8 TERM not delivered or not noted"
[[ $last == "MAINT_FAILED reboot aborted: the script stopped unexpectedly (exit 3); guests started again"* ]] && (( $(starts_of $GA) == 1 && $(starts_of $GW) == 1 )) &&
  ok "S8 the back-out finished (every guest started) and the aborted line is the last line" || bad "S8: rc $rc last '$last'"
[[ ${steps##*,} == failed && $final_held == false ]] && ok "S8 final failed guests_held false" || bad "S8 steps $steps held $final_held"

# ================= Task 3: resume =================
# fx <name> <mode> <ap_prior> [step[:k=v…]…]: a state fixture written by lib/cycle-state.py itself: the recorded line (the
# five guests in the fake host's order, boot0 = the fake host's first boot id), a run line naming a process that is
# already gone (the dead first run), then each step. Prints the file's path.
fx() {
  local name=$1 m=$2 ap=$3; shift 3
  local d=$t/fx/$name CS=$X/scripts/lib/cycle-state.py f st sp
  mkdir -p -m 700 $d; f=$d/$PLAN.json
  /usr/bin/python3 -I $CS init $f "$(jq -cn --arg m $m --arg ap $ap --arg p $PLAN --arg xo $XO --arg agw $AGW --arg ga $GA --arg gb $GB --arg gw $GW \
    '{job:"maintenance",mode:$m,plan:$p,boot0:"11111111-1111-1111-1111-111111111111",xo_uuid:$xo,agw_uuid:$agw,ap_prior:$ap,
      guests:[{uuid:$ga,name:"guest-a"},{uuid:$agw,name:"agent-gw"},{uuid:$gb,name:"guest-b"},{uuid:$gw,name:"guest-w"},{uuid:$xo,name:"xo"}]}')" >/dev/null || return 1
  /bin/sleep 30 >/dev/null 2>&1 & sp=$!
  /usr/bin/python3 -I $CS run $f $sp >/dev/null; kill $sp 2>/dev/null; wait $sp 2>/dev/null
  for st in "$@"; do /usr/bin/python3 -I $CS step $f ${(s.:.)st} >/dev/null || return 1; done
  print -r -- $f
}
# fx_age <file> <step> <hours>: date that step's line <hours> back (the only hand edit of a fixture; it stays valid)
fx_age() { sed -i '' -E "s/(\"step\":\"$2\",\"at\":\")[^\"]+/\\1$(date -u -v-$3H +%Y-%m-%dT%H:%M:%SZ)/" $1; }
runs_in() { grep -c '"run":{' $SF; }
none_started() { ! has "xe vm-start"; }
no_power() { ! has "host-disable" && ! has "host-reboot" && ! has "host-shutdown"; }
# A copy with the REAL reminder values (every other limit still shortened), for R4b
command cp -f $X/scripts/host-maintenance.sh $X/scripts/hm-realremind.sh
sed -i '' -e 's/^T_REMIND_FIRST=0$/T_REMIND_FIRST=7200/' -e 's/^T_REMIND_EVERY=0$/T_REMIND_EVERY=21600/' -e 's/^T_REMIND_MAX=3$/T_REMIND_MAX=20/' $X/scripts/hm-realremind.sh
grep -q '^T_REMIND_EVERY=21600$' $X/scripts/hm-realremind.sh || bad "R4b the real reminder copy could not be made"

# ---------------- R1 resume "recorded" with one guest halted (a TERM during guests down, before guests_down) -------
PRESTATE=$(fx r1 reboot on) run_scn r1 resume "pw/$GA=halted" ap=off
[[ $rc == 1 && $last == "MAINT_FAILED reboot resumed: "* ]] && ok "R1 resume recorded: MAINT_FAILED reboot resumed" || bad "R1: rc $rc last '$last'"
(( $(starts_of $GA) == 1 && $(starts_of $AGW) + $(starts_of $GB) + $(starts_of $GW) + $(starts_of $XO) == 0 )) && ok "R1 only the halted guest was started" || bad "R1 starts wrong"
no_power && ok "R1 no host-disable, host-reboot or host-shutdown" || bad "R1 a power call was sent"
has "autopilot on" && ok "R1 autopilot switched back on" || bad "R1 autopilot not restored"
[[ "$(pushes)" == "PUSH maintenance stopped before the host went down: guests restarted" ]] && ok "R1 the only push: 'maintenance stopped before the host went down: guests restarted'" || bad "R1 pushes: $(pushes | tr '\n' '|')"
[[ $steps == "recorded,failed" && $final_held == false && $(runs_in) == 2 ]] && ok "R1 steps recorded,failed guests_held false; the resume wrote its own run line" || bad "R1 steps $steps held $final_held runs $(runs_in)"

# ---------------- R2 resume "guests_down" (all halted, host up, old boot id) ----------------
PRESTATE=$(fx r2 reboot on guests_down) run_scn r2 resume all-halted ap=off
[[ $rc == 1 && $last == "MAINT_FAILED reboot resumed: "* ]] && ok "R2 resume guests_down: MAINT_FAILED reboot resumed" || bad "R2: rc $rc last '$last'"
has "host-enable" && no_power && ok "R2 xe host-enable sent, no power action" || bad "R2 host calls wrong"
(( $(starts_of $XO) == 1 && $(first_line_no "xe vm-start uuid=$XO") < $(first_line_no "xe vm-start uuid=$AGW") && $(first_line_no "xe vm-start uuid=$AGW") < $(first_line_no "xe vm-start uuid=$GA") )) &&
  (( $(starts_of $GB) == 1 && $(starts_of $GW) == 1 )) && ok "R2 every guest started: XO first, then the gateway, then the rest" || bad "R2 start order wrong"
[[ "$(pushes)" == "PUSH maintenance stopped before the host went down: guests restarted" ]] && has "autopilot on" && [[ ${steps##*,} == failed && $final_held == false ]] &&
  ok "R2 the 'guests restarted' push, autopilot on, final failed guests_held false" || bad "R2 steps $steps held $final_held pushes $(pushes | tr '\n' '|')"

# ---------------- R2b resume "guests_down" with dom0 silent and the iLO unreadable: fail closed ----------------
PRESTATE=$(fx r2b poweroff on guests_down) run_scn r2b resume all-halted off ilo-dead ap=off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff resumed: dom0 did not answer; guests not started"* ]] && ok "R2b dom0 silent: MAINT_FAILED poweroff resumed: dom0 did not answer; guests not started" || bad "R2b: rc $rc last '$last'"
none_started && no_power && ! has "host-enable" && ok "R2b no vm-start, no host call" || bad "R2b host or guests touched"
[[ $out == *$'\n'"PUSH! maintenance FAILED: resumed"* && $out != *"guests restarted"* ]] && ok "R2b PUSH! maintenance FAILED: resumed, no 'guests restarted' push" || bad "R2b pushes: $(pushes | tr '\n' '|')"
[[ ${steps##*,} == failed && $final_held == true ]] && ! has "autopilot on" && [[ $last == *"; autopilot left off" ]] && ok "R2b final failed guests_held true, autopilot left off (said)" || bad "R2b steps $steps held $final_held"

# ---------------- R2n resume "guests_down" but dom0 answers with a NEW boot id (the power action landed) -----------
# Deviation (report): no blind back-out onto a host that went down unchecked: XO, host-health and the hold, as host_back.
PRESTATE=$(fx r2n poweroff on guests_down) run_scn r2n resume all-halted rebooted unhealthy ap=off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff health: "* ]] && ok "R2n poweroff, new boot id, unhealthy: MAINT_FAILED poweroff health (held)" || bad "R2n: rc $rc last '$last'"
(( $(starts_of $GA) + $(starts_of $GB) + $(starts_of $GW) + $(starts_of $AGW) == 0 )) && [[ ${steps##*,} == held_unhealthy && $final_held == true && $out != *"guests restarted"* ]] &&
  ok "R2n no guest started but XO, held_unhealthy, no 'guests restarted' push" || bad "R2n steps $steps held $final_held"
PRESTATE=$(fx r2m reboot on guests_down) run_scn r2m resume all-halted rebooted ap=off
[[ $rc == 0 && $last == "MAINT_OK reboot" && $steps == "recorded,guests_down,host_back,guests_up,checks_ok,done" ]] && no_power &&
  ok "R2m reboot, new boot id, healthy: the cycle finishes MAINT_OK reboot through host_back" || bad "R2m: rc $rc last '$last' steps $steps"

# ---------------- R3 resume "host_rebooting" (the host is already back on a new boot id) ----------------
PRESTATE=$(fx r3 reboot on guests_down host_rebooting) run_scn r3 resume all-halted rebooted ap=off
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ok "R3 resume host_rebooting: MAINT_OK reboot" || bad "R3: rc $rc last '$last'"
no_power && (( $(starts_of $GA) == 1 && $(starts_of $AGW) == 1 )) && ok "R3 no reboot call, guests started" || bad "R3 calls wrong"
[[ $steps == "recorded,guests_down,host_rebooting,host_back,guests_up,checks_ok,done" && $out != *"PUSH host rebooting"* ]] && ok "R3 steps …,host_rebooting,host_back,…,done (no second host_rebooting, no second 'host rebooting' push)" || bad "R3 steps $steps"

# ---------------- R4 resume "host_off" (the owner powers on after two reads); host_off from the file ---------------
F=$(fx r4 poweroff on guests_down host_off); fx_age $F host_off 3
PRESTATE=$F run_scn r4 resume all-halted off off-reads=2 ap=off
[[ $rc == 0 && $last == "MAINT_OK poweroff" ]] && ok "R4 resume host_off: MAINT_OK poweroff" || bad "R4: rc $rc last '$last'"
offs=$(print -r -- "$calls" | grep -m1 '^host-health off_s=' | grep -o '[0-9]*$')
(( ${offs:-0} >= 10800 )) && ok "R4 the file's host_off time (3 h ago) drives the wait: HOST_HEALTH_OFF_S=$offs" || bad "R4 off_s '$offs'"
nr=$(pushes | grep -c '^PUSH host still off: guests are down$')
(( nr >= 1 && nr <= 3 )) && [[ $steps == "recorded,guests_down,host_off,host_back,guests_up,checks_ok,done" ]] && ok "R4 reminders $nr (at most 3), steps …,host_off,host_back,…,done" || bad "R4 reminders $nr steps $steps"
no_power && ok "R4 no power action sent" || bad "R4 a power call was sent"

# ---------------- R4b resume "host_off" 20 h old, real reminder values: no reminder burst ----------------
F=$(fx r4b poweroff on guests_down host_off); fx_age $F host_off 20
# The 2/8/14/20 h slots are all overdue and skipped; the next is at 26 h, so NO reminder at all (a naive start, with the
# next slot at the host_off time or 2 h after it, would send one at the first check).
PRESTATE=$F HMS=hm-realremind.sh run_scn r4b resume all-halted off off-reads=3 ap=off
nr=$(pushes | grep -c '^PUSH host still off: guests are down$')
[[ $rc == 0 && $last == "MAINT_OK poweroff" ]] && (( nr == 0 )) && ok "R4b 20 h off, real reminder slots: no reminder (overdue slots skipped), MAINT_OK poweroff" || bad "R4b: rc $rc last '$last' reminders $nr"

# ---------------- R4s a resumed power-off wait honours the Stop (USR1) ----------------
PRESTATE=$(fx r4s poweroff on guests_down host_off) run_scn r4s resume all-halted off off-reads=50 usr1-at=Systems/1/
[[ $rc == 1 && $last == "MAINT_FAILED poweroff stopped: "* && ${steps##*,} == stopped && $final_held == true ]] && none_started && ! has "autopilot on" &&
  ok "R4s Stop in a resumed power-off wait: stopped, guests held, no start, autopilot left off" || bad "R4s: rc $rc last '$last' steps $steps"

# ---------------- R5 resume "host_back" after a power-off, host unhealthy: held ----------------
PRESTATE=$(fx r5 poweroff on guests_down host_off host_back) run_scn r5 resume all-halted rebooted unhealthy ap=off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff health: "* ]] && ok "R5 resume host_back, unhealthy: MAINT_FAILED poweroff health" || bad "R5: rc $rc last '$last'"
(( $(starts_of $GA) + $(starts_of $GB) + $(starts_of $GW) + $(starts_of $AGW) == 0 )) && [[ $steps == "recorded,guests_down,host_off,host_back,held_unhealthy" && $final_held == true ]] && ! has "autopilot on" &&
  ok "R5 held_unhealthy (no second host_back), no guest started, autopilot left off" || bad "R5 steps $steps held $final_held"

# ---------------- R6 resume "guests_up" with every guest running ----------------
PRESTATE=$(fx r6 reboot on guests_down host_rebooting host_back guests_up) run_scn r6 resume rebooted ap=off
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && none_started && ok "R6 resume guests_up: no xe vm-start at all, MAINT_OK reboot" || bad "R6: rc $rc last '$last'"
[[ $steps == "recorded,guests_down,host_rebooting,host_back,guests_up,checks_ok,done" ]] && has "azcmagent show" && ok "R6 the checks ran; steps end guests_up,checks_ok,done" || bad "R6 steps $steps"

# ---------------- R7 resume "checks_ok": only the autopilot ----------------
R7F=$(fx r7 reboot on guests_down host_rebooting host_back guests_up checks_ok)
PRESTATE=$R7F run_scn r7 resume rebooted ap=off
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ok "R7 resume checks_ok: MAINT_OK reboot" || bad "R7: rc $rc last '$last'"
[[ $calls == "autopilot on actor="* && $(print -r -- "$calls" | wc -l | tr -d ' ') == 1 ]] && ok "R7 the only call is the autopilot's" || bad "R7 calls: $(print -r -- "$calls" | tr '\n' '|')"
[[ ${steps##*,} == done ]] && ok "R7 final done" || bad "R7 steps $steps"
PRESTATE=$R7F run_scn r7b resume rebooted ap=off ap-new
[[ $rc == 0 && $last == "MAINT_OK reboot" && -z $calls && $out == *"changed after the cycle was recorded"* ]] && ok "R7b the switch file changed since the recorded line: autopilot left alone, said in one line" || bad "R7b: rc $rc calls '$calls'"
PRESTATE=$R7F run_scn r7c resume rebooted
[[ $rc == 0 && $last == "MAINT_OK reboot" && -z $calls ]] && ok "R7c the autopilot already on: no autopilot call" || bad "R7c: rc $rc calls '$calls'"

# ---------------- R8 a final cycle is never resumed ----------------
for fs in done failed:guests_held=0 stopped:guests_held=1 held_unhealthy:guests_held=1; do
  F=$(fx r8-${fs%%:*} reboot on guests_down host_rebooting host_back $fs); command cp -f $F $t/r8-before.json
  PRESTATE=$F run_scn r8-${fs%%:*} resume rebooted ap=off
  [[ $rc == 1 && $last == "MAINT_FAILED reboot state: "*"already ended (${fs%%:*}); nothing to resume" && -z $calls ]] && cmp -s $SF $t/r8-before.json &&
    ok "R8 ${fs%%:*}: MAINT_FAILED reboot state: already ended, no call, file unchanged" || bad "R8 ${fs%%:*}: rc $rc last '$last' calls '$calls'"
done

# ---------------- R9 a hand-corrupted state file ----------------
F=$(fx r9 reboot on guests_down); print -r -- '{"step":"host_off","at":"yesterday"}' >> $F; command cp -f $F $t/r9-before.json
PRESTATE=$F run_scn r9 resume ap=off
[[ $rc == 1 && $last == "MAINT_FAILED "*" state: "* && -z $calls ]] && cmp -s $SF $t/r9-before.json && ok "R9 corrupted file: MAINT_FAILED … state:, no call, file unchanged" || bad "R9: rc $rc last '$last' calls '$calls'"

# ---------------- R10 resume under a lock held for another plan ----------------
F=$(fx r10 reboot on guests_down); command cp -f $F $t/r10-before.json
PRESTATE=$F LOCKPLAN=p-otherplan0001 run_scn r10 resume all-halted ap=off
[[ $rc == 1 && $last == "MAINT_FAILED resume lock: "* && -z $calls ]] && cmp -s $SF $t/r10-before.json && ok "R10 lock held for another plan: MAINT_FAILED resume lock, nothing touched" || bad "R10: rc $rc last '$last'"

# ---------------- R11 a TERM during guests down, then the broker's resume: the halted guests come back -------------
run_scn r11a reboot "term-at=clean_shutdown" term-at-n=2
[[ $rc == 143 && $steps == recorded ]] && ok "R11 TERM at the second shutdown: exit 143, last step recorded" || bad "R11a: rc $rc steps $steps"
command cp -f $SF $t/r11.json
PRESTATE=$t/r11.json run_scn r11b resume "pw/$GA=halted" "pw/$GB=halted" ap-keep
[[ $rc == 1 && $last == "MAINT_FAILED reboot resumed: "* ]] && (( $(starts_of $GA) == 1 && $(starts_of $GB) == 1 && $(starts_of $GW) + $(starts_of $AGW) + $(starts_of $XO) == 0 )) && no_power &&
  ok "R11 the resume starts exactly the two halted guests and ends resumed" || bad "R11b: rc $rc last '$last'"
has "autopilot on" && ok "R11 the switch file as the first run left it (its own off, then its recorded line) passes the gate: autopilot on" || bad "R11 autopilot not restored with the real switch file"

# ---------------- final review I2: a Stop pending across a Mac restart, before the power action ----------------
# The broker no longer blocks such a resume: it starts it and re-sends the Stop (USR1) once the resumed run's own run
# line is in the file (delivered here at the resume's first dom0 read). The resume backs out (never a power action) and
# ends stopped, with the guests started again and the autopilot restored.
PRESTATE=$(fx r12 reboot on guests_down) run_scn r12 resume all-halted usr1-at=bootid ap=off
[[ $rc == 1 && $last == "MAINT_FAILED reboot stopped: stop requested while the resumed job backed out"* ]] && has "SIGNAL USR1 " &&
  ok "R12 Stop re-sent to a resume from guests_down: MAINT_FAILED reboot stopped" || bad "R12: rc $rc last '$last'"
(( $(starts_of $GA) == 1 && $(starts_of $XO) == 1 )) && no_power && [[ ${steps##*,} == stopped && $final_held == false ]] && has "autopilot on" &&
  ok "R12 guests started again, no power action, final stopped guests_held false, autopilot restored" || bad "R12 steps $steps held $final_held"
[[ "$(pushes)" == "PUSH maintenance stopped before the host went down: guests restarted" ]] && ok "R12 the one push: 'maintenance stopped before the host went down: guests restarted'" || bad "R12 pushes: $(pushes | tr '\n' '|')"
PRESTATE=$(fx r12b reboot on) run_scn r12b resume "pw/$GA=halted" usr1-at=bootid ap=off
[[ $rc == 1 && $last == "MAINT_FAILED reboot stopped: "* && ${steps##*,} == stopped ]] && (( $(starts_of $GA) == 1 )) && no_power &&
  ok "R12b the same from recorded: the halted guest started, MAINT_FAILED reboot stopped" || bad "R12b: rc $rc last '$last' steps $steps"

# ---------------- fix round 1 (review I1): a resume from guests_down whose power action may be in flight ------------
# R2c poweroff, dom0 silent, the iLO reads Off: the power-off landed before its marker: host_off, the wait, health
PRESTATE=$(fx r2c poweroff on guests_down) run_scn r2c resume all-halted off off-reads=2 ap=off
[[ $rc == 0 && $last == "MAINT_OK poweroff" && $steps == "recorded,guests_down,host_off,host_back,guests_up,checks_ok,done" ]] &&
  ok "R2c dom0 silent, iLO Off: host_off written, the owner's wait, MAINT_OK poweroff" || bad "R2c: rc $rc last '$last' steps $steps"
! has "host-enable" && has "host-health off_s=" && [[ $out == *$'\n'"PUSH host is off: safe to work on it"* ]] && ok "R2c no host-enable, health with HOST_HEALTH_OFF_S, the 'host is off' push" || bad "R2c calls or pushes wrong"
# R2d poweroff, old boot id, host DISABLED, the iLO On for two reads then Off by itself
PRESTATE=$(fx r2d poweroff on guests_down) run_scn r2d resume all-halted disabled on-reads=2 off-reads=2 ap=off
[[ $rc == 0 && $last == "MAINT_OK poweroff" && $steps == "recorded,guests_down,host_off,host_back,guests_up,checks_ok,done" ]] &&
  ok "R2d host disabled on its old boot id, iLO going Off: host_off, wait, MAINT_OK poweroff" || bad "R2d: rc $rc last '$last' steps $steps"
! has "host-enable" && has "host-health off_s=" && (( $(first_line_no "xe vm-start") == 0 || $(first_line_no "xe vm-start") > $(first_line_no "host-health") )) &&
  ok "R2d no host-enable at all, no guest started before host-health" || bad "R2d host-enable or an early start"
# R2e reboot, dom0 silent for three reads, then the new boot id
PRESTATE=$(fx r2e reboot on guests_down) run_scn r2e resume all-halted silent-reads=3 ap=off
[[ $rc == 0 && $last == "MAINT_OK reboot" && $steps == "recorded,guests_down,host_rebooting,host_back,guests_up,checks_ok,done" ]] &&
  ok "R2e reboot in flight (dom0 silent, then a new id): the reboot wait, MAINT_OK reboot" || bad "R2e: rc $rc last '$last' steps $steps"
! has "host-enable" && no_power && ok "R2e no host-enable, no power action sent" || bad "R2e host calls wrong"
# R2f poweroff, old boot id, host enabled, iLO On: proven not sent: the back-out as before
PRESTATE=$(fx r2f poweroff on guests_down) run_scn r2f resume all-halted ap=off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff resumed: "* ]] && has "host-enable" && (( $(starts_of $GA) == 1 && $(starts_of $XO) == 1 )) && no_power &&
  ok "R2f old id, enabled, iLO On: back-out, MAINT_FAILED poweroff resumed" || bad "R2f: rc $rc last '$last'"
# R2g poweroff, old boot id, host disabled, the iLO never reads Off: Task 2's not-off (enable, guests back)
PRESTATE=$(fx r2g poweroff on guests_down) run_scn r2g resume all-halted disabled on-reads=100000 ap=off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff not-off: "* ]] && has "host-enable" && has "xe vm-start uuid=$GA" && [[ $final_held == false ]] &&
  ok "R2g never Off on the old id: MAINT_FAILED poweroff not-off, host enabled, guests back" || bad "R2g: rc $rc last '$last' held $final_held"
(( $(first_line_no "host-enable") > $(first_line_no "host-param-get") )) && ok "R2g host-enable only after the T_OFF wait" || bad "R2g order"
# R2s (review m1) a Stop during the resume's dom0 read, then a NEW boot id: the cycle finishes (XO still booting)
PRESTATE=$(fx r2s reboot on guests_down) run_scn r2s resume all-halted rebooted xo-fail-once usr1-at=bootid ap=off
[[ $rc == 0 && $last == "MAINT_OK reboot" && $out == *"finishing the cycle"* ]] && has "SIGNAL USR1 " && ok "R2s Stop then a new boot id: the cycle finishes MAINT_OK reboot (XO's slow start waited for)" || bad "R2s: rc $rc last '$last'"

# ================= final review I3: the power-off's iLO read path =================
# P1 the iLO gives no answer before anything changes: refused (prepare), nothing changed
run_scn p1 poweroff ilo-dead
[[ $rc == 1 && $last == "MAINT_FAILED poweroff prepare: "* ]] && ok "P1 iLO silent at the start: MAINT_FAILED poweroff prepare" || bad "P1: rc $rc last '$last'"
! has "xo vms" && ! has "clean_shutdown" && ! has "vm-shutdown" && ! has "autopilot " && ! has "host-disable" && [[ ! -e $SF ]] &&
  ok "P1 no XO read, no shutdown, no autopilot change, no state file" || bad "P1 something changed"
[[ "$(pushes)" == "PUSH! maintenance FAILED: prepare" ]] && push_clean && ok "P1 PUSH! maintenance FAILED: prepare" || bad "P1 pushes: $(pushes | tr '\n' '|')"
# P1b the iLO reads Off at the start (wrong host, or a read that lies): refused the same way
run_scn p1b poweroff off
[[ $rc == 1 && $last == "MAINT_FAILED poweroff prepare: "*"read: Off"* ]] && ! has "clean_shutdown" && ! has "autopilot " && [[ ! -e $SF ]] &&
  ok "P1b iLO reads Off at the start: MAINT_FAILED poweroff prepare, nothing changed" || bad "P1b: rc $rc last '$last'"
# P1c a reboot never reads the iLO at the start (its cycle does not depend on it)
run_scn p1c reboot ilo-dead
[[ $rc == 0 && $last == "MAINT_OK reboot" ]] && ! has "ilo " && ok "P1c reboot with the iLO silent: no iLO read, MAINT_OK reboot" || bad "P1c: rc $rc last '$last'"
# P2 the iLO read breaks while the host is off; the owner powers on: dom0's NEW boot id ends the wait
run_scn p2 poweroff off-reads=2 ilo-mute-on
[[ $rc == 0 && $last == "MAINT_OK poweroff" && $steps == "recorded,guests_down,host_off,host_back,guests_up,checks_ok,done" ]] &&
  ok "P2 iLO silent after power-on, dom0 back with a new boot id: the wait ends, MAINT_OK poweroff" || bad "P2: rc $rc last '$last' steps $steps"
[[ $out == *"dom0 answers with a new boot id while the iLO reads nothing: the host is back on"* ]] && has "host-health off_s=" &&
  ok "P2 said why the wait ended; host-health with HOST_HEALTH_OFF_S" || bad "P2 no reason line or no health"
# P2b while the host stays off, the dom0 reads every 5th poll (no answer) do not end the wait: twelve Off reads give
# exactly two more dom0 reads than three Off reads (P2c), and the iLO's On still ends the wait
run_scn p2c poweroff off-reads=3
nc=$(print -r -- "$calls" | grep -c "bash -s -- 'bootid'")
run_scn p2b poweroff off-reads=12
nb=$(print -r -- "$calls" | grep -c "bash -s -- 'bootid'")
[[ $rc == 0 && $last == "MAINT_OK poweroff" && $out != *"while the iLO reads"* ]] && (( nb == nc + 2 )) &&
  ok "P2b two dom0 reads in twelve off polls ($nb against $nc), unanswered: the wait goes on until the iLO reads On" || bad "P2b: rc $rc last '$last' bootid reads $nb against $nc"

# ================= Task 3: guests-up =================
# ---------------- G1 after held_unhealthy: XO first, the gateway, the rest; Arc; autopilot ----------------
PRESTATE=$(fx g1 poweroff on guests_down host_off host_back held_unhealthy:guests_held=1) run_scn g1 guests-up all-halted rebooted ap=off
[[ $rc == 0 && $last == "MAINT_OK guests-up" ]] && ok "G1 guests-up: MAINT_OK guests-up" || bad "G1: rc $rc last '$last'"
(( $(first_line_no "xe vm-start uuid=$XO") > 0 && $(first_line_no "xe vm-start uuid=$XO") < $(first_line_no "xe vm-start uuid=$AGW") && $(first_line_no "xe vm-start uuid=$AGW") < $(first_line_no "xe vm-start uuid=$GA") &&
   $(starts_of $GB) == 1 && $(starts_of $GW) == 1 )) && ok "G1 XO first, then the gateway, then the rest" || bad "G1 start order wrong"
has "azcmagent show" && has "autopilot on" && ! has "host-health" && no_power && ok "G1 Arc checked, autopilot on, no host-health, no power call" || bad "G1 calls wrong"
[[ $steps == "recorded,guests_down,host_off,host_back,held_unhealthy,guests_up,checks_ok,done" ]] && ok "G1 the cycle's state ends …,held_unhealthy,guests_up,checks_ok,done" || bad "G1 steps $steps"
[[ "$(pushes)" == "PUSH maintenance done: all guests up" ]] && ok "G1 push 'maintenance done: all guests up'" || bad "G1 pushes: $(pushes | tr '\n' '|')"

# ---------------- G2 guests-up refused ----------------
F=$(fx g2a reboot on guests_down host_rebooting host_back guests_up checks_ok done); command cp -f $F $t/g2a-before.json
PRESTATE=$F run_scn g2a guests-up ap=off
[[ $rc == 1 && $last == "MAINT_FAILED guests-up state: "* && -z $calls ]] && cmp -s $SF $t/g2a-before.json && ok "G2 a done cycle: MAINT_FAILED guests-up state, no call, file unchanged" || bad "G2a: rc $rc last '$last' calls '$calls'"
F=$(fx g2b poweroff on guests_down host_off stopped:guests_held=1); command cp -f $F $t/g2b-before.json
PRESTATE=$F run_scn g2b guests-up all-halted off ap=off
[[ $rc == 1 && $last == "MAINT_FAILED guests-up host-off: "* ]] && none_started && ! has "autopilot " && cmp -s $SF $t/g2b-before.json && ok "G2 dom0 silent: MAINT_FAILED guests-up host-off, nothing started, file unchanged" || bad "G2b: rc $rc last '$last'"
PRESTATE=$F LOCKPLAN=$PLAN run_scn g2c guests-up all-halted rebooted ap=off
[[ $rc == 1 && $last == "MAINT_FAILED guests-up lock: "* && -z $calls ]] && ok "G2 lock held for the cycle's id, not this plan's: lock" || bad "G2c: rc $rc last '$last'"

# ---------------- G4 TERM during guests-up: exit 143, no final line ----------------
PRESTATE=$(fx g4 poweroff on guests_down host_off host_back held_unhealthy:guests_held=1) run_scn g4 guests-up all-halted rebooted "term-at=xe vm-start" ap=off
[[ $rc == 143 && $last == "MAINT_FAILED guests-up aborted: terminated"* && ${steps##*,} == held_unhealthy ]] && ok "G4 TERM during guests-up: exit 143, no step appended" || bad "G4: rc $rc last '$last' steps $steps"

# ---------------- G3 a cycle that never reached guests_down: nothing to start ----------------
PRESTATE=$(fx g3 reboot on failed:guests_held=0) run_scn g3 guests-up
[[ $rc == 0 && $last == "MAINT_OK guests-up" ]] && none_started && ok "G3 never went down: no vm-start, MAINT_OK guests-up" || bad "G3: rc $rc last '$last'"

# ---------------- G5 (roadmap 2.2) guests-up of a BIOS experiment's cycle: its file in bios/, named by the 4th argument ----------------
SF0=$SF; SF=$H/.local/share/vmh000-xcpng/bios/$PLAN.backout-1.json
command rm -rf -- $H/.local/share/vmh000-xcpng/bios
PRESTATE=$(fx g5 reboot on guests_down host_rebooting host_back failed:guests_held=1) BIOSTAG=backout-1 run_scn g5 guests-up all-halted rebooted ap=off
[[ $rc == 0 && $last == "MAINT_OK guests-up" && $steps == "recorded,guests_down,host_rebooting,host_back,failed,guests_up,checks_ok,done" && ! -e $SF0 ]] &&
  ok "G5 a BIOS cycle (bios/<plan>.backout-1.json): MAINT_OK guests-up, the steps appended to that file, no maintenance/ file" || bad "G5: rc $rc last '$last' steps $steps"
SF=$SF0
command rm -rf -- $H/.local/share/vmh000-xcpng/bios

# ---------------- the broker's reader accepts what the job wrote ----------------
# maintenance.ts readCycleState (Task 5) on the state files of M1, M2, M5, M8, M12b and M12, and Task 3's resumed R1,
# R2b, R4 (two run lines) and G1 (steps after a final line): each must read ok, with the final step and guests_held
# the job meant.
MTS=${here:h:h}/management-agent/broker/maintenance.ts
if [[ -r $MTS ]] && command -v node >/dev/null; then
  for want in "m1 done false" "m2 done false" "m5 held_unhealthy true" "m8 failed true" "m12b stopped false" "m12 stopped true" \
              "r1 failed false" "r4 done false" "r2b failed true" "g1 done false"; do
    w=(${=want})
    r=$(node --input-type=module -e '
      const [mts, dir, plan] = process.argv.slice(1);
      const { readCycleState } = await import(mts);
      const x = readCycleState(dir, plan);
      console.log(x.ok ? `ok ${x.st.last} ${x.st.guests_held} ${x.st.ended}` : `bad ${x.why} ${x.detail ?? ""}`);' $MTS $t/saved/$w[1] $PLAN 2>&1 | tail -1)
    [[ $r == "ok $w[2] $w[3] true" ]] && ok "broker reader: $w[1]'s state file reads ok (last $w[2], guests_held $w[3])" || bad "broker reader: $w[1]: $r"
  done
else
  bad "broker reader: node or maintenance.ts missing"
fi

print -r -- "$((n-fails))/$n passed"
exit $fails
