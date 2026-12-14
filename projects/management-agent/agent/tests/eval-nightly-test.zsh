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
if [[ -n ${STUB_RUN_SLEEP:-} ]]; then print -r -- $$ > $STUB_ORDER.pid; sleep $STUB_RUN_SLEEP; fi
mkdir -p $EVAL_DIR/results
ep=$(ls $EVAL_DIR/epochs 2>/dev/null | sort | tail -1); ep=${ep%.json}; [[ -z $ep ]] && ep=2026-12-21
at=$(date -u -r $EVAL_NOW_S +%Y-%m-%dT%H:%M:%S.000Z)
print -r -- "{\"version\":2,\"block\":1,\"runs\":5,\"complete\":true,\"at\":\"$at\",\"open\":{\"n\":20,\"mean\":0.75,\"lo\":0.6,\"hi\":0.9},\"sealed\":{\"tooFew\":true,\"n\":3},\"delegated\":{\"agreement\":null,\"counted\":true}}" > $EVAL_DIR/results/test-model__abcdefabcdef__e$ep.summary.json
print -r -- "{\"id\":\"a\",\"run\":1,\"class\":\"world\",\"sources\":{\"world\":9,\"none\":1}}" > $EVAL_DIR/results/test-model__abcdefabcdef__e$ep.jsonl
print -r -- "{\"id\":\"b\",\"run\":2,\"class\":\"tape\",\"sources\":{\"tape\":3,\"none\":1}}" >> $EVAL_DIR/results/test-model__abcdefabcdef__e$ep.jsonl
exit ${STUB_RUN_EXIT:-0}' > $S/bin/stub-run
chmod 755 $S/bin/stub-intake $S/bin/stub-run
print -r -- '{"busy":false,"speed":{"owner":{"n":9,"p50_s":4,"p90_s":12.5},"triage":{"n":3,"p50_s":20,"p90_s":40}}}' > $S/status.json

ts() { date -j -f '%Y-%m-%d %H:%M' "$1" +%s }
MON_0200=$(ts '2026-12-21 02:00')
TUE_0200=$(ts '2026-12-22 02:00')
MON_0810=$(ts '2026-12-21 08:10')
MON_0725=$(ts '2026-12-21 07:25')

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
expect='**02:00 Eval nightly** (eval job): epoch 2026-12-21, block 1 complete; open 0.75 [0.60–0.90] n=20; sealed too few (n=3); unanswered world 10.0 %, tape 25.0 %; new cases 3, queue 0, spot-checks due 0; delegated labels counted; live p90 owner 12.5 s, triage 40 s.'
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
