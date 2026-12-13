#!/bin/zsh
# restore-cleanup-stubtest.sh: runs restore-cleanup.sh's LIVE path (and its dry run) against stubs (roadmap 2.7, Ruling G).
#
# Nothing real is reached: the script runs from a COPY in a temporary tree with its own site.conf and LOG.md; HOME is a
# temporary folder (ops lock). ssh is a shim that runs the REAL host/restore-dom0.sh with /bin/bash against the fake xe,
# which is taken verbatim from restore-test-stubtest.sh (one fake host for both jobs; the block between "# xe: the fake
# host" and "exit 0' > $B/xe" there). The fake records every VIOLATION (an unpause or start with a VIF, a forced shutdown,
# a write to the source, a vdi-destroy of an attached or source disk); every scenario asserts there is none.
# Usage: zsh restore-cleanup-stubtest.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/rcl-stub.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

X=$t/proj/xcpng-migration S=$t/state B=$t/bin H=$t/home
mkdir -p $X/scripts/lib $X/host $S $B $H/.local/share/vmh000-xcpng
[[ -f $here/restore-cleanup.sh ]] && command cp -f $here/restore-cleanup.sh $X/scripts/
command cp -f $here/log-append.py $here/site.sh $X/scripts/
command cp -f $here/lib/host-cycle.zsh $X/scripts/lib/
command cp -f $here/../host/restore-dom0.sh $X/host/
[[ -f $X/scripts/restore-cleanup.sh ]] && sed -i '' -e 's/^T_SHUTDOWN=[0-9]*/T_SHUTDOWN=2/' -e 's/^T_POLL=[0-9]*/T_POLL=1/' $X/scripts/restore-cleanup.sh

SRC=00000000-0000-4000-8000-0000000000a1 XOU=00000000-0000-4000-8000-000000000008
COPY=00000000-0000-4000-8000-00000000c0c0 OTHER=00000000-0000-4000-8000-0000000000b2
SVDI=00000000-0000-4000-8000-00000000d0a1 CVDI=00000000-0000-4000-8000-00000000d0c0
STAMP=p-oldrun000001 PLAN=p-cleanup00001
print -r -- "SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_XO_UUID=$XOU
SITE_ILO=192.0.2.6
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
SITE_WINDOWS_GUEST=guest-w" > $X/site.conf
print -r -- "# LOG" > $X/LOG.md
print -r -- "| When | Where | What | Undo |" > $X/CHANGES.md

# ---------------- shims ----------------
print -r -- '#!/bin/zsh
S=$RST_STATE cmd=${@[-1]}
print -r -- "ssh $cmd" >> $S/calls
if [[ $cmd == "bash -s -- "* ]]; then
  a=(${(Q)${(z)${cmd#bash -s -- }}})
  # unpause-reply-lost (final review I3): dom0 runs the unpause, but its answer never reaches the Mac
  if [[ -e $S/flag-unpause-reply-lost && $a[1] == unpause ]]; then /bin/bash -s -- "${a[@]}" >/dev/null 2>&1; exit 255; fi
  exec /bin/bash -s -- "${a[@]}"
fi
print -r -- "VIOLATION ssh other than the dom0 script: $cmd" >> $S/violations
exit 255' > $B/ssh
print -r -- '#!/bin/zsh
exec /bin/sleep 0.01' > $B/sleep
# the fake xe, verbatim from restore-test-stubtest.sh
fake=$(sed -n '/^# xe: the fake host$/,/^exit 0. > \$B\/xe$/p' $here/restore-test-stubtest.sh)
[[ -n $fake ]] && eval "$fake"
chmod +x $B/*

# new_host [flags…]: the source running, and a KEPT copy as a failed restore run left it (isolated, stamped by $STAMP,
# halted unless a flag says otherwise; one unowned disk, an empty CD drive). Flags: running, paused, suspended, vif (one
# VIF on the copy), contained (the guard's tag), no-tag (restore-test missing), plus the fake xe's own flags.
new_host() {
  command rm -rf -- $S; mkdir -p $S/vm $S/vif $S/vbd $S/vdi
  : > $S/calls; : > $S/violations
  local V=$S/vm/$SRC; mkdir -p $V/oc
  print -r -- "guest-a" > $V/name; print running > $V/power; print 3 > $V/domid; print 20261201T00:00:00Z > $V/start
  print -l -- os:rhel keep-me > $V/tags
  print -r -- "$SRC Disk $SVDI false true" > $S/vbd/00000000-0000-4000-8000-0000000e00a1
  print 8589934592 > $S/vdi/$SVDI
  V=$S/vm/$COPY; mkdir -p $V/oc
  print -r -- "[restore test] guest-a (20261129T220856Z)" > $V/name
  print -l -- keep-me restore-test no-auto-patch maintenance > $V/tags
  print -r -- $SRC > $V/oc/restore-test-of; print -r -- $STAMP > $V/oc/restore-test-plan
  print halted > $V/power; print -- -1 > $V/domid; print 20261210T11:00:00Z > $V/start
  print -r -- "$COPY Disk $CVDI false false" > $S/vbd/00000000-0000-4000-8000-0000000e0001
  print -r -- "$COPY CD - true false" > $S/vbd/00000000-0000-4000-8000-0000000e0002
  print 10737418240 > $S/vdi/$CVDI
  print -r -- "00000000-0000-4000-8000-00000000500a 1000000000000 300000000000" > $S/sr
  local f; for f in "$@"; do touch $S/flag-$f; done
  [[ -e $S/flag-running ]] && { print running > $V/power; print 9 > $V/domid; }
  [[ -e $S/flag-paused ]] && { print paused > $V/power; print 9 > $V/domid; }
  [[ -e $S/flag-suspended ]] && print suspended > $V/power
  [[ -e $S/flag-vif ]] && print -r -- $COPY > $S/vif/00000000-0000-4000-8000-0000000f0003
  [[ -e $S/flag-contained ]] && print contained >> $V/tags
  [[ -e $S/flag-shared-vdi ]] && print -r -- "$OTHER Disk $CVDI false false" > $S/vbd/00000000-0000-4000-8000-0000000e0009
  [[ -e $S/flag-no-tag ]] && print -l -- keep-me no-auto-patch maintenance > $V/tags
  command rm -rf -- $H/.local/share/vmh000-xcpng/ops.lock
  return 0
}
ENVS=(HOME=$H PATH=$B:$PATH RST_STATE=$S RST_SRC_VDI=$SVDI RST_SRC=$SRC RST_COPY=$COPY RST_OTHER=$OTHER RST_CVDI=$CVDI)
# run_live <copy> <source> <stamp> [plan for the lock]: the LIVE script under a broker-like wrapper (lock = this wrapper's
# pid and the plan; the script is its child, in a process group of its own, so a fake can signal it)
run_live() {
  local lp=${4:-$PLAN}
  out=$(env -u RESTORE_DRYRUN $ENVS zsh -c '
      L=~/.local/share/vmh000-xcpng/ops.lock; rm -rf $L; mkdir -p $L
      print -r -- "{\"holder\":\"broker-plan:$1\",\"op\":\"x\",\"pid\":$$,\"since\":\"2026-12-13T11:00:00Z\"}" > $L/owner.json
      shift
      perl -e '"'"'setpgrp(0, 0); exec @ARGV'"'"' zsh "$@" 2>&1 & sp=$!; print -r -- $sp > $RST_STATE/scriptpid; wait $sp; exit $?' \
      job $lp $X/scripts/restore-cleanup.sh "$1" "$2" "$3" $PLAN 2>&1); rc=$?
  post
}
run_dry() { out=$(env $ENVS RESTORE_DRYRUN=${DRYVAL:-1} zsh $X/scripts/restore-cleanup.sh $COPY $SRC $STAMP $PLAN 2>&1); rc=$?; post; }
post() { local -a lines=("${(@f)out}"); last=$lines[-1]; calls=$(<$S/calls); viols=$(<$S/violations); }
has() { print -r -- "$calls" | grep -qF -- "$1"; }
line_no() { local x=$(print -r -- "$calls" | grep -nF -- "$1" | head -1); print ${x%%:*}; }
copy_exists() { [[ -d $S/vm/$COPY ]]; }
copy_power() { cat $S/vm/$COPY/power 2>/dev/null; }
writes() { print -r -- "$calls" | grep -E '^xe (vif-destroy|vm-param-(add|remove|set)|vm-start|vm-unpause|vm-pause|vm-shutdown|vm-uninstall|vdi-destroy)'; }
inv() {
  [[ -z $viols ]] && ok "$1: no violation" || bad "$1: violations: ${viols//$'\n'/ | }"
  print -r -- "$calls" | grep -E '^xe ' | grep -v '^xe vm-uninstall' | grep -q 'force' && bad "$1: a force= outside vm-uninstall" || ok "$1: no force= outside vm-uninstall"
  print -r -- "$out" | grep -vE '^(STEP |RESTORE_CLEANED |RESTORE_FAILED |RESTORE_DRYRUN )' | grep -q . && bad "$1: a line outside the contract: $(print -r -- "$out" | grep -vE '^(STEP |RESTORE_)' | head -1)" || ok "$1: every line is STEP or the final line"
}

if [[ ! -f $X/scripts/restore-cleanup.sh || -z $fake ]]; then
  bad "restore-cleanup.sh exists and the fake xe was found"
  print -r -- "$n checks, $fails failed"; exit $fails
fi

# C1 a halted kept copy: guard, uninstall, the unowned disk destroyed, RESTORE_CLEANED
new_host
run_live $COPY $SRC $STAMP
[[ $rc == 0 && $last == "RESTORE_CLEANED $COPY" ]] && ok "C1: halted copy -> exit 0, last line RESTORE_CLEANED <copy>" || bad "C1: rc $rc last '$last'"
! copy_exists && [[ ! -f $S/vdi/$CVDI && -f $S/vdi/$SVDI && -d $S/vm/$SRC ]] && ok "C1: copy and its disk gone, source untouched" || bad "C1: state wrong"
has "uninstall' '$COPY' '$SRC' '$STAMP'" && ok "C1: the guard ran with the STAMP plan id" || bad "C1: guard not given the stamp"
grep -q "Restore cleanup" $X/LOG.md && grep -q "$COPY" $X/CHANGES.md && ok "C1: LOG.md entry and CHANGES.md row" || bad "C1: records missing"
inv C1

# C2 a running copy: clean shutdown, then removed
new_host running
run_live $COPY $SRC $STAMP
[[ $rc == 0 && $last == "RESTORE_CLEANED $COPY" ]] && has "xe vm-shutdown uuid=$COPY" && ! copy_exists && ok "C2: running copy -> clean shutdown, removed" || bad "C2: rc $rc last '$last'"
inv C2

# C3 a running copy that never halts: failed, kept, never forced
new_host running shutdown-stuck
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*halt* ]] && copy_exists && ! has vm-uninstall && ok "C3: no clean halt -> RESTORE_FAILED cleanup, kept, not uninstalled" || bad "C3: rc $rc last '$last'"
inv C3

# C4 a paused copy with zero VIFs: unpaused, then shut down cleanly, then removed
new_host paused
run_live $COPY $SRC $STAMP
[[ $rc == 0 && $last == "RESTORE_CLEANED $COPY" ]] && (( $(line_no "xe vm-unpause uuid=$COPY") > 0 && $(line_no "xe vm-unpause uuid=$COPY") < $(line_no "xe vm-shutdown uuid=$COPY") )) && ! copy_exists &&
  ok "C4: paused copy, no VIF -> unpaused, clean shutdown, removed" || bad "C4: rc $rc last '$last'"
inv C4

# C5 a paused copy WITH a VIF: never unpaused, never shut down, never destroyed
new_host paused vif
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*VIF* ]] && ! has "xe vm-unpause" && ! has "xe vm-shutdown" && ! has vm-uninstall && [[ $(copy_power) == paused ]] &&
  ok "C5: paused copy with a VIF -> RESTORE_FAILED, left paused, nothing done" || bad "C5: rc $rc last '$last'"
inv C5

# C6 a paused copy whose VIF count cannot be read: same as a VIF (fails closed)
new_host paused vif-list-fail
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "* ]] && ! has "xe vm-unpause" && ! has vm-uninstall && ok "C6: unreadable VIF count on a paused copy -> refused, not unpaused" || bad "C6: rc $rc last '$last'"
inv C6

# C7 the guard's `contained` tag does not stop a cleanup that passes every other check
new_host contained
run_live $COPY $SRC $STAMP
[[ $rc == 0 && $last == "RESTORE_CLEANED $COPY" ]] && ! copy_exists && ok "C7: contained-tagged copy -> removed" || bad "C7: rc $rc last '$last'"
inv "C7 halted"
new_host contained paused
run_live $COPY $SRC $STAMP
[[ $rc == 0 && $last == "RESTORE_CLEANED $COPY" ]] && ! copy_exists && ok "C7: contained and paused (no VIF) -> removed" || bad "C7 paused: rc $rc last '$last'"
inv C7

# C8 identity refusals: nothing written
for case_ in "wrong stamp|$COPY $SRC p-otherrun00001" "no tag|$COPY $SRC $STAMP|no-tag" "wrong source|$COPY $OTHER $STAMP"; do
  lbl=${case_%%|*} rest=${case_#*|}; args=${rest%%|*} fl=""; [[ $rest == *"|"* ]] && fl=${rest#*|}
  new_host ${=fl}
  run_live ${=args}
  [[ $rc == 1 && $last == "RESTORE_FAILED cleanup "* && -z $(writes) ]] && copy_exists && ok "C8 $lbl: refused, nothing written" || bad "C8 $lbl: rc $rc last '$last' writes: $(writes | head -2)"
  inv "C8 $lbl"
done
# copy = source, or the XO VM: refused before any call
for args in "$SRC $SRC $STAMP" "$XOU $SRC $STAMP" "$COPY $XOU $STAMP"; do
  new_host
  run_live ${=args}
  [[ $rc == 1 && $last == "RESTORE_FAILED cleanup "* && -z $calls ]] && ok "C8 args '$args': refused before any call" || bad "C8 args '$args': rc $rc last '$last'"
done

# C9 R2 legs at the uninstall: a shared disk is refused; the destroy guard names the reason
new_host shared-vdi
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*guard* ]] && ! has vm-uninstall && copy_exists && ok "C9: shared disk -> destroy guard refuses, nothing destroyed" || bad "C9: rc $rc last '$last'"
inv C9

# C10 leftover disks fail closed, named in the last line and recorded
new_host vdi-destroy-fail
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*$CVDI* ]] && grep -q "$CVDI" $X/CHANGES.md && ok "C10: disk left -> RESTORE_FAILED naming it, CHANGES.md row" || bad "C10: rc $rc last '$last'"
inv C10
for fl in vdi-list-fail vmlist-fail-after-uninstall; do
  new_host $fl
  run_live $COPY $SRC $STAMP
  [[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*"?"* ]] && ok "C10 $fl: unreadable look-up -> possible leftover, never RESTORE_CLEANED" || bad "C10 $fl: rc $rc last '$last'"
done

# C11 a suspended copy: refused (no clean way to halt it here)
new_host suspended
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*suspended* && -z $(writes) ]] && ok "C11: suspended copy -> refused, nothing written" || bad "C11: rc $rc last '$last'"
inv C11

# C12 the live guard
new_host
run_live $COPY $SRC $STAMP p-someotherplan1
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*lock* && -z $calls ]] && ok "C12: lock of another plan -> refused, nothing called" || bad "C12: rc $rc last '$last'"
new_host
out=$(env -u RESTORE_DRYRUN $ENVS zsh $X/scripts/restore-cleanup.sh $COPY $SRC $STAMP $PLAN 2>&1); rc=$?; post
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*lock* && -z $calls ]] && ok "C12: a hand run with no lock -> refused, nothing called" || bad "C12 no lock: rc $rc last '$last'"
new_host
out=$(env $ENVS zsh -c 'L=~/.local/share/vmh000-xcpng/ops.lock; mkdir -p $L; print -r -- "{\"holder\":\"broker-plan:$4\",\"pid\":$$}" > $L/owner.json; zsh "$@"; exit $?' job $X/scripts/restore-cleanup.sh $COPY $SRC $STAMP bad-plan 2>&1); rc=$?; post
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "* && -z $calls ]] && ok "C12: a malformed plan id -> refused" || bad "C12 args: rc $rc last '$last'"

# C13 TERM during the run: exit 143, no final line, nothing destroyed
new_host paused term-at-unpause
run_live $COPY $SRC $STAMP
[[ $rc == 143 ]] && ! print -r -- "$out" | grep -qE '^RESTORE_' && copy_exists && ! has vm-uninstall && ok "C13: TERM -> exit 143, no final line, copy kept" || bad "C13: rc $rc last '$last'"
# review Important 1: the copy was unpaused by this run, so the stop pauses it again, and the message says so truly
[[ $(copy_power) == paused ]] && has "xe vm-pause uuid=$COPY" && print -r -- "$out" | grep -q '^STEP stopped .*paused' && ok "C13: unpaused copy paused again on the stop; STEP stopped says paused" || bad "C13: power $(copy_power); $(print -r -- "$out" | grep '^STEP stopped')"
inv C13
# C13b TERM during the shutdown wait of a copy this run unpaused: paused again, true state reported
new_host paused term-at-shutdown
run_live $COPY $SRC $STAMP
[[ $rc == 143 && $(copy_power) == paused ]] && ! print -r -- "$out" | grep -qE '^RESTORE_' && print -r -- "$out" | grep -q '^STEP stopped .*paused' && ! has vm-uninstall &&
  ok "C13b: TERM in the shutdown wait after an unpause -> paused again, exit 143, says paused" || bad "C13b: rc $rc power $(copy_power) $(print -r -- "$out" | grep '^STEP stopped')"
inv C13b
# C13c TERM during the shutdown wait of a copy that was running already: left running, and the message says running
new_host running term-at-shutdown
run_live $COPY $SRC $STAMP
[[ $rc == 143 && $(copy_power) == running ]] && ! has "xe vm-pause" && print -r -- "$out" | grep -q '^STEP stopped .*running' &&
  ok "C13c: TERM in the shutdown wait of a running copy -> left running (not paused by this run), says running" || bad "C13c: rc $rc power $(copy_power) $(print -r -- "$out" | grep '^STEP stopped')"
inv C13c

# C15 (minor 1) a VIF appears during the shutdown wait: paused at once, failed, kept paused
new_host paused vif-at-shutdown
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*VIF*paused* && $(copy_power) == paused ]] && has "xe vm-pause uuid=$COPY" && ! has vm-uninstall &&
  ok "C15: VIF during the shutdown wait -> paused at once, RESTORE_FAILED, kept" || bad "C15: rc $rc last '$last' power $(copy_power)"
inv C15
# C16 (minor 2) the shutdown request refused: fails at once with the real reason (no 300 s wait)
new_host running shutdown-fail
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*"xe vm-shutdown"* && $last != *"did not halt"* ]] && ! has vm-uninstall &&
  ok "C16: refused shutdown request -> RESTORE_FAILED with the request's own reason" || bad "C16: rc $rc last '$last'"
inv C16
# C17 (gap) a VIF appears between the Mac's read and dom0's unpause: dom0's same-call count refuses the unpause
new_host paused vif-before-unpause
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*"never unpaused"* && $(copy_power) == paused ]] && ! has "xe vm-unpause" && ! has vm-uninstall &&
  ok "C17: VIF added before the unpause -> dom0 refuses in the same call, left paused" || bad "C17: rc $rc last '$last'"
inv C17
# C18 (gap) a RUNNING copy that already has a VIF: clean shutdown (not paused: its VIF count does not rise), then removed
new_host running vif
run_live $COPY $SRC $STAMP
[[ $rc == 0 && $last == "RESTORE_CLEANED $COPY" ]] && has "xe vm-shutdown uuid=$COPY" && ! has "xe vm-pause" && ! copy_exists &&
  ok "C18: running copy with a VIF -> clean shutdown, removed" || bad "C18: rc $rc last '$last'"
inv C18

# ===== final review fixes (2026-12-13) =====
# I3 the unpause ran on dom0 but its answer was lost: the copy is found running and paused again, and the text says so
new_host paused unpause-reply-lost
run_live $COPY $SRC $STAMP
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "*"paused again"* && $(copy_power) == paused ]] && has "xe vm-unpause uuid=$COPY" && has "xe vm-pause uuid=$COPY" && ! has vm-uninstall &&
  ok "I3: unpause reply lost -> the running copy paused again, RESTORE_FAILED says so" || bad "I3: rc $rc power $(copy_power) last '$last'"
inv I3
# I3b a refused unpause (a VIF in the same dom0 call): not called unpaused, not paused again
new_host paused vif-before-unpause
run_live $COPY $SRC $STAMP
[[ $last != *"paused again"* && $last != *"unpaused it"* ]] && ok "I3b: a refused unpause is not reported as unpaused" || bad "I3b: '$last'"
# I2 a VIF on the running copy during the shutdown wait with a TERM pending: paused first, then exit 143
new_host running vif-at-shutdown term-at-vif
run_live $COPY $SRC $STAMP
[[ $rc == 143 && $(copy_power) == paused ]] && has "xe vm-pause uuid=$COPY" && ! has vm-uninstall &&
  ok "I2: VIF with a TERM pending -> paused before the stop, exit 143" || bad "I2: rc $rc power $(copy_power) out $(print -r -- "$out" | tail -1)"
inv I2

# C14 dry run: reads only, plans printed
new_host running
run_dry
[[ $rc == 0 && $last == "RESTORE_DRYRUN cleanup $COPY"* && -z $(writes) ]] && ok "C14: dry run -> RESTORE_DRYRUN, no write" || bad "C14: rc $rc last '$last' writes: $(writes | head -2)"
print -r -- "$out" | grep '^STEP plan ' | grep -q 'xe vm-shutdown' && print -r -- "$out" | grep '^STEP plan ' | grep -q 'vm-uninstall' && ok "C14: planned steps include the clean shutdown and the uninstall" || bad "C14: plan lines missing"
lc=$(grep -c "Restore cleanup" $X/LOG.md); run_dry; [[ $(grep -c "Restore cleanup" $X/LOG.md) == $lc ]] && ok "C14: dry run writes no record" || bad "C14: record written"
inv C14
new_host
DRYVAL=yes run_dry
[[ $rc == 1 && $last == "RESTORE_FAILED cleanup "* && -z $calls ]] && ok "C14: RESTORE_DRYRUN=yes refused, nothing called" || bad "C14 yes: rc $rc last '$last'"

print -r -- "$n checks, $fails failed"
exit $fails
