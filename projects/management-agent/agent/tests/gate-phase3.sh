#!/bin/zsh
# gate-phase3.sh: the phase 3 gate (PLAN.md): crash the agent in the middle of a tool call and check
# that the conversation still gets its answer after the container comes back.
#
#   1. ask (without waiting) for the host health checks: the model calls host_health, which takes the
#      broker 10-20 s (SSH to dom0 and xo);
#   2. as soon as the transcript shows that tool call (polled every 0.2 s), SIGKILL the node process inside
#      the container (a crash, not `docker stop`). host_health takes the broker only ~2.5 s, so the kill
#      must be immediate; the broker log then proves it was mid-flight (a health request that finished
#      AFTER the kill time, then a second one after the restart);
#   3. Docker's restart policy (unless-stopped) must bring the container back by itself;
#   4. the same submission must then settle "done" with an answer, and the transcript must hold a
#      host_health result: the replay-safe tool ran again after the crash (the broker log shows both runs).
# Tokens: read from the Keychain into curl's config on stdin, never on a command line or printed.
set -u
here=${0:A:h}
source $here/../../../xcpng-migration/scripts/secrets.sh
api() {   # api METHOD PATH [JSON-BODY]  (the body goes in an array: zsh would keep "${3:+--data $3}" as ONE word)
  local data=(); (( $# >= 3 )) && data=(--data "$3")
  { print -r -- "header = \"Authorization: Bearer $(secret_get AGENT_API_TOKEN)\""; } |
    curl -s -K - -X $1 -H 'content-type: application/json' $data "http://127.0.0.1:8470$2"
}
say() { echo "$(date +%T) $*"; }
# Bad input must be refused with 4xx and must NOT take down the Harness (any storage error is fatal to
# it): an inherited property name, a negative limit, a huge cursor, a non-numeric submission id.
started_before=$(docker inspect -f '{{.State.StartedAt}}' vmh000-agent)
for probe in "/api/conversations/constructor/entries" "/api/conversations/ops/entries?limit=-5" \
             "/api/conversations/ops/entries?after=1e999" "/api/submissions/99999999999999999999" "/api/submissions/0"; do
  code=$( { print -r -- "header = \"Authorization: Bearer $(secret_get AGENT_API_TOKEN)\""; } | curl -s -o /dev/null -w '%{http_code}' -K - "http://127.0.0.1:8470$probe")
  [[ $code == 4?? ]] && say "bad input refused: $probe -> $code" || { say "FAIL bad input $probe -> $code"; exit 1; }
done
[[ $(docker inspect -f '{{.State.StartedAt}}' vmh000-agent) == $started_before ]] && say "agent still up after the bad inputs" || { say "FAIL a bad input restarted the agent"; exit 1; }

# The broker caches health for 60 s; a cached answer takes 1 ms and the kill would miss the call.
say "waiting 65 s so the broker's health cache is cold"; sleep 65
conv="gate-$(date +%H%M%S)"
sub=$(api POST /api/conversations/$conv/messages '{"text":"Run the host health checks and tell me whether anything failed.","wait_s":0}' | jq -r .submission_id)
[[ $sub == <-> ]] || { say "FAIL could not submit"; exit 1; }
submitted=$(date -u +%FT%T); say "submitted $sub in conversation $conv"

# Node renames its main thread ("MainThread" in /proc/<pid>/comm), so match the command line instead.
pid=$(docker exec vmh000-agent sh -c 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null | grep -q "^node src/main.ts" && basename $p; done' | head -1)
[[ $pid == <-> ]] || { say "FAIL could not find the node process"; exit 1; }
nowms() { /usr/bin/python3 -c 'import datetime; print(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z")'; }  # macOS date has no %N
started0=$(docker inspect -f '{{.State.StartedAt}}' vmh000-agent)
# Since 2026-12-01 (E075) the gate FAILS when the call is not seen within 90 s or the kill does not go through:
# before, it killed anyway after the timeout and logged "call seen", and a failed kill left $killed unset, so
# set -u aborted with an unrelated message.
seen=0
for i in {1..450}; do
  api GET "/api/conversations/$conv/entries?limit=50" | jq -e '[.entries[].tool_calls[]?.name] | index("host_health")' >/dev/null && { seen=1; break; }
  sleep 0.2
done
(( seen )) || { say "FAIL the host_health call was not seen within 90 s; no SIGKILL sent (conversation $conv, submission $sub)"; exit 1; }
docker exec vmh000-agent sh -c "kill -9 $pid" || { say "FAIL could not send SIGKILL to node (pid $pid) in the container"; exit 1; }
killed=$(nowms)
say "host_health call seen; SIGKILL sent to node (pid $pid) at $killed"

for i in {1..60}; do
  st=$(docker inspect -f '{{.State.StartedAt}} {{.State.Health.Status}}' vmh000-agent 2>/dev/null)
  [[ ${st% *} != $started0 && ${st#* } == healthy ]] && break
  sleep 2
done
say "container after the crash: started ${st% *}, ${st#* }, restarts $(docker inspect -f '{{.RestartCount}}' vmh000-agent)"
[[ ${st% *} != $started0 ]] || { say "FAIL the restart policy did not bring the container back"; exit 1; }

res=$(api GET "/api/submissions/$sub?wait_s=300")
say "submission $sub: $(jq -r .status <<< $res)"
jq -r '.answer // .reason // empty' <<< $res | sed 's/^/    /'
results=$(api GET "/api/conversations/$conv/entries?limit=100" | jq '[.entries[] | select(.role == "toolResult" and .tool == "host_health")] | length')
say "host_health results in the transcript: $results"
say "broker health requests since the submit (finish time, status, duration):"
grep '/v1/health' ~/Library/Logs/vmh000-agent-broker.log | awk -v t="$submitted" '$1 >= t' | sed 's/^/    /' 
[[ $(jq -r .status <<< $res) == done && $results -ge 1 ]] && echo "GATE PASS" || { echo "GATE FAIL"; exit 1; }
