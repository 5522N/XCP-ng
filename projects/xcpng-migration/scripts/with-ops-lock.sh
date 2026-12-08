#!/bin/zsh
# with-ops-lock.sh: run one state-changing command under vmh000's OPERATION LOCK, the same lock the
# management agent's broker takes for owner-approved plans (projects/management-agent, PHASE5.md), so a Claude
# Code session and the agent never change the host at the same moment.
#
# Usage: with-ops-lock.sh [--vm <name>]... [--maintenance] "<what, in a few words>" -- <command> [args...]
#   e.g. with-ops-lock.sh --vm <vm> "patch <vm> by hand" -- zsh scripts/patch-linux.sh <vm>
#
# --vm <name> (repeatable, F18 2026-12-02): a VM the command works on, by its exact name. The guard (broker
# guard.ts) treats ONLY these VMs as legitimately busy while the lock is held: their floods, storage writes and CPU
# (G2-G4) are not held against them. It no longer looks for VM names in "<what>", so name every VM the command will
# load heavily (a by-hand sandbox build or reset, a patch run); without --vm no VM is exempt.
#
# --maintenance (phase 12): marks the lock as the owner's hand work on the host ("kind":"maintenance" in owner.json).
# The hardware monitor's emergency actions (overheat shutdown, hung-host reset) refuse to run while such a lock is held;
# an ordinary lock never stops them. Use it for work that makes the host look silent or hot on purpose.
#
# The lock is the directory ~/.local/share/vmh000-xcpng/ops.lock with owner.json {holder, op, pid, since[, vms][, kind]}.
# This script holds it under ITS OWN pid for as long as the command runs, then releases it (also on
# Ctrl-C). The rule, the same as the broker's (broker.ts lockStatus/lockAcquire; keep the two identical):
#   - a lock WITHOUT a readable owner.json is HELD while the directory is younger than 6 h (its owner is between
#     mkdir and writing the record, or was killed there), and stale after that;
#   - a lock WITH an owner record is stale when its pid is no longer alive, or when it is older than 6 h; EXCEPT a record
#     of kind "maintenance" (--maintenance) whose holder is alive: that lock lasts as long as its holder runs, however old
#     (the owner's hand work on firmware or the array may take a day, and the hardware monitor reads the lock as maintenance
#     for exactly that long: broker.ts lockJudge follows the same rule);
#   - a stale lock is renamed aside to a unique name, checked to be still the very directory that was judged
#     (same inode, same owner.json content), removed, and only then made again with mkdir; if another process
#     took it in between, it is put back (or left aside when the name is taken again) and nothing is run;
#   - owner.json is written to a temporary name inside the lock directory and renamed, so a reader never sees half
#     a record.
# Before 2026-12-01 a lock without owner.json was taken over at once, so a second wrapper started in the few
# milliseconds between the first one's mkdir and its owner.json ran its command at the same time (review item E042). The monthly patch run's patch.lock counts as held while that run is alive (scripts/patch-lock.sh; a dead
# run's leftover lock does not count): the command does not start then, and patch.lock is checked again after
# taking ops.lock (set, then check), as the broker does.
# Exit: the command's exit code; 75 if the lock is held by someone else (nothing was run); 143/129/130 when a
# TERM/HUP/INT arrived (the lock is released only after the command has ended).
set -u
usage='usage: with-ops-lock.sh [--vm <name>]... [--maintenance] "<what>" -- <command...>'
# --vm names: the same shape the broker accepts (lockTargets in broker.ts), so a typing mistake is refused here
# rather than silently exempting nothing.
vms=()
kind=                                              # "maintenance" when --maintenance was given
while [[ ${1:-} == --vm || ${1:-} == --maintenance ]]; do
  if [[ $1 == --maintenance ]]; then kind=maintenance; shift; continue; fi
  [[ ${2:-} =~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$' ]] || { echo "with-ops-lock.sh: --vm needs a VM name (letters, digits, . _ -)"; exit 2; }
  vms+=($2); shift 2
done
op=${1:?$usage}; shift
[[ ${1:-} == -- ]] && shift
(( $# )) || { echo $usage; exit 2; }
S=~/.local/share/vmh000-xcpng; L=$S/ops.lock; P=$S/patch.lock
mkdir -p $S
source ${0:A:h}/patch-lock.sh
holder="claude-code:$$"
# Signals (review item E136): a stop signal only sets a flag. zsh may run a trap while the command it waits for is still
# going, and an untrapped HUP ended this shell at once (its EXIT trap released the lock) while the command carried on
# changing the host: tested 2026-12-01. So the lock stays until the command has ended, and the wrapper then exits
# with the signal's code. A signal that arrives before the command starts stops it from starting. Ctrl-C reaches the
# command itself too (same process group), so it still stops at once. The command is not killed on TERM/HUP: a half-
# done host change is worse than one that finishes; stop the command itself if it must end now.
sig=0
trap 'sig=143' TERM; trap 'sig=129' HUP; trap 'sig=130' INT
patch_lock_held $P && { echo "ops lock: the monthly patch run is in progress; nothing was run"; exit 75; }
zmodload -F zsh/stat b:zstat                      # zstat +inode: the identity of a lock directory
# older6h <dir>: true when the directory was last changed more than 6 h ago (a missing directory is not old).
older6h() { [[ -n $(find $1 -maxdepth 0 -mmin +360 2>/dev/null) ]]; }
# ops_lock_stale <lock dir>: exit 0 = stale (may be taken over), 1 = held. Changes nothing. The rule is in the header.
ops_lock_stale() {
  local d=$1 opid okind
  # A record counts only when it is JSON with a positive whole-number pid (not a string, a fraction, a boolean or a
  # non-finite number); anything else is "no readable record", exactly as the broker reads it. A whole number written
  # with a zero fraction ("pid": 5.0) IS a record, as for the broker (JSON.parse gives 5, Number.isInteger is true);
  # it used to be "no record" here, so the two sides judged such a lock differently (w2-broker H13, review 2026-12-01).
  opid=$(/usr/bin/python3 -I -c 'import json,sys; p=json.load(open(sys.argv[1])).get("pid"); p=int(p) if type(p) is float and p.is_integer() else p; print(p if type(p) is int and p > 0 else "")' $d/owner.json 2>/dev/null)
  if [[ $opid != <1-> ]]; then older6h $d; return; fi          # no readable owner record: held for 6 h
  # Its holder is gone? Judged as the broker's alive() does (H28, 2026-12-01): a pid that exists but belongs to another
  # user (EPERM) counts as ALIVE. zsh's kill -0 fails on EPERM as well, so a reused pid of a root process read as "gone"
  # here and "held" in the broker; the two must give the same answer for the same lock.
  # Only an explicit answer counts as "gone" (exit 3: no such process, or a pid too large to exist, which the broker's
  # process.kill also rejects as dead). Any other end of the check (python killed by Ctrl-C reaching the process group,
  # a failed fork or exec, an uncaught error) reads as ALIVE: a check that did not finish must never let a live holder's
  # lock be taken over (review finding 1 on H28: it failed open, 3 of 20 interrupted checks took a live lock).
  /usr/bin/python3 -I -c '
import os, sys
try: os.kill(int(sys.argv[1]), 0)
except PermissionError: pass
except (OSError, OverflowError): sys.exit(3)' $opid 2>/dev/null
  (( $? == 3 )) && return 0                                     # only a clear "no such process" is gone
  # A live holder of a maintenance lock keeps it past 6 h (same rule as the broker's lockJudge). The kind is read the same
  # way as the pid; any failure to read it leaves "" and so the ordinary 6 h rule.
  okind=$(/usr/bin/python3 -I -c 'import json,sys; k=json.load(open(sys.argv[1])).get("kind"); print(k if type(k) is str else "")' $d/owner.json 2>/dev/null)
  [[ $okind == maintenance ]] && return 1
  older6h $d                                                    # alive, but older than 6 h
}
if ! mkdir $L 2>/dev/null; then
  # Read what is judged FIRST (identity and record), so the takeover below can tell whether it is still that lock.
  ino0=$(zstat +inode $L 2>/dev/null); seen=$(cat $L/owner.json 2>/dev/null)
  who=$(/usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["holder"], "for", d["op"], "since", d["since"])' $L/owner.json 2>/dev/null)
  if [[ -n $ino0 ]]; then
    ops_lock_stale $L || { echo "ops lock held by ${who:-a holder still writing its record}; nothing was run"; exit 75; }
    echo "ops lock: taking over a stale lock (${who:-no owner record})"
    aside=$L.stale-$$-$RANDOM                       # the same naming as the broker
    [[ -e $aside ]] && { echo "ops lock: $aside is in the way; nothing was run"; exit 75; }
    command mv $L $aside 2>/dev/null || { echo "ops lock: lost a race; nothing was run"; exit 75; }
    if [[ $(zstat +inode $aside 2>/dev/null) != $ino0 || $(cat $aside/owner.json 2>/dev/null) != $seen ]]; then
      # Another process took the lock between the judgement and the rename: give it back. If the name was taken
      # again in the meantime, leave the copy aside (never delete a live holder's record) and run nothing.
      [[ -e $L ]] || command mv $aside $L 2>/dev/null
      echo "ops lock: taken by someone else meanwhile; nothing was run"; exit 75
    fi
    command rm -rf $aside
  fi
  mkdir $L 2>/dev/null || { echo "ops lock: lost a race; nothing was run"; exit 75; }
fi
# The identity of the directory this run created (H06, 2026-12-01; the broker's lockAcquire does the same): a failed
# record write below removes the lock only while it is still this directory.
mine=$(zstat +inode $L 2>/dev/null)
# The record goes in under a temporary name and is renamed, so nobody ever reads half of it. If it cannot be
# written, the directory we just made is removed again: a lock without a record would block everyone for 6 h. Only
# that directory, though: the write also fails when another party has moved the fresh lock aside meanwhile (a takeover
# based on an older stale judgement), and a third party may already hold a NEW lock under the same name, which must
# not be deleted (H06: with-ops-lock.sh removed whatever was there; the broker compares the inode).
tmpown=$L/.owner.json.tmp-$$-$RANDOM             # the same naming as the broker
# vms (F18) and kind (phase 12): written only when --vm / --maintenance was given, so a record without them reads
# exactly as before. json.dump writes "kind": "maintenance" (with a space), the same JSON the broker parses.
if ! /usr/bin/python3 -I -c 'import json,sys,datetime; r={"holder":sys.argv[1],"op":sys.argv[2],"pid":int(sys.argv[3]),"since":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")}; k=sys.argv[5]; r.update({"kind":k} if k else {}); v=sys.argv[6:]; r.update({"vms":v} if v else {}); json.dump(r, open(sys.argv[4],"w"))' $holder "$op" $$ $tmpown "$kind" "${vms[@]}" ||
   ! command mv -f $tmpown $L/owner.json; then
  [[ -n $mine && $(zstat +inode $L 2>/dev/null) == $mine ]] && command rm -rf $L
  echo "ops lock: could not write the owner record; nothing was run"; exit 75
fi
# Release only our own lock (the holder name carries our pid).
release() { /usr/bin/python3 -I -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["holder"]==sys.argv[2] else 1)' $L/owner.json $holder 2>/dev/null && rm -rf $L; }
trap release EXIT                                 # at the top level on purpose: in a function it would fire on return
patch_lock_held $P && { echo "ops lock: the monthly patch run started at the same moment; nothing was run"; exit 75; }
(( sig )) && { echo "ops lock: stopped by a signal before the command started; nothing was run"; exit $sig; }
echo "ops lock taken ($holder): $op${vms:+ (VMs: ${vms[*]})}"
"$@"
rc=$?
(( sig )) && exit $sig                            # the command has ended; EXIT releases the lock now
exit $rc
