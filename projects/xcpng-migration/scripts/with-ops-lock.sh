#!/bin/zsh
# with-ops-lock.sh: run one state-changing command under vmh000's OPERATION LOCK, the same lock the
# management agent's broker takes for owner-approved plans (projects/management-agent, PHASE5.md), so a Claude
# Code session and the agent never change the host at the same moment.
#
# Usage: with-ops-lock.sh "<what, in a few words>" -- <command> [args...]
#   e.g. with-ops-lock.sh "patch <vm> by hand" -- zsh scripts/patch-linux.sh <vm>
#
# The lock is the directory ~/.local/share/vmh000-xcpng/ops.lock with owner.json {holder, op, pid, since}.
# This script holds it under ITS OWN pid for as long as the command runs, then releases it (also on
# Ctrl-C). A lock whose holder process is gone, or older than 6 h, is stale and is taken over, as the broker
# does. The monthly patch run's patch.lock counts as held while that run is alive (scripts/patch-lock.sh; a dead
# run's leftover lock does not count): the command does not start then, and patch.lock is checked again after
# taking ops.lock (set, then check), as the broker does.
# Exit: the command's exit code; 75 if the lock is held by someone else (nothing was run).
set -u
op=${1:?usage: with-ops-lock.sh "<what>" -- <command...>}; shift
[[ ${1:-} == -- ]] && shift
(( $# )) || { echo "usage: with-ops-lock.sh \"<what>\" -- <command...>"; exit 2; }
S=~/.local/share/vmh000-xcpng; L=$S/ops.lock; P=$S/patch.lock
mkdir -p $S
source ${0:A:h}/patch-lock.sh
holder="claude-code:$$"
patch_lock_held $P && { echo "ops lock: the monthly patch run is in progress; nothing was run"; exit 75; }
if ! mkdir $L 2>/dev/null; then
  opid=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' $L/owner.json 2>/dev/null)
  who=$(/usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["holder"], "for", d["op"], "since", d["since"])' $L/owner.json 2>/dev/null)
  if [[ -n $opid ]] && kill -0 $opid 2>/dev/null && [[ -z $(find $L -maxdepth 0 -mmin +360 2>/dev/null) ]]; then
    echo "ops lock held by ${who:-unknown}; nothing was run"; exit 75
  fi
  echo "ops lock: taking over a stale lock (${who:-no owner record})"
  rm -rf $L; mkdir $L 2>/dev/null || { echo "ops lock: lost a race; nothing was run"; exit 75; }
fi
/usr/bin/python3 -I -c 'import json,sys,datetime; json.dump({"holder":sys.argv[1],"op":sys.argv[2],"pid":int(sys.argv[3]),"since":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")}, open(sys.argv[4],"w"))' $holder "$op" $$ $L/owner.json
# Release only our own lock (the holder name carries our pid).
release() { /usr/bin/python3 -I -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["holder"]==sys.argv[2] else 1)' $L/owner.json $holder 2>/dev/null && rm -rf $L; }
trap release EXIT INT TERM
patch_lock_held $P && { echo "ops lock: the monthly patch run started at the same moment; nothing was run"; exit 75; }
echo "ops lock taken ($holder): $op"
"$@"
