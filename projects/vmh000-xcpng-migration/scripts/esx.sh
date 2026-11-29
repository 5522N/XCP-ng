#!/bin/zsh
# esx.sh: send one read-only command line to the ESXi SSH terminal in Orca,
# wait for the prompt to come back, and print only the new output.
# Usage: esx.sh "<command>" [wait-seconds]
T=term_0a7f6d6f-9f89-47c1-880d-c777f0cd58e8
# Remember where the output stream ends before sending, so we print only new lines.
start=$(orca terminal read --terminal $T --limit 1 --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["terminal"]["latestCursor"])')
orca terminal send --terminal $T --text "$1" --enter --json >/dev/null
# Poll until the ESXi prompt reappears as the last line (or timeout).
for i in $(seq 1 ${2:-30}); do
  sleep 1
  out=$(orca terminal read --terminal $T --cursor $start --limit 5000 --json)
  last=$(print -r -- "$out" | python3 -c 'import json,sys;t=json.load(sys.stdin)["result"]["terminal"]["tail"];print(t[-1] if t else "")')
  [[ "$last" == "[root@vmh000:"*"]" ]] && break
done
print -r -- "$out" | python3 -c 'import json,sys;print("\n".join(json.load(sys.stdin)["result"]["terminal"]["tail"]))'
