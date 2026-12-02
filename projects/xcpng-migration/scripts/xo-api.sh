#!/bin/zsh
# xo-api.sh: call the Xen Orchestra REST API on the VM "xo" (https://$SITE_XO/rest/v0; address from site.conf) as the agent
# account, using XO_AGENT_TOKEN from the macOS Keychain (scripts/secrets.sh).
# Usage: xo-api.sh <path-under-/rest/v0> [extra curl arguments…]
#   e.g. xo-api.sh 'vms?fields=name_label,power_state'
#        xo-api.sh vms/<uuid>/actions/clean_shutdown -X POST
# The token is handed to curl as a config file on stdin (`-K -`), so it never appears on a command
# line or in output.
# TLS (CWE-295, 2026-12-02): the token is an XO admin's, so curl must know it talks to the real xo before sending it.
# XO's certificate is self-signed and reached by address, so -k still skips the CA chain and the name check, but
# --pinnedpubkey checks the server's public key against SITE_XO_PINNEDPUBKEY from site.conf (see site.conf.example
# for its form and how to take it safely); on a mismatch curl aborts the handshake before it sends anything, the
# cookie included (curl's manual: the pin is enforced even with -k). With -k alone, any machine that answered on
# SITE_XO's address (a LAN guest ARP-spoofing it) collected the token. No valid pin, no call: the script refuses
# before it even loads the token. The pin goes AFTER the caller's arguments, so no caller can replace it (curl keeps
# the last value given).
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
# The pin must be exactly "sha256//" + a base64 SHA-256 (43 characters and "="), several joined by ";" while a key
# is being replaced. The shape is checked strictly because curl reads any other value as the path of a key FILE, and
# an empty value as no pin at all: either would quietly undo the check.
pin=${SITE_XO_PINNEDPUBKEY-}
if [[ ! $pin =~ '^sha256//[A-Za-z0-9+/]{43}=(;sha256//[A-Za-z0-9+/]{43}=)*$' ]]; then
  print -u2 "xo-api.sh: SITE_XO_PINNEDPUBKEY in site.conf is missing or not of the form sha256//<base64>: refusing to send the XO token to an unverified server (see site.conf.example)"
  exit 2
fi
source ${0:A:h}/secrets.sh; secret_load XO_AGENT_TOKEN || exit 1
{ print -r -- "cookie = \"authenticationToken=${XO_AGENT_TOKEN}\""; } |
  curl -sk --fail-with-body --connect-timeout 10 --max-time $maxt -K - "$@" --pinnedpubkey "$pin" "https://$SITE_XO/rest/v0/${rel}"
rc=$?
# curl exit 90 (CURLE_SSL_PINNEDPUBKEYNOTMATCH): the server's key is not the pinned one and nothing was sent. -s
# hides curl's own message, so name the cause here: someone in the middle, or XO has a new key (re-pin it).
(( rc == 90 )) && print -u2 "xo-api.sh: the server at $SITE_XO did not show the pinned public key (SITE_XO_PINNEDPUBKEY); nothing was sent. If XO's certificate key was changed on purpose, take the new pin as site.conf.example describes"
exit $rc
