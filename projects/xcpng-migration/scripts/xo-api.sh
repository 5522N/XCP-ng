#!/bin/zsh
# xo-api.sh: call the Xen Orchestra REST API on the VM "xo" (https://$SITE_XO/rest/v0; address from site.conf) as the agent
# account, using XO_AGENT_TOKEN from the macOS Keychain (scripts/secrets.sh).
# Usage: xo-api.sh <path-under-/rest/v0> [extra curl arguments…]
#   e.g. xo-api.sh 'vms?fields=name_label,power_state'
#        xo-api.sh vms/<uuid>/actions/clean_shutdown -X POST
# The token is handed to curl as a config file on stdin (`-K -`), so it never appears on a command
# line or in output. -k accepts XO's self-signed certificate (replace it with a real one later).
set -u   # note: never name a variable "path" in zsh, it is tied to $PATH
rel=${1:?usage: xo-api.sh <path> [curl args]}; shift
source ${0:A:h}/site.sh || exit 1
source ${0:A:h}/secrets.sh; secret_load XO_AGENT_TOKEN || exit 1
{ print -r -- "cookie = \"authenticationToken=${XO_AGENT_TOKEN}\""; } |
  curl -sk --fail-with-body -K - "$@" "https://$SITE_XO/rest/v0/${rel}"
