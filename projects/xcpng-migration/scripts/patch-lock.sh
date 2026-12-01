# patch-lock.sh: the monthly patch run's lock (patch.lock), for zsh. SOURCE this file; it only defines functions.
# Used by patch-monthly.sh (takes and releases the lock) and with-ops-lock.sh (asks whether it is held).
#
# Why (review of 2026-12-01): the lock was a bare directory, removed by an EXIT trap. A run that was killed, or cut
# off when the Mac restarted, left it behind; everything that honours it (the broker's plans, the guard's "busy"
# rule, with-ops-lock.sh) then believed a patch run was in progress until a later nightly run cleared it after 6 h.
# The run now writes who it is into the lock, and the lock counts as held only while that run lives.
#
# The lock: directory <state>/patch.lock with a file `owner` holding one line "<pid> <pgid> <epoch seconds>":
#   pid   the patch-monthly.sh process;
#   pgid  its process group when it leads one (launchd starts it that way), else 0. With it, a patch-linux.sh or
#         patch-windows.sh child that outlives a killed parent still holds the lock while it changes a VM.
#
# THE RULE (keep it identical to projects/management-agent/broker/patch-lock.ts, which states it as a table):
#   no directory -> free; no readable owner record -> held for 6 h from the directory's last change, then free;
#   process list unreadable -> held; owner pid alive and running a patch script -> held; a patch script alive in
#   the recorded process group -> held; otherwise free (a leftover: the next run moves it away).
#
# Parity test (both languages against the same directories, with real processes): scratch test described in
# projects/management-agent/LOG.md, 2026-12-01; the broker self-test covers the TypeScript side with a fake list.

# patch_lock_held <lock dir>: exit 0 = held by a live run, 1 = free. Changes nothing.
patch_lock_held() {
  local d=$1 pid= pgid= rest= psout
  [[ -d $d ]] || return 1
  [[ -r $d/owner ]] && read pid pgid rest < $d/owner
  if [[ $pid != <1-> ]]; then                      # no owner record (or a half-written one)
    [[ -n $(find $d -maxdepth 0 -mmin +360 2>/dev/null) ]] && return 1
    return 0
  fi
  [[ $pgid == <1-> ]] || pgid=0
  psout=$(/bin/ps -axo pid=,pgid=,command= 2>/dev/null) || return 0
  [[ -n $psout ]] || return 0
  # The pattern below does not match this awk's own command line (it holds "patch-(monthly", not "patch-monthly").
  print -r -- "$psout" | awk -v p=$pid -v g=$pgid '($1 == p || (g > 0 && $2 == g)) && /patch-(monthly|linux|windows)\.sh/ { f = 1 } END { exit !f }'
}

# patch_lock_take <lock dir>: take the lock for this shell ($$). Exit 0 = taken, 1 = a live run holds it (or a race
# for a leftover was lost). A leftover lock is moved aside before a new one is made, never emptied in place, and only
# if it is still the leftover that was judged (so a run that took it in between is not thrown out).
patch_lock_take() {
  local d=$1 seen= aside pg
  if ! mkdir $d 2>/dev/null; then
    patch_lock_held $d && return 1
    seen=$(cat $d/owner 2>/dev/null)
    aside=$d.stale.$$
    [[ -e $aside ]] && return 1
    command mv $d $aside 2>/dev/null || return 1
    if [[ $(cat $aside/owner 2>/dev/null) != $seen ]]; then command mv $aside $d 2>/dev/null; return 1; fi
    command rm -f $aside/owner $aside/owner.tmp; rmdir $aside 2>/dev/null
    mkdir $d 2>/dev/null || return 1
  fi
  pg=$(/bin/ps -o pgid= -p $$ 2>/dev/null); pg=${pg//[^0-9]/}
  [[ $pg == $$ ]] || pg=0                          # only a group this run leads is recorded
  # Written beside the final name and renamed, so a reader never sees half a record.
  print -r -- "$$ $pg $(date +%s)" > $d/owner.tmp && command mv -f $d/owner.tmp $d/owner
}

# patch_lock_release <lock dir>: remove the lock if this shell ($$) owns it; otherwise leave it alone.
patch_lock_release() {
  local d=$1 pid= rest=
  [[ -r $d/owner ]] && read pid rest < $d/owner
  [[ $pid == $$ ]] || return 0
  command rm -f $d/owner $d/owner.tmp; rmdir $d 2>/dev/null
  return 0
}

# Releasing: the CALLER sets the traps, at the top level of its script (in zsh an EXIT trap set inside a function fires
# when that function returns, which would drop the lock at once; found by the scratch test, 2026-12-01):
#   stop=0
#   trap 'patch_lock_release $lock' EXIT
#   trap 'stop=143' TERM; trap 'stop=129' HUP; trap 'stop=130' INT
# and checks `(( stop ))` between VMs. The signal traps only set a flag: zsh runs a trap at once, while the command
# it waits for is still going, so an `exit` there would release the lock under a patch-linux.sh that is still
# changing a VM. With the flag, the VM in hand is finished first, then the run stops and the lock goes.
