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
#      retrying every night would only repeat them; the summary says what to look at).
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
# print -r (F20, 2026-12-02): $1 can be a VM name, so it is printed literally, never through echo (see "Guest text" below).
stop_if_told() { (( stop )) || return 0; print -r -- "=== $(date '+%F %T') stopped by a signal before $1; the month is not marked done, the next daily run starts again"; exit $stop; }
# <<< patch-lock: traps
# The agent broker's operation lock (management-agent PHASE5.md): while an approved agent action runs (a VM
# build, a patch, a reboot), skip today WITHOUT marking the month done; the next daily firing retries.
# patch.lock was taken first and the broker re-checks patch.lock after taking ops.lock, so the two can
# never both go ahead. A lock whose holder process is gone, or older than 6 h, is stale and ignored.
ops=$state_dir/ops.lock
if [[ -d $ops ]] && [[ -z $(find $ops -maxdepth 0 -mmin +360 2>/dev/null) ]]; then
  opid=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' $ops/owner.json 2>/dev/null)
  if [[ -z $opid ]] || kill -0 $opid 2>/dev/null; then
    print -r -- "$(date '+%F %T') ops.lock held ($(/usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["holder"], "for", d["op"])' $ops/owner.json 2>/dev/null)): skipping today, will retry" >> $state_dir/patch-monthly-skips.log
    exit 0
  fi
fi

log=$P/logs/patch-$month.log; mkdir -p $P/logs
exec > >(tee -a $log) 2>&1
echo "=== $(date '+%F %T') patch-monthly start (dry-run=$dry force=$force, run day $run_day)"

# PATCH_MONTHLY_NO_NOTIFY=1: no macOS notification (for the stubbed test, scripts/patch-monthly-test.sh; never set by
# the LaunchAgent).
notify() { [[ ${PATCH_MONTHLY_NO_NOTIFY-} == 1 ]] && return 0; osascript -e "display notification \"$1\" with title \"vmh000 patching\"" >/dev/null 2>&1; }
logmd() {   # add a summary entry to LOG.md at the end of today's entries (log-append.py knows the layout)
  print -r -- "$1" | /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F)
}

# HOST_HEALTH_PREFLIGHT=1: host-health.sh reports its "XO verifies dom0 certificate" check (security finding F2) as
# INFO here, not as a failure: an XO setting is no reason to leave the guests unpatched (it alerts through the
# agent's health duty instead).
hh=$(HOST_HEALTH_PREFLIGHT=1 zsh $here/host-health.sh 2>&1); hrc=$?
print -r -- "$hh" | sed 's/^/  /'
if (( hrc != 0 )); then
  echo "PREFLIGHT FAILED ($hrc checks): not patching; will retry at the next daily run"
  (( dry )) || { logmd "**$(date +%H:%M) Automatic patch run: preflight FAILED** ($hrc host checks failed; nothing changed; retries daily). Details: \`logs/patch-$month.log\`."; notify "Preflight failed: nothing patched, retrying tomorrow"; }
  exit 1
fi

stop_if_told "the VM list"
vms=$(zsh $here/xo-api.sh 'vms?fields=uuid,name_label,power_state,tags,os_version' 2>/dev/null) || { echo "XO API unreadable"; exit 1; }
# >>> guest text (F20/F37, 2026-12-02)
# Guest text: every line this run writes goes to logs/patch-YYYY-MM.log, which the broker parses (the result line, the
# "done." summary, the start lines) and acts on: the autopilot retries the VMs the LAST `=== … result {…}` line names.
# Some of that text is not ours: os_version.distro is whatever the guest's own agent writes into xenstore (root in ANY
# guest, a sandbox's agent included, controls it), the names are XO's, and a patch script's last line carries guest
# output (uname -r, unit names). A line break in any of them, or a literal "\n" that zsh's echo turns into one, used to
# start a forged line such as `=== <date> result {"failed":["db-01"]}` (security findings F20 and F37). So:
#   - every line that carries such text is printed with `print -r --` (never echo, which decodes backslash escapes);
#   - names lose control characters (C0, DEL, C1, U+2028/2029 become "?") and are cut to 64 characters for display; a
#     VM whose real name HAS such a character is never a target (the name list is split at line breaks, so a name
#     "a<LF>b" would have patched a VM called "b"): it is listed as "not handled automatically" instead;
#   - the distribution is shown only when it is a plain token (letters, digits, . _ + -, at most 32 characters; the
#     values XO's agent reports look like "rocky", "rhel", "almalinux", "arch", "debian"), otherwise as "unrecognised":
#     no spaces, ";" or ":" can reach the summary, so text such as "PREFLIGHT FAILED done. failed: db-01;" cannot either.
# The selection itself (test($d) below) still uses the raw distro, which must match the anchored list exactly.
jqdefs='def clean: tostring | explode | map(if . < 32 or (. >= 127 and . < 160) or . == 8232 or . == 8233 then 63 else . end) | implode;
  def safename: (.name_label // "") | clean | .[0:64];
  def badname: ((.name_label // "") | clean) != (.name_label // "");
  def safedistro: (.os_version.distro // null) | if . == null then "no agent data" elif (tostring | test("^[A-Za-z0-9._+-]{1,32}$")) then tostring else "unrecognised" end;'
# The distributions patch-linux.sh can patch, as XO's guest agent names them: ONE list for both selections below. Keep
# it in step with the `case $id in` line of patch-linux.sh, which has the last word. CentOS used to be listed here but
# not there, so a CentOS guest was sent to patch-linux.sh and failed every month; it now shows under "not handled
# automatically" (review item E039).
linux_distros='^(rocky|rhel|almalinux|arch)$'
# Sandboxes (tag sandbox) are never patched by this run, whatever other tags they carry (F37, 2026-12-02): they are
# built with no-auto-patch as well (the xcp-ng skill), and this keeps them out even if that tag is removed. A VM is a
# target only when its name is clean (above).
# Restore-test copies (tag restore-test; roadmap 2.7, R4) are never patched either: a copy is a VM restored from a backup
# and booted with no network only to prove the backup boots, then destroyed. The restore job tags it no-auto-patch as
# well; this keeps it out even if that tag is missing. Like sandboxes they are left out of every list and only counted.
# Each target is read as "<uuid> <name>" (F37, 2026-12-02): the uuid is the VM this run means. It goes to the patch
# script (--expect-uuid: the script refuses if the name now belongs to another VM) and, for a VM that failed, into the
# result line, where the autopilot's retry checks it against the VM that carries the name at retry time. A name given
# to two VMs gets no uuid here (the patch script refuses such a name anyway: "expected exactly one VM").
typeset -A uuidof
picked=()
# pick <jq selection>: the names of the VMs it selects (clean names only) into $picked, and their uuids into $uuidof.
# Not called in $( ): the assignments must reach this shell.
pick() {
  local l u n out
  picked=()
  out=$(jq -r --arg d $linux_distros "$jqdefs"' .[] | '"$1"' | select(badname | not) | "\(.uuid // "-") \(.name_label)"' <<< $vms) || return 1
  for l in ${(f)out}; do
    u=${l%% *}; n=${l#* }
    [[ $u =~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' ]] || u=
    if (( ${+uuidof[$n]} )) && [[ ${uuidof[$n]} != $u ]]; then uuidof[$n]=; else uuidof[$n]=$u; fi
    picked+=$n
  done
}
pick 'select(.power_state == "Running") | select(.name_label != "xo")
  | select((.tags // []) | (index("no-auto-patch") or index("sandbox") or index("restore-test")) | not)
  | select((.os_version.distro // "") | test($d))' || { echo "could not read the VM list"; exit 1; }
targets=($picked)
pick 'select(.power_state == "Running") | select((.tags // []) | index("os:windows"))
  | select((.tags // []) | (index("no-auto-patch") or index("sandbox") or index("restore-test")) | not)' || { echo "could not read the VM list"; exit 1; }
wintargets=($picked)
# Sandboxes are left out of this list entirely, only counted (review B3 of F16/F37, 2026-12-02): they are never patch
# targets, and their distro text is written by the sandbox's own root; even a plain token ("ops_order.reset_sbx-beta-1_now")
# would reach LOG.md, and from there every conversation that reads it (log_recent, patch_status). No sandbox name or
# guest text is printed by this run.
skipped=$(jq -r --arg d $linux_distros "$jqdefs"' [.[] | select(.name_label != "xo") | select((.tags // []) | index("os:windows") | not)
  | select((.tags // []) | (index("sandbox") or index("restore-test")) | not)
  | select(((.os_version.distro // "") | test($d) | not) or badname)
  | "\(safename) (\(.power_state | clean), \(if badname then "name has control characters" else safedistro end))"] | join(", ")' <<< $vms)
# Restore-test copies: counted only (a copy's name is "[restore test] <source>": the source is listed on its own), placed
# before the sandbox count so each count stays one fixed phrase. A VM tagged both counts as a sandbox only.
nrst=$(jq '[.[] | select((.tags // []) | (index("restore-test") and (index("sandbox") | not)))] | length' <<< $vms 2>/dev/null)
[[ $nrst == <1-> ]] && skipped="${skipped:-none} (+$nrst restore-test cop$( (( nrst > 1 )) && print -r -- ies || print -r -- y), never patched by this run)"
nsbx=$(jq '[.[] | select((.tags // []) | index("sandbox"))] | length' <<< $vms 2>/dev/null)
[[ $nsbx == <1-> ]] && skipped="${skipped:-none} (+$nsbx sandbox$( (( nsbx > 1 )) && print -r -- es), never patched by this run)"
print -r -- "targets: ${targets[*]:-none}; windows: ${wintargets[*]:-none}"
print -r -- "not handled automatically: ${skipped:-none}"
# <<< guest text
if (( dry )); then echo "=== dry run: nothing changed"; exit 0; fi

# badvms: the bare names of the VMs in `bad`, for the machine-readable result line below.
ok=() bad=() news=() badvms=()
for vm in $targets; do
  stop_if_told $vm
  print -r -- "--- $(date +%T) $vm"
  out=$(zsh $here/patch-linux.sh $vm --unattended --expect-uuid=${uuidof[$vm]-} 2>&1); prc=$?; print -r -- "$out" | tr '\000-\010\013-\037\177' '?' | sed 's/^/  /'
  # The script's output is guest text (dnf messages, uname -r, unit names): it is copied indented by two spaces (so no
  # line of it can pass for one of this run's own lines) and with control characters shown as "?" (a carriage return or
  # an escape sequence must not rewrite what a terminal shows of the log; F20, 2026-12-02). The last line likewise.
  last=${out##*$'\n'}; last=${last//[[:cntrl:]]/?}
  # A VM counts as patched only when the script EXITED 0 and its last line is PATCH_OK (review of F20, 2026-12-02; as
  # plans.ts does for a broker job): the last line alone could be guest text. The Arch news stop is recognised only by
  # the script's exact wording, so guest text that merely contains "--news-read" is a failure, not a news wait.
  newsline="PATCH_FAILED $vm: read the news above (and do any manual step) then re-run with --news-read"
  if (( prc == 0 )) && [[ $last == "PATCH_OK $vm "* ]]; then ok+="$vm (${last##* })"
  elif (( prc == 1 )) && [[ $last == $newsline ]]; then news+=$vm
  else why="${last#PATCH_FAILED $vm: }"; bad+="$vm: ${why//;/,}$( (( prc == 0 )) || [[ $last == PATCH_FAILED* ]] || print -r -- " (exit $prc)")"; badvms+=$vm; fi
done

for vm in $wintargets; do
  stop_if_told "$vm (windows)"
  print -r -- "--- $(date +%T) $vm (windows)"
  out=$(zsh $here/patch-windows.sh $vm --unattended --expect-uuid=${uuidof[$vm]-} 2>&1); prc=$?; print -r -- "$out" | tr '\000-\010\013-\037\177' '?' | sed 's/^/  /'
  last=${out##*$'\n'}; last=${last//[[:cntrl:]]/?}
  if (( prc == 0 )) && [[ $last == "PATCH_OK $vm "* ]]; then ok+="$vm (${last##* })"   # exit 0 AND PATCH_OK, as above
  else why="${last#PATCH_FAILED $vm: }"; bad+="$vm: ${why//;/,}$( (( prc == 0 )) || [[ $last == PATCH_FAILED* ]] || print -r -- " (exit $prc)")"; badvms+=$vm; fi
done

# The summary's fields are read by the agent's patching duty (first "failed: " and first "waiting on Arch news review: ").
# The failure reasons hold guest text, so (review of F20, 2026-12-02) "failed" comes LAST, after every field a reason
# could imitate, and a ";" inside a reason becomes "," (";" separates the VMs and the fields): a reason such as
# "x; waiting on Arch news review: db-01" can no longer be read as the news field or split the failed list.
summary="ok: ${(j:, :)ok:-none}; waiting on Arch news review: ${(j:, :)news:-none}; manual: ${skipped:-none}; failed: ${(j:; :)bad:-none}"
print -r -- "=== $(date '+%F %T') done. $summary"
# The same outcome for programs: the broker's autopilot reads the failed VM names from THIS line to retry them
# (broker/autopilot.ts failedVmsFromPatchLog). The summary above is for people: a failure reason may hold ";" and
# ",", so names cannot be cut out of it. If jq fails, no line is written and nothing is retried.
# print -r: the JSON's own escapes (a "\n" inside a string) stay escapes; echo would turn them into a line break.
# failed_uuids (F37, 2026-12-02): the uuid of each failed VM, in the same order ("" when the run had none for it): the
# autopilot retries a name only while it still belongs to that VM. `failed` keeps the bare names for every other reader.
# Quoted with (@) below: an unquoted array drops its empty elements, and an empty uuid would shift every later pair.
badpairs=(); for vm in $badvms; do badpairs+=("$vm" "${uuidof[$vm]-}"); done
result=$(jq -cn '$ARGS.positional as $a | {failed: [range(0; $a | length; 2) as $i | $a[$i]], failed_uuids: [range(1; $a | length; 2) as $i | $a[$i]]}' --args -- "${(@)badpairs}" 2>/dev/null) &&
  print -r -- "=== $(date '+%F %T') result $result"
logmd "**$(date +%H:%M) Automatic monthly patch run** (\`scripts/patch-monthly.sh\`, log \`logs/patch-$month.log\`): $summary."
print -r -- $month > $state
if (( ${#bad} || ${#news} )); then notify "Done with problems: ${#bad} failed, ${#news} need Arch news review. See LOG.md."
else notify "Done: ${#ok} VM(s) patched."; fi
