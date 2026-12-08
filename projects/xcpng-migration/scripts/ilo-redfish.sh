#!/bin/zsh
# ilo-redfish.sh: call the iLO 4 Redfish API on vmh000 (https://$SITE_ILO/redfish/v1/...; address from site.conf) as Administrator.
# Usage: ilo-redfish.sh <path-under-/redfish/v1/> [extra curl args…]
#   e.g. ilo-redfish.sh Systems/1/ | jq .PowerState
#        ilo-redfish.sh Systems/1/ -X PATCH -H 'Content-Type: application/json' -d '{"Boot":{…}}'
# User: the literal Administrator, or, when ILO_USER_ITEM names a Keychain item, that item's value (phase 12: a
# read-only monitor account for the broker's hardware monitor); loaded like the password and never printed.
# Password: ILO_ADMIN_PASSWORD from the Keychain (secrets.sh), or another item named by ILO_PW_ITEM
# (used to prove a pending value during rotation). It reaches curl as a config file on stdin (-K -),
# never on a command line or in output. -k: the iLO's certificate is self-signed, so the chain cannot be verified;
# instead --pinnedpubkey checks the server's public key against SITE_ILO_PIN (site.conf, checked by ilo-pin.sh
# before the Keychain is read; F11, 2026-12-02), so the password is sent only to the real iLO. Without a valid pin
# the script refuses (status 1); a server with another key makes curl stop before sending (status 90, explained).
set -u
rel=${1:?usage: ilo-redfish.sh <path> [curl args]}; shift
source ${0:A:h}/site.sh || exit 1
source ${0:A:h}/ilo-pin.sh || exit 1   # sets ILO_PIN; refuses before the Keychain is read
source ${0:A:h}/secrets.sh
item=${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD}
secret_load $item || exit 1
ilo_user=Administrator                       # default; replaced only when ILO_USER_ITEM names a Keychain item
if [[ -n ${ILO_USER_ITEM:-} ]]; then
  uitem=$ILO_USER_ITEM
  secret_load $uitem || exit 1               # refuses (status 1) if the item is missing; the value is never echoed
  ilo_user=${(P)uitem}
fi
{ print -r -- "user = \"${ilo_user}:${(P)item}\""; } |
  curl -sk --max-time 30 --pinnedpubkey "$ILO_PIN" -K - "$@" "https://$SITE_ILO/redfish/v1/${rel}"
rc=$?                    # curl's status stays the script's status, as before
ilo_pin_explain $rc
exit $rc
