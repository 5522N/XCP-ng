#!/bin/zsh
# eval-nightly-test.zsh: the nightly eval job's dry run (RSI R0 Task 9). Drives agent/eval/nightly.zsh with EVAL_DRYRUN=1, a
# scratch HOME, a scratch eval folder, a scratch LOG.md, a fixed clock and stub commands for the intake and run steps; the REAL
# promote and line steps (nightly.ts) and the REAL log-append.py. `security`, `docker`, `curl` and `launchctl` on PATH are stubs
# that record any call and fail: the test asserts none was called (no Keychain, no container, no network in a dry run).
# Never touches the live eval folder, LOG.md, the agent, the broker or the Keychain.
# Run: zsh projects/management-agent/agent/tests/eval-nightly-test.zsh   (PASS/FAIL per check; exit 1 on a failure)
#      EVAL_NIGHTLY_TMP=<dir> puts the scratch folder there (default: $TMPDIR).
emulate -L zsh
here=${0:A:h}
job=${here:h}/eval/nightly.zsh
fails=0
total=0
ok()  { total=$((total+1)); print -r -- "PASS  $1"; return 0 }
bad() { total=$((total+1)); fails=$((fails+1)); print -r -- "FAIL  $1${2:+: $2}"; return 0 }
t() { local name=$1; shift; if "$@"; then ok $name; else bad $name; fi }

S=$(mktemp -d ${EVAL_NIGHTLY_TMP:-${TMPDIR:-/tmp}}/eval-nightly-zsh-XXXXXX)
trap 'rm -rf -- $S' EXIT

# Stubs that must never run in a dry run: each records its name and fails.
mkdir -p $S/bin $S/home
for s in security docker curl launchctl; do
  print -r -- "#!/bin/zsh
print -r -- $s >> $S/forbidden-calls
exit 1" > $S/bin/$s
  chmod 755 $S/bin/$s
done
# The intake stub: records the step, whether promote's manifest was already written, and prints intake's JSON line.
print -r -- '#!/bin/zsh
e=no; [[ -n $(print -r -- $EVAL_DIR/epochs/*.json(N)) ]] && e=yes
print -r -- "intake epoch-before:$e" >> $STUB_ORDER
print -r -- "$*" > $STUB_ORDER.args
i=${@[(i)--store]}; [[ -s ${@[i+1]} ]] && print -r -- "store-copy:present" >> $STUB_ORDER.args
[[ -n ${STUB_INTAKE_FAIL:-} ]] && exit 3
print -r -- "{\"added\":3,\"sealed\":1,\"corrections\":0,\"skipped\":{},\"classes\":{\"world\":2,\"tape\":1},\"rated\":0}"' > $S/bin/stub-intake
# The run stub: records its arguments and writes a Summary v2 and two result lines for model test-model, prompt abcdefabcdef.
print -r -- '#!/bin/zsh
print -r -- "run $*" >> $STUB_ORDER
# RSI R1 final review (ruling F2): the umask the runner inherits (077: its output files in the scratch folder are mode 600) and,
# with STUB_NOISY, what run.ts prints: a per-run line naming a case (sealed in name), a world warning naming a sealed case, the
# plan line and the block summary, plus a line on stdout. Only the summaries may reach the job log.
print -r -- "$(umask)" > $STUB_ORDER.run-umask
if [[ -n ${STUB_NOISY:-} ]]; then
  print -u2 -r -- "eval: 4 run(s) to do for test-model, prompt version abcdefabcdef, epoch 2026-12-21, block 1 of 5 run(s) per case"
  print -u2 -r -- "eval: s-sealed-9 run 1: FAIL (expected, 3 calls, 0 unmatched, 0 ungrounded)"
  print -u2 -r -- "eval: world snapshot of case s-sealed-9 does not load"
  print -u2 -r -- "eval: block 1: open 75.0 % over 20 reviewed case(s) [60.0, 90.0], sealed: too few sealed cases (3)"
  print -r -- "stdout s-sealed-9"
fi
if [[ -n ${STUB_RUN_SLEEP:-} ]]; then print -r -- $$ > $STUB_ORDER.pid; sleep $STUB_RUN_SLEEP; fi
[[ -n ${STUB_RUN_MARK_END:-} ]] && print -r -- "run-end" >> $STUB_ORDER
mkdir -p $EVAL_DIR/results
ep=$(ls $EVAL_DIR/epochs 2>/dev/null | sort | tail -1); ep=${ep%.json}; [[ -z $ep ]] && ep=2026-12-21
at=$(date -u -r $EVAL_NOW_S +%Y-%m-%dT%H:%M:%S.000Z)
print -r -- "{\"version\":2,\"block\":1,\"runs\":5,\"complete\":true,\"at\":\"$at\",\"open\":{\"n\":20,\"mean\":0.75,\"lo\":0.6,\"hi\":0.9},\"sealed\":{\"tooFew\":true,\"n\":3},\"delegated\":{\"agreement\":null,\"counted\":true}}" > $EVAL_DIR/results/test-model__abcdefabcdef__e$ep.summary.json
print -r -- "{\"id\":\"a\",\"run\":1,\"class\":\"world\",\"sources\":{\"world\":9,\"none\":1}}" > $EVAL_DIR/results/test-model__abcdefabcdef__e$ep.jsonl
print -r -- "{\"id\":\"b\",\"run\":2,\"class\":\"tape\",\"sources\":{\"tape\":3,\"none\":1}}" >> $EVAL_DIR/results/test-model__abcdefabcdef__e$ep.jsonl
exit ${STUB_RUN_EXIT:-0}' > $S/bin/stub-run
# RSI R1 Task 4: the trial-step stub (EVAL_TRIALS_CMD): every call of the step comes here with its real arguments. `queue` prints
# two good run lines and two hostile ones (a path outside the specs folder, a bad id) that the driver must refuse; `--trial <spec>`
# exits 6 for the lesson named in STUB_TRIAL_CUT; `record` prints the counts line. Each call is recorded in order.
print -r -- '#!/bin/zsh
case $1 in
  queue)
    print -r -- "trials-queue" >> $STUB_ORDER
    print -r -- "$*" > $STUB_ORDER.queue-args
    i=${@[(i)--drafts]}; [[ -s ${@[i+1]} ]] && print -r -- "drafts-copy:present" >> $STUB_ORDER.queue-args
    i=${@[(i)--specs]}; sp=${@[i+1]}
    [[ -n ${STUB_QUEUE_FAIL:-} ]] && exit 4
    : > $sp/d1.json; : > $sp/m3.json
    # RSI R1 Task 12 (E1): with STUB_LAB_CAND set, a lab candidate ("c<n>") leads the queue, as trials-night.ts prints it.
    if [[ -n ${STUB_LAB_CAND:-} ]]; then : > $sp/c7.json; print -r -- "c7 $sp/c7.json"; fi
    print -r -- "d1 $sp/d1.json"
    print -r -- "../evil $sp/../evil.json"
    print -r -- "m2 /etc/passwd"
    print -r -- "m3 $sp/m3.json"
    # RSI R1 Task 9 (E2): with STUB_VARIANTS set, a variant measurement line ("<id>-v") comes last, as trials-night.ts prints it.
    if [[ -n ${STUB_VARIANTS:-} ]]; then : > $sp/d1-v.json; print -r -- "d1-v $sp/d1-v.json"; fi
    print -u2 -r -- "trials queue: 3 lessons, 2 to run (2 measurements), 1 untested (no trial case), 0 suspended" ;;
  --trial)
    id=${2:t:r}
    print -r -- "trial $id" >> $STUB_ORDER
    print -r -- "$*" >> $STUB_ORDER.trial-args
    # Ruling F2: with STUB_NOISY, the per-run lines of the runner (a sealed one, unnamed, and an open one), a world warning naming a
    # sealed case, and the plan and verdict lines of the trial (summaries: the only ones the job log may carry).
    if [[ -n ${STUB_NOISY:-} ]]; then
      print -u2 -r -- "eval: trial $id (draft) night 2026-12-21: 2 case(s) x 5 run(s) x 2 variants for test-model, prompt version abcdefabcdef, epoch 2026-12-21"
      print -u2 -r -- "eval: trial $id: a sealed case (with) run 2: FAIL, floors: 1"
      print -u2 -r -- "eval: trial $id: o-77 (without) run 1: pass"
      print -u2 -r -- "eval: world snapshot of case s-sealed-9 does not load"
      print -u2 -r -- "eval: trial $id: helps; open +0.40 over 1 case(s); sealed too few (1)"
      print -r -- "stdout s-sealed-9"
    fi
    [[ $id == ${STUB_TRIAL_CUT:-none} ]] && exit 6
    exit 0 ;;
  record)
    print -r -- "trials-record" >> $STUB_ORDER
    print -r -- "$*" > $STUB_ORDER.record-args
    i=${@[(i)--ran]}; cat ${@[i+1]} > $STUB_ORDER.ran
    print -r -- "{\"lessons\":2,\"helps\":1,\"hurts\":0,\"untested\":1,\"suspended\":0,\"pending\":1}" ;;
  *) exit 9 ;;
esac' > $S/bin/stub-trials
# RSI R1 Task 13 (E5): the leave-one-out stub writes a result file as loo.ts does (unless STUB_LOO_NOFILE), one own stderr line and
# one foreign line (only the own one may reach the job log).
print -r -- '#!/bin/zsh
print -r -- "loo $*" >> $STUB_ORDER
i=${@[(i)--night]}; nt=${@[i+1]}
i=${@[(i)--eval-dir]}; ed=${@[i+1]}
if [[ -z ${STUB_LOO_NOFILE:-} ]]; then
  mkdir -p -m 700 $ed/loo
  print -r -- "{\"version\":1,\"night\":\"$nt\",\"status\":\"ok\",\"why\":\"case web-01 text\",\"cases\":3,\"pairs\":[{\"interacting\":true}],\"interacting\":[\"m1+m2\"]}" > $ed/loo/$nt.json
fi
print -u2 -r -- "loo: done: stub"
print -u2 -r -- "eval: case web-01 said something"
exit 0' > $S/bin/stub-loo
# RSI R1 Task 10 (E3): the lab-lane stub (EVAL_LAB_CMD). It records its pid and arguments; with STUB_LAB_WAIT_RUN it waits for the
# run stub's pid file and records whether that run is STILL RUNNING when the lab child runs (overlap, not only order); with
# STUB_LAB_MEM it raises the memory stub's reading (a lab model loading); it prints one own line and one foreign line on stderr
# (only the own one may reach the job log); STUB_LAB_SLEEP keeps it running.
print -r -- '#!/bin/zsh
print -r -- $$ > $STUB_ORDER.labpid
print -r -- "$*" > $STUB_ORDER.lab-args
alive=none
if [[ -n ${STUB_LAB_WAIT_RUN:-} ]]; then
  for i in {1..50}; do [[ -s $STUB_ORDER.pid ]] && break; sleep 0.1; done
  if [[ -s $STUB_ORDER.pid ]] && kill -0 $(cat $STUB_ORDER.pid) 2>/dev/null; then alive=yes; else alive=no; fi
fi
print -r -- "lab run-alive:$alive" >> $STUB_ORDER
# STUB_LAB_MEM_DELAY: the rise comes that many seconds after the start (a model load), so no reading at the start catches it.
[[ -n ${STUB_LAB_MEM_DELAY:-} ]] && sleep $STUB_LAB_MEM_DELAY
[[ -n ${STUB_MEM_FILE:-} && -n ${STUB_LAB_MEM:-} ]] && print -r -- $STUB_LAB_MEM > $STUB_MEM_FILE
# A transient peak: held for STUB_LAB_MEM_HOLD seconds, then back to STUB_LAB_MEM_AFTER (the model unloaded) before the run ends.
if [[ -n ${STUB_LAB_MEM_AFTER:-} ]]; then sleep ${STUB_LAB_MEM_HOLD:-1}; print -r -- $STUB_LAB_MEM_AFTER > $STUB_MEM_FILE; fi
print -u2 -r -- "lab: stub ran"
print -u2 -r -- "case web-01 said something"
# RSI R1 Task 12: STUB_LAB_IGNORE_TERM makes the stub ignore TERM (a hung model call), so only KILL ends it.
[[ -n ${STUB_LAB_IGNORE_TERM:-} ]] && trap "" TERM
if [[ -n ${STUB_LAB_SLEEP:-} ]]; then for i in {1..$STUB_LAB_SLEEP}; do sleep 1; done; fi
print -r -- done > $STUB_ORDER.lab-exit
exit 0' > $S/bin/stub-lab
# The memory stub (EVAL_MEM_CMD): the reading in STUB_MEM_FILE, else STUB_MEM, else nothing (= unknown).
print -r -- '#!/bin/zsh
if [[ -n ${STUB_MEM_FILE:-} ]]; then cat $STUB_MEM_FILE; else print -r -- ${STUB_MEM:-}; fi' > $S/bin/stub-mem
# RSI R1 final review (ruling F6): the unload stub (EVAL_UNLOAD_CMD) records its arguments in order and prints one own line.
print -r -- '#!/bin/zsh
print -r -- "unload $*" >> $STUB_ORDER
print -u2 -r -- "lab: unload asked for 2 model(s), 2 answered"' > $S/bin/stub-unload
chmod 755 $S/bin/stub-unload
chmod 755 $S/bin/stub-intake $S/bin/stub-run $S/bin/stub-trials $S/bin/stub-loo $S/bin/stub-lab $S/bin/stub-mem
print -r -- '{"busy":false,"speed":{"owner":{"n":9,"p50_s":4,"p90_s":12.5},"triage":{"n":3,"p50_s":20,"p90_s":40}}}' > $S/status.json

ts() { date -j -f '%Y-%m-%d %H:%M' "$1" +%s }
MON_0200=$(ts '2026-12-21 02:00')
TUE_0200=$(ts '2026-12-22 02:00')
MON_0810=$(ts '2026-12-21 08:10')
MON_0725=$(ts '2026-12-21 07:25')
MON_0716=$(ts '2026-12-21 07:16')
SAT_0200=$(ts '2026-12-19 02:00')
MON_0635=$(ts '2026-12-21 06:35')

# A fresh scenario: its own eval folder (mode 700), LOG.md with one earlier entry, order file.
n=0
fresh() {
  n=$((n+1))
  E=$S/eval-$n; L=$S/LOG-$n.md; O=$S/order-$n
  mkdir -p -m 700 $E
  print -r -- "# LOG
## 2026-12-21

**00:10 Earlier** (someone): an earlier entry." > $L
  : > $O
  rm -f $S/forbidden-calls
}
# Run the job in a dry run with the scenario's paths; extra NAME=value words go before it.
job_run() {
  env -i PATH=$S/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME=$S/home TMPDIR=$S \
    EVAL_DRYRUN=1 EVAL_DIR=$E EVAL_LOG_FILE=$L EVAL_MODEL=test-model EVAL_PV=abcdefabcdef EVAL_STATUS_FILE=$S/status.json \
    EVAL_INTAKE_CMD=$S/bin/stub-intake EVAL_RUN_CMD=$S/bin/stub-run STUB_ORDER=$O "$@" zsh $job > $S/out-$n 2>&1
}
lines_of() { grep -c 'Eval nightly\*\*' $L }
the_line() { grep 'Eval nightly\*\*' $L }
no_forbidden() { [[ ! -e $S/forbidden-calls ]] }

t "zsh -n nightly.zsh" zsh -n $job

# 1. A Monday night: promote, intake, run, line, marker, in that order.
fresh
job_run EVAL_NOW_S=$MON_0200
rc=$?
t "Monday: exit 0" [ $rc = 0 ]
t "Monday: promote wrote the epoch manifest before intake ran" grep -q '^intake epoch-before:yes$' $O
t "Monday: run.sh given the live arguments (cases/open, no labels file yet, the nightly's flags)" grep -qx "run --cases $E/cases/open --model test-model --runs 5 --sealed --until 07:30 --resume" $O
t "Monday: intake before run" [ "$(cut -d' ' -f1 $O | tr '\n' ' ')" = "intake run " ]
t "Monday: exactly one LOG line" [ "$(lines_of)" = 1 ]
expect='**02:00 Eval nightly** (eval job): epoch 2026-12-21, block 1 complete; open 0.75 [0.60–0.90] n=20; sealed too few (n=3); unanswered world 10.0 %, tape 25.0 %; new cases 3, queue 0, spot-checks due 0; delegated labels counted; lab: off (no usable lab model pin); live p90 owner 12.5 s, triage 40 s.'
if [[ "$(the_line)" == "$expect" ]]; then ok "Monday: the line in the brief's format"; else bad "Monday: the line in the brief's format" "$(the_line)"; fi
t "Monday: the line sits under its day, after the earlier entry" [ "$(grep -n 'Eval nightly' $L | cut -d: -f1)" -gt "$(grep -n 'Earlier' $L | cut -d: -f1)" ]
t "Monday: the done marker exists, last" [ -f $E/nightly/2026-12-21.done ]
t "Monday: the marker holds the run's exit" grep -q '^run 0 intake ok log 0$' $E/nightly/2026-12-21.done
t "Monday: the lock is gone" [ ! -e $E/.nightly.lock ]
t "Monday: no scratch copies left" [ -z "$(print -r -- $E/.nightly-*(N))" ]
t "Monday: no Keychain, docker, curl or launchctl call" no_forbidden

# 1b. With a labels file in the eval folder, run.sh is also given --labels.
fresh
print -r -- '[]' > $E/labels.json
job_run EVAL_NOW_S=$MON_0200
t "labels.json present: run.sh given --cases and --labels" grep -qx "run --cases $E/cases/open --labels $E/labels.json --model test-model --runs 5 --sealed --until 07:30 --resume" $O

# 1c. A caller's exported tokens never reach a dry run's children: without env -i and without a status file, the line step must
# not ask the agent (a recording server stands in for it at AGENT_URL).
fresh
node -e '
const http=require("http"),fs=require("fs"); const hits=process.argv[1], portf=process.argv[2];
const srv=http.createServer((q,r)=>{fs.appendFileSync(hits,q.url+"\n"); r.end("{}");}).listen(0,"127.0.0.1",()=>fs.writeFileSync(portf,String(srv.address().port)));
setTimeout(()=>process.exit(0),20000);' $S/hits $S/port &
srvpid=$!
for i in {1..50}; do [[ -s $S/port ]] && break; sleep 0.1; done
( export AGENT_API_TOKEN=leak-test AGENT_LLM_TOKEN=leak-test AGENT_URL=http://127.0.0.1:$(cat $S/port) PATH=$S/bin:$PATH HOME=$S/home \
    EVAL_DRYRUN=1 EVAL_DIR=$E EVAL_LOG_FILE=$L EVAL_MODEL=test-model EVAL_PV=abcdefabcdef EVAL_INTAKE_CMD=$S/bin/stub-intake \
    EVAL_RUN_CMD=$S/bin/stub-run STUB_ORDER=$O EVAL_NOW_S=$MON_0200
  zsh $job > $S/out-leak 2>&1 )
kill $srvpid 2>/dev/null; wait $srvpid 2>/dev/null
t "exported tokens: the dry run never asked the agent" [ ! -s $S/hits ]
t "exported tokens: the line says the live figures are unavailable" grep -q 'live p90 unavailable\.$' $L

# 2. eval/OFF: nothing at all.
fresh
touch $E/OFF
cp $L $S/before
job_run EVAL_NOW_S=$MON_0200
rc=$?
t "OFF: exit 0" [ $rc = 0 ]
t "OFF: LOG.md unchanged" cmp -s $L $S/before
t "OFF: no step ran" [ ! -s $O ]
t "OFF: no manifest, no marker" [ ! -e $E/epochs -a ! -e $E/nightly ]
t "OFF: no forbidden call" no_forbidden

# 3. A failing intake: the baseline still runs and the line names the failure.
fresh
job_run EVAL_NOW_S=$MON_0200 STUB_INTAKE_FAIL=1
t "failed intake: run.sh still called" grep -q '^run ' $O
t "failed intake: the line names it" grep -q 'new cases: intake failed (exit 3), queue 0' $L
t "failed intake: one line" [ "$(lines_of)" = 1 ]
t "failed intake: marker says so" grep -q 'intake exit 3' $E/nightly/2026-12-21.done

# 4. Fired late (a missed 01:00 at an 08:10 wake): intake yes, run no.
fresh
job_run EVAL_NOW_S=$MON_0810
t "late start: intake ran" grep -q '^intake' $O
t "late start: run.sh NOT called" [ -z "$(grep '^run ' $O)" ]
t "late start: the line says skipped" grep -q '(run skipped: started after 07:30)' $L
t "late start: the job log says skipped" grep -q 'skipped: started after 07:30' $S/out-$n
t "late start: one line" [ "$(lines_of)" = 1 ]

# 4b. Under 10 minutes before 07:30: no run (run.ts's deadline could roll to tomorrow), but clef may still be used by intake.
fresh
job_run EVAL_NOW_S=$MON_0725
t "07:25: run.sh NOT called" [ -z "$(grep '^run ' $O)" ]
t "07:25: the line says why" grep -q '(run skipped: under 10 minutes before 07:30)' $L

# 5. A Tuesday on a fresh folder: no epoch is promoted (Mondays only).
fresh
job_run EVAL_NOW_S=$TUE_0200
t "Tuesday: no manifest written" [ ! -e $E/epochs ]
t "Tuesday: the run still runs" grep -q '^run ' $O

# 6. A cut night (exit 6) is named, and the job itself still ends 0 with its line and marker.
fresh
job_run EVAL_NOW_S=$MON_0200 STUB_RUN_EXIT=6
rc=$?
t "cut night: exit 0" [ $rc = 0 ]
t "cut night: the line says run cut at 07:30" grep -q 'block 1 complete (run cut at 07:30)' $L
t "cut night: marker run 6" grep -q '^run 6 ' $E/nightly/2026-12-21.done

# 7. The lock: held by a live process = exit 75 and nothing done; a dead holder's lock is taken over.
fresh
mkdir -m 700 $E/.nightly.lock && print -r -- $$ > $E/.nightly.lock/pid
job_run EVAL_NOW_S=$MON_0200
rc=$?
t "lock held: exit 75" [ $rc = 75 ]
t "lock held: no step, no line" [ ! -s $O -a "$(lines_of)" = 0 ]
t "lock held: the holder's lock is left alone" [ "$(cat $E/.nightly.lock/pid)" = "$$" ]
rm -rf -- $E/.nightly.lock
fresh
mkdir -m 700 $E/.nightly.lock && print -r -- $$ > $E/.nightly.lock/pid && touch -t 202001010000 $E/.nightly.lock
job_run EVAL_NOW_S=$MON_0200
t "a lock older than 8 h is stale even when its pid lives (pid reuse)" [ "$(lines_of)" = 1 ]
fresh
mkdir -m 700 $E/.nightly.lock && print -r -- 999999 > $E/.nightly.lock/pid
job_run EVAL_NOW_S=$MON_0200
t "stale lock: taken over, the night runs" [ "$(lines_of)" = 1 ]
t "stale lock: said in the job log" grep -q 'taking over a stale lock (pid 999999,' $S/out-$n

# 7b. TERM while the run is in hand: passed on to the child, which ends; no line, no marker, the lock freed after the child.
fresh
env -i PATH=$S/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME=$S/home TMPDIR=$S \
  EVAL_DRYRUN=1 EVAL_DIR=$E EVAL_LOG_FILE=$L EVAL_MODEL=test-model EVAL_PV=abcdefabcdef EVAL_STATUS_FILE=$S/status.json \
  EVAL_INTAKE_CMD=$S/bin/stub-intake EVAL_RUN_CMD=$S/bin/stub-run STUB_ORDER=$O STUB_RUN_SLEEP=30 EVAL_NOW_S=$MON_0200 zsh $job > $S/out-term 2>&1 &
jp=$!
for i in {1..100}; do [[ -s $O.pid ]] && break; sleep 0.1; done
kill -TERM $jp
wait $jp
rc=$?
t "TERM: the job exits 143" [ $rc = 143 ]
sleep 0.3
child_gone() { [[ -s $O.pid ]] && ! kill -0 $(cat $O.pid) 2>/dev/null }
t "TERM: the run child was ended" child_gone
t "TERM: the lock is gone" [ ! -e $E/.nightly.lock ]
t "TERM: no LOG line, no marker" [ "$(lines_of)" = 0 -a ! -e $E/nightly ]

# 8. The eval folder must be mode 700.
fresh
chmod 755 $E
job_run EVAL_NOW_S=$MON_0200
rc=$?
t "mode 755: refused, nothing done" [ $rc = 1 -a ! -s $O -a "$(lines_of)" = 0 ]

# 9. A dry run without scratch paths refuses (it never falls back to the live folder or LOG.md).
env -i PATH=$S/bin:/usr/bin:/bin HOME=$S/home EVAL_DRYRUN=1 zsh $job > $S/out-nopaths 2>&1
rc=$?
t "dry run without EVAL_DIR/EVAL_LOG_FILE: exit 64" [ $rc = 64 ]
t "dry run without paths: no home eval folder made" [ ! -e $S/home/.local ]

# RSI R1 Task 11 (E1): the lab model's pin in the scratch HOME (what lab-select.ts chose and model-digest.py recorded at deploy);
# the nightly reads only its "model" for the lab child. Written only after section 9 (which checks that a dry run without paths makes nothing
# under HOME/.local); sections 1-8 run without it (lab work off, one line). Section 12b removes and breaks it.
labpin=$S/home/.local/share/vmh000-xcpng/agent-llm-lab.json
mkdir -p ${labpin:h}
print -r -- '{"model": "lab-test:32b", "manifest_sha256": "0000000000000000000000000000000000000000000000000000000000000000", "recorded_at": "2026-12-15T12:00:00"}' > $labpin

# 9b. The copy code against a stub docker (EVAL_DOCKER): the store with its -wal, explanations, and the world snapshots by NAME
# (only safe, new names; mode 600); the memory copy and the pinned clef model from HOME; --clef handed to intake in the window.
mkdir -p $S/ctr/world $S/home/.local/share/vmh000-xcpng/memory
print -r -- store > $S/ctr/agent.sqlite; print -r -- wal > $S/ctr/agent.sqlite-wal; print -r -- '{}' > $S/ctr/explanations.json
for w in sub-1.json.gz sub-2.json.gz; do print -r -- snap > $S/ctr/world/$w; done
print -r -- '{"id":"m1"}' > $S/home/.local/share/vmh000-xcpng/memory/entries.jsonl
print -r -- '{"model": "clef-test:9b"}' > $S/home/.local/share/vmh000-xcpng/agent-llm-judge.json
# The stub docker: `cp vmh000-agent:/data/<x> <dest>` copies from $S/ctr; `exec vmh000-agent ls /data/world` lists the names plus
# hostile ones that must be refused. STUB_DOCKER_FAIL_STORE makes the store copy fail.
print -r -- '#!/bin/zsh
print -r -- "docker $*" >> $STUB_ORDER.docker
if [[ $1 == exec ]]; then print -l sub-1.json.gz sub-2.json.gz ../evil.json.gz .hidden.json.gz "a b.json.gz" notes.txt; exit 0; fi
if [[ $1 == cp ]]; then
  src=${2#vmh000-agent:/data/}
  [[ $src == agent.sqlite && -n ${STUB_DOCKER_FAIL_STORE:-} ]] && exit 1
  [[ -e $STUB_CTR/$src ]] || exit 1
  cp $STUB_CTR/$src $3; exit $?
fi
exit 1' > $S/fake-docker
chmod 755 $S/fake-docker
fresh
mkdir -p -m 700 $E/world && print -r -- old > $E/world/sub-2.json.gz
job_run EVAL_NOW_S=$MON_0200 EVAL_DOCKER=$S/fake-docker STUB_CTR=$S/ctr
t "copies: the store copy was there when intake ran" grep -q '^store-copy:present$' $O.args
t "copies: intake got --clef inside the window (pinned model from HOME)" grep -q -- '--clef' $O.args
t "copies: only the new safe snapshot name was copied" [ "$(cat $E/world/sub-1.json.gz)" = snap -a "$(cat $E/world/sub-2.json.gz)" = old -a ! -e $E/evil.json.gz -a ! -e $E/world/.hidden.json.gz ]
t "copies: hostile names never reached docker cp" [ -z "$(grep -E 'cp .*(evil|hidden|a b)' $O.docker)" ]
t "copies: snapshot mode 600" [ "$(/usr/bin/stat -f %Lp $E/world/sub-1.json.gz)" = 600 ]
t "copies: the job log counts one snapshot" grep -q 'world snapshots copied: 1' $S/out-$n
t "copies: scratch copies removed at the end" [ -z "$(print -r -- $E/.nightly-*(N))" ]
t "copies: no forbidden call" no_forbidden
fresh
job_run EVAL_NOW_S=$MON_0810 EVAL_DOCKER=$S/fake-docker STUB_CTR=$S/ctr
t "copies after 07:30: no --clef handed to intake" [ -z "$(grep -- '--clef' $O.args)" ]
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_DOCKER=$S/fake-docker STUB_CTR=$S/ctr STUB_DOCKER_FAIL_STORE=1
store_failed() { [[ ! -e $O.args ]] && grep -q '^run ' $O && grep -q 'new cases: intake failed (store copy failed)' $L }
t "store copy failed: intake not run, baseline runs, line names it" store_failed

# 11. RSI R1 Task 4: the trial step. The memory drafts the broker keeps beside its entries (a copy goes to queue).
mkdir -p $S/home/.local/share/vmh000-xcpng/memory
print -r -- '{"id":"d1"}' > $S/home/.local/share/vmh000-xcpng/memory/drafts.jsonl
order_is() { [[ "$(cut -d' ' -f1 $O | tr '\n' ' ')" == "$1" ]] }
# Checks of two conditions are functions, so BOTH count for the PASS (a `t ... && cond` would ignore the second).
no_trials_seen() { [[ -z "$(grep trials $O)" ]] && ! grep -q 'trials' $L }
queue_failed() { order_is "intake run trials-queue " && grep -q '; trials failed (queue exit 4); lab: off (no LLM or agent token); live p90' $L }
loo_instead() { order_is "intake run loo " && grep -qE "^loo --eval-dir $E --night 2026-12-19 --model test-model --until 07:20 --entries $E/\.nightly-[A-Za-z0-9]+/entries\.jsonl --drafts $E/\.nightly-[A-Za-z0-9]+/drafts\.jsonl --pv abcdefabcdef\$" $O }
loo_clause() { grep -q '; delegated labels counted; Interacting lessons: m1+m2 (leave-one-out over 3 cases, 1 pair judged); lab: ' $L && ! grep -q 'web-01' $L }
loo_relay() { grep -q 'loo: done: stub' $S/out-$n && grep -q 'loo: 1 other message line(s) withheld' $S/out-$n && ! grep -q 'web-01' $S/out-$n }
one_line_no_clause() { [[ "$(lines_of)" == 1 ]] && ! grep -q 'trials' $L }
loo_placeholder() { order_is "intake run " && grep -q 'leave-one-out skipped: dry run without EVAL_LOO_CMD' $S/out-$n && grep -q '; Interacting lessons: not run (dry run); ' $L }
trials_not_loo() { grep -q '^trials-queue$' $O && ! grep -q '^loo' $O }
bad_exp_once() { [[ "$(grep -c 'every experiment is off' $S/out-$n)" == 1 ]] && grep -q '^trials-queue$' $O }
no_reports() { grep -q 'no reports copy' $S/out-$n && ! grep -q -- '--reports' $O.record-args }
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials
t "trials: queue, then each lesson, then record, after the baseline run" order_is "intake run trials-queue trial trial trials-record "
t "trials: queue given the copies, the night (the marker's date), the model and the prompt version" \
  grep -qE -- "^queue --eval-dir $E --drafts $E/\.nightly-[A-Za-z0-9]+/drafts\.jsonl --entries $E/\.nightly-[A-Za-z0-9]+/entries\.jsonl --night 2026-12-21 --model test-model --specs $E/\.nightly-[A-Za-z0-9]+/trials --now ${MON_0200}000 --pv abcdefabcdef( --clef)?\$" $O.queue-args
qclef=0; iclef=0
grep -q -- ' --clef$' $O.queue-args && qclef=1
grep -q -- '--clef' $O.args && iclef=1
t "trials: queue is handed --clef exactly when intake is (E4, RSI R1: the same clef switch)" [ $qclef = $iclef ]
t "trials: the drafts copy was there when queue ran" grep -q '^drafts-copy:present$' $O.queue-args
t "trials: each lesson runs with --until 07:20 (the 10-minute margin), its own spec, sealed cases and the trials folder" \
  grep -qE -- "^--trial $E/\.nightly-[A-Za-z0-9]+/trials/d1\.json --cases $E/cases/open --model test-model --sealed --until 07:20 --out $E/trials\$" $O.trial-args
t "trials: hostile queue lines never reach the runner" [ "$(grep -c '^trial ' $O)" = 2 -a -z "$(grep -E 'evil|passwd' $O.trial-args)" ]
t "trials: the refusals are said in the job log" [ "$(grep -c 'a queue line was refused' $S/out-$n)" = 2 ]
t "trials: record told each lesson's exit" [ "$(cat $O.ran)" = $'d1 0\nm3 0' ]
# RSI R1 Task 12: the real lab program ran after the trials (a dry run has no tokens: it says so, and the line says lab work was off).
t "trials: the LOG line carries the clause before the speed figures" grep -q '; delegated labels counted; trials: 2 lessons (1 helps, 0 hurts, 1 untested), 0 suspended; lab: off (no LLM or agent token); live p90 owner 12.5 s, triage 40 s\.$' $L
t "trials: one LOG line, the marker after it" [ "$(lines_of)" = 1 -a -f $E/nightly/2026-12-21.done ]
t "trials: no forbidden call" no_forbidden

# RSI R1 final review (ruling F2): the runner's output (baseline and trials) goes to the scratch folder; the job log carries only
# the one-line summaries, never a sealed case id, a per-run line or a world warning; the runner runs under umask 077.
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_NOISY=1
f2_no_sealed() { ! grep -q 's-sealed-9' $S/out-$n && ! grep -q 's-sealed-9' $L && ! grep -q 'a sealed case' $S/out-$n && ! grep -q 'o-77' $S/out-$n }
f2_summaries() { grep -q 'nightly: eval: 4 run(s) to do for test-model' $S/out-$n && grep -q 'nightly: eval: block 1: open 75.0 %' $S/out-$n \
  && [ "$(grep -c 'nightly: eval: trial d1: helps; open' $S/out-$n)" = 1 ] && [ "$(grep -c 'nightly: eval: trial m3 (draft) night' $S/out-$n)" = 1 ] }
f2_withheld() { grep -q 'run: 2 other runner line(s) withheld (they may name cases)' $S/out-$n && [ "$(grep -c 'trials: 3 other runner line(s) withheld' $S/out-$n)" = 2 ] }
t "F2: no sealed case id, sealed per-run line, open per-run line or world warning reaches the job log or LOG.md" f2_no_sealed
t "F2: the baseline's and each trial's summary lines are relayed" f2_summaries
t "F2: the other runner lines are counted as withheld" f2_withheld
t "F2: the runner runs under umask 077 (its output files are mode 600)" [ "$(cat $O.run-umask)" = 077 ]
t "F2: the scratch folder with the runner's output is removed at the end" [ -z "$(print -r -- $E/.nightly-*(N))" ]

fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_TRIAL_CUT=d1
t "trials cut at 07:20 (exit 6): the next lesson is not started, record still runs" order_is "intake run trials-queue trial trials-record "
t "trials cut: record told the cut lesson's exit 6" [ "$(cat $O.ran)" = "d1 6" ]
t "trials cut: the job log says it leads tomorrow" grep -q 'trials: cut at 07:20; d1 leads tomorrow' $S/out-$n

# RSI R1 Task 9 (E2): a variant measurement line runs after every real one, in the same loop, and record hears its exit apart.
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_VARIANTS=1
t "variants (E2): the '-v' line runs last, after every real trial, with its own spec" order_is "intake run trials-queue trial trial trial trials-record "
t "variants (E2): the runner gets the variant spec (built from the id, never the line's path)" grep -qE -- "^--trial $E/\.nightly-[A-Za-z0-9]+/trials/d1-v\.json --cases " $O.trial-args
t "variants (E2): record told each exit, the variant's under its own id" [ "$(cat $O.ran)" = $'d1 0\nm3 0\nd1-v 0' ]
# RSI R1 Task 12 (E1): a lab candidate's queue line (c<n>) is run first, with its spec built from the id, and record hears its exit.
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_LAB_CAND=1
t "lab candidate (E1): the c<n> line is run, first, never refused" [ "$(cat $O.ran)" = $'c7 0\nd1 0\nm3 0' ] && [ "$(grep -c 'a queue line was refused' $S/out-$n)" = 2 ]
t "lab candidate (E1): the runner gets the candidate's spec built from its id" grep -qE -- "^--trial $E/\.nightly-[A-Za-z0-9]+/trials/c7\.json --cases " $O.trial-args
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_VARIANTS=1 STUB_TRIAL_CUT=d1-v
t "variants (E2): a variant trial cut at 07:20 says so without a lead, and record still runs" grep -q 'trials: cut at 07:20 in the variant trials' $S/out-$n
t "variants (E2): the cut variant's exit reaches record" [ "$(tail -1 $O.ran)" = "d1-v 6" ]

fresh
mkdir -p -m 700 $E/trials && print -r -- sentinel > $E/trials/latest.json
job_run EVAL_NOW_S=$MON_0810 EVAL_TRIALS_CMD=$S/bin/stub-trials
t "trials: skipped when the baseline was skipped late (no queue, no clause)" no_trials_seen
t "trials skipped: latest.json is left as it was" [ "$(cat $E/trials/latest.json)" = sentinel ]

fresh
job_run EVAL_NOW_S=$MON_0716 EVAL_TRIALS_CMD=$S/bin/stub-trials
t "07:16: the baseline still starts, but no trial (a 07:20 deadline must not roll over)" order_is "intake run "
t "07:16: the job log says why" grep -q 'trials skipped: under 15 minutes before 07:30' $S/out-$n

fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_RUN_EXIT=2
t "a baseline that did not end (exit 2): no trials" order_is "intake run "

fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_RUN_EXIT=6
t "a baseline cut by its own deadline (exit 6): the trial step may follow" grep -q '^trials-queue$' $O

fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials STUB_QUEUE_FAIL=1
t "a failed queue: no lesson, no record, the LOG line names it" queue_failed
t "a failed queue: the marker is still written" [ -f $E/nightly/2026-12-21.done ]

fresh
job_run EVAL_NOW_S=$SAT_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_LOO_CMD=$S/bin/stub-loo
t "Saturday: the leave-one-out hook runs instead of the trials, with the copies and the prompt version" loo_instead
t "Saturday: no trials clause in the LOG line" one_line_no_clause
t "Saturday (E5): the LOG line names the interacting lessons from the result file, by id only (its free text never copied)" loo_clause
t "Saturday (E5): only the program's own lines reach the job log; a foreign line is withheld and counted" loo_relay
fresh
job_run EVAL_NOW_S=$SAT_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_LOO_CMD=$S/bin/stub-loo STUB_LOO_NOFILE=1
t "Saturday (E5): no result file: the LOG line says so" grep -q '; Interacting lessons: no result (leave-one-out wrote none); ' $L
fresh
job_run EVAL_NOW_S=$SAT_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_LOO_CMD=$S/bin/stub-loo STUB_RUN_EXIT=2
loo_not_run() { [[ -z "$(grep '^loo' $O)" ]] && grep -q '; Interacting lessons: not run (the baseline did not end); ' $L }
t "Saturday (E5): a baseline that did not end: no leave-one-out, and the LOG line says why" loo_not_run
fresh
job_run EVAL_NOW_S=$SAT_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials
t "Saturday in a dry run without EVAL_LOO_CMD: the real program never runs, and the line says so" loo_placeholder
fresh
print -r -- '{"e5": false}' > $E/experiments.json
job_run EVAL_NOW_S=$SAT_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_LOO_CMD=$S/bin/stub-loo
t "Saturday with e5 off: the ordinary trials run" trials_not_loo
fresh
print -r -- 'not json' > $E/experiments.json
job_run EVAL_NOW_S=$SAT_0200 EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_LOO_CMD=$S/bin/stub-loo
t "a bad experiments.json: every experiment off (trials run on Saturday), said once in the job log" bad_exp_once

# The reports copy through the stub docker: present = handed to record; absent = said, record runs without it.
print -r -- '{"reports":[]}' > $S/ctr/reports.json
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_DOCKER=$S/fake-docker STUB_CTR=$S/ctr EVAL_TRIALS_CMD=$S/bin/stub-trials
t "copies: reports.json copied from the container and handed to record" grep -qE -- "--reports $E/\.nightly-[A-Za-z0-9]+/reports\.json" $O.record-args
t "copies: reports.json read through the same stub docker" grep -q 'docker cp vmh000-agent:/data/reports.json' $O.docker
# Ruling F3: the store copy (which holds the alert ledger) is handed to record for the historian's quiet rule.
t "F3: record is given the store copy (the ledger) from the same docker cp" grep -qE -- "--store $E/\.nightly-[A-Za-z0-9]+/agent\.sqlite" $O.record-args
rm -f $S/ctr/reports.json
fresh
job_run EVAL_NOW_S=$MON_0200 EVAL_DOCKER=$S/fake-docker STUB_CTR=$S/ctr EVAL_TRIALS_CMD=$S/bin/stub-trials
t "copies: no reports.json in the container: said, record runs without --reports" no_reports
t "copies with trials: no forbidden call" no_forbidden


# 12. RSI R1 Task 10 (E3): the lab lane. A scenario inside the owner's E3 week: experiments.json names 2026-12-21 (Monday) as the
# start night, and LOG.md holds three nightly lines before it (the pre-deploy p90 baseline: owner 12.5 s, triage 40 s).
fresh_e3() {
  fresh
  print -r -- "# LOG
## 2026-12-18

**07:30 Eval nightly** (eval job): epoch 2026-12-14, block 1 complete; live p90 owner 12 s, triage 40 s.

## 2026-12-19

**07:30 Eval nightly** (eval job): epoch 2026-12-14, block 1 complete; live p90 owner 12.5 s, triage 39 s.

## 2026-12-20

**07:30 Eval nightly** (eval job): epoch 2026-12-14, block 1 complete; live p90 owner 13 s, triage 41 s.

## 2026-12-21

**00:10 Earlier** (someone): an earlier entry." > $L
  print -r -- "{\"e3_start\": \"${1:-2026-12-21}\", \"note\": \"keep me\"${2:+, $2}}" > $E/experiments.json
  print -r -- 50 > $S/mem-$n
}
labjob() { job_run EVAL_LAB_CMD=$S/bin/stub-lab EVAL_MEM_CMD=$S/bin/stub-mem STUB_MEM_FILE=$S/mem-$n EVAL_TRIALS_CMD=$S/bin/stub-trials "$@" }
lab_overlap() { grep -q '^lab run-alive:yes$' $O && [[ $(grep -n '^lab ' $O | cut -d: -f1) -lt $(grep -n '^run-end$' $O | cut -d: -f1) ]] }
lab_children_gone() { [[ -s $O.pid && -s $O.labpid ]] && ! kill -0 $(cat $O.pid) 2>/dev/null && ! kill -0 $(cat $O.labpid) 2>/dev/null }
# Tonight's own nightly line (the scenario's LOG.md also holds three pre-deploy nightly lines of epoch 2026-12-14).
tonight_lines() { grep -c 'Eval nightly\*\* (eval job): epoch 2026-12-21' $L }
exp_untouched() { [[ "$(cat $E/experiments.json)" == "{\"e3_start\": \"2026-12-21\", \"note\": \"keep me\"}" ]] }
stepped_back() { /usr/bin/python3 -I -c 'import json,sys; v=json.load(open(sys.argv[1])); sys.exit(0 if v.get("e3")=="serial" and v["e3_off"]["night"]=="2026-12-21" and "memory 76 %" in v["e3_off"]["reason"] and v["note"]=="keep me" and v["e3_start"]=="2026-12-21" else 1)' $E/experiments.json }

fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_RUN_SLEEP=3 STUB_RUN_MARK_END=1 STUB_LAB_WAIT_RUN=1
t "E3 concurrent: the lab child started while the run stub was still running" lab_overlap
t "E3 concurrent: the lab child is given the night, the live model, the pinned lab model, its lane and --until 07:20" grep -qx -- "--eval-dir $E --night 2026-12-21 --model test-model --lab-model lab-test:32b --lane concurrent --until 07:20" $O.lab-args
t "E3 concurrent: the trial step still follows the baseline" grep -q '^trials-queue$' $O
t "E3 concurrent: the LOG line's lab-lane clause before the speed figures (with each lane's throughput)" grep -qE '; trials: 2 lessons \(1 helps, 0 hurts, 1 untested\), 0 suspended; lab lane: concurrent \(E3 night 1 of 7\), p90 owner 12\.5 s vs 12\.5 s, memory 50 %, throughput baseline [^,;]*, lab [^,;]*; live p90 owner 12\.5 s, triage 40 s\.$' $L
t "E3 concurrent (T12): the throughput figures name both lanes in cases per hour (or unknown)" grep -qE 'throughput baseline ([0-9]+\.[0-9] case runs/h|unknown), lab ([0-9]+\.[0-9] cases/h|unknown);' $L
t "E3 concurrent: the lab child's own line reaches the job log, a foreign line does not" grep -q 'lab: stub ran' $S/out-$n
t "E3 concurrent: the foreign line is withheld and counted" [ -z "$(grep 'web-01' $S/out-$n)" -a -n "$(grep 'lab: 1 other message line(s) withheld' $S/out-$n)" ]
t "E3 concurrent: one LOG line for tonight, the marker" [ "$(tonight_lines)" = 1 -a -f $E/nightly/2026-12-21.done ]
t "E3 concurrent: within the limits, experiments.json is not written" exp_untouched
t "E3 concurrent: no forbidden call" no_forbidden

# The lab model's load raises memory to 76 % during the night: the peak trips the step back, written for the rest of the week.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_LAB_MEM=76
t "E3 step back: the peak memory (76 %) wrote e3 serial with the reason and the night, other keys kept" stepped_back
t "E3 step back: said in the LOG line" grep -qE 'lab lane: concurrent, stepped back to serial for the rest of the week \(memory 76 % of RAM, over 75 %\), p90 owner 12\.5 s vs 12\.5 s, memory 76 %, throughput baseline [^,;]*, lab [^,;]*; live p90' $L
# The next night of the week (Tuesday) is serial: the lab child runs after the trial step.
print -r -- 50 > $S/mem-$n
O2=$O; mkdir -p $S/next; : > $S/next/order
env -i PATH=$S/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME=$S/home TMPDIR=$S \
  EVAL_DRYRUN=1 EVAL_DIR=$E EVAL_LOG_FILE=$L EVAL_MODEL=test-model EVAL_PV=abcdefabcdef EVAL_STATUS_FILE=$S/status.json \
  EVAL_INTAKE_CMD=$S/bin/stub-intake EVAL_RUN_CMD=$S/bin/stub-run STUB_ORDER=$S/next/order EVAL_LAB_CMD=$S/bin/stub-lab \
  EVAL_MEM_CMD=$S/bin/stub-mem STUB_MEM_FILE=$S/mem-$n EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_NOW_S=$TUE_0200 zsh $job > $S/out-next 2>&1
t "E3 after the step back: the next night is serial, the lab child after the trial step" [ "$(cut -d' ' -f1 $S/next/order | tr '\n' ' ')" = "intake run trials-queue trial trial trials-record lab " ]
t "E3 after the step back: the lane is serial in the lab child's arguments" grep -q -- '--lane serial --until 07:20$' $S/next/order.lab-args
t "E3 after the step back: the line names it without stepping back again" grep -qE 'lab lane: serial \(stepped back on 2026-12-21: memory 76 % of RAM, over 75 %\), p90 owner 12\.5 s vs 12\.5 s, memory 50 %, throughput baseline [^,;]*, lab [^,;]*; live p90' $L

# A transient peak while both run: 76 % from 1 s to 3 s, back to 50 % before the baseline ends (6 s); the polled readings catch it.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_RUN_SLEEP=6 STUB_LAB_MEM_DELAY=1 STUB_LAB_MEM=76 STUB_LAB_MEM_AFTER=50 STUB_LAB_MEM_HOLD=2
t "E3 transient peak: memory back to 50 % before the run ended" [ "$(cat $S/mem-$n)" = 50 ]
t "E3 transient peak: the polled readings caught 76 %, the step back was written" stepped_back

# A concurrent night whose baseline is cut by its own deadline (exit 6): the exit survives the polled wait and the trials follow.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_RUN_SLEEP=2 STUB_RUN_EXIT=6
t "E3 concurrent, baseline exit 6: the marker holds run 6" grep -q '^run 6 ' $E/nightly/2026-12-21.done
t "E3 concurrent, baseline exit 6: the trial step follows" grep -q '^trials-queue$' $O

# The cut while the baseline still runs: the lab child is ended during the polled wait, not only at the join.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_RUN_SLEEP=4 STUB_RUN_MARK_END=1 STUB_LAB_SLEEP=30 EVAL_LAB_CUT_S=$MON_0200
cut_during_run() { [[ -s $O.labpid ]] && ! kill -0 $(cat $O.labpid) 2>/dev/null && [[ $(grep -n 'still running at the cut' $S/out-$n | cut -d: -f1) -lt $(grep -n 'nightly: run: ' $S/out-$n | cut -d: -f1) ]] }
t "E3 cut during the baseline: the lab child was ended before the baseline finished" cut_during_run

# RSI R1 Task 12: the real lab program (no EVAL_LAB_CMD): a dry run has no tokens, so it writes nothing and says so in its own
# line (relayed), the LOG line says lab work was off, and the night goes on.
fresh
job_run EVAL_NOW_S=$MON_0200
t "real lab program: 'lab: no LLM or agent token' said, serial after the run" grep -q 'lab: no LLM or agent token in the environment; nothing written' $S/out-$n
t "real lab program: the LOG line says lab work was off and why" grep -q 'lab: off (no LLM or agent token); ' $L
t "real lab program: nothing written under eval/lab" [ ! -e $E/lab ]

# Serial outside the week (no E3 start night): the lab child after the trial step, and no lab-lane clause.
fresh
labjob EVAL_NOW_S=$MON_0200 STUB_MEM=50
t "no E3 week: serial, the lab child after trials-record" order_is "intake run trials-queue trial trial trials-record lab "
t "no E3 week: no lab-lane clause in the LOG line" [ -z "$(grep 'lab lane' $L)" ]
t "no E3 week: experiments.json not created" [ ! -e $E/experiments.json ]

# RSI R1 final review (ruling F1): a serial night with E1 on and a usable lab pin keeps the lab lane's slot: at 06:35 the trial step
# still queues and records, but starts no new trial; the lab child then runs. A concurrent night (E3) keeps its trials.
fresh
labjob EVAL_NOW_S=$MON_0635 STUB_MEM=50
t "F1: serial at 06:35: queue and record run, no trial starts, then the lab child" order_is "intake run trials-queue trials-record lab "
t "F1: serial at 06:35: the job log says why" grep -q 'trials: no new trial after 06:30 (the lab lane.s slot tonight); the rest wait' $S/out-$n
t "F1: serial at 06:35: record hears no exit (the lessons stay pending)" [ ! -s $O.ran ]
fresh_e3
labjob EVAL_NOW_S=$MON_0635 STUB_MEM=50
t "F1: a concurrent night at 06:35 still runs its trials (the lab child already ran beside the baseline)" grep -q '^trial d1$' $O
t "F1: no reserve line on a concurrent night" [ -z "$(grep 'no new trial after 06:30' $S/out-$n)" ]

# RSI R1 final review (ruling F6): after the lab join, one unload of the lab model and the clef model (lab.ts --unload); its own line
# is relayed. Not sent when no lab child started.
fresh
labjob EVAL_NOW_S=$MON_0200 STUB_MEM=50 EVAL_UNLOAD_CMD=$S/bin/stub-unload
t "F6: the unload runs after the lab child, for the lab model and clef" [ "$(tail -1 $O)" = "unload --unload lab-test:32b --unload clef-test:9b" ] && order_is "intake run trials-queue trial trial trials-record lab unload "
t "F6: the unload's own line reaches the job log" grep -q 'nightly: lab: unload asked for 2 model(s), 2 answered' $S/out-$n
fresh
labjob EVAL_NOW_S=$MON_0716 EVAL_UNLOAD_CMD=$S/bin/stub-unload
t "F6: no unload when no lab child started (07:16)" [ -z "$(grep '^unload' $O)" ]

# The live p90 unavailable (agent down) inside the week: serial for that night only, said, nothing written (Review Focus 5).
fresh_e3
labjob EVAL_NOW_S=$MON_0200 EVAL_STATUS_FILE=$S/no-such-status.json
t "p90 unavailable: serial tonight, the lab child after the trials" order_is "intake run trials-queue trial trial trials-record lab "
t "p90 unavailable: the line says unknown and why" grep -qE 'lab lane: serial \(p90 unknown \(agent status unreadable\); serial tonight only\), p90 unknown, memory 50 %, throughput baseline [^,;]*, lab [^,;]*; live p90 unavailable\.$' $L
t "p90 unavailable: experiments.json untouched (no step back)" exp_untouched

# Memory unreadable (no memory command) inside the week: serial tonight.
fresh_e3
job_run EVAL_LAB_CMD=$S/bin/stub-lab EVAL_TRIALS_CMD=$S/bin/stub-trials EVAL_NOW_S=$MON_0200
t "memory unknown: serial tonight, said" grep -q 'lab lane: serial (memory unknown; serial tonight only), p90 owner 12.5 s vs 12.5 s, memory unknown, throughput ' $L
t "memory unknown: nothing written" exp_untouched

# A 07:16 start: the baseline runs, but no lab child (it may start only before 07:15).
fresh_e3
labjob EVAL_NOW_S=$MON_0716
t "07:16: the baseline starts, no lab child" [ -n "$(grep '^run ' $O)" -a -z "$(grep '^lab' $O)" ]
t "07:16: the job log says the lab lane did not start" grep -q 'lab lane: not started (outside 01:00-07:15)' $S/out-$n
# RSI R1 Task 12: no reading was taken after a lab child started, so its memory is unknown; the E1 clause says why it did not run.
t "07:16: the line says the night was not judged" grep -q 'lab lane: concurrent (E3 night 1 of 7; not started tonight, not judged), p90 owner 12.5 s vs 12.5 s, memory unknown, throughput ' $L
t "07:16 (T12): the line says lab work did not start and why" grep -q 'lab: off (not started: outside 01:00-07:15); ' $L

# The cut: a lab child still running at 07:20 is ended at the join; the night still ends with its line and marker.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_LAB_SLEEP=30 EVAL_LAB_CUT_S=$MON_0200
labpid_gone() { [[ -s $O.labpid ]] && ! kill -0 $(cat $O.labpid) 2>/dev/null }
t "cut: the lab child was ended at the cut" labpid_gone
t "cut: said in the job log" grep -q 'lab lane: still running at the cut (07:20): ended' $S/out-$n
t "cut: the night ends with its line and marker" [ "$(tonight_lines)" = 1 -a -f $E/nightly/2026-12-21.done ]

# RSI R1 Task 12 (carried from the Task 10 review): a lab child that ignores the cut's TERM gets KILL after the grace (2 s in this
# dry run, 30 s live); the night still ends with its line and marker.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_LAB_SLEEP=30 STUB_LAB_IGNORE_TERM=1 EVAL_LAB_CUT_S=$MON_0200 EVAL_LAB_GRACE_S=2
t "cut + grace: a lab child ignoring TERM was killed after the grace" [ -n "$(grep 'still running 2 s after the cut: killed' $S/out-$n)" ] && labpid_gone
t "cut + grace: the night ends with its line and marker" [ "$(tonight_lines)" = 1 -a -f $E/nightly/2026-12-21.done ]
t "cut + grace: the stub never reached its own end (it was killed, not finished)" [ ! -e $O.lab-exit ]

# RSI R1 Task 12 (carried from the Task 10 review): a lab child that ends while the baseline still runs is reaped at once (the
# job log says its exit before the run's end), and nothing signals its pid afterwards.
fresh_e3
labjob EVAL_NOW_S=$MON_0200 STUB_RUN_SLEEP=4 STUB_RUN_MARK_END=1
reaped_early() { [[ $(grep -n 'lab lane: exit 0' $S/out-$n | head -1 | cut -d: -f1) -lt $(grep -n 'nightly: run: ' $S/out-$n | cut -d: -f1) ]] }
t "reap: a lab child that ended during the baseline is reaped before the baseline ends" reaped_early
t "reap: its exit is said once (never joined or signalled again)" [ "$(grep -c 'lab lane: exit' $S/out-$n)" = 1 -a -z "$(grep 'still running at the cut' $S/out-$n)" ]

# TERM during the concurrent phase: both children ended, exit 143, no line, no marker, the lock freed.
fresh_e3
env -i PATH=$S/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME=$S/home TMPDIR=$S \
  EVAL_DRYRUN=1 EVAL_DIR=$E EVAL_LOG_FILE=$L EVAL_MODEL=test-model EVAL_PV=abcdefabcdef EVAL_STATUS_FILE=$S/status.json \
  EVAL_INTAKE_CMD=$S/bin/stub-intake EVAL_RUN_CMD=$S/bin/stub-run STUB_ORDER=$O EVAL_LAB_CMD=$S/bin/stub-lab EVAL_MEM_CMD=$S/bin/stub-mem \
  STUB_MEM_FILE=$S/mem-$n STUB_RUN_SLEEP=30 STUB_LAB_SLEEP=30 EVAL_NOW_S=$MON_0200 zsh $job > $S/out-term-lab 2>&1 &
jp=$!
for i in {1..100}; do [[ -s $O.pid && -s $O.labpid ]] && break; sleep 0.1; done
kill -TERM $jp
wait $jp
rc=$?
t "TERM (concurrent): the job exits 143" [ $rc = 143 ]
sleep 0.3
t "TERM (concurrent): the run child and the lab child were both ended" lab_children_gone
t "TERM (concurrent): no LOG line, no marker, the lock freed" [ "$(tonight_lines)" = 0 -a ! -e $E/nightly -a ! -e $E/.nightly.lock ]

# RSI R1 Task 12: TERM to the job while the lab child ignores TERM: KILL after the grace, then exit 143.
fresh_e3
env -i PATH=$S/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME=$S/home TMPDIR=$S \
  EVAL_DRYRUN=1 EVAL_DIR=$E EVAL_LOG_FILE=$L EVAL_MODEL=test-model EVAL_PV=abcdefabcdef EVAL_STATUS_FILE=$S/status.json \
  EVAL_INTAKE_CMD=$S/bin/stub-intake EVAL_RUN_CMD=$S/bin/stub-run STUB_ORDER=$O EVAL_LAB_CMD=$S/bin/stub-lab EVAL_MEM_CMD=$S/bin/stub-mem \
  STUB_MEM_FILE=$S/mem-$n STUB_RUN_SLEEP=30 STUB_LAB_SLEEP=30 STUB_LAB_IGNORE_TERM=1 EVAL_LAB_GRACE_S=2 EVAL_NOW_S=$MON_0200 zsh $job > $S/out-term-lab2 2>&1 &
jp=$!
for i in {1..100}; do [[ -s $O.pid && -s $O.labpid ]] && break; sleep 0.1; done
t0=$SECONDS
kill -TERM $jp
wait $jp
rc=$?
t "TERM + grace: the job exits 143 once the lab child ignoring TERM was killed (within the grace and a margin)" [ $rc = 143 -a $(( SECONDS - t0 )) -le 8 ]
sleep 0.3
t "TERM + grace: both children are gone, no line, the lock freed" lab_children_gone && [ "$(tonight_lines)" = 0 -a ! -e $E/.nightly.lock ]

# After the 7 nights: "decision due" once, with the suggestion; no decision is made.
fresh_e3 2026-12-14
labjob EVAL_NOW_S=$MON_0200
t "after 7 nights: the line says decision due and suggests cli.ts decision add" grep -q 'lab lane: decision due (the E3 week from 2026-12-14 has ended: keep concurrent or serial? Suggested: cli.ts decision add 2026-12-21 "E3 lab lane: keep concurrent or serial"); live p90' $L
t "after 7 nights: the lab child ran serially" grep -q -- '--lane serial' $O.lab-args
due_once() { /usr/bin/python3 -I -c 'import json,sys; v=json.load(open(sys.argv[1])); sys.exit(0 if v.get("e3_due_said")=="2026-12-21" and "e3" not in v else 1)' $E/experiments.json }
t "after 7 nights: recorded as said, e3 itself unchanged" due_once

# 12b. RSI R1 Task 11 (E1): the lab pin. Missing, not JSON, without a model, or with a name that is not a model name: lab work
# is off tonight with ONE fixed line in the job log, the lab child never starts (nothing is downloaded or loaded), and the night
# goes on to its LOG line and marker. Inside the E3 week the clause says the lab lane did not start.
labpin_good=$(<$labpin)
for kind in missing notjson nomodel badname dotdot symlink oversize; do
  case $kind in
    missing) \rm -f -- $labpin ;;
    notjson) print -r -- 'not json' > $labpin ;;
    nomodel) print -r -- '{"manifest_sha256": "00"}' > $labpin ;;
    badname) print -r -- '{"model": "lab test;rm -rf x"}' > $labpin ;;
    # RSI R1 Task 12 (carried from the Task 11 review): model-digest.py's rule refuses "..", a link is never read, nor a file over 64 KiB.
    dotdot) print -r -- '{"model": "lab/../x:1"}' > $labpin ;;
    symlink) print -r -- $labpin_good > $S/pin-target.json; \rm -f -- $labpin; ln -s $S/pin-target.json $labpin ;;
    oversize) /usr/bin/python3 -I -c 'import json,sys; open(sys.argv[1],"w").write(json.dumps({"model": "lab-test:32b", "pad": "x" * 70000}))' $labpin ;;
  esac
  fresh_e3
  labjob EVAL_NOW_S=$MON_0200
  t "lab pin $kind: one fixed 'lab work off' line in the job log" [ "$(grep -c 'lab work off tonight: no usable lab model pin (agent-llm-lab.json)' $S/out-$n)" = 1 ]
  t "lab pin $kind: the lab child never started" [ -z "$(grep '^lab' $O)" -a ! -e $O.lab-args ]
  t "lab pin $kind: the night ends with its line (lab lane not started) and marker" [ "$(tonight_lines)" = 1 -a -f $E/nightly/2026-12-21.done -a -n "$(grep 'not started tonight, not judged' $L)" ]
  t "lab pin $kind: no forbidden call" no_forbidden
done
# Outside the E3 week (serial) a missing pin is the same: one line, no lab child, the trials still run.
\rm -f -- $labpin
fresh
labjob EVAL_NOW_S=$MON_0200 STUB_MEM=50
t "lab pin missing, serial night: one line, no lab child, the trials ran" [ "$(grep -c 'lab work off tonight' $S/out-$n)" = 1 -a "$(cut -d' ' -f1 $O | tr '\n' ' ')" = "intake run trials-queue trial trial trials-record " ]
# With e1 off (lab-start says off) no pin is read and nothing is said about it.
fresh_e3 2026-12-21 '"e1": false'
labjob EVAL_NOW_S=$MON_0200
t "e1 off: no 'lab work off' line (the pin is not read)" [ -z "$(grep 'lab work off' $S/out-$n)" -a -z "$(grep '^lab' $O)" ]
print -r -- $labpin_good > $labpin
fresh_e3
labjob EVAL_NOW_S=$MON_0200
t "lab pin restored: the lab child runs with --lab-model and nothing says 'off'" [ -n "$(grep -- '--lab-model lab-test:32b' $O.lab-args)" -a -z "$(grep 'lab work off' $S/out-$n)" ]

# 10. --bootstrap places cases and writes the first manifest (scratch only), then the nightly's epoch is that one.
fresh
mkdir -p $S/boot
node -e '
const fs=require("fs"),p=require("path"); const seedDir=process.argv[1], out=process.argv[2];
const f=fs.readdirSync(seedDir).filter(x=>x.endsWith(".json")).sort()[0]; const c=JSON.parse(fs.readFileSync(p.join(seedDir,f),"utf8"));
for (const id of ["t-boot-a","t-boot-b"]) fs.writeFileSync(p.join(out,id+".json"),JSON.stringify({...c,id}));' ${here:h}/eval/seed $S/boot
env -i PATH=$S/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin HOME=$S/home TMPDIR=$S EVAL_DRYRUN=1 EVAL_DIR=$S/eval-boot EVAL_LOG_FILE=$S/LOG-boot.md \
  EVAL_NOW_S=$TUE_0200 zsh $job --bootstrap --cases $S/boot --now ${TUE_0200}000 > $S/out-boot 2>&1
rc=$?
t "bootstrap: exit 0" [ $rc = 0 ]
t "bootstrap: one line saying what it placed" grep -q 'bootstrap: placed 2 (sealed [0-2]), skipped 0, labels merged 0, first epoch 2026-12-21 written' $S/out-boot
t "bootstrap: the cases are placed" [ "$(print -l $S/eval-boot/cases/*/t-boot-*.json(N) | wc -l | tr -d ' ')" = 2 ]
t "bootstrap: no LOG.md line" [ ! -e $S/LOG-boot.md ]
t "bootstrap: no forbidden call" no_forbidden

print -r -- "$((total-fails))/$total passed"
(( fails == 0 )) && print -r -- "ALL PASS" || print -r -- "FAILED $fails"
(( fails == 0 ))
