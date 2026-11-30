#!/bin/zsh
# xapi-login-test.sh: prove a root password works against XAPI on vmh000 without changing anything.
# Usage: xapi-login-test.sh [KEYCHAIN_ITEM_NAME]   (default XCPNG_ROOT_PASSWORD)
# Logs in with session.login_with_password over XAPI's JSON-RPC (the password goes inside a JSON body
# piped to curl's stdin, never on a command line), logs out again, prints only OK or FAILED.
set -u
source ${0:A:h}/site.sh || exit 1
source ${0:A:h}/secrets.sh
item=${1:-XCPNG_ROOT_PASSWORD}
secret_load $item || exit 1
body=$(jq -nc --arg p "${(P)item}" '{jsonrpc:"2.0",method:"session.login_with_password",params:["root",$p,"1.0","vmh000-login-test"],id:1}')
resp=$(print -r -- "$body" | curl -sk --max-time 20 -H 'Content-Type: application/json' --data-binary @- https://$SITE_DOM0/jsonrpc)
sess=$(print -r -- "$resp" | jq -r '.result // empty')
if [[ $sess == OpaqueRef:* ]]; then
  jq -nc --arg s "$sess" '{jsonrpc:"2.0",method:"session.logout",params:[$s],id:2}' |
    curl -sk --max-time 20 -H 'Content-Type: application/json' --data-binary @- https://$SITE_DOM0/jsonrpc >/dev/null
  echo "XAPI login with $item: OK"
else
  echo "XAPI login with $item: FAILED ($(print -r -- "$resp" | jq -r '.error.message // .error // "no response"' 2>/dev/null | head -c 80))"
  exit 1
fi
