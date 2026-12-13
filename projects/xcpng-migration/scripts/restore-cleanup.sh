#!/bin/zsh
# restore-cleanup.sh: remove ONE restore-test copy that a failed restore proof kept (roadmap 2.7, Ruling G; the owner verb
# restore_cleanup). Design: docs/superpowers/specs/2026-12-13-restore-proof-design.md, R2.
#
# Usage: restore-cleanup.sh <copy-uuid> <source-uuid> <stamp-plan-id> <plan-id>
#   <stamp-plan-id> is the restore_test plan whose isolation stamped the copy (other-config:restore-test-plan); the broker
#   reads it and checks it against its ledger. <plan-id> is THIS restore_cleanup plan: the broker holds the ops lock as
#   broker-plan:<plan-id> for the job's life; this script never takes a lock itself.
#
# Steps (each printed as "STEP <name> <detail>"):
#   gates     only the exact RESTORE_DRYRUN=1 means a dry run (any other non-empty value is refused); the argument shapes;
#             neither uuid may be the XO VM's (SITE_XO_UUID) and the copy must not be the source; a live run needs the ops
#             lock to be this plan's and held by THIS script's parent (the broker's job wrapper), exactly as restore-test.sh
#   identity  restore-dom0.sh ident: the copy is a VM, not a template/snapshot/dom0, named "[restore test] …", tagged
#             restore-test, other-config:restore-test-of = the source, restore-test-plan = the stamp. The guard's
#             `contained` tag does not matter: a contained copy passes when every other check does (Ruling G).
#   halt      by power state, never by force:
#               halted    nothing to do;
#               running   a clean shutdown (xe vm-shutdown), halted within T_SHUTDOWN;
#               paused    unpaused ONLY when it has zero VIFs (restore-dom0.sh unpause re-checks the identity and counts the
#                         VIFs in the same dom0 call; an unreadable count refuses), then a clean shutdown as above. A
#                         paused copy with a VIF is never unpaused: RESTORE_FAILED, the copy left paused for the owner;
#               anything else (suspended, …): RESTORE_FAILED, nothing done.
#             A copy that does not halt cleanly: RESTORE_FAILED with the reason; never a hard shutdown.
#   uninstall restore-dom0.sh uninstall <copy> <source> <stamp>: the full R2 guard and xe vm-uninstall in one dom0 call;
#             disks vm-uninstall leaves (no owner key) are destroyed one by one after a re-check; every look-up fails
#             closed ("LEFTOVER ? …" = a possible leftover). Exactly restore-test.sh's handling.
#
# Output contract (the broker, plans.ts): the LAST line is exactly
#   RESTORE_CLEANED <copy-uuid>                 exit 0, the only live ending with exit 0
#   RESTORE_FAILED cleanup <reason>             exit 1 (the reason says what became of the copy and of any disk)
# RESTORE_DRYRUN=1: the reads only (identity, power state, VIFs), the planned xe steps as "STEP plan …", last line
#   "RESTORE_DRYRUN cleanup <copy-uuid> …" (exit 0; never RESTORE_CLEANED), no record, nothing changed.
# TERM/HUP/INT: acted on at the next checkpoint: "STEP stopped …" with the copy's TRUE state, exit 143, no final line,
#   nothing destroyed. A copy this run unpaused is paused again first (on a failure too), so a stop never undoes a
#   containment; so is one whose unpause got NO answer (final review I3: xe may have unpaused it and the reply was lost)
#   and that is found running. During the shutdown wait, a VIF count above the one seen before (or unreadable) pauses the
#   copy at once, before any stop check (final review I2).
# Records (live): one LOG.md entry; a CHANGES.md row when the copy was removed, or when disks were left.
set -u
umask 077
here=${0:A:h}
P=${here:h}

# ----- time limits (seconds; one per line, so the stub test can shorten them) -----
T_CALL=60          # one ordinary dom0 call
T_SHUTDOWN=300     # clean shutdown to halted (as restore-test.sh)
T_POLL=10          # between two polls

UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
PLAN_RE='^p-[a-z0-9]{10,40}$'
copy=${1-} src=${2-} stamp=${3-} plan_id=${4-}
DRY=0; [[ ${RESTORE_DRYRUN-} == 1 ]] && DRY=1
# unpaused: this run unpaused the copy (UNPAUSED answered); unpause_lost: its unpause got no usable answer (final review
# I3), so it may have run; repaused: this run paused the copy again (for the ending's text)
final_done=0 stop_req=0 copy_gone=0 unpaused=0 unpause_lost=0 repaused=0 vif0=0
copy_safe=${${copy//[^0-9a-f-]/?}[1,36]}

step() { local s=$1; shift; local m="$*"; print -r -- "STEP $s ${m//[[:cntrl:]]/ }"; }
# refuse <detail>: the final line and nothing else (refusals before anything is read or changed)
refuse() { final_done=1; local d=${1//[[:cntrl:]]/ }; print -r -- "RESTORE_FAILED cleanup ${d[1,300]}"; exit 1; }

lib_ok=0
[[ -r $here/lib/host-cycle.zsh ]] && source $here/lib/host-cycle.zsh && (( $+functions[lim] )) && lib_ok=1
(( lib_ok )) || refuse "lib/host-cycle.zsh is missing; nothing was run"
[[ -z ${RESTORE_DRYRUN-} || $RESTORE_DRYRUN == 1 ]] || refuse "RESTORE_DRYRUN must be exactly 1 (a dry run) or unset; nothing was run"
[[ $copy =~ $UUID_RE && $src =~ $UUID_RE ]] || refuse "the copy or source uuid is missing or malformed; nothing was run"
[[ $stamp =~ $PLAN_RE && $plan_id =~ $PLAN_RE ]] || refuse "the stamp or plan id is missing or malformed; nothing was run"
[[ $copy != $src ]] || refuse "the copy's uuid is the source's; nothing was run"

# The live guard, as restore-test.sh: the ops lock is exactly broker-plan:<plan-id> and its pid is this script's parent
# (re-read for up to 5 s: the broker's lockSetPid runs just after the spawn). A hand run is refused before any read.
if (( ! DRY )); then
  # The shared rule: ops_lock_mine in lib/host-cycle.zsh (holder, kind, parent pid; re-read for up to 5 s).
  lock_ok=0; lock_why=$(ops_lock_mine "$plan_id" $PPID) && lock_ok=1
  (( lock_ok )) || refuse "${lock_why:-ops lock unreadable}: a live cleanup runs only as the broker's job of an approved restore_cleanup plan (use RESTORE_DRYRUN=1 for a dry run); nothing was changed"
fi
source $here/site.sh >/dev/null 2>&1 || refuse "site.conf could not be read (scripts/site.sh); nothing was run"
[[ -n ${SITE_XO_UUID-} && ( $copy == $SITE_XO_UUID || $src == $SITE_XO_UUID ) ]] && refuse "the XO VM is never part of a restore cleanup; nothing was run"

# ----- dom0 (restore-dom0.sh sent on stdin, arguments quoted with (qq)) -----
rd() {
  local n=$1; shift
  lim $n ssh $SSHO -o StrictHostKeyChecking=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 \
    "bash -s -- ${(j: :)${(qq)@}}" < $P/host/restore-dom0.sh 2>&1
}
kv() { print -r -- "$1" | sed -n "s/^$2 //p" | head -1; }
errline() { local e=$(print -r -- "$1" | sed -n 's/^ERROR //p' | tail -1); print -r -- "${${e:-dom0 gave no usable answer}[1,200]}"; }
copy_power() { kv "$(rd $T_CALL state $copy)" POWER; }

records() {   # records <ok|failed> <text>
  (( DRY )) && return 0
  print -r -- "**$(date +%H:%M) Restore cleanup ${copy_safe} ${(U)1}** (restore-cleanup.sh, broker job of plan ${plan_id}; copy stamped by ${stamp}): $2" |
    /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F) >/dev/null 2>&1 || step warn "could not append to LOG.md"
}
changes_row() {   # changes_row <what> <undo>
  (( DRY )) && return 0
  [[ -f $P/CHANGES.md ]] || return 0
  print -r -- "| $(date '+%F %H:%M') (restore-cleanup.sh, plan ${plan_id}) | ${SITE_HOST_NAME:-host} | $1 | $2 |" >> $P/CHANGES.md ||
    step warn "could not append to CHANGES.md"
}

# repause: a copy THIS run unpaused (it was paused, e.g. by the guard's containment), or whose unpause got no answer
# (final review I3), and that runs now is paused again (restore-dom0.sh pause: tag and prefix checked; xe vm-pause, not a
# hard action), so a stop or a failure never undoes a containment (review Important 1). Prints the copy's power state
# afterwards (empty when unknown), then " repaused" when it paused it (so a caller in a command substitution can tell).
repause() {
  local st=$(copy_power) rp=""
  if (( unpaused || unpause_lost )) && [[ $st == running ]]; then
    rd $T_CALL pause $copy >/dev/null
    rp=" repaused"
    st=$(copy_power)
  fi
  print -r -- "$st$rp"
}
# state_note <state>: the true state word for the ending's text
# state_note <state> [repaused]: the true state word for the ending's text
state_note() {
  case $1 in
    halted)  print -r -- "halted" ;;
    paused)
      if [[ ${2-} == repaused ]] && (( unpaused )); then print -r -- "paused (this run had unpaused it and paused it again)"
      elif [[ ${2-} == repaused ]]; then print -r -- "paused (the answer to this run's unpause was lost and the copy was found running: paused again)"
      else print -r -- "paused"; fi ;;
    running) (( unpaused || unpause_lost )) && print -r -- "RUNNING (this run $( (( unpaused )) && print unpaused || print 'may have unpaused') it and could not pause it again; zero VIFs)" || print -r -- "running" ;;
    *)       print -r -- "${1:-in an unknown state}" ;;
  esac
}

# fail <reason>: the failing ending. Nothing is destroyed here; a copy this run unpaused is paused again; the reason ends
# with the copy's true state.
fail() {
  (( stop_req )) && term_exit
  local r=${1//[[:cntrl:]]/ } st
  exec 1>&${job_out:-1} 2>&1
  if (( (unpaused || unpause_lost) && ! copy_gone )); then st=$(repause); r+="; copy now $(state_note ${=st})"; fi
  records failed "${r[1,300]}"
  final_done=1
  print -r -- "RESTORE_FAILED cleanup ${r[1,400]}"
  exit 1
}
term_exit() {
  final_done=1
  exec 1>&${job_out:-1} 2>&1
  local st
  if (( copy_gone )); then
    step stopped "terminated: the copy VM ${copy_safe} was already uninstalled; its disks are as the last lines say"
  else
    # The TRUE state (review Important 1): a copy this run unpaused is paused again first.
    st=$(repause)
    step stopped "terminated: copy ${copy_safe} kept, $(state_note ${=st}); nothing destroyed by this run"
  fi
  exit 143
}
chk_stop() { (( stop_req )) && term_exit; return 0; }
on_exit() {
  local rc=$?
  (( final_done )) && return
  (( stop_req )) && term_exit
  fail "the script stopped unexpectedly (exit $rc); copy ${copy_safe} kept"
}
job_out=1; exec {job_out}>&1
trap on_exit EXIT
TRAPTERM() { stop_req=1; return 0; }
TRAPHUP()  { stop_req=1; return 0; }
TRAPINT()  { stop_req=1; return 0; }

# shutdown_wait: a clean shutdown request, then halted within T_SHUTDOWN (never forced). Status 0 = halted.
#   An ERROR answer to the request fails at once with its own reason (review minor 2). No answer (the call reached its
#   limit while xe waited) goes on to the polls. Every poll also counts the VIFs (review minor 1): a count above the one
#   seen before the shutdown (vif0; 0 for a copy this run unpaused), or an unreadable one, pauses the copy at once and fails.
shutdown_wait() {
  local t0=$SECONDS o st v
  o=$(rd $(( T_SHUTDOWN + 30 )) shutdown $copy)
  [[ -n $(print -r -- "$o" | sed -n 's/^ERROR //p') ]] && fail "the clean shutdown request was refused: $(errline "$o"); nothing destroyed"
  while :; do
    o=$(rd $T_CALL state $copy)
    st=$(kv "$o" POWER) v=$(kv "$o" VIFS)
    [[ $st == halted ]] && return 0
    if [[ $st == running ]] && ! { [[ $v =~ '^[0-9]+$' ]] && (( v <= vif0 )); }; then
      # Final review I2: pause FIRST; fail() hands a pending TERM to term_exit only after it.
      rd $T_CALL pause $copy >/dev/null
      fail "${v:-an unknown number of} VIF(s) on the copy during its shutdown (before: $vif0): paused at once; copy now $(copy_power), nothing destroyed"
    fi
    (( SECONDS - t0 >= T_SHUTDOWN )) && return 1
    sleep $T_POLL
    chk_stop
  done
}

# ================= identity and state =================
step gates "cleanup of restore copy $copy (source $src, stamped by $stamp), plan $plan_id$( (( DRY )) && print ' DRY RUN')"
o=$(rd $T_CALL ident $copy $src $stamp)
[[ -n $(print -r -- "$o" | grep -x 'IDENT ok') ]] || fail "$(errline "$o"); nothing was changed"
o=$(rd $T_CALL state $copy)
st=$(kv "$o" POWER) vifs=$(kv "$o" VIFS)
[[ -n $st ]] || fail "the copy's power state could not be read; nothing was changed"
step identity "this stamp's copy, ${st}, ${vifs:-?} VIF(s)"
case $st in halted|running|paused) ;; *) fail "the copy is ${st}: no clean way to halt it here; nothing was changed" ;; esac
[[ $st == paused && $vifs != 0 ]] && fail "the copy is paused with ${vifs:-an unknown number of} VIF(s): it is never unpaused, so it cannot be halted cleanly; left paused, nothing was changed"
chk_stop

if (( DRY )); then
  [[ $st == paused ]] && step plan "unpause (restore-dom0.sh unpause: identity and zero VIFs re-checked in the same call): xe vm-unpause uuid=$copy"
  [[ $st != halted ]] && step plan "xe vm-shutdown uuid=$copy  (clean, limit ${T_SHUTDOWN} s, never forced)"
  step plan "R2 guard with the stamp ${stamp}, then xe vm-uninstall uuid=$copy force=true; disks left without an owner key destroyed after a re-check; every disk looked up again"
  final_done=1
  print -r -- "RESTORE_DRYRUN cleanup $copy ${st}: nothing was changed"
  exit 0
fi

# ================= halt, never by force =================
if [[ $st == paused ]]; then
  step halt "unpausing the paused copy (zero VIFs) so it can be shut down cleanly"
  o=$(rd $T_CALL unpause $copy $src $stamp)
  if [[ -z $(print -r -- "$o" | grep -x UNPAUSED) ]]; then
    # An ERROR answer: dom0 refused (identity, VIFs) or xe failed; the copy was not unpaused. No usable answer at all (the
    # call reached its limit, the ssh reply was lost): xe may have unpaused it (final review I3), so fail() reads the power
    # state and pauses a running copy again.
    [[ -n $(print -r -- "$o" | sed -n 's/^ERROR //p') ]] || unpause_lost=1
    fail "the paused copy was not unpaused: $(errline "$o")$( (( unpause_lost )) || print -r -- "; left $(copy_power || true)"), nothing destroyed"
  fi
  unpaused=1 vif0=0
  chk_stop
  st=running
fi
if [[ $st == running ]]; then
  (( unpaused )) || { [[ $vifs =~ '^[0-9]+$' ]] && vif0=$vifs; }
  step halt "clean shutdown of the copy (limit ${T_SHUTDOWN} s; never forced)"
  shutdown_wait || fail "the copy did not halt within ${T_SHUTDOWN} s of a clean shutdown; nothing destroyed (never forced)$( (( unpaused )) || print -r -- "; left $(copy_power)")"
  step halt "halted"
fi
chk_stop

# ================= R2 guard and uninstall (one dom0 invocation; as restore-test.sh) =================
step uninstall "R2 guard with the stamp ${stamp}, then the copy and its disks removed"
o=$(rd $(( T_CALL * 5 )) uninstall $copy $src $stamp)
left=$(kv "$o" UNINSTALLED)
if [[ ! $left =~ '^[0-9]+$' ]]; then
  e=$(errline "$o")
  [[ $e == refused:* ]] && fail "the destroy guard refused: ${e#refused: }; nothing was destroyed"
  fail "the uninstall failed: $e; the copy is probably kept (look it up before acting)"
fi
print -r -- "$o" | sed -n 's/^DESTROYED vdi /disk destroyed after vm-uninstall: /p' | while IFS= read -r l; do step uninstall "$l"; done
if (( left > 0 )); then
  lo=${(j:, :)${(f)"$(print -r -- "$o" | sed -n 's/^LEFTOVER //p')"}}
  # "LEFTOVER ? …" = the look-up failed on dom0 (fails closed): a possible leftover, never counted as gone.
  if ! print -r -- "$o" | grep -qE '^LEFTOVER (\? )?vm '; then
    copy_gone=1
    changes_row "Restore-test copy VM $copy (of $src) uninstalled, disk(s) left or unknown: $lo" "check each disk, then xe vdi-destroy it by hand (owner's OK)"
  fi
  fail "$left item(s) left after the uninstall of copy $copy: $lo"
fi
copy_gone=1
changes_row "Restore-test copy $copy (of $src, stamped by $stamp) and its disks removed" "none (a restore copy; the backup it came from is unchanged)"
records ok "copy $copy removed with its disks"
final_done=1
print -r -- "RESTORE_CLEANED $copy"
exit 0
