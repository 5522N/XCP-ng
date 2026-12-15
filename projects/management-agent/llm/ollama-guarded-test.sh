#!/bin/zsh
# ollama-guarded-test.sh: offline test of ollama-guarded.sh (finding F23, review 2026-12-02). No pf, no root, no real
# Ollama: free high ports, a stand-in "ollama" (a python listener) and a scratch state folder (GUARD_PORT, OLLAMA_BIN,
# GUARD_STATE, OLLAMA_MODELS). Without pf a connection from this account is ACCEPTED, so every case here must end in a
# refusal; the pf-refused path itself is checked live by verify-llm-isolation.sh after the deploy.
#   zsh projects/management-agent/llm/ollama-guarded-test.sh      (PASS/FAIL per case, exit 1 on any FAIL)
set -u
here=${0:A:h}
G=$here/ollama-guarded.sh
scratch=$(mktemp -d "${TMPDIR:-/tmp}/ollama-guarded-test.XXXXXX")
fails=0
ok()  { print "PASS  $1"; }
bad() { print "FAIL  $1"; (( fails++ )); }
freeport() { /usr/bin/python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
# A stand-in for `ollama serve`: listens on GUARD_PORT until killed.
fake=$scratch/fake-ollama
print -r -- '#!/bin/zsh
exec /usr/bin/python3 -I -c "import os,socket,time; l=socket.socket(); l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); l.bind((\"127.0.0.1\", int(os.environ[\"GUARD_PORT\"]))); l.listen(4); time.sleep(60)"' > $fake
chmod 755 $fake
run() { GUARD_PORT=$1 GUARD_STATE=$scratch/state OLLAMA_BIN=$fake OLLAMA_MODELS=$scratch/models zsh $G 2>&1; }

# 1. No pf here: the probe is ACCEPTED, so Ollama must not start.
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"REFUSING TO START: this account could connect"* ]] && ok "without pf the guard refuses to start (connection accepted)" || bad "without pf: rc $rc, $out"

# 2. The port already held by someone else: no ready line, refuse.
p=$(freeport)
/usr/bin/python3 -I -c 'import socket,sys,time; l=socket.socket(); l.bind(("127.0.0.1",int(sys.argv[1]))); l.listen(1); time.sleep(8)' $p &
hold=$!; /bin/sleep 0.5
out=$(run $p); rc=$?
kill $hold 2>/dev/null; wait $hold 2>/dev/null
[[ $rc == 1 && $out == *"no listener on 127.0.0.1:$p for the test (bindfail"* ]] && ok "a port held by another program is fatal (bindfail reported)" || bad "port held: rc $rc, $out"

# 3. After a fail-closed stop with NO pin: refuse before any probe.
mkdir -p $scratch/state $scratch/models/blobs
print "2026-12-02T00:00:00 accepted" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"REFUSING TO START: model check failed"*"no usable pinned digest"* && -e $scratch/state/agent-llm-failclosed ]] \
  && ok "after a fail-closed stop without a pinned digest the guard refuses (marker kept)" || bad "no pin: rc $rc, $out"

# 4. A pinned model, then the manifest replaced (what /api/create under the same name does): refuse.
blob=$scratch/models/blobs/x; print -n weights > $blob
h=$(/usr/bin/shasum -a 256 $blob | /usr/bin/awk '{ print $1 }'); \mv -f $blob $scratch/models/blobs/sha256-$h
mkdir -p $scratch/models/manifests/registry.ollama.ai/library/m
print -r -- "{\"config\":{\"digest\":\"sha256:$h\"},\"layers\":[{\"digest\":\"sha256:$h\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/m/t
/usr/bin/python3 -I $here/model-digest.py record $scratch/models m:t $scratch/state/agent-llm-model.json >/dev/null
print -r -- "{\"config\":{\"digest\":\"sha256:$h\"},\"layers\":[]}" > $scratch/models/manifests/registry.ollama.ai/library/m/t
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"manifest CHANGED"* && -e $scratch/state/agent-llm-failclosed ]] && ok "a model changed since it was pinned is refused after a fail-closed stop" || bad "changed model: rc $rc, $out"

# 5. The pinned model intact: verified, marker cleared, and only then the pf probe (which, without pf, refuses).
print -r -- "{\"config\":{\"digest\":\"sha256:$h\"},\"layers\":[{\"digest\":\"sha256:$h\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/m/t
p=$(freeport); out=$(run $p); rc=$?
[[ $out == *"model verified"* && ! -e $scratch/state/agent-llm-failclosed && $out == *"could connect"* ]] && ok "an intact pinned model is verified, the marker cleared, then the pf probe runs" || bad "intact model: rc $rc, $out"

# 5b. The log sweep's shadow judge pinned in its own file (2026-12-08): intact = both verified; changed = refused.
jb=$scratch/models/blobs/y; print -n judge-weights > $jb
jh=$(/usr/bin/shasum -a 256 $jb | /usr/bin/awk '{ print $1 }'); \mv -f $jb $scratch/models/blobs/sha256-$jh
mkdir -p $scratch/models/manifests/registry.ollama.ai/library/j
print -r -- "{\"config\":{\"digest\":\"sha256:$jh\"},\"layers\":[{\"digest\":\"sha256:$jh\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/j/t
/usr/bin/python3 -I $here/model-digest.py record $scratch/models j:t $scratch/state/agent-llm-judge.json >/dev/null
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $out == *"model verified"*"judge: j:t"* && ! -e $scratch/state/agent-llm-failclosed ]] && ok "with a pinned shadow judge, both models are verified before serving" || bad "judge intact: rc $rc, $out"
print -r -- "{\"config\":{\"digest\":\"sha256:$jh\"},\"layers\":[]}" > $scratch/models/manifests/registry.ollama.ai/library/j/t
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"REFUSING TO START"*"judge model: j:t: manifest CHANGED"* && -e $scratch/state/agent-llm-failclosed ]] && ok "a shadow judge changed since it was pinned is refused, though the agent's model is intact" || bad "judge changed: rc $rc, $out"
\rm -f $scratch/state/agent-llm-judge.json $scratch/state/agent-llm-failclosed

# 5c. The lab model (RSI R1 Task 11, E1: the model that writes candidate lessons) pinned in agent-llm-lab.json: held to the
# judge's rule. Intact = verified (with and without a judge pin); changed or an unusable pin = refused, marker kept.
lb=$scratch/models/blobs/z; print -n lab-weights > $lb
lh=$(/usr/bin/shasum -a 256 $lb | /usr/bin/awk '{ print $1 }'); \mv -f $lb $scratch/models/blobs/sha256-$lh
mkdir -p $scratch/models/manifests/registry.ollama.ai/library/l
print -r -- "{\"config\":{\"digest\":\"sha256:$lh\"},\"layers\":[{\"digest\":\"sha256:$lh\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/l/t
/usr/bin/python3 -I $here/model-digest.py record $scratch/models l:t $scratch/state/agent-llm-lab.json >/dev/null
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $out == *"model verified"*"lab: l:t"* && ! -e $scratch/state/agent-llm-failclosed ]] && ok "with a pinned lab model (no judge), both models are verified before serving" || bad "lab intact: rc $rc, $out"
print -r -- "{\"config\":{\"digest\":\"sha256:$jh\"},\"layers\":[{\"digest\":\"sha256:$jh\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/j/t
/usr/bin/python3 -I $here/model-digest.py record $scratch/models j:t $scratch/state/agent-llm-judge.json >/dev/null
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $out == *"model verified"*"judge: j:t"*"lab: l:t"* && ! -e $scratch/state/agent-llm-failclosed ]] && ok "with a pinned judge and lab model, all three models are verified before serving" || bad "judge+lab intact: rc $rc, $out"
print -r -- "{\"config\":{\"digest\":\"sha256:$lh\"},\"layers\":[]}" > $scratch/models/manifests/registry.ollama.ai/library/l/t
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"REFUSING TO START"*"lab model: l:t: manifest CHANGED"* && -e $scratch/state/agent-llm-failclosed ]] && ok "a lab model changed since it was pinned is refused, though the agent's model and the judge are intact" || bad "lab changed: rc $rc, $out"
print -r -- "{\"config\":{\"digest\":\"sha256:$lh\"},\"layers\":[{\"digest\":\"sha256:$lh\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/l/t
print -r -- "not json" > $scratch/state/agent-llm-lab.json
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"REFUSING TO START"*"lab model: no usable pinned digest"* && -e $scratch/state/agent-llm-failclosed ]] && ok "an unusable lab pin that exists is refused (never skipped)" || bad "lab pin unusable: rc $rc, $out"
\rm -f $scratch/state/agent-llm-lab.json $scratch/state/agent-llm-judge.json $scratch/state/agent-llm-failclosed

# 5d. Without a lab pin the refusal reads exactly as before (no lab wording anywhere).
print -r -- "{\"config\":{\"digest\":\"sha256:$h\"},\"layers\":[]}" > $scratch/models/manifests/registry.ollama.ai/library/m/t
print -r -- "test stop" > $scratch/state/agent-llm-failclosed
p=$(freeport); out=$(run $p); rc=$?
[[ $rc == 1 && $out == *"REFUSING TO START: model check failed after a fail-closed stop: m:t: manifest CHANGED"* && $out != *"lab model"* && $out != *"lab:"* && $out != *agent-llm-lab* ]] && ok "without a lab pin the refusal is unchanged (no lab wording)" || bad "no lab pin refusal: rc $rc, $out"
print -r -- "{\"config\":{\"digest\":\"sha256:$h\"},\"layers\":[{\"digest\":\"sha256:$h\"}]}" > $scratch/models/manifests/registry.ollama.ai/library/m/t
\rm -f $scratch/state/agent-llm-failclosed

# 6. The watchdog itself: against an accepting port it writes the marker and stops the watched pid at once.
probe=$(/usr/bin/awk "/^PROBE='\$/{f=1;next} f&&/^'\$/{exit} f" $G)
p=$(freeport)
/usr/bin/python3 -I -c 'import socket,sys,time; l=socket.socket(); l.bind(("127.0.0.1",int(sys.argv[1]))); l.listen(4); time.sleep(8)' $p &
lst=$!; /bin/sleep 0.5
/bin/sleep 30 & victim=$!
\rm -f $scratch/state/agent-llm-failclosed
t0=$SECONDS; /usr/bin/python3 -I -c "$probe" $p watch $scratch/state/agent-llm-failclosed $victim >/dev/null; wrc=$?
/bin/sleep 0.2
kill -0 $victim 2>/dev/null; alive=$?
kill $lst $victim 2>/dev/null; wait $lst $victim 2>/dev/null
[[ $wrc == 0 && $alive != 0 && -e $scratch/state/agent-llm-failclosed ]] && (( SECONDS - t0 <= 3 )) && ok "the watchdog stops the watched process within about 1 s of an accepted connection and writes the marker" || bad "watchdog accepted: rc $wrc alive-rc $alive"

# 7. The watchdog keeps watching while connections are refused (nothing listens: ECONNREFUSED, as pf's reset gives).
p=$(freeport)
/bin/sleep 30 & victim=$!
/usr/bin/python3 -I -c "$probe" $p watch $scratch/state/w7 $victim >/dev/null & wd=$!
/bin/sleep 3
kill -0 $wd 2>/dev/null && kill -0 $victim 2>/dev/null && [[ ! -e $scratch/state/w7 ]] && ok "the watchdog keeps running while every probe is refused" || bad "watchdog stopped on refused probes"
kill $wd $victim 2>/dev/null; wait $wd $victim 2>/dev/null

# 8. A probe that times out (a black-holed address, no reset) counts as NOT proven: once-mode exits 3, not 2.
grep -q 'return 3' $G && grep -q 'ConnectionRefusedError' $G && ok "only ECONNREFUSED counts as proof (other errors exit 3)" || bad "probe does not separate ECONNREFUSED"

\rm -rf -- $scratch
print -- "---"; (( fails )) && { print "$fails FAILED"; exit 1; } || print "ALL PASS"
