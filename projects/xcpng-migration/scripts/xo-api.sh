#!/bin/zsh
# xo-api.sh: call the Xen Orchestra REST API on the VM "xo" (https://$SITE_XO/rest/v0; address from site.conf) as the agent
# account, using XO_AGENT_TOKEN from the macOS Keychain (scripts/secrets.sh).
# Usage: xo-api.sh <path-under-/rest/v0> [extra curl arguments…]
#   e.g. xo-api.sh 'vms?fields=name_label,power_state'
#        xo-api.sh vms/<uuid>/actions/clean_shutdown -X POST
# The token is handed to curl as a config file on stdin (`-K -`), so it never appears on a command
# line or in output. -k accepts XO's self-signed certificate (replace it with a real one later).
# Time limits (E139, 2026-12-01): without them a stalled XO (TCP accepted, no answer) hung the unattended patch run,
# which holds patch.lock, and with it every broker operation. Every call gets --connect-timeout 10 and --max-time:
# 300 s by default, 3600 s for a path with sync=true (XO answers only when the action has finished: a snapshot, or a
# clean reboot of a Windows guest installing updates). XO_API_MAX_TIME overrides the default, and a caller's own
# --max-time among the extra arguments wins as well (curl uses the last value given).
set -u   # note: never name a variable "path" in zsh, it is tied to $PATH
rel=${1:?usage: xo-api.sh <path> [curl args]}; shift
source ${0:A:h}/site.sh || exit 1
if [[ $rel == *sync=true* ]]; then maxt=${XO_API_MAX_TIME:-3600}; else maxt=${XO_API_MAX_TIME:-300}; fi
[[ $maxt == <1-> ]] || { print -u2 "xo-api.sh: XO_API_MAX_TIME must be a whole number of seconds"; exit 2; }
source ${0:A:h}/secrets.sh; secret_load XO_AGENT_TOKEN || exit 1
{ print -r -- "cookie = \"authenticationToken=${XO_AGENT_TOKEN}\""; } |
  curl -sk --fail-with-body --connect-timeout 10 --max-time $maxt -K - "$@" "https://$SITE_XO/rest/v0/${rel}"
