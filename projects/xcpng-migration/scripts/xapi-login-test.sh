#!/bin/zsh
# xapi-login-test.sh: prove a root password works against XAPI on vmh000 without changing anything.
# Usage: xapi-login-test.sh [KEYCHAIN_ITEM_NAME]   (default XCPNG_ROOT_PASSWORD)
# Logs in with session.login_with_password over XAPI's JSON-RPC (the password goes inside a JSON body
# piped to curl's stdin, never on a command line), logs out again, prints only OK or FAILED.
#
# TLS (security finding F4, 2026-12-02): both calls are pinned to dom0's TLS public key (SITE_DOM0_PIN in site.conf,
# checked by dom0-pin.sh). They used to run with -k alone, so whatever answered TCP 443 on dom0's address (a LAN host
# ARP-spoofing it, while passing port 22 through so the SSH steps of a rotation still succeed) received root's
# password; rotate-credential.sh runs this script right after it sets a NEW root password, so that was the live one.
# curl keeps -k (the certificate is self-signed: there is no chain to check) and adds --pinnedpubkey, which it enforces
# even with -k: on a mismatch it drops the connection after the handshake and sends nothing (exit 90, explained on
# stderr). The logout is pinned as well, because it carries the session the login opened.
# A missing or malformed SITE_DOM0_PIN stops the script BEFORE the Keychain is read (nothing is sent).
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/dom0-pin.sh || exit 1          # sets DOM0_PIN; a refusal here reads no secret and sends nothing
source $here/secrets.sh
item=${1:-XCPNG_ROOT_PASSWORD}
secret_load $item || exit 1
body=$(jq -nc --arg p "${(P)item}" '{jsonrpc:"2.0",method:"session.login_with_password",params:["root",$p,"1.0","vmh000-login-test"],id:1}')
resp=$(print -r -- "$body" | curl -sk --pinnedpubkey "$DOM0_PIN" --max-time 20 -H 'Content-Type: application/json' --data-binary @- https://$SITE_DOM0/jsonrpc)
rc=$?   # curl's status: no pipefail here, so the pipeline's status is the last command's (curl)
unset body
if (( rc == 90 )); then
  dom0_pin_explain $rc
  echo "XAPI login with $item: FAILED (dom0's TLS key did not match SITE_DOM0_PIN; nothing was sent)"
  exit 1
fi
sess=$(print -r -- "$resp" | jq -r '.result // empty')
if [[ $sess == OpaqueRef:* ]]; then
  jq -nc --arg s "$sess" '{jsonrpc:"2.0",method:"session.logout",params:[$s],id:2}' |
    curl -sk --pinnedpubkey "$DOM0_PIN" --max-time 20 -H 'Content-Type: application/json' --data-binary @- https://$SITE_DOM0/jsonrpc >/dev/null
  echo "XAPI login with $item: OK"
else
  echo "XAPI login with $item: FAILED ($(print -r -- "$resp" | jq -r '.error.message // .error // "no response"' 2>/dev/null | head -c 80))"
  exit 1
fi
