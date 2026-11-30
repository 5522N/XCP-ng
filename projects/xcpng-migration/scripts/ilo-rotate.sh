#!/bin/zsh
# ilo-rotate.sh: rotate the iLO 4 Administrator password on vmh000 ($SITE_ILO from site.conf) to a fresh
# 39-character alphanumeric value (iLO 4 accepts at most 39 characters; the owner's rule is 40,
# so this is the nearest the device allows).
# Steps: generate → ILO_ADMIN_PASSWORD_PENDING in the Keychain → Redfish PATCH of
# AccountService/Accounts/1 {"Password": …}, authenticated with the CURRENT password → prove with a
# Redfish GET and an SSH login using the NEW value → promote to ILO_ADMIN_PASSWORD.
# Secrets reach curl only inside the config it reads on stdin (-K -): user and request body.
# If the PATCH fails, the pending item is discarded and the old password still works; if the
# proof fails after a successful PATCH, the pending item is KEPT (it may be the live value).
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 39 | secret_put ILO_ADMIN_PASSWORD_PENDING || exit 1
secret_load ILO_ADMIN_PASSWORD ILO_ADMIN_PASSWORD_PENDING || exit 1
code=$({ print -r -- "user = \"Administrator:$ILO_ADMIN_PASSWORD\""
         print -r -- "data = \"{\\\"Password\\\": \\\"$ILO_ADMIN_PASSWORD_PENDING\\\"}\"" } |
       curl -sk --max-time 30 -K - -X PATCH -H 'Content-Type: application/json' \
            -o /dev/null -w '%{http_code}' https://$SITE_ILO/redfish/v1/AccountService/Accounts/1/)
if [[ $code != 200 ]]; then
  security delete-generic-password -s $VMH_SERVICE -a ILO_ADMIN_PASSWORD_PENDING $VMH_KEYCHAIN >/dev/null 2>&1
  echo "FAILED: PATCH returned HTTP $code (old password unchanged)"; exit 1
fi
echo "PATCH accepted (HTTP 200)"
sleep 5
st=$(ILO_PW_ITEM=ILO_ADMIN_PASSWORD_PENDING zsh $here/ilo-redfish.sh Managers/1/ -o /dev/null -w '%{http_code}')
[[ $st == 200 ]] && echo "proved: Redfish login with the new value" || { echo "FAILED: Redfish with new value HTTP $st (pending KEPT)"; exit 1; }
if printf 'exit\n' | ILO_PW_ITEM=ILO_ADMIN_PASSWORD_PENDING perl -e 'alarm shift; exec @ARGV' 40 zsh $here/ilo-ssh.sh -T 2>&1 | grep -q 'logged-in'; then
  echo "proved: SSH login with the new value"
else echo "FAILED: SSH with the new value (pending KEPT)"; exit 1; fi
secret_get ILO_ADMIN_PASSWORD_PENDING | secret_put ILO_ADMIN_PASSWORD || { echo "FAILED: promote (pending KEPT)"; exit 1; }
security delete-generic-password -s $VMH_SERVICE -a ILO_ADMIN_PASSWORD_PENDING $VMH_KEYCHAIN >/dev/null 2>&1
echo "PROMOTED ILO_ADMIN_PASSWORD"
