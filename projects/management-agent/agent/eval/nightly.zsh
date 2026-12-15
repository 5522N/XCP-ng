#!/bin/zsh
# nightly.zsh: the nightly eval job (RSI R0 Task 9, spec section 10; Rulings 9-11). Started by the LaunchAgent
# local.vmh000.eval-nightly at 01:00 local (projects/management-agent/launchd/local.vmh000.eval-nightly.plist). It replaces the
# hand-written ~/.local/share/vmh000-xcpng/eval/overnight-*.zsh scripts.
#
#   zsh projects/management-agent/agent/eval/nightly.zsh                 the nightly (what the LaunchAgent runs)
#   zsh projects/management-agent/agent/eval/nightly.zsh --bootstrap --cases <dir> [--cases <dir>]... [--labels <file>]...
#        ONE-OFF at deploy, BY HAND (Ruling 9; the nightly never does it): places the existing hand-extracted cases under
#        cases/open or cases/sealed by the sealing rule (seed cases stay open), merges their labels, and writes the first epoch
#        manifest at once (dated the latest Monday). Prints one line; writes no LOG.md line (the deploy's records do).
#
# The nightly, in order (each step's failure is said and the job goes on where that is safe):
#   1. eval/OFF present: exit 0 at once, no work, no LOG line, no marker.
#   2. its own lock (<eval dir>/.nightly.lock, one nightly at a time; a lock whose pid is dead is taken over). Exit 75 when held.
#   3. promote: the Monday epoch (nightly.ts promote; nothing on other days).
#   4. intake: copies FROM the agent container (docker cp reads only: the store with its -wal/-shm, explanations.json, the NEW
#      world snapshots by name) and of the memory entries, then nightly.ts intake on the copies, with the shadow clef client only
#      inside the window (lazy warm-up, busy check before every call, unloaded after the burst). A failed intake still runs the
#      baseline; the LOG line names the failure.
#   5. the window: the run starts only between 01:00 and 07:20 local (10 minutes' margin before --until 07:30), checked again right before it (a launchd job fired late,
#      e.g. a missed 01:00 at an 08:10 wake, would otherwise run until 07:30 TOMORROW: --until rolls over). Outside it the run is
#      skipped ("run skipped: started after 07:30").
#   6. the baseline: run.sh --cases <eval>/cases/open [--labels <eval>/labels.json] --model <current model> --runs 5 --sealed
#      --until 07:30 --resume (run.sh loads its own tokens and yields to the live agent; exit 6 = cut at 07:30, a normal night).
#   6b. the lesson trials (RSI R1 Task 4, design 2026-12-15-rsi-r1-lesson-trials section 3): ONLY after the baseline ended (exit 0)
#      or was cut by its own deadline (exit 6), and only while a trial can still start before 07:15 (TRIAL_LAST_START: run.ts
#      computes --until 07:20 when it starts, and a deadline computed after 07:20 would roll over to TOMORROW's 07:20). On a
#      Saturday night with experiment e5 on, E5's leave-one-out replaces it (trials-night.ts mode; eval/loo.ts, RSI R1 Task 13:
#      report only, its result in <eval>/loo/<night>.json and the LOG line's "Interacting lessons" clause). Otherwise trials-night.ts queue (from the copies of the broker's
#      drafts.jsonl and entries.jsonl), then run.sh --trial <spec> ... --until 07:20 --out <eval>/trials once per queue line in
#      order (the clock checked before each; exit 6 = cut: the rest waits for tomorrow, the cut lesson first), then
#      trials-night.ts record (latest.json, history.jsonl, queue-state.json, BEFORE the done marker). A failed queue or record is
#      named in the LOG line; latest.json is left as it was whenever the step did not run. A TERM during the trial step ends
#      the night as in R0 (passed on to the child in hand, then exit 143): no LOG line, no done marker, no record step, so the
#      interrupted lesson gets no verdict and no lead (it keeps its ordinary place in the next night's queue).
#      RSI R1 Task 9 (E2): queue lists variant measurements ("<lesson id>-v", experiment e2) after every real one; they run in the
#      same loop and deadline, and record adds their verdict beside the real one (latest.json `variants`, never used by a rule).
#   6c. the lab lane (RSI R1 Task 10, E3; spec "E3. The lab lane, measured" and its 2026-12-15 correction): the LAB model's own
#      work (E1's candidate writing, eval/lab.ts; the model selection, eval/lab-select.ts, is the owner's by hand). Before the baseline, nightly.ts lab-start decides tonight's mode from experiments.json (e3, the owner's e3_start
#      night, e1), the live p90 against its pre-deploy median from LOG.md, and the Mac's memory: "concurrent" only inside the
#      owner's 7-night E3 week with everything readable (anything unknown = serial tonight only). Concurrent: the lab child starts
#      right after the baseline child, in the background, while the baseline runs. Serial (every other night): it starts after
#      the trial step. Either way it never starts before 01:00 or at or after 07:15 (it is given --until 07:20, like a trial),
#      its pid is tracked, a TERM to the job is passed on to it as to the baseline, and the job joins it before the LOG line,
#      ending it (TERM) if it is still running at 07:20. Memory is read at the points the job already wakes (lab-start, after
#      the lab child starts, the baseline's end, before each trial, the join); lab-end judges a concurrent night on the
#      end-of-night p90 and that peak, writes the automatic step back into experiments.json when it trips, and gives the LOG
#      line its "lab lane: ..." clause (none outside the week, except "decision due" once after it).
#      RSI R1 Task 11 (E1): the lab child is given the live model (--model) and the LAB model (--lab-model), the "model" named
#      by the pin ~/.local/share/vmh000-xcpng/agent-llm-lab.json (chosen by eval/lab-select.ts, recorded by the owner with
#      llm/model-digest.py, verified by ollama-guarded.sh). No usable pin: lab work off tonight, one fixed line. Never downloads.
#      The pin is read only when it is a regular file and not a link, at most 64 KiB, and its name must pass model-digest.py's
#      own rule (no "..").
#      RSI R1 Task 12 (E1): the lab child is eval/lab.ts (lessons written from failures: candidates into <eval>/lab/<night>/, which
#      the NEXT trial step trials on the live model). It is reaped as soon as `kill -0` fails (a stale pid is never signalled); at
#      the 07:20 cut and on a TERM to the job it gets 30 s after its TERM, then KILL. The peak memory lab-end judges counts only
#      readings taken after the lab child started ("unknown" without one), and lab-end's clause carries each lane's throughput
#      (baseline case runs per hour, lab cases per hour). The LOG line always says what the lab did ("lab: off (<why>)" or its
#      counts), and on Mondays "Lab lessons: W written, F filed, C confirmed" (from the eval folder and the copies above).
#   7. ONE LOG.md line through log-append.py (nightly.ts line; a fixed fallback line if that step fails).
#   8. the done marker <eval dir>/nightly/<date>.done, LAST (it holds run.sh's exit or the reason the run did not run).
# It holds no ops lock: it changes nothing on the host. It never loads anything while the agent is busy (run.sh's and clef's
# busy checks) and never outside 01:00-07:30.
#
# Tokens: only through scripts/secrets.sh (secret_load exports them to this process and so to its node children); never printed,
# never a value-printing Keychain read. The model proxy's admin token is unset before any child starts.
#
# EVAL_DRYRUN=1 (exactly 1; the test, tests/eval-nightly-test.zsh): no Keychain, no docker, no site.sh, no network. It then
# NEEDS EVAL_DIR and EVAL_LOG_FILE (scratch paths: a dry run never falls back to the live eval folder or LOG.md) and honours, for
# the test only: EVAL_NOW_S (the clock, epoch seconds), EVAL_DOCKER (a stub docker: the copy code then runs against it; without it
# no copies are made), EVAL_INTAKE_CMD and EVAL_RUN_CMD (stub commands for the intake and run steps, given the real arguments),
# EVAL_STATUS_FILE (a GET /api/status body), EVAL_MODEL and EVAL_PV, and (RSI R1 Task 4) EVAL_TRIALS_CMD (a stub given every
# trial-step call with its real arguments: `queue ...`, `--trial <spec> ...` and `record ...`; without it the trial step does not run
# in a dry run, which has no SITE_* values) and EVAL_LOO_CMD (a stub for E5's leave-one-out on a Saturday), and (RSI R1 Task 10)
# EVAL_LAB_CMD (a stub lab-lane program, given the real arguments; without it the placeholder runs), EVAL_MEM_CMD (a stub that
# prints the memory percentage; without it memory is "unknown": a dry run never reads the real Mac's memory) and EVAL_LAB_CUT_S
# (the lab child's cut time in epoch seconds, instead of 07:20 of the night), and (RSI R1 final review, ruling F6) EVAL_UNLOAD_CMD (a
# stub given the unload's real arguments after the lab join; without it no unload is sent). None of these is read outside a dry run.
emulate -L zsh
# pipe_fail: a failing log-append.py is seen through the print pipe. NOT extended_glob: site.sh, model.sh and secrets.sh are
# sourced here as run.sh sources them (without it); the name checks below use regular expressions (=~) instead.
setopt pipe_fail

here=${0:A:h}
agent_dir=${here:h}
repo=${agent_dir:h:h:h}
mig=$repo/projects/xcpng-migration

# One line on stdout (the launchd log), stamped with the clock, control characters replaced.
say() { print -r -- "$(date +%T) nightly: ${${*//[[:cntrl:]]/ }}" }

dry=0
[[ ${EVAL_DRYRUN:-} == 1 ]] && dry=1

if (( dry )); then
  [[ -n ${EVAL_DIR:-} && -n ${EVAL_LOG_FILE:-} ]] || { say "dry run needs EVAL_DIR and EVAL_LOG_FILE (scratch paths)"; exit 64 }
  eval_dir=$EVAL_DIR
  log_file=$EVAL_LOG_FILE
  now_s=${EVAL_NOW_S:-$(date +%s)}
  # No token from the caller's environment may reach a dry run's children (nightly.ts line would otherwise ask the live agent).
  unset AGENT_API_TOKEN AGENT_LLM_TOKEN AGENT_LLM_ADMIN_TOKEN
else
  eval_dir=$HOME/.local/share/vmh000-xcpng/eval
  log_file=$mig/LOG.md
  now_s=$(date +%s)
fi
start_s=$now_s

# The clock for the window check: the dry run's fixed clock, else the real one (read again at each check).
clock_s() { if (( dry )); then print -r -- $now_s; else date +%s; fi }
# 0 when the given epoch seconds fall in 01:00 <= t < 07:20 local; 1 before 01:00, 2 at or after 07:30, 3 in 07:20-07:30.
# The run needs 0: with under 10 minutes left, run.ts could compute its --until deadline after 07:30 and roll it to the NEXT
# day's 07:30 (untilDeadline), running through the owner's day. Clef needs 0 or 3 (it is bounded by its own limits).
window() {
  local hm=$(date -r $1 +%H%M)
  if (( 10#$hm < 100 )); then return 1; fi
  if (( 10#$hm >= 730 )); then return 2; fi
  if (( 10#$hm >= 720 )); then return 3; fi
  return 0
}
# A child run in the background and waited for, so a TERM/HUP/INT to the job reaches it (a zsh signal trap runs at once, while a
# FOREGROUND child is still going: an exit there would abandon the child and free the lock under it). Sets child_rc.
child=""
child_rc=0
# Relay a step's stderr file to the job log, but only its own lines ("trials:" or "trials <word>", fixed text and counts): a
# message from a module it loads (world-replay.ts names a case when a snapshot does not fit it) could name a sealed case, and
# the job log lives outside the eval folder. Other lines are counted, never shown (trials-night.ts's own failure line is fixed
# text; its detail is in <eval>/trials/last-error.txt).
relay_trials() {
  local m held=0
  for m in ${(f)"$(<$1)"}; do
    if [[ $m =~ '^trials[ :]' ]]; then say "$m"; else held=$((held+1)); fi
  done
  (( held == 0 )) || say "trials: $held other message line(s) withheld (they may name cases)"
  return 0
}
# RSI R1 final review (ruling F2): the RUNNER's output (run.sh, run.ts: the baseline and each trial) goes into the night's scratch
# folder ($copies, mode 700; files 600 by the umask), never straight to the job log: run.ts names cases and world-replay.ts warnings
# can name a sealed one. Only the one-line summaries below reach the job log (an allow-list, never a filter of bad lines); every
# other line is counted as withheld. $1 = the word the withheld count is said under, $2 = the allow-list regex, $3 = the file.
# The scratch folder is removed at the job's end, so the detail lives only as long as the night's run.
relay_runner() {
  local m held=0
  [[ -r $3 ]] || return 0
  for m in ${(f)"$(<$3)"}; do
    if [[ $m =~ $2 ]]; then say "$m"; else held=$((held+1)); fi
  done
  (( held == 0 )) || say "$1: $held other runner line(s) withheld (they may name cases)"
  return 0
}
# The baseline's summaries: the plan of runs, the busy wait, the sealed run count, why no summary was written, the block's open
# figures (aggregates over reviewed cases), run.sh's own refusals. A per-case or per-run line never matches.
RUN_SUMMARY='^(eval: ([0-9]+ run\(s\) to do for |the agent is busy; waiting |[0-9]+ run\(s\) of sealed cases ended|[0-9]+ case\(s\) not scored |stopped at --until |block [0-9]+: open |memory run: )|run\.sh: )'
# A trial's summaries: lines that name the lesson id (d<n>, m<n>, c<n>, optionally -v) and are not a per-run line ("<case>
# (with) run 3: ..."); its plan, the cases left out (a count), why it stopped, and the night's verdict (aggregates; sealed as a count).
TRIAL_SUMMARY='^eval: trial [dmc][1-9][0-9]{0,8}(-v)?[: ]'
TRIAL_PER_RUN='\((with|without)\) run [0-9]+: '
relay_trial_runner() {
  local m held=0
  [[ -r $1 ]] || return 0
  for m in ${(f)"$(<$1)"}; do
    if [[ $m =~ $TRIAL_SUMMARY && ! $m =~ $TRIAL_PER_RUN ]]; then say "$m"; else held=$((held+1)); fi
  done
  (( held == 0 )) || say "trials: $held other runner line(s) withheld (they may name cases)"
  return 0
}
run_child() {
  "$@" &
  child=$!
  wait $child
  child_rc=$?
  child=""
}

# ---- RSI R1 Task 10 (E3): the lab lane's child, memory readings ----
# The lab child is an EXTERNAL program backgrounded directly (never a shell function: `$!` of a function is its wrapper
# subshell, so a TERM would miss the real process). Its pid is in $lab until it is joined; on_signal passes a TERM on to it.
lab=""
lab_rc=""
lab_mode=serial
lab_started=no
lab_cut_sent=0
# RSI R1 Task 12: when the lab child started and how long it ran (throughput), when its cut TERM went out, whether KILL followed,
# why lab work did not run tonight (for the LOG line), and the grace after a TERM before KILL (30 s; a dry run may give its own).
lab_t0=0
lab_s=0
lab_cut_at=0
lab_killed=0
lab_off_why=""
lab_grace_s=30
(( dry )) && [[ ${EVAL_LAB_GRACE_S:-} == <-> ]] && lab_grace_s=$EVAL_LAB_GRACE_S
# Polling while a child runs: every 5 s (1 s in a dry run) for the cut; a memory reading at most once a minute (each reading starts
# node, so a reading per poll over a six-hour baseline would be thousands of launches; every poll in a dry run).
poll_s=5; mem_every_s=60
(( dry )) && { poll_s=1; mem_every_s=0 }
mem_last=-1000000
mem_peak=""
# RSI R1 Task 12 (carried from the Task 10 review): the peak of the readings taken AFTER the lab child started, the one lab-end
# judges (empty = unknown: a reading before the lab work began says nothing about its load).
mem_peak_lab=""
# The Mac's memory use in percent, or "unknown" (nightly.ts mem reads memory_pressure -Q; no sudo). A dry run reads only its stub.
mem_pct() {
  local v
  if (( dry )); then
    if [[ -n ${EVAL_MEM_CMD:-} ]]; then v=$(${=EVAL_MEM_CMD} 2>/dev/null); else v=unknown; fi
  else
    v=$(node $here/nightly.ts mem 2>/dev/null)
  fi
  [[ $v =~ '^[0-9]{1,3}(\.[0-9]+)?$' ]] && print -r -- $v || print -r -- unknown
}
# One reading, kept when it is the night's highest so far (the peak lab-end judges). Taken where the job already wakes: a separate
# sampler would be one more process to end on a TERM.
mem_sample() {
  lab_reap
  mem_last=$SECONDS
  local v=$(mem_pct)
  [[ $v == unknown ]] && return 0
  if [[ -z $mem_peak ]] || (( v > mem_peak )); then mem_peak=$v; fi
  if [[ $lab_started == yes ]] && { [[ -z $mem_peak_lab ]] || (( v > mem_peak_lab )); }; then mem_peak_lab=$v; fi
  return 0
}
# RSI R1 Task 12 (carried from the Task 10 review): reap the lab child as soon as `kill -0` fails, so its pid is never signalled once
# it may belong to another process. Sets lab_rc ("cut" when the job ended it) and lab_s (seconds it ran), relays its own lines.
lab_reap() {
  [[ -n $lab ]] || return 0
  kill -0 $lab 2>/dev/null && return 0
  wait $lab 2>/dev/null
  lab_rc=$?
  (( lab_cut_sent )) && lab_rc=cut
  lab=""
  lab_s=$(( SECONDS - lab_t0 ))
  relay_lab $copies/lab.err
  say "lab lane: exit $lab_rc"
  return 0
}
# Relay the lab child's stderr file to the job log, only its own lines ("lab:" or "lab <word>"): the lab model reads cases, and the
# job log lives outside the eval folder. Other lines are counted, never shown.
relay_lab() {
  local m held=0
  [[ -r $1 ]] || return 0
  for m in ${(f)"$(<$1)"}; do
    if [[ $m =~ '^lab[ :]' ]]; then say "$m"; else held=$((held+1)); fi
  done
  (( held == 0 )) || say "lab: $held other message line(s) withheld (they may name cases)"
  return 0
}

# ---- 1. the OFF switch (before anything else, the lock included) ----
if [[ -e $eval_dir/OFF ]]; then
  say "eval/OFF present: nothing done"
  exit 0
fi

# The eval folder holds site data: mode 700 or refuse (as run.sh does); a missing one is created 700.
if [[ -e $eval_dir ]]; then
  mode=$(/usr/bin/stat -f %Lp $eval_dir)
  if [[ $mode != 700 ]]; then say "$eval_dir has mode $mode, not 700: refusing"; exit 1; fi
else
  mkdir -p -m 700 $eval_dir || exit 1
fi
umask 077

# ---- 2. the job's own lock (one nightly or bootstrap at a time) ----
lock=$eval_dir/.nightly.lock
owned=0
copies=""
cleanup() {
  # The scratch copies (site data) go; the lock goes only when this process took it.
  [[ -n $copies && -d $copies ]] && rm -rf -- $copies
  if (( owned )); then rm -f -- $lock/pid; rmdir -- $lock 2>/dev/null; fi
  return 0
}
# EXIT trap at the script's top level (zsh runs a function's EXIT trap when the FUNCTION returns).
trap cleanup EXIT
# A signal: pass it on to the child in hand, wait for it, then exit (the EXIT trap frees the lock after the child is gone).
on_signal() {
  if [[ -n $child ]]; then kill -TERM $child 2>/dev/null; fi
  # RSI R1 Task 10: the lab child too (concurrent with the baseline, or alone after the trials); both are waited for before the
  # EXIT trap frees the lock. RSI R1 Task 12: only while `kill -0` still answers (never a stale pid), and KILL after the grace.
  if [[ -n $lab ]] && kill -0 $lab 2>/dev/null; then kill -TERM $lab 2>/dev/null; fi
  [[ -n $child ]] && wait $child 2>/dev/null
  if [[ -n $lab ]]; then
    local g=0
    while kill -0 $lab 2>/dev/null && (( g < lab_grace_s )); do sleep 1; g=$((g+1)); done
    kill -0 $lab 2>/dev/null && kill -KILL $lab 2>/dev/null
    wait $lab 2>/dev/null
  fi
  exit 143
}
trap on_signal TERM HUP INT
# A lock older than this is stale whatever its pid says (a reused pid must not block every later night): the job's longest
# night is 01:00 to about 07:30.
LOCK_MAX_S=28800
take_lock() {
  if mkdir -m 700 $lock 2>/dev/null; then print -r -- $$ > $lock/pid; owned=1; return 0; fi
  local other=$(cat $lock/pid 2>/dev/null)
  local age=$(( $(date +%s) - $(/usr/bin/stat -f %m $lock 2>/dev/null || date +%s) ))
  if [[ $other == <-> ]] && kill -0 $other 2>/dev/null && (( age < LOCK_MAX_S )); then return 1; fi
  # A stale lock (its holder is gone, or it never wrote a pid): taken over once.
  say "taking over a stale lock (pid ${other:-none}, ${age} s old)"
  # Renamed aside first (a unique name), then removed: a second job taking over at the same moment can then only move the
  # STALE lock, never delete a fresh one another job has just made (mv of a missing directory simply fails).
  local aside=$lock.stale.$$.$RANDOM
  if \mv -- $lock $aside 2>/dev/null; then rm -f -- $aside/pid; rmdir -- $aside 2>/dev/null; fi
  if mkdir -m 700 $lock 2>/dev/null; then print -r -- $$ > $lock/pid; owned=1; return 0; fi
  return 1
}
if ! take_lock; then say "another nightly holds $lock: nothing done"; exit 75; fi

# The SITE_* environment (packets, the prompt version) and the model settings. A dry run takes SITE_* from its caller only.
if (( ! dry )); then
  source $mig/scripts/site.sh || { say "site.sh failed"; exit 1 }
  export ${(k)parameters[(I)SITE_*]}
fi

# The model under test: model.conf's AGENT_MODEL (as run.sh's caller always gave it). The dry run's EVAL_MODEL.
if (( dry )); then
  model=${EVAL_MODEL:-test-model}
else
  source $agent_dir/model.sh || { say "model.sh failed"; exit 1 }
  model=$AGENT_MODEL
fi

# ---- --bootstrap (by hand, once) ----
if [[ ${1:-} == --bootstrap ]]; then
  shift
  out=$(node $here/nightly.ts bootstrap --eval-dir $eval_dir "$@" 2>&1)
  rc=$?
  say "${out//$'\n'/ | }"
  exit $rc
fi

# ---- 3. promote (Mondays) ----
promote_out=$(node $here/nightly.ts promote --eval-dir $eval_dir --now ${now_s}000 2>&1)
say "${promote_out//$'\n'/ | }"

# ---- 4. intake ----
copies=$(mktemp -d $eval_dir/.nightly-XXXXXX) || { say "no scratch folder"; exit 1 }
intake_rc=0
intake_why=""
# The container's copies: always in a live run; in a dry run only with a stub docker (EVAL_DOCKER), else none are made and the
# intake step gets empty files. The commands are the same in both, so the dry run tests the copy code itself.
docker_cmd=(docker)
copy=1
if (( dry )); then
  if [[ -n ${EVAL_DOCKER:-} ]]; then docker_cmd=(${=EVAL_DOCKER}); else copy=0; fi
fi
ok=1
if (( copy )); then
  # Read FROM the container only. The store is in WAL mode: the -wal file holds recent work (README, Extract).
  $docker_cmd cp vmh000-agent:/data/agent.sqlite $copies/agent.sqlite >/dev/null 2>&1 || { ok=0; intake_why="store copy failed" }
  $docker_cmd cp vmh000-agent:/data/agent.sqlite-wal $copies/agent.sqlite-wal >/dev/null 2>&1 || say "no -wal beside the store (recent work may be missing)"
  $docker_cmd cp vmh000-agent:/data/agent.sqlite-shm $copies/agent.sqlite-shm >/dev/null 2>&1
  # explanations.json may not exist yet (no explanation kept): intake then reads none.
  $docker_cmd cp vmh000-agent:/data/explanations.json $copies/explanations.json >/dev/null 2>&1 || print -r -- '{}' > $copies/explanations.json
  # RSI R1 Task 4: the incident reports (for the historian, Task 6). None yet, or a failed copy: no reports tonight (never fatal).
  $docker_cmd cp vmh000-agent:/data/reports.json $copies/reports.json >/dev/null 2>&1 || { rm -f -- $copies/reports.json; say "no reports copy (the historian reads none tonight)" }
  # The world snapshots: listed by NAME, each checked against a strict pattern (no path, no dot files), only new ones copied.
  mkdir -p -m 700 $eval_dir/world
  wn=0
  for n in ${(f)"$($docker_cmd exec vmh000-agent ls /data/world 2>/dev/null)"}; do
    [[ $n =~ '^[A-Za-z0-9_-]+\.json\.gz$' && ${#n} -le 72 ]] || continue
    [[ -e $eval_dir/world/$n ]] && continue
    # Copied under a temporary name and moved into place only when whole: a failed copy leaves no partial snapshot that a
    # later night would skip as already copied.
    if $docker_cmd cp vmh000-agent:/data/world/$n $copies/snap.part >/dev/null 2>&1 && chmod 600 $copies/snap.part; then
      \mv -f $copies/snap.part $eval_dir/world/$n && wn=$((wn+1))
    else
      rm -f -- $copies/snap.part
    fi
  done
  say "world snapshots copied: $wn"
else
  : > $copies/agent.sqlite
  print -r -- '{}' > $copies/explanations.json
  mkdir -p -m 700 $eval_dir/world
fi
# The memory entries: a COPY (never the live file).
mem=$HOME/.local/share/vmh000-xcpng/memory/entries.jsonl
if [[ -r $mem ]]; then \cp -f $mem $copies/entries.jsonl && chmod 600 $copies/entries.jsonl; else : > $copies/entries.jsonl; fi
# RSI R1 Task 4: the memory drafts (the trial queue's lessons and the origins of confirmed ones): a COPY; none = an empty file.
drafts_file=$HOME/.local/share/vmh000-xcpng/memory/drafts.jsonl
if [[ -r $drafts_file ]]; then \cp -f $drafts_file $copies/drafts.jsonl && chmod 600 $copies/drafts.jsonl; else : > $copies/drafts.jsonl; fi
# The clef model: pinned in agent-llm-judge.json (what the agent's Ollama verifies), else model.conf's judge. Clef only inside the
# window and with a sane model name. (A dry run only hands the flag to its stub intake: it has no tokens and loads nothing.)
clef_model=""
judge=$HOME/.local/share/vmh000-xcpng/agent-llm-judge.json
[[ -r $judge ]] && clef_model=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("model",""))' $judge 2>/dev/null)
[[ -z $clef_model ]] && clef_model=${AGENT_LOGSWEEP_JUDGE:-}
clef_args=()
window $(clock_s)
cw=$?
if [[ $clef_model =~ '^[A-Za-z0-9._:/-]+$' ]] && (( cw == 0 || cw == 3 )); then
  export EVAL_CLEF_MODEL=$clef_model
  clef_args=(--clef)
else
  say "clef off tonight (no model, or outside 01:00-07:30)"
fi
# The tokens (live only), loaded only now (the docker calls above never see them): through secrets.sh's loader, exported to
# the node children; the model proxy's admin token never reaches them.
if (( ! dry )); then
  source $mig/scripts/secrets.sh
  secret_load AGENT_LLM_TOKEN AGENT_API_TOKEN || say "tokens not loaded: clef and the live speed figures are off tonight"
  unset AGENT_LLM_ADMIN_TOKEN
fi
intake_args=(intake --eval-dir $eval_dir --store $copies/agent.sqlite --world $eval_dir/world --explanations $copies/explanations.json --memory $copies/entries.jsonl $clef_args)
if (( ! ok )); then
  intake_rc=1
elif (( dry )); then
  # The dry run's intake is a stub given the same arguments (EVAL_INTAKE_CMD); none = nothing new.
  if [[ -n ${EVAL_INTAKE_CMD:-} ]]; then run_child ${=EVAL_INTAKE_CMD} $intake_args > $copies/intake.json; intake_rc=$child_rc
  else print -r -- '{"added":0}' > $copies/intake.json; fi
else
  run_child node $here/nightly.ts $intake_args > $copies/intake.json
  intake_rc=$child_rc
fi
if (( intake_rc != 0 )); then
  [[ -z $intake_why ]] && intake_why="exit $intake_rc"
  say "intake failed ($intake_why); the baseline runs anyway"
else
  say "intake: $(head -c 400 $copies/intake.json | tr -d '\n')"
fi

# The night is the job's start date: the same date as the done marker, which the broker keys its once-a-night read on.
night=$(date -r $start_s +%F)
# 0 when a trial (or the lab child) may still START (01:00 <= t < 07:15 local). run.ts turns --until 07:20 into a deadline when it
# starts; one computed after 07:20 would be TOMORROW's 07:20 (untilDeadline rolls over), so the last start keeps 5 minutes for
# run.sh's start-up (its Keychain load) before 07:20.
trial_window() {
  local hm=$(date -r $1 +%H%M)
  (( 10#$hm >= 100 && 10#$hm < 715 ))
}
# RSI R1 final review (ruling F1): on a night when the lab lane runs SERIALLY after the trials (E1 on: lab-start did not say off,
# and a usable lab pin), the trial step starts no NEW trial at or after 06:30, so the lab child gets a slot before the 07:15 last
# start and the 07:20 cut (a trial in hand finishes or is cut at its own deadline). 0 = a trial may still start; the spec's order
# (baseline, trials, lab) is kept. The owner can move LAB_RESERVE_HHMM.
LAB_RESERVE_HHMM=630
before_lab_reserve() {
  local hm=$(date -r $1 +%H%M)
  (( 10#$hm < LAB_RESERVE_HHMM ))
}

# ---- 5a. the lab lane's mode for tonight (RSI R1 Task 10, E3) ----
# The lab program: E1's lab work, eval/lab.ts (RSI R1 Task 12).
lab_prog=(node $here/lab.ts)
(( dry )) && [[ -n ${EVAL_LAB_CMD:-} ]] && lab_prog=(${=EVAL_LAB_CMD})
# The cut: 07:20 of the night (a dry run may give its own).
if (( dry )) && [[ ${EVAL_LAB_CUT_S:-} == <-> ]]; then lab_cut_s=$EVAL_LAB_CUT_S
else lab_cut_s=$(date -j -f '%Y-%m-%d %H:%M:%S' "$night 07:20:00" +%s); fi
status_args=()
(( dry )) && [[ -n ${EVAL_STATUS_FILE:-} ]] && status_args=(--status-file $EVAL_STATUS_FILE)
mem_sample
mem_now=${mem_peak:-unknown}
lab_mode=$(node $here/nightly.ts lab-start --eval-dir $eval_dir --night $night --log-file $log_file --mem $mem_now --state $copies/lab-lane.json $status_args 2> $copies/lab-start.err)
lab_start_rc=$?
for m in ${(f)"$(<$copies/lab-start.err)"}; do say "$m"; done
if (( lab_start_rc != 0 )) || [[ $lab_mode != (concurrent|serial|off) ]]; then
  say "lab lane: lab-start failed (exit $lab_start_rc); serial tonight"
  lab_mode=serial
fi
# The lab model (RSI R1 Task 11, E1): the "model" of the pin agent-llm-lab.json, which the owner records at deploy for the model
# eval/lab-select.ts chose by score (owner decision d4) and which the agent's Ollama verifies like the judge pin. Read like the
# clef pin above, the name only: the files themselves are the guard's to check (ollama-guarded.sh). Missing, unreadable, without
# a model or with a name that is not a model name: lab work is off tonight, said in ONE fixed line, and the lab child never
# starts. Nothing here (or anywhere in the job) downloads a model. Not read at all when lab-start says off (E1 off).
lab_model=""
if [[ $lab_mode == off ]]; then
  # RSI R1 Task 12: the LOG line says why (lab-start's own words: e1 off, or a bad experiments.json).
  lab_off_why="e1 is off"
  for m in ${(f)"$(<$copies/lab-start.err)"}; do [[ $m =~ '^lab lane: off \((.*)\)$' ]] && lab_off_why=$match[1]; done
else
  labpin=$HOME/.local/share/vmh000-xcpng/agent-llm-lab.json
  # RSI R1 Task 12 (carried from the Task 11 review): only a regular file that is not a link, read capped at 64 KiB.
  if [[ -f $labpin && ! -L $labpin && -r $labpin ]]; then
    lab_model=$(/usr/bin/python3 -I -c 'import json,sys
d=open(sys.argv[1],"rb").read(65537)
if len(d)>65536: raise SystemExit(1)
v=json.loads(d); m=v.get("model","") if isinstance(v,dict) else ""; print(m if isinstance(m,str) else "")' $labpin 2>/dev/null)
  fi
  # model-digest.py's own name rule (NAME_RE), and never "..".
  if [[ ! $lab_model =~ '^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}(:[A-Za-z0-9][A-Za-z0-9._-]*)?$' || $lab_model == *..* ]]; then
    lab_model=""
    lab_off_why="no usable lab model pin"
    say "lab work off tonight: no usable lab model pin (agent-llm-lab.json)"
  fi
fi
# Start the lab child in the background (stdout and stderr into the scratch folder). Only inside 01:00-07:15.
lab_start_child() {
  # No usable lab pin: already said once above; the lab lane simply does not start (lab-end then says "not started").
  [[ -z $lab_model ]] && return 0
  if ! trial_window $(clock_s); then say "lab lane: not started (outside 01:00-07:15)"; lab_off_why="not started: outside 01:00-07:15"; return 0; fi
  $lab_prog --eval-dir $eval_dir --night $night --model $model --lab-model $lab_model --lane $lab_mode --until 07:20 > $copies/lab.out 2> $copies/lab.err &
  lab=$!
  lab_t0=$SECONDS
  lab_started=yes
  say "lab lane: started ($lab_mode)"
  mem_sample
}
# One poll step while a child runs: a memory reading when one is due, and the lab child's cut (TERM once the clock passes 07:20,
# sent once). Used while waiting for the baseline beside the lab child (concurrent) and while joining the lab child.
poll_step() {
  lab_reap
  (( SECONDS - mem_last >= mem_every_s )) && mem_sample
  if [[ -n $lab ]] && (( ! lab_cut_sent )) && (( $(clock_s) >= lab_cut_s )) && kill -0 $lab 2>/dev/null; then
    lab_cut_sent=1
    lab_cut_at=$SECONDS
    say "lab lane: still running at the cut (07:20): ended"
    kill -TERM $lab 2>/dev/null
  fi
  # RSI R1 Task 12 (carried from the Task 10 review): a lab child that outlives its cut TERM by the grace gets KILL (once).
  if [[ -n $lab ]] && (( lab_cut_sent && ! lab_killed && SECONDS - lab_cut_at >= lab_grace_s )) && kill -0 $lab 2>/dev/null; then
    lab_killed=1
    say "lab lane: still running ${lab_grace_s} s after the cut: killed"
    kill -KILL $lab 2>/dev/null
  fi
  return 0
}
# Join the lab child: wait for it, polling (poll_step) so the cut is kept and the job's own TERM trap runs between polls. Sets
# lab_rc ("cut" when the job ended it).
lab_join() {
  # RSI R1 Task 12: polled until the child is reaped (lab_reap clears $lab); after the cut it is given the grace, then KILL
  # (poll_step), so a child that ignores TERM never holds the night's line.
  while [[ -n $lab ]]; do
    poll_step
    [[ -z $lab ]] && break
    sleep $poll_s
  done
  return 0
}

# ---- 5 and 6. the window, then the baseline ----
run_rc=""
window $(clock_s)
w=$?
if (( w == 2 )); then
  run_rc=skipped-late
  say "skipped: started after 07:30"
elif (( w == 3 )); then
  run_rc=skipped-short
  say "skipped: under 10 minutes before 07:30"
elif (( w == 1 )); then
  run_rc=skipped-off-window
  say "skipped: outside 01:00-07:30"
elif (( dry )) && [[ -z ${EVAL_RUN_CMD:-} ]]; then
  run_rc=dryrun
else
  # The arguments are built ONCE for both modes: a dry run replaces only the program (its stub), so the test sees exactly what
  # run.sh is given live.
  run_prog=(zsh $here/run.sh)
  (( dry )) && run_prog=(${=EVAL_RUN_CMD})
  mkdir -p -m 700 $eval_dir/cases/open
  run_args=(--cases $eval_dir/cases/open)
  [[ -f $eval_dir/labels.json ]] && run_args+=(--labels $eval_dir/labels.json)
  run_args+=(--model $model --runs 5 --sealed --until 07:30 --resume)
  # RSI R1 Task 12: the baseline lane's span, for its throughput (case runs per hour) in lab-end's clause.
  base_from_s=$(clock_s); base_t0=$SECONDS
  if [[ $lab_mode == concurrent ]]; then
    # E3: the baseline in the background, then the lab child beside it, then wait for the baseline (run_child's discipline: the
    # pid in $child, so a TERM reaches it). The wait polls: memory is read while BOTH run (the lab model's load is the peak that
    # matters), and the lab child is cut at 07:20 even while the baseline still runs. `wait` after the poll still returns the
    # baseline's own exit (zsh keeps the status of a background job that has ended).
    $run_prog $run_args > $copies/run.out 2> $copies/run.err &
    child=$!
    lab_start_child
    while kill -0 $child 2>/dev/null; do
      poll_step
      sleep $poll_s
    done
    wait $child
    child_rc=$?
    child=""
    mem_sample
  else
    run_child $run_prog $run_args > $copies/run.out 2> $copies/run.err
  fi
  base_s=$(( SECONDS - base_t0 ))
  run_rc=$child_rc
  # Ruling F2: only the baseline's summary lines reach the job log (its stdout carries nothing the job needs).
  relay_runner run "$RUN_SUMMARY" $copies/run.err
fi
say "run: $run_rc"

# The prompt version (the trial step and the line both name it).
pv=""
if (( dry )); then pv=${EVAL_PV:-}; else pv=$(node $here/prompt-version.ts 2>/dev/null); fi

# ---- 6b. the lesson trials (RSI R1 Task 4) ----
# (night and trial_window are set before the baseline: the lab lane uses them too.)
trials_state=""   # "" = the step did not run (no clause), "ok" = counts in $copies/trials.json, "failed" = $trials_why
trials_why=""
tn_prog=(node $here/trials-night.ts)
trial_prog=(zsh $here/run.sh)
# RSI R1 Task 13 (E5): the weekly leave-one-out, eval/loo.ts (Saturday nights with e5 on, instead of the trials). A dry run runs
# only its stub (EVAL_LOO_CMD), never the real program.
loo_prog=(node $here/loo.ts)
loo_state=""      # "" = not a leave-one-out night (no clause), "ran" = the result file is read, "off" = $loo_why says why not
loo_why=""
if (( dry )); then
  if [[ -n ${EVAL_TRIALS_CMD:-} ]]; then tn_prog=(${=EVAL_TRIALS_CMD}); trial_prog=(${=EVAL_TRIALS_CMD}); else tn_prog=(); fi
  loo_prog=()
  [[ -n ${EVAL_LOO_CMD:-} ]] && loo_prog=(${=EVAL_LOO_CMD})
fi
# On a leave-one-out night whose step is skipped, the LOG line still says why (mode needs no SITE_* values; one word on stdout).
loo_skip() {
  if [[ $(node $here/trials-night.ts mode --eval-dir $eval_dir --night $night 2>/dev/null) == loo ]]; then loo_state=off; loo_why=$1; fi
  return 0
}
if [[ $run_rc != 0 && $run_rc != 6 ]]; then
  say "trials skipped: the baseline did not end ($run_rc)"
  loo_skip "the baseline did not end"
elif ! trial_window $(clock_s); then
  say "trials skipped: under 15 minutes before 07:30"
  loo_skip "under 15 minutes before 07:30"
elif (( ${#tn_prog} == 0 )); then
  say "trials skipped: dry run without EVAL_TRIALS_CMD"
else
  tmode=$(node $here/trials-night.ts mode --eval-dir $eval_dir --night $night 2> $copies/mode.err)
  mode_rc=$?
  for m in ${(f)"$(<$copies/mode.err)"}; do say "$m"; done
  if (( mode_rc != 0 )); then
    trials_state=failed; trials_why="mode exit $mode_rc"
  elif [[ $tmode == loo ]]; then
    if (( ${#loo_prog} )); then
      # The copies of the broker's entries and drafts (the drafts give confirmed entries their origin cases), the night, the model
      # and the prompt version, as the trial step gets them; --until 07:20 as every trial. Its stdout (counts) and stderr go to the
      # scratch folder; only its own "loo:" lines reach the job log (the runner's lines, which name cases, stay in the eval folder).
      loo_args=(--eval-dir $eval_dir --night $night --model $model --until 07:20 --entries $copies/entries.jsonl --drafts $copies/drafts.jsonl)
      [[ -n $pv ]] && loo_args+=(--pv $pv)
      run_child $loo_prog $loo_args > $copies/loo.out 2> $copies/loo.err
      loo_held=0
      for m in ${(f)"$(<$copies/loo.err)"}; do
        if [[ $m =~ '^loo[ :]' ]]; then say "$m"; else loo_held=$((loo_held+1)); fi
      done
      (( loo_held == 0 )) || say "loo: $loo_held other message line(s) withheld (they may name cases)"
      say "leave-one-out: exit $child_rc"
      loo_state=ran
    else
      say "leave-one-out skipped: dry run without EVAL_LOO_CMD"
      loo_state=off; loo_why="dry run"
    fi
  else
    mkdir -p -m 700 $eval_dir/trials $copies/trials
    queue_args=(queue --eval-dir $eval_dir --drafts $copies/drafts.jsonl --entries $copies/entries.jsonl --night $night --model $model --specs $copies/trials --now $(clock_s)000)
    [[ -n $pv ]] && queue_args+=(--pv $pv)
    # E4 (RSI R1, shadow): the same clef switch as intake's (model known, inside 01:00-07:30); trials-night.ts asks only while e4 is on.
    queue_args+=($clef_args)
    run_child $tn_prog $queue_args > $copies/trial-queue.txt 2> $copies/trial-queue.err
    queue_rc=$child_rc
    relay_trials $copies/trial-queue.err
    if (( queue_rc != 0 )); then
      trials_state=failed; trials_why="queue exit $queue_rc"
    else
      ran=$copies/trials-ran.txt
      : > $ran
      trial_args=(--cases $eval_dir/cases/open)
      [[ -f $eval_dir/labels.json ]] && trial_args+=(--labels $eval_dir/labels.json)
      trial_args+=(--model $model --sealed --until 07:20 --out $eval_dir/trials)
      for qline in ${(f)"$(<$copies/trial-queue.txt)"}; do
        # Only the lesson id is taken from the line; the spec path is built HERE (the scratch folder queue was given), so no path
        # from the line is ever used (and none is compared: node normalises paths, the shell does not). A bad id, or no spec file
        # for it, is refused.
        tid=${qline%% *}
        tspec=$copies/trials/$tid.json
        # RSI R1 Task 9 (E2): a variant measurement's id is the lesson id + "-v" (its spec names the night's variants folder);
        # queue prints them after every real one, so they run only once the real trials are done, inside the same deadline.
        # RSI R1 Task 12 (E1): or a lab candidate's id, c<n> (queue prints them first; their specs are built the same way).
        if [[ ! $tid =~ '^[dmc][1-9][0-9]{0,8}(-v)?$' || ! -f $tspec ]]; then say "trials: a queue line was refused"; continue; fi
        if ! trial_window $(clock_s); then say "trials: no more trials tonight (under 15 minutes before 07:30); the rest wait"; break; fi
        if [[ $lab_mode == serial && -n $lab_model ]] && ! before_lab_reserve $(clock_s); then
          say "trials: no new trial after 06:30 (the lab lane's slot tonight); the rest wait"; break
        fi
        mem_sample
        # Ruling F2: the runner's output into the scratch folder; its summary lines only reach the job log.
        run_child $trial_prog --trial $tspec $trial_args > $copies/trial-$tid.out 2> $copies/trial-$tid.err
        relay_trial_runner $copies/trial-$tid.err
        print -r -- "$tid $child_rc" >> $ran
        say "trial $tid: exit $child_rc"
        if (( child_rc == 6 )); then
          if [[ $tid == *-v ]]; then say "trials: cut at 07:20 in the variant trials"; else say "trials: cut at 07:20; $tid leads tomorrow"; fi
          break
        fi
        if (( child_rc == 3 || child_rc == 5 )); then say "trials: stopped, the agent is busy or unreadable"; break; fi
      done
      record_args=(record --eval-dir $eval_dir --night $night --ran $ran --entries $copies/entries.jsonl --now $(clock_s)000)
      [[ -f $copies/reports.json ]] && record_args+=(--reports $copies/reports.json)
      # RSI R1 final review (ruling F3): the alert ledger lives in the agent's store (a session document), so the store's read-only
      # copy above is the ledger's copy too; record reads it for the historian's quiet rule (none, or empty: no quiet proposal).
      [[ -s $copies/agent.sqlite ]] && record_args+=(--store $copies/agent.sqlite)
      run_child $tn_prog $record_args > $copies/trials.json 2> $copies/trials.err
      record_rc=$child_rc
      relay_trials $copies/trials.err
      if (( record_rc != 0 )); then trials_state=failed; trials_why="record exit $record_rc"
      else trials_state=ok; say "trials: $(head -c 300 $copies/trials.json | tr -d '\n')"; fi
    fi
  fi
fi

# ---- 6c. the lab lane: serial nights start it now; every night joins it before the line (RSI R1 Task 10) ----
if [[ $lab_mode == serial ]]; then lab_start_child; fi
lab_join
# RSI R1 final review (ruling F6): one best-effort unload of the lab model AND clef after the join (a child that was cut or KILLed
# never unloaded them, and the agent's Ollama keeps models loaded: OLLAMA_KEEP_ALIVE -1). Through the proxy with the LLM token the
# job already holds (lab.ts --unload, never curl); its one "lab:" line is relayed. A dry run runs only its stub (EVAL_UNLOAD_CMD).
if [[ $lab_started == yes && -n $lab_model ]]; then
  unload_prog=(node $here/lab.ts)
  if (( dry )); then unload_prog=(); [[ -n ${EVAL_UNLOAD_CMD:-} ]] && unload_prog=(${=EVAL_UNLOAD_CMD}); fi
  unload_args=(--unload $lab_model)
  [[ -n ${EVAL_CLEF_MODEL:-} ]] && unload_args+=(--unload $EVAL_CLEF_MODEL)
  if (( ${#unload_prog} )); then
    run_child $unload_prog $unload_args > /dev/null 2> $copies/unload.err
    relay_lab $copies/unload.err
  fi
fi
mem_sample
# RSI R1 Task 12: the peak of the readings after the lab child started only, and each lane's throughput figures.
lab_end_args=(lab-end --eval-dir $eval_dir --state $copies/lab-lane.json --mem ${mem_peak_lab:-unknown} --started $lab_started --now $(clock_s)000 $status_args
  --results $eval_dir/results --model $model --lab-s $lab_s --lab-out $copies/lab.out)
[[ -n ${base_from_s:-} ]] && lab_end_args+=(--base-from ${base_from_s}000 --base-s ${base_s:-0})
node $here/nightly.ts $lab_end_args > $copies/lab-clause.txt 2> $copies/lab-end.err || { say "lab lane: lab-end failed; no lab-lane clause"; : > $copies/lab-clause.txt; }
for m in ${(f)"$(<$copies/lab-end.err)"}; do say "$m"; done

# ---- 7. the LOG line ----
line_args=(--eval-dir $eval_dir --results $eval_dir/results --model $model --run-exit $run_rc --started ${start_s}000)
[[ -n $pv ]] && line_args+=(--pv $pv)
if (( intake_rc == 0 )); then line_args+=(--intake $copies/intake.json); else line_args+=(--intake-failed $intake_why); fi
if [[ $trials_state == ok ]]; then line_args+=(--trials $copies/trials.json); elif [[ $trials_state == failed ]]; then line_args+=(--trials-failed $trials_why); fi
[[ -s $copies/lab-clause.txt ]] && line_args+=(--lab-clause-file $copies/lab-clause.txt)
# RSI R1 Task 12 (E1): what the lab did tonight (or why it did not), and the copies the Monday success measure reads.
if [[ -n $lab_off_why ]]; then line_args+=(--lab-off $lab_off_why)
elif [[ $lab_started == yes ]]; then
  line_args+=(--lab-out $copies/lab.out)
  [[ -n $lab_rc && $lab_rc != 0 ]] && line_args+=(--lab-rc $lab_rc)
fi
line_args+=(--drafts $copies/drafts.jsonl --entries $copies/entries.jsonl)
# RSI R1 Task 13 (E5): the leave-one-out clause, from loo.ts's result file (written last) or the reason it did not run.
if [[ $loo_state == ran ]]; then line_args+=(--loo $eval_dir/loo/$night.json --night $night)
elif [[ $loo_state == off ]]; then line_args+=(--loo-off $loo_why); fi
if (( dry )); then
  line_args+=(--now ${now_s}000)
  [[ -n ${EVAL_STATUS_FILE:-} ]] && line_args+=(--status-file $EVAL_STATUS_FILE)
fi
text=$(node $here/nightly.ts line $line_args)
line_rc=$?
if (( line_rc != 0 )) || [[ -z $text ]]; then
  text="the summary step failed (exit $line_rc); run $run_rc; intake ${intake_why:-ok}."
fi
stamp_s=$(clock_s)
print -r -- "**$(date -r $stamp_s +%H:%M) Eval nightly** (eval job): $text" \
  | /usr/bin/python3 -I $mig/scripts/log-append.py $log_file $(date -r $stamp_s +%F)
log_rc=$?
(( log_rc == 0 )) || say "LOG.md line not written (log-append exit $log_rc)"

# ---- 8. the done marker, last ----
mkdir -p -m 700 $eval_dir/nightly
marker=$eval_dir/nightly/$(date -r $start_s +%F).done
print -r -- "run $run_rc intake ${intake_why:-ok} log $log_rc" > $marker.tmp && \mv -f $marker.tmp $marker
say "done (run $run_rc)"
exit 0
