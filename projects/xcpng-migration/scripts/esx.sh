#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced; kept only as a record of the migration
# (owner's decision: not deleted, not moved). It drove a terminal of the Orca app that no longer exists.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# esx.sh: send one read-only command line to the ESXi SSH terminal in Orca,
# wait for the prompt to come back, and print only the new output.
# Usage: ESX_TERMINAL=<Orca terminal id> esx.sh "<command>" [wait-seconds]
# The terminal id used to be fixed in this file (one session's terminal, long gone); since 2026-12-01 (E111) it must
# be given in ESX_TERMINAL, so the script never types into whatever terminal happens to carry an old id.
T=${ESX_TERMINAL:?set ESX_TERMINAL to the Orca terminal id of the ESXi SSH session}
source ${0:A:h}/site.sh || exit 1   # SITE_HOST_NAME: the ESXi prompt shows the host name
# Remember where the output stream ends before sending, so we print only new lines.
start=$(orca terminal read --terminal $T --limit 1 --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["terminal"]["latestCursor"])')
orca terminal send --terminal $T --text "$1" --enter --json >/dev/null
# Poll until the ESXi prompt reappears as the last line (or timeout).
for i in $(seq 1 ${2:-30}); do
  sleep 1
  out=$(orca terminal read --terminal $T --cursor $start --limit 5000 --json)
  last=$(print -r -- "$out" | python3 -c 'import json,sys;t=json.load(sys.stdin)["result"]["terminal"]["tail"];print(t[-1] if t else "")')
  [[ "$last" == "[root@$SITE_HOST_NAME:"*"]" ]] && break
done
print -r -- "$out" | python3 -c 'import json,sys;print("\n".join(json.load(sys.stdin)["result"]["terminal"]["tail"]))'
