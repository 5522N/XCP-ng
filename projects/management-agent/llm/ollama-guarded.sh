#!/bin/zsh
# ollama-guarded.sh: start the agent's Ollama only while the pf rule that guards it is IN FORCE, and stop it the moment
# the rule is not (finding F23, team lead's condition 2026-12-02: fail closed if pf is disabled). Run by the LaunchAgent
# local.vmh000.agent-llm in place of `ollama serve`.
#
# Why a probe and not a configuration read: reading pf's state needs root, and this runs as the owner. The rule's EFFECT
# is testable without root: the anchor (install-llm-isolation.sh) answers every connection to port 11436 that does not
# come from the proxy's account with a reset (`block return`), so a connection from THIS process (the owner's account)
# must fail: refused, or (as pf on lo0 actually behaves) timed out, never accepted.
#   0. After a fail-closed stop (marker file below), the agent model's files are checked against the digest pinned by
#      set-model.sh (llm/model-digest.py) BEFORE Ollama may serve again: while pf was down, anyone could have replaced
#      the model through Ollama's API. A mismatch, or no pin, refuses to start with one clear log line.
#   1. Before Ollama starts, a throwaway listener of our own binds 127.0.0.1:11436 and writes "ready" once it LISTENS
#      (rv-agent, 2026-12-02: never probe before that, or a probe could race an unbound port). No ready line in 3 s, or
#      a failed bind (something else holds the port: a squatter or a stray Ollama), is fatal. Then one connection is
#      tried: ECONNREFUSED or a TIMEOUT proves the rule (live deploy 2026-12-03: on lo0 pf's `block return out` drops the
#      SYN but the reset never reaches the local socket, so a blocked connect times out; with pf off the kernel would
#      complete the handshake with our idle listener at once). Accepted means pf is not in force; any other error proves
#      nothing. Either way Ollama is NOT started (exit 1; launchd retries after ThrottleInterval).
#   2. While Ollama runs, a watchdog (one python process) repeats the connection every 1 s (plus up to 2 s per probe).
#      An ACCEPTED connection (pf disabled or the anchor flushed) or any error other than refused/timeout stops Ollama
#      at once, writes the fail-closed marker, and the script exits 1. Exposure after pf goes away: about 1-3 s.
#      Residual: with pf off, a connect also times out if Ollama's whole accept queue is full (Ollama hung with 128
#      pending connections); the watchdog would then not notice until the queue drains.
# With Ollama stopped the agent gets errors from its proxy (502), never open access to the model API. A stop or crash of
# Ollama itself ends this script too, so launchd restarts the pair. The owner's everyday Ollama (port 11434) is not touched.
# ACCEPTED RESIDUAL (owner, 2026-12-03; review finding B4): the agent Ollama's runner listens on random loopback ports
# (as the owner's account) that pf and this guard do not cover; any Docker container reaches them through Docker
# Desktop's HTTP proxy (port 3128, as the owner's account). Accepted by the owner: probably compute use / denial of
# service only (runner routes /health, /completion, /embedding, /load in Ollama as installed 2026-12; /load not tested;
# recheck after Ollama updates). verify-llm-isolation.sh lists those ports as ACCEPTED RESIDUAL.
set -u
# GUARD_PORT, OLLAMA_BIN and GUARD_STATE exist for the offline test only (a free port, a stand-in program, a scratch
# state folder); launchd sets none of them.
PORT=${GUARD_PORT:-11436}
OLLAMA=${OLLAMA_BIN:-/Applications/Ollama.app/Contents/Resources/ollama}
STATE=${GUARD_STATE:-$HOME/.local/share/vmh000-xcpng}
MARK=$STATE/agent-llm-failclosed     # exists from a fail-closed stop until the model is verified again
PIN=$STATE/agent-llm-model.json      # the pinned model digest (set-model.sh / model-digest.py record)
# The log sweep's shadow judge (a decision model, 2026-12-08), pinned in its own file so set-model.sh, which rewrites PIN,
# never drops it. Optional: checked only when the file exists. A replaced judge could call every line routine, so it is
# held to the same rule as the agent's model.
JUDGE_PIN=$STATE/agent-llm-judge.json
# The lab model (RSI R1 Task 11, E1: the model that writes candidate lessons in the nightly eval, chosen by eval/lab-select.ts),
# pinned in its own file for the same reason. Optional: checked only when the file exists (absent = no lab model). A replaced
# lab model could write lessons that steer the agent, so it is held to the judge's rule: a mismatch refuses to start.
LAB_PIN=$STATE/agent-llm-lab.json
MODELS=${OLLAMA_MODELS:-$HOME/.ollama-agent/models}
here=${0:A:h}
log() { print -r -- "$(date '+%Y-%m-%dT%H:%M:%S') ollama-guarded: $*"; }

# The probe, shared by step 1 (one try) and step 2 (every 1 s). Exit codes: 2 = ECONNREFUSED or a timeout (the rule
# works; see step 1), 0 = accepted (pf NOT in force), 3 = any other error (not proof). In watch mode it loops
# while the answer is ECONNREFUSED; on anything else it writes the marker, stops Ollama (SIGTERM to its pid) and exits
# with that code, so the stop does not wait for this shell's loop.
PROBE='
import errno, os, signal, socket, sys, time
port, mode = int(sys.argv[1]), sys.argv[2]
def once():
    s = socket.socket(); s.settimeout(2)
    try:
        s.connect(("127.0.0.1", port)); return 0, "accepted"
    except ConnectionRefusedError:
        return 2, "refused"
    except (TimeoutError, socket.timeout):  # socket.timeout is not TimeoutError before Python 3.10 (macOS /usr/bin/python3 is 3.9)
        # pf on lo0 (macOS, seen live 2026-12-03): `block return out` drops the SYN but its reset never reaches the
        # local socket, so a blocked connect TIMES OUT instead of being refused. With pf off the kernel completes the
        # handshake at once (before the listener even accepts), so a timeout means blocked; the one exception, a
        # listener whose whole accept queue is full, is documented in the header.
        return 2, "blocked (no answer within 2 s)"
    except OSError as e:
        return 3, (errno.errorcode.get(e.errno, "") or type(e).__name__)
    finally:
        s.close()
if mode == "once":
    rc, why = once(); print(why); sys.exit(rc)
mark, opid = sys.argv[3], int(sys.argv[4])
while True:
    time.sleep(1)
    rc, why = once()
    if rc != 2:
        open(mark, "w").write(time.strftime("%Y-%m-%dT%H:%M:%S") + " " + why + "\n")
        try: os.kill(opid, signal.SIGTERM)
        except ProcessLookupError: pass
        print(why); sys.exit(rc)
'

# 0. After a fail-closed stop, the model must be the pinned one before Ollama serves again.
mkdir -p $STATE
if [[ -e $MARK ]]; then
  log "a fail-closed stop happened ($(<$MARK)); checking the agent model's files against the pinned digest before serving"
  # The agent's model first, then (when pinned) the shadow judge and the lab model: all must match before Ollama serves again.
  vok=1
  out=$(/usr/bin/python3 -I $here/model-digest.py verify $MODELS $PIN 2>&1) || vok=0
  if (( vok )) && [[ -e $JUDGE_PIN ]]; then
    if jout=$(/usr/bin/python3 -I $here/model-digest.py verify $MODELS $JUDGE_PIN 2>&1); then out="$out; judge: $jout"
    else vok=0; out="judge model: $jout"; fi
  fi
  if (( vok )) && [[ -e $LAB_PIN ]]; then
    if lout=$(/usr/bin/python3 -I $here/model-digest.py verify $MODELS $LAB_PIN 2>&1); then out="$out; lab: $lout"
    else vok=0; out="lab model: $lout"; fi
  fi
  if (( vok )); then
    log "model verified: $out"; \rm -f -- $MARK
  else
    # The lab pin's re-pin hint only when a lab pin exists, so the line without one reads as before.
    labhint=""; [[ -e $LAB_PIN ]] && labhint="; the lab model: <lab-model> $LAB_PIN"
    log "REFUSING TO START: model check failed after a fail-closed stop: $out (inspect $MODELS; once the store is known good again, re-pin it by hand with: python3 -I $here/model-digest.py record $MODELS <model> $PIN (the judge: <judge-model> $JUDGE_PIN$labhint); the next start then verifies and clears $MARK)"
    exit 1
  fi
fi

# 1. Prove the rule with our own listener before Ollama may bind the port. The listener writes "ready" only after
# listen() returns, and "bindfail <error>" if it cannot bind.
coproc /usr/bin/python3 -I -c '
import socket, sys, time
l = socket.socket(); l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    l.bind(("127.0.0.1", int(sys.argv[1]))); l.listen(4)
except OSError as e:
    print("bindfail", e, flush=True); sys.exit(1)
print("ready", flush=True); time.sleep(10)' $PORT
lpid=$!
line=""
read -r -t 3 -p line 2>/dev/null
if [[ $line != ready ]]; then
  kill $lpid 2>/dev/null; wait $lpid 2>/dev/null
  log "REFUSING TO START: no listener on 127.0.0.1:$PORT for the test (${line:-no ready line in 3 s}): something else may hold the port (lsof -nP -iTCP:$PORT -sTCP:LISTEN)"
  exit 1
fi
why=$(/usr/bin/python3 -I -c "$PROBE" $PORT once); rc=$?
kill $lpid 2>/dev/null; wait $lpid 2>/dev/null
case $rc in
  2) log "pf rule in force (a connection from this account to port $PORT was $why); starting Ollama" ;;
  0) log "REFUSING TO START: this account could connect to port $PORT, so the pf anchor is not in force (sudo zsh llm/install-llm-isolation.sh; check pf is enabled)"; exit 1 ;;
  *) log "REFUSING TO START: the probe of port $PORT was not refused but failed otherwise ($why): not proof that pf is in force"; exit 1 ;;
esac

# 2. Run Ollama and watch the rule.
$OLLAMA serve &
opid=$!
# Ollama must itself hold the port: if it failed to bind (taken in the moment since our test), it exits; stop here.
/bin/sleep 3
kill -0 $opid 2>/dev/null || { log "REFUSING: Ollama exited at start (port $PORT taken?)"; exit 1; }
/usr/bin/python3 -I -c "$PROBE" $PORT watch $MARK $opid > $STATE/agent-llm-probe.out 2>&1 &
wpid=$!
stop=0
trap 'stop=1' TERM INT HUP
while (( ! stop )) && kill -0 $opid 2>/dev/null && kill -0 $wpid 2>/dev/null; do
  /bin/sleep 1
done
if ! kill -0 $wpid 2>/dev/null; then
  # The watchdog ended: it found the rule not in force (and already stopped Ollama), or it died (fail closed too).
  wait $wpid 2>/dev/null; wrc=$?
  [[ -e $MARK ]] || print -r -- "$(date '+%Y-%m-%dT%H:%M:%S') watchdog ended (rc $wrc)" > $MARK
  kill $opid 2>/dev/null; wait $opid 2>/dev/null
  log "pf rule NO LONGER proven (watchdog: $(<$STATE/agent-llm-probe.out), rc $wrc): Ollama stopped; the model is checked before the next start"
  exit 1
fi
kill $wpid 2>/dev/null; wait $wpid 2>/dev/null
kill $opid 2>/dev/null; wait $opid 2>/dev/null
log "Ollama ended (stop requested: $stop)"
exit $(( stop ? 0 : 1 ))
