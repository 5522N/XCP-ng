#!/bin/zsh
# ilo-redfish.sh: call the iLO 4 Redfish API on vmh000 (https://$SITE_ILO/redfish/v1/...; address from site.conf) as Administrator.
# Usage: ilo-redfish.sh <path-under-/redfish/v1/> [extra curl args…]
#   e.g. ilo-redfish.sh Systems/1/ | jq .PowerState
#        ilo-redfish.sh Systems/1/ -X PATCH -H 'Content-Type: application/json' -d '{"Boot":{…}}'
# Password: ILO_ADMIN_PASSWORD from the Keychain (secrets.sh), or another item named by ILO_PW_ITEM
# (used to prove a pending value during rotation). It reaches curl as a config file on stdin (-K -),
# never on a command line or in output. -k: the iLO's certificate is self-signed.
set -u
rel=${1:?usage: ilo-redfish.sh <path> [curl args]}; shift
source ${0:A:h}/site.sh || exit 1
source ${0:A:h}/secrets.sh
item=${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD}
secret_load $item || exit 1
{ print -r -- "user = \"Administrator:${(P)item}\""; } |
  curl -sk --max-time 30 -K - "$@" "https://$SITE_ILO/redfish/v1/${rel}"
