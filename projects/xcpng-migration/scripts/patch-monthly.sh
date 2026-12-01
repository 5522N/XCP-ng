#!/bin/zsh
# patch-monthly.sh: the AUTOMATIC monthly patch run for vmh000's guests (owner, 2026-11-29: "monthly
# and handle it automatically, keeping a log"). Started every day at 03:30 by the LaunchAgent
# ~/Library/LaunchAgents/local.vmh000.patch-monthly.plist; it does real work at most once a month.
#
# Usage: patch-monthly.sh [--dry-run] [--force]
#   --dry-run  preflight and the list of targets only; changes nothing, records nothing as done
#   --force    ignore the date rule (still once per month unless the state file is edited)
#
# When it is due: on or after the WEDNESDAY AFTER PATCH TUESDAY (the second Tuesday of the month + 1
# day), once per calendar month. State: ~/.local/share/vmh000-xcpng/patch-last-month (YYYY-MM).
# A missed day (Mac off) simply runs on the next daily firing.
#
# What it does:
#   1. preflight: host-health.sh must be all PASS (dom0, storage, XO and the agent token); if not, it
#      logs why and stops WITHOUT marking the month done, so the next daily firing retries;
#   2. targets from XO: running VMs whose guest agent reports Rocky / RHEL / Alma / Arch, except `xo`
#      (its Debian and the XO software are updated only with the owner's go-ahead) and any VM tagged
#      `no-auto-patch`; each goes through scripts/patch-linux.sh, one at a time, and a failure on one
#      does not stop the others (patch-linux keeps that VM's snapshot);
#   3. Windows: running VMs tagged `os:windows` go through scripts/patch-windows.sh over
#      OpenSSH (key only; set up 2026-11-29), after the Linux VMs;
#   4. writes the full output to logs/patch-YYYY-MM.log, appends a summary entry to LOG.md, shows a
#      macOS notification, and marks the month done (even with VM failures: those need a person, and
#      retrying every night would only repeat them; the summary says what to look at). NOT marked done
#      (since 2026-12-01, review item E121) when no VM could be patched at all, or when a guest named in
#      SITE_GUESTS (site.conf) was neither a target nor tagged no-auto-patch (missing, not running, or no
#      guest agent data): the next daily run tries again, and patches only the VMs this month's runs
#      have not attempted yet (patch-attempted-YYYY-MM in the state folder).
# Arch VMs stop with "read the news" when archlinux.org has news since their last upgrade: that is
# deliberate (Arch's rule); the summary flags it for an agent session to read and re-run.
set -u
here=${0:A:h}
P=${here:h}
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin   # launchd starts with a bare PATH
dry=0 force=0
for a in "$@"; do case $a in --dry-run) dry=1 ;; --force) force=1 ;; *) echo "unknown option $a"; exit 2 ;; esac; done
state_dir=~/.local/share/vmh000-xcpng; mkdir -p $state_dir
state=$state_dir/patch-last-month
month=$(date +%Y-%m)

# Due? Second Tuesday = first Tuesday + 7; the run day is the day after it.
first_dow=$(date -j -f %Y-%m-%d "$month-01" +%u)          # 1 = Monday … 7 = Sunday
first_tue=$(( (2 - first_dow + 7) % 7 + 1 ))
run_day=$(( first_tue + 7 + 1 ))
today=$(( 10#$(date +%d) ))
if (( ! dry )); then
  [[ $(cat $state 2>/dev/null) == $month ]] && exit 0                    # already done this month
  (( force || today >= run_day )) || exit 0                              # not yet due: silent
fi

# One run at a time (mkdir is atomic). The lock records this run (pid, process group), is released when the run
# ends or is told to stop, and a lock left by a dead run is taken over at once (scripts/patch-lock.sh; before
# 2026-12-01 a killed run's lock blocked the broker and the guard's judgement for hours).
source $here/patch-lock.sh
lock=$state_dir/patch.lock
patch_lock_take $lock || exit 0                                           # a live run holds it
# >>> patch-lock: traps (kept at the top level on purpose, see patch-lock.sh)
# Told to stop (TERM from launchd at logout, HUP, Ctrl-C): only note it. The VM being patched is finished first;
# the loops below stop before the next one, and the EXIT trap releases the lock. If this shell is killed outright
# the lock stays behind, and counts as held only while a patch script of this run is still alive.
stop=0
trap 'patch_lock_release $lock' EXIT
trap 'stop=143' TERM; trap 'stop=129' HUP; trap 'stop=130' INT
# stop_if_told <what comes next>: leave now when a stop signal arrived. The month is NOT marked done, so the next
# daily run starts again (VMs already patched then simply have nothing to do).
stop_if_told() { (( stop )) || return 0; echo "=== $(date '+%F %T') stopped by a signal before $1; the month is not marked done, the next daily run starts again"; exit $stop; }
# <<< patch-lock: traps
# The agent broker's operation lock (management-agent PHASE5.md): while an approved agent action runs (a VM
# build, a patch, a reboot), skip today WITHOUT marking the month done; the next daily firing retries.
# patch.lock was taken first and the broker re-checks patch.lock after taking ops.lock, so the two can
# never both go ahead. A lock whose holder process is gone, or older than 6 h, is stale and ignored.
ops=$state_dir/ops.lock
if [[ -d $ops ]] && [[ -z $(find $ops -maxdepth 0 -mmin +360 2>/dev/null) ]]; then
  opid=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' $ops/owner.json 2>/dev/null)
  if [[ -z $opid ]] || kill -0 $opid 2>/dev/null; then
    echo "$(date '+%F %T') ops.lock held ($(/usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["holder"], "for", d["op"])' $ops/owner.json 2>/dev/null)): skipping today, will retry" >> $state_dir/patch-monthly-skips.log
    exit 0
  fi
fi

log=$P/logs/patch-$month.log; mkdir -p $P/logs
exec > >(tee -a $log) 2>&1
echo "=== $(date '+%F %T') patch-monthly start (dry-run=$dry force=$force, run day $run_day)"

notify() { osascript -e "display notification \"$1\" with title \"vmh000 patching\"" >/dev/null 2>&1; }
logmd() {   # add a summary entry to LOG.md at the end of today's entries (log-append.py knows the layout)
  print -r -- "$1" | /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F)
}

hh=$(zsh $here/host-health.sh 2>&1); hrc=$?
print -r -- "$hh" | sed 's/^/  /'
if (( hrc != 0 )); then
  echo "PREFLIGHT FAILED ($hrc checks): not patching; will retry at the next daily run"
  (( dry )) || { logmd "**$(date +%H:%M) Automatic patch run: preflight FAILED** ($hrc host checks failed; nothing changed; retries daily). Details: \`logs/patch-$month.log\`."; notify "Preflight failed: nothing patched, retrying tomorrow"; }
  exit 1
fi
# SITE_GUESTS (site.conf): the long-lived guests every monthly run is expected to patch (see "expected guests" below).
# Read AFTER the preflight on purpose: host-health.sh reads site.conf too, so a broken file gives the visible
# PREFLIGHT FAILED report above (LOG.md entry, notification); reading it first made that failure silent (review 3).
if ! source $here/site.sh; then
  echo "site.conf unreadable: not patching; will retry at the next daily run"
  (( dry )) || { logmd "**$(date +%H:%M) Automatic patch run: site.conf unreadable** (nothing changed; retries daily). Details: \`logs/patch-$month.log\`."; notify "site.conf unreadable: nothing patched, retrying tomorrow"; }
  exit 1
fi

stop_if_told "the VM list"
vms=$(zsh $here/xo-api.sh 'vms?fields=name_label,power_state,tags,os_version' 2>/dev/null) || { echo "XO API unreadable"; exit 1; }
# The distributions patch-linux.sh can patch, as XO's guest agent names them: ONE list for both selections below. Keep
# it in step with the `case $id in` line of patch-linux.sh, which has the last word. CentOS used to be listed here but
# not there, so a CentOS guest was sent to patch-linux.sh and failed every month; it now shows under "not handled
# automatically" (review item E039).
linux_distros='^(rocky|rhel|almalinux|arch)$'
targets=(${(f)"$(jq -r --arg d $linux_distros '.[] | select(.power_state == "Running") | select(.name_label != "xo")
  | select((.tags // []) | index("no-auto-patch") | not)
  | select((.os_version.distro // "") | test($d))
  | .name_label' <<< $vms)"})
wintargets=(${(f)"$(jq -r '.[] | select(.power_state == "Running") | select((.tags // []) | index("os:windows"))
  | select((.tags // []) | index("no-auto-patch") | not) | .name_label' <<< $vms)"})
skipped=$(jq -r --arg d $linux_distros '[.[] | select(.name_label != "xo") | select((.tags // []) | index("os:windows") | not) | select((.os_version.distro // "") | test($d) | not)
  | "\(.name_label) (\(.power_state), \(.os_version.distro // "no agent data"))"] | join(", ")' <<< $vms)
# >>> patch-monthly: expected guests
# Review item E121: the targets come only from what XO reports at this moment, so after an XO or host restart (no guest
# agent data yet) or with a guest halted, the lists were short or empty and the month was still marked done ("ok: none")
# with nothing retried until next month. Now every guest named in SITE_GUESTS must be a target or explicitly excluded
# (tag no-auto-patch); one that is missing from XO, not running, or running without agent data holds the month open, and
# so does a run with no target at all: the next daily run tries again (VMs already patched then have nothing to do).
# A running guest whose distribution is simply not supported does not hold it (retrying would not change that); it is
# listed under "not handled automatically". Halted VMs and no-auto-patch VMs are now named in the summary as well.
excluded=$(jq -r '[.[] | select(.name_label != "xo") | select((.tags // []) | index("no-auto-patch")) | .name_label] | join(", ")' <<< $vms)
notrunning=$(jq -r '[.[] | select(.name_label != "xo") | select(.power_state != "Running") | select((.tags // []) | index("no-auto-patch") | not)
  | "\(.name_label) (\(.power_state))"] | join(", ")' <<< $vms)
missed=()
for g in ${=SITE_GUESTS}; do
  why=$(jq -r --arg g $g '[.[] | select(.name_label == $g)]
    | if length == 0 then "not found in XO" elif length > 1 then "\(length) VMs with this name" else .[0]
      | if ((.tags // []) | index("no-auto-patch")) then empty
        elif .power_state != "Running" then .power_state
        elif ((.tags // []) | index("os:windows")) then empty
        elif (.os_version.distro // "") == "" then "no guest agent data"
        else empty end end' <<< $vms) || why="XO answer unreadable"
  [[ -n $why ]] && missed+="$g ($why)"
done
# <<< patch-monthly: expected guests
echo "targets: ${targets[*]:-none}; windows: ${wintargets[*]:-none}"
echo "not handled automatically: ${skipped:-none}"
echo "excluded (no-auto-patch): ${excluded:-none}; not running: ${notrunning:-none}; expected but not patchable now: ${(j:, :)missed:-none}"
if (( dry )); then echo "=== dry run: nothing changed"; exit 0; fi

# >>> patch-monthly: attempted this month
# A month held open (see "expected guests") is run again by the next daily firing. That run must not patch again the
# VMs this month's runs already attempted: a VM that failed would get a new kept snapshot every night, and VMs would be
# patched and rebooted outside the patch-day window (review 1). So each VM's outcome is recorded once its patch script
# has returned, in patch-attempted-YYYY-MM ("<ok|failed|news> <name>" per line), and later runs of the month skip it.
# Failed ones stay with the autopilot's retry (they are still named in the result line below). The file goes when the
# month is marked done. A VM whose run was cut off by a stop signal is not recorded, so it is tried again.
attempted=$state_dir/patch-attempted-$month
typeset -A prior=()
if [[ -r $attempted ]]; then while read -r s n; do [[ -n $n ]] && prior[$n]=$s; done < $attempted; fi
tried() { print -r -- "$2 $1" >> $attempted; }     # tried <vm> <ok|failed|news>
# <<< patch-monthly: attempted this month

# badvms: the bare names of the VMs in `bad`, for the machine-readable result line below.
ok=() bad=() news=() badvms=()
for vm in $targets; do
  stop_if_told $vm
  (( ${+prior[$vm]} )) && { echo "--- $vm: already attempted this month (${prior[$vm]}), not repeated"; continue; }
  echo "--- $(date +%T) $vm"
  out=$(zsh $here/patch-linux.sh $vm 2>&1); print -r -- "$out" | sed 's/^/  /'
  last=${out##*$'\n'}
  case $last in
    PATCH_OK*) ok+="$vm (${last##* })"; tried $vm ok ;;
    *--news-read*) news+=$vm; tried $vm news ;;
    *) bad+="$vm: ${last#PATCH_FAILED $vm: }"; badvms+=$vm; tried $vm failed ;;
  esac
done

for vm in $wintargets; do
  stop_if_told "$vm (windows)"
  (( ${+prior[$vm]} )) && { echo "--- $vm (windows): already attempted this month (${prior[$vm]}), not repeated"; continue; }
  echo "--- $(date +%T) $vm (windows)"
  out=$(zsh $here/patch-windows.sh $vm 2>&1); print -r -- "$out" | sed 's/^/  /'
  last=${out##*$'\n'}
  case $last in PATCH_OK*) ok+="$vm (${last##* })"; tried $vm ok ;; *) bad+="$vm: ${last#PATCH_FAILED $vm: }"; badvms+=$vm; tried $vm failed ;; esac
done
# What earlier runs of this month did (not repeated now); their failures stay in the result line for the autopilot.
earlier=()
for n in ${(ko)prior}; do earlier+="$n (${prior[$n]})"; [[ ${prior[$n]} == failed ]] && badvms+=$n; done

# hold: why the month must NOT be marked done (empty = mark it). See "expected guests" above (E121).
hold=
(( ${#targets} + ${#wintargets} )) || hold="no VM could be patched"
(( ${#missed} )) && hold="expected guest(s) not patched: ${(j:, :)missed}"
summary="ok: ${(j:, :)ok:-none}; failed: ${(j:; :)bad:-none}; waiting on Arch news review: ${(j:, :)news:-none}; manual: ${skipped:-none}; excluded (no-auto-patch): ${excluded:-none}; not running: ${notrunning:-none}; expected but not patched: ${(j:, :)missed:-none}; attempted earlier this month (not repeated): ${(j:, :)earlier:-none}"
echo "=== $(date '+%F %T') done. $summary"
# The same outcome for programs: the broker's autopilot reads the failed VM names from THIS line to retry them
# (broker/autopilot.ts failedVmsFromPatchLog). The summary above is for people: a failure reason may hold ";" and
# ",", so names cannot be cut out of it. If jq fails, no line is written and nothing is retried.
result=$(jq -cn '{failed: $ARGS.positional}' --args -- $badvms 2>/dev/null) && echo "=== $(date '+%F %T') result $result"
if [[ -n $hold ]]; then
  echo "=== $(date '+%F %T') the month is NOT marked done ($hold): the next daily run tries again"
  logmd "**$(date +%H:%M) Automatic monthly patch run, NOT marked done** (\`scripts/patch-monthly.sh\`, log \`logs/patch-$month.log\`): $summary. Not marked done ($hold): the next daily run tries again."
  notify "Not finished: $hold. Retrying at the next daily run; see LOG.md."
  exit 0
fi
logmd "**$(date +%H:%M) Automatic monthly patch run** (\`scripts/patch-monthly.sh\`, log \`logs/patch-$month.log\`): $summary."
print -r -- $month > $state
command rm -f $attempted                         # the month is done: its attempt list is no longer needed
if (( ${#bad} || ${#news} )); then notify "Done with problems: ${#bad} failed, ${#news} need Arch news review. See LOG.md."
else notify "Done: ${#ok} VM(s) patched."; fi
