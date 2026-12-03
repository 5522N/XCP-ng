#!/bin/zsh
# dom0-pin.sh: check dom0's pinned TLS public key (SITE_DOM0_PIN in site.conf) before a script sends the dom0 root
# password, or a XAPI session made with it, to dom0 over HTTPS. The ONE place dom0's pin is read and checked: every
# script that talks TLS to dom0 with root's credentials sources it (xapi-login-test.sh, xapi-import-raw.sh), and
# xo-dom0-trust.sh uses it to check the certificate it gives Xen Orchestra (security findings F4 and F2, 2026-12-02).
#
# Use (in a zsh script, AFTER `source …/site.sh || exit 1` and BEFORE anything reads the Keychain or changes state):
#     source $here/dom0-pin.sh || exit 1
# then give every curl call that carries the password or a session  --pinnedpubkey "$DOM0_PIN"  (keep -k: dom0's
# certificate is self-signed, so curl has no chain to verify; the pin is what proves the server is dom0), and after
# such a call
#     dom0_pin_explain $rc      # explains curl's exit 90 (pin mismatch) on stderr; prints nothing otherwise
#
# Why (F4): with -k alone curl accepts ANY certificate, so a LAN host that answers for SITE_DOM0 on port 443 (ARP
# spoofing; port 22 can be passed through untouched, so the host-key-checked SSH steps still succeed) would receive
# root's password in the login body. With --pinnedpubkey curl ends the connection right after the TLS handshake,
# before it sends a byte of the request, unless the server's public key matches the pin.
#
# Behaviour (the same rules as ilo-pin.sh, so the two read alike):
#   - Fails closed: a missing or empty SITE_DOM0_PIN, or one not of the exact form below, is refused (message on
#     stderr, status 1, stdout untouched because callers pipe or capture it).
#   - Accepted form: sha256//<base64 of the SHA-256 of the DER public key> (44 characters ending in "="), or several
#     such values joined by ";" (to accept dom0's next certificate before it is installed). Nothing else: in
#     particular no file path, which curl's --pinnedpubkey would otherwise read as a key file.
#   - On success sets the global DOM0_PIN (not exported) and defines dom0_pin_explain, dom0_pin_of_pem and
#     dom0_pin_matches.
#   - SITE_DOM0_PIN is deliberately NOT a required key in site.sh: only the scripts that send root's credentials to
#     dom0 over TLS need it, and they refuse here; everything else keeps working without it.
#   - How to read the pin: see the SITE_DOM0_PIN comment in site.conf.example.

() {
  emulate -L zsh
  local v=${SITE_DOM0_PIN-}
  # One hash: "sha256//" + 43 base64 characters + "=" (32 bytes); the whole value is anchored at both ends.
  local h='sha256//[A-Za-z0-9+/]{43}='
  local re="^${h}(;${h})*\$"
  if [[ -z $v ]]; then
    print -u2 "REFUSED: SITE_DOM0_PIN (dom0's pinned TLS public key) is not set in site.conf; dom0's root password is not sent over TLS without it. See site.conf.example for how to read it."
    return 1
  fi
  if [[ ! $v =~ $re ]]; then
    print -u2 "REFUSED: SITE_DOM0_PIN in site.conf is not valid (want sha256//<44 base64 characters>, several joined by ';'); dom0's root password is not sent."
    return 1
  fi
  typeset -g DOM0_PIN=$v
  return 0
} || return 1

# dom0_pin_explain RC: after a curl call made with --pinnedpubkey "$DOM0_PIN", say on stderr what curl's exit status 90
# (CURLE_SSL_PINNEDPUBKEYNOTMATCH) means. Prints nothing for any other status; always returns 0.
dom0_pin_explain() {
  (( ${1:-0} == 90 )) || return 0
  print -u2 "REFUSED by curl (exit 90): the server answering for dom0 ($SITE_DOM0) did not present the public key pinned in SITE_DOM0_PIN; the connection was dropped before any request (and so the password) was sent. If dom0's certificate was renewed on purpose, read its new pin as site.conf.example describes and update site.conf."
  return 0
}

# dom0_pin_of_pem: read ONE PEM certificate on stdin and print its pin (sha256//<base64>) on stdout. Status 1, and
# nothing on stdout, when stdin is not a certificate. Homebrew's OpenSSL or the system LibreSSL both do this.
dom0_pin_of_pem() {
  emulate -L zsh
  setopt pipefail
  local p
  p=$(openssl x509 -noout -pubkey 2>/dev/null | openssl pkey -pubin -outform DER 2>/dev/null |
        openssl dgst -sha256 -binary | openssl base64 -A) || return 1
  [[ $p =~ '^[A-Za-z0-9+/]{43}=$' ]] || return 1
  print -r -- "sha256//$p"
}

# dom0_pin_matches PIN: status 0 when PIN (one sha256//… value) is one of the values in DOM0_PIN.
dom0_pin_matches() {
  emulate -L zsh
  local want=${1-} one
  [[ -n $want ]] || return 1
  for one in ${(s:;:)DOM0_PIN}; do [[ $one == $want ]] && return 0; done
  return 1
}
