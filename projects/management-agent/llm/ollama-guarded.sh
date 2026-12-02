#!/bin/zsh
# ollama-guarded.sh: start the agent's Ollama only while the pf rule that guards it is IN FORCE, and stop it the moment
# the rule is not (finding F23, team lead's condition 2026-12-02: fail closed if pf is disabled). Run by the LaunchAgent
# local.vmh000.agent-llm in place of `ollama serve`.
#
# Why a probe and not a configuration read: reading pf's state needs root, and this runs as the owner. The rule's EFFECT
# is testable without root: the anchor (install-llm-isolation.sh) refuses every connection to port 11436 that does not
# come from the proxy's account, so a connection from THIS process (the owner's account) must be refused.
#   1. Before Ollama starts, a throwaway listener of our own holds 127.0.0.1:11436 and we try to connect to it. Accepted
#      means pf is not in force: Ollama is NOT started (exit 1; launchd retries after ThrottleInterval). Refused means
#      the rule works; the listener is closed and Ollama starts on the port.
#   2. While Ollama runs, the same connection is tried every PROBE_S seconds. If it is ever ACCEPTED (pf disabled, the
#      anchor flushed), Ollama is stopped at once and the script exits 1. Exposure after pf goes away: at most PROBE_S s.
# With Ollama stopped the agent gets errors from its proxy (502), never open access to the model API. A stop or crash of
# Ollama itself ends this script too, so launchd restarts the pair.
# The owner's everyday Ollama (port 11434) is not touched.
set -u
# GUARD_PORT and OLLAMA_BIN exist for the offline test only (a free port, a stand-in program); launchd sets neither.
PORT=${GUARD_PORT:-11436} PROBE_S=5
OLLAMA=${OLLAMA_BIN:-/Applications/Ollama.app/Contents/Resources/ollama}
log() { print -r -- "$(date '+%Y-%m-%dT%H:%M:%S') ollama-guarded: $*"; }

# connect_ok: exit 0 when a TCP connection from this account to 127.0.0.1:$PORT is ACCEPTED (2 s limit).
connect_ok() {
  /usr/bin/python3 -I -c '
import socket, sys
s = socket.socket(); s.settimeout(2)
try: s.connect(("127.0.0.1", int(sys.argv[1]))); sys.exit(0)
except OSError: sys.exit(1)
finally: s.close()' $PORT
}

# 1. Prove the rule with our own listener before Ollama may bind the port.
/usr/bin/python3 -I -c '
import socket, sys, time
l = socket.socket(); l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
l.bind(("127.0.0.1", int(sys.argv[1]))); l.listen(4); time.sleep(6)' $PORT &
lpid=$!
/bin/sleep 1
# n6 (review): our own listener must hold the port. If it could not bind, something else already listens on 11436 (a
# squatter, or a stray Ollama): never start, never trust that port.
if ! kill -0 $lpid 2>/dev/null; then
  log "REFUSING TO START: could not bind 127.0.0.1:$PORT for the test, so something else already listens there (lsof -nP -iTCP:$PORT -sTCP:LISTEN)"
  exit 1
fi
if connect_ok; then
  kill $lpid 2>/dev/null; wait $lpid 2>/dev/null
  log "REFUSING TO START: this account could connect to port $PORT, so the pf anchor is not in force (sudo zsh llm/install-llm-isolation.sh; check pf is enabled)"
  exit 1
fi
kill $lpid 2>/dev/null; wait $lpid 2>/dev/null
log "pf rule in force (a connection from this account to port $PORT was refused); starting Ollama"

# 2. Run Ollama and watch the rule.
$OLLAMA serve &
opid=$!
# n6: Ollama must itself hold the port: if it failed to bind (taken in the moment since our test), it exits; stop here.
/bin/sleep 3
kill -0 $opid 2>/dev/null || { log "REFUSING: Ollama exited at start (port $PORT taken?)"; exit 1; }
stop=0
trap 'stop=1' TERM INT HUP
while (( ! stop )) && kill -0 $opid 2>/dev/null; do
  /bin/sleep $PROBE_S
  if connect_ok; then
    log "pf rule NO LONGER in force (this account connected to port $PORT): stopping Ollama"
    kill $opid 2>/dev/null; wait $opid 2>/dev/null
    exit 1
  fi
done
kill $opid 2>/dev/null; wait $opid 2>/dev/null
log "Ollama ended (stop requested: $stop)"
exit $(( stop ? 0 : 1 ))
