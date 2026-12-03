#!/bin/zsh
# xo-dom0-trust.sh: make Xen Orchestra verify dom0's TLS certificate before it logs in to dom0 as root, and check
# that it does (security finding F2, 2026-12-02).
#
# Usage:
#   xo-dom0-trust.sh check            read-only: does xo-server trust dom0's pinned certificate (CA file, drop-in,
#                                     running process), and does XO's server entry verify? Prints one line per part;
#                                     exit 0 only when both hold.
#   xo-dom0-trust.sh ensure           make both hold (idempotent; changes nothing when they already do).
#   xo-dom0-trust.sh ensure-setup     the same for scripts/xo-setup.sh: signs in to XO as the owner (XO_ADMIN_*)
#                                     instead of with the agent token, which a token renewal may not have yet.
#
# Why: XO registered dom0 with root's password and `allowUnauthorized: true`, so each time it (re)connected (after a
# restart, a network blip, a forced reset by a LAN attacker, or the reconnect in every root-password rotation) it sent
# root's password to whatever answered TLS on dom0's address. Now:
#   1. xo-server trusts exactly dom0's own self-signed certificate (NODE_EXTRA_CA_CERTS, xo-vm/xo-trust-dom0.sh). The
#      certificate is read from dom0 over SSH, whose host key is checked, and must carry the public key pinned in
#      SITE_DOM0_PIN (site.conf, the one dom0 pin, checked by dom0-pin.sh); it is never taken from a TLS connection
#      across the LAN. dom0's certificate already names dom0's address (IP SAN), so dom0 is not changed.
#   2. XO's server entry gets allowUnauthorized: false (xo-vm/xo-rotate.mjs), read back before it is enabled.
# Order, so that no step sends root's password unchecked (a restart reconnects every enabled entry with the setting it
# has at that moment):
#   a. check; if xo-server already trusts dom0, skip to e.
#   b. read dom0's certificate over SSH, check its pin, install it on the XO VM (with a verified handshake test as
#      user xo first; no credentials are sent by that test). No restart yet.
#   c. if the entry does not verify yet, disable it (server.disable: XO disconnects from dom0; the VMs run on).
#   d. restart xo-server, which now starts with dom0's certificate trusted.
#   e. set allowUnauthorized: false on the entry, read it back, enable it again (if it was enabled, or c disabled it)
#      and wait until it is connected.
# A failure after c leaves the entry DISABLED (XO shows the host offline, the VMs are not affected): run `ensure` again
# once the cause is fixed. Nothing here sends dom0's root password: XO already holds it; this only makes XO check
# dom0 before it uses it.
# Fails closed when dom0 cannot be reached verified (review note n4): an entry that verifies but is enabled and not
# connected is reconnected in step e, and if that fails `ensure` exits 1. xo-setup.sh (token renewal) and
# rotate-credential.sh run `ensure` first, so they then stop before making a token or changing a password.
# Needs: SITE_DOM0_PIN in site.conf; the admin key ~/.ssh/vmh000_xcpng_ed25519 for root@dom0 (only when the
# certificate must be installed) and xoadmin@xo (passwordless sudo); dom0's and XO's host keys in known_hosts.
# Nothing secret is printed: credentials for XO travel as JSON on stdin (jq builds it from the environment).
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/dom0-pin.sh || exit 1            # sets DOM0_PIN; refuses before anything is read or changed
K=~/.ssh/vmh000_xcpng_ed25519
XO=xoadmin@$SITE_XO
XOSSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -i $K $XO)
helper=$here/../xo-vm/xo-trust-dom0.sh
mode=${1:?usage: xo-dom0-trust.sh check|ensure|ensure-setup}

# xo_side MODE ARGS…: run xo-trust-dom0.sh on the XO VM as root (script on stdin, arguments quoted for the remote
# shell). Its stdout (one result line, sometimes a HOLD line) is ours.
xo_side() { "${XOSSH[@]}" "sudo -n bash -s -- ${(j: :)${(qq)@}}" < $helper; }

# xo_entry JSON-SERVER-PART: run xo-rotate.mjs on the XO VM for the server entry, signing in as the mode says.
# The JSON's server part comes from the caller (jq -n --argjson). Prints xo-rotate's result lines.
source $here/secrets.sh
source $here/xo-node.sh   # xo_node: runs the helper from a private mktemp folder on the XO VM (review note n3)
xo_entry() {
  local server=$1
  {
    if [[ $mode == ensure-setup ]]; then
      jq -n --argjson server "$server" '{auth: [{email: env.XO_ADMIN_EMAIL, password: env.XO_ADMIN_PASSWORD}], users: [], server: $server}'
    else
      jq -n --argjson server "$server" '{token: env.XO_AGENT_TOKEN, users: [], server: $server}'
    fi
  } | xo_node $here/../xo-vm/xo-rotate.mjs
}
load_auth() {
  if [[ $mode == ensure-setup ]]; then secret_load XO_ADMIN_EMAIL XO_ADMIN_PASSWORD || exit 1
  else secret_load XO_AGENT_TOKEN || exit 1; fi
}

# read_dom0_cert: dom0's certificate (public; `openssl x509` prints the certificate block only, no private key leaves
# dom0), read over SSH with dom0's host key checked; -n keeps ssh off this script's stdin. Sets cert and cur_pin, and
# refuses (status 1, message) unless its key is one of the pinned ones and it cannot act as a CA (review note n1:
# xo-trust-dom0.sh refuses that too; this stops earlier, before anything is sent to the XO VM).
read_dom0_cert() {
  cert=$(ssh -n -o BatchMode=yes -o StrictHostKeyChecking=yes -i $K root@$SITE_DOM0 \
           'openssl x509 -in /etc/xensource/xapi-ssl.pem') || { echo "FAILED: could not read dom0's certificate over SSH; nothing changed"; return 1; }
  cur_pin=$(print -r -- "$cert" | dom0_pin_of_pem) || { echo "FAILED: what dom0 returned is not a certificate; nothing changed"; return 1; }
  dom0_pin_matches "$cur_pin" || { echo "FAILED: dom0's certificate key is not the one pinned in SITE_DOM0_PIN (re-read the pin as site.conf.example says if dom0's certificate changed on purpose); nothing changed"; return 1; }
  if print -r -- "$cert" | openssl x509 -noout -text 2>/dev/null | grep -qE 'CA:TRUE|Certificate Sign|SSL CA'; then
    echo "FAILED: dom0's certificate could act as a CA (CA:TRUE, Certificate Sign or Netscape SSL CA); it is not given to xo-server as a trust anchor; nothing changed"; return 1
  fi
  return 0
}

# Which pin XO's installed certificate must match (review note n2). With ONE pin, that pin names dom0's current
# certificate and the XO VM is checked against it alone: no dom0 access (a token renewal stays dom0-free). With
# SEVERAL pins ("old;new", only while dom0's certificate is being replaced), either value would match XO's file, so
# a file holding the OLD certificate would pass while dom0 already shows the new one: then dom0's current
# certificate is read over SSH and XO must hold exactly that one.
want_pin=$DOM0_PIN cert='' cur_pin=''
if [[ $DOM0_PIN == *';'* ]]; then
  read_dom0_cert || exit 1
  want_pin=$cur_pin
  print -r -- "SITE_DOM0_PIN holds several pins: checking XO against dom0's CURRENT certificate"
fi

# 1. Trust on the XO VM (read-only check).
trust=$(xo_side check "$want_pin"); trust_rc=$?
hold=${${(M)${(f)trust}:#HOLD *}#HOLD }
trust_line=${${(f)trust}[1]:-}
case $mode in
  check)
    print -r -- "xo-server trust: ${trust_line:-no answer from the XO VM}"
    # The entry, read through the REST API with the agent token (xo-api.sh is pinned to XO's key, F1).
    flag=$(zsh $here/xo-api.sh 'servers?fields=host,allowUnauthorized,status' 2>/dev/null |
             jq -r --arg h "$SITE_DOM0" '.[] | select(.host == $h) |
                 "\(if has("allowUnauthorized") then (.allowUnauthorized | tostring) else "absent" end) \(.status)"' 2>/dev/null)
    case $flag in
      "false "*) print -r -- "XO server entry: verifies dom0's certificate (${flag#* })"; entry_ok=1 ;;
      "true "*)  print -r -- "XO server entry: DOES NOT verify dom0's certificate (allowUnauthorized true; ${flag#* })"; entry_ok=0 ;;
      # Review O2: a missing field is UNKNOWN (XO's model always gives a boolean), never taken as "verifies".
      "absent "*) print -r -- "XO server entry: allowUnauthorized not in XO's answer: unknown, treated as NOT verifying (${flag#* })"; entry_ok=0 ;;
      *)         print -r -- "XO server entry: not found or no answer"; entry_ok=0 ;;
    esac
    (( trust_rc == 0 && entry_ok )) && exit 0 || exit 1 ;;
  ensure|ensure-setup) ;;
  *) print -u2 "usage: xo-dom0-trust.sh check|ensure|ensure-setup"; exit 2 ;;
esac

load_auth
restart_needed=0
if (( trust_rc == 0 )); then
  print -r -- "xo-server already trusts dom0's pinned certificate"
elif (( trust_rc == 3 )); then
  print -r -- "xo-server: ${trust_line#TRUST_MISSING }: installing dom0's certificate"
  # b. dom0's certificate over host-key-checked SSH (read_dom0_cert, above; already read when there are two pins).
  [[ -n $cert ]] || read_dom0_cert || exit 1
  res=$(xo_side install "$SITE_DOM0" "$cur_pin" "$(print -r -- "$cert" | base64 | tr -d '\n')")
  [[ $res == INSTALLED ]] || { echo "FAILED: installing dom0's certificate on the XO VM: ${res:-no answer}; xo-server and its entry unchanged"; exit 1; }
  print -r -- "installed dom0's certificate for xo-server (not yet active)"
  restart_needed=1
else
  echo "FAILED: could not check the XO VM (${trust_line:-no answer}); nothing changed"; exit 1
fi

reenable=false
if (( restart_needed )); then
  # c. Take an entry that does not verify offline BEFORE the restart, or the restart would reconnect it unchecked.
  # On a fresh XO under its setup hold (ensure-setup only) the owner's account may not exist yet, and then no entry
  # can hold our root password (xo-setup.mjs registers dom0 only after creating it): xo-rotate.mjs may then say so.
  allow_no=false; [[ $mode == ensure-setup && $hold == yes ]] && allow_no=true
  out=$(xo_entry "$(jq -nc --arg h "$SITE_DOM0" --argjson a $allow_no '{host: $h, phase: "disable", allowNoSignIn: $a}')"); rc=$?
  print -r -- "$out"
  (( rc == 0 )) || { echo "FAILED: could not take XO's server entry offline before the restart; xo-server NOT restarted (the certificate file is installed but inactive)"; exit 1; }
  [[ $out == *DISABLED_BY_US* ]] && reenable=true
  # d. Restart xo-server with dom0's certificate trusted.
  res=$(xo_side restart)
  [[ $res == RESTARTED ]] || { echo "FAILED: restarting xo-server: ${res:-no answer}${${reenable:#false}:+ (XO's server entry is DISABLED: run this again once fixed)}"; exit 1; }
  print -r -- "xo-server restarted with dom0's certificate trusted"
  # A fresh XO (nothing registered, no sign-in yet): nothing more to do here; xo-setup.mjs registers dom0 verified.
  [[ $out == *"no owner sign-in on a fresh XO"* ]] && { echo "XO_DOM0_TRUST_OK (fresh XO: dom0 not registered yet)"; exit 0; }
fi

# e. The entry verifies, is enabled again when it was, and is connected. (ensure-setup on a held, fresh XO: as in c.)
allow_no=false; [[ $mode == ensure-setup && $hold == yes ]] && allow_no=true
out=$(xo_entry "$(jq -nc --arg h "$SITE_DOM0" --argjson r $reenable --argjson a $allow_no '{host: $h, phase: "verify", reenable: $r, allowNoSignIn: $a}')"); rc=$?
print -r -- "$out"
(( rc == 0 )) || { echo "FAILED: XO's server entry does not verify dom0 or did not reconnect (see above)"; exit 1; }
echo "XO_DOM0_TRUST_OK"
