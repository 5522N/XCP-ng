#!/bin/zsh
# ilo-rotate.sh: rotate the iLO 4 Administrator password on vmh000 ($SITE_ILO from site.conf) to a fresh
# 39-character alphanumeric value (iLO 4 accepts at most 39 characters; the owner's rule is 40,
# so this is the nearest the device allows).
# Steps: check the iLO can be authenticated (SITE_ILO_PIN in site.conf, its SSH host key in known_hosts;
# refused otherwise, nothing changed) → generate → ILO_ADMIN_PASSWORD_PENDING in the Keychain → Redfish PATCH of
# AccountService/Accounts/1 {"Password": …}, authenticated with the CURRENT password → prove with a
# Redfish GET and an SSH login using the NEW value → promote to ILO_ADMIN_PASSWORD.
# Secrets reach curl only inside the config it reads on stdin (-K -): user and request body.
# If the PATCH fails, the pending item is discarded and the old password still works; if the
# proof fails after a successful PATCH, the pending item is KEPT (it may be the live value).
# Every HTTPS call is pinned to the iLO's public key (SITE_ILO_PIN in site.conf, checked by ilo-pin.sh; F11,
# 2026-12-02), so neither the current nor the new password goes to a device spoofing the iLO's address. The pin
# is checked FIRST: without a valid one the script refuses before anything is generated, stored or sent.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/ilo-pin.sh || exit 1   # sets ILO_PIN; a refusal here leaves the iLO and the Keychain untouched
source $here/secrets.sh
# The iLO must be AUTHENTICATED before anything is generated or sent (F10, CWE-295). The PATCH carries the CURRENT
# password (Basic auth) and the NEW one (body), and both proofs send the new one again, so a peer that merely
# answers for $SITE_ILO (ARP spoofing on the LAN, say) must never get a byte of them:
#   - HTTPS: the iLO's certificate is self-signed for no name we connect to, so curl keeps -k (no CA chain or
#     address to check), but the PATCH and the Redfish proof also pin the certificate's PUBLIC KEY with
#     --pinnedpubkey, which curl enforces even together with -k: on a mismatch it aborts the TLS handshake before
#     sending any of the request. The pin is SITE_ILO_PIN in site.conf, checked by ilo-pin.sh (see site.conf.example),
#     recorded once by the owner; it is never read off the wire here, which would trust whoever answers now.
#   - SSH: ilo-ssh.sh checks the host key strictly (no accept-new), so the iLO's ssh-rsa key (the only host key
#     type ilo-ssh.sh asks for) must already be in ~/.ssh/known_hosts.
# Both are checked HERE, before the pending item exists, so a missing pin or host key stops the rotation with
# nothing changed, never half-way (after a PATCH the iLO already holds the new value).
if ! ssh-keygen -F $SITE_ILO 2>/dev/null | grep -q ' ssh-rsa '; then
  echo "REFUSED: no ssh-rsa host key for the iLO in ~/.ssh/known_hosts (ilo-ssh.sh checks it strictly); nothing changed"
  exit 1
fi
LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 39 | secret_put ILO_ADMIN_PASSWORD_PENDING || exit 1
secret_load ILO_ADMIN_PASSWORD ILO_ADMIN_PASSWORD_PENDING || exit 1
# A pin mismatch ends curl before the request is sent: http_code is then 000 and the branch below discards the
# pending item, which is right, since nothing reached the iLO.
code=$({ print -r -- "user = \"Administrator:$ILO_ADMIN_PASSWORD\""
         print -r -- "data = \"{\\\"Password\\\": \\\"$ILO_ADMIN_PASSWORD_PENDING\\\"}\"" } |
       curl -sk --max-time 30 --pinnedpubkey "$ILO_PIN" -K - -X PATCH -H 'Content-Type: application/json' \
            -o /dev/null -w '%{http_code}' https://$SITE_ILO/redfish/v1/AccountService/Accounts/1/)
rc=$?   # curl's status: 90 = the pin did not match, nothing was sent (code is then 000)
if [[ $code != 200 ]]; then
  security delete-generic-password -s $VMH_SERVICE -a ILO_ADMIN_PASSWORD_PENDING $VMH_KEYCHAIN >/dev/null 2>&1
  ilo_pin_explain $rc
  echo "FAILED: PATCH returned HTTP $code (old password unchanged)"; exit 1
fi
echo "PATCH accepted (HTTP 200)"
sleep 5
# The proof is pinned too: ilo-redfish.sh pins every call to SITE_ILO_PIN (ilo-pin.sh), the same key as the PATCH.
st=$(ILO_PW_ITEM=ILO_ADMIN_PASSWORD_PENDING zsh $here/ilo-redfish.sh Managers/1/ -o /dev/null -w '%{http_code}')
[[ $st == 200 ]] && echo "proved: Redfish login with the new value" || { echo "FAILED: Redfish with new value HTTP $st (pending KEPT)"; exit 1; }
if printf 'exit\n' | ILO_PW_ITEM=ILO_ADMIN_PASSWORD_PENDING perl -e 'alarm shift; exec @ARGV' 40 zsh $here/ilo-ssh.sh -T 2>&1 | grep -q 'logged-in'; then
  echo "proved: SSH login with the new value"
else echo "FAILED: SSH with the new value (pending KEPT)"; exit 1; fi
secret_get ILO_ADMIN_PASSWORD_PENDING | secret_put ILO_ADMIN_PASSWORD || { echo "FAILED: promote (pending KEPT)"; exit 1; }
security delete-generic-password -s $VMH_SERVICE -a ILO_ADMIN_PASSWORD_PENDING $VMH_KEYCHAIN >/dev/null 2>&1
echo "PROMOTED ILO_ADMIN_PASSWORD"
