#!/bin/zsh
# ilo-pin.sh: check the iLO's pinned TLS public key (SITE_ILO_PIN in site.conf) before a script sends the iLO
# Administrator password over HTTPS. Shared by ilo-redfish.sh and ilo-rotate.sh so both refuse in the same way.
#
# Use (in a zsh script, AFTER `source …/site.sh || exit 1` and BEFORE anything reads the Keychain or changes state):
#     source $here/ilo-pin.sh || exit 1
# then give every curl call that carries the password  --pinnedpubkey "$ILO_PIN"  (keep -k: the iLO's certificate
# is self-signed, so the chain cannot be verified; the pin is what proves it is the iLO), and after such a call
#     ilo_pin_explain $rc       # explains curl's exit 90 (pin mismatch) on stderr; prints nothing otherwise
#
# Why (security finding F11, 2026-12-02): with -k alone curl accepts ANY certificate, so a device that answers for
# SITE_ILO on the LAN (ARP spoofing) would receive the Administrator password in the Basic-auth header (and, during a
# rotation, the new password in the request body). With --pinnedpubkey curl aborts the connection before any request
# is sent unless the server's public key matches the pin.
#
# Behaviour:
#   - Fails closed: a missing or empty SITE_ILO_PIN, or one not of the exact form below, is refused (message on
#     stderr, status 1, stdout untouched because callers pipe or capture it).
#   - Accepted form: sha256//<base64 of the SHA-256 of the DER public key> (44 characters ending in "="), or several
#     such values joined by ";" (to accept the iLO's next certificate before it is installed). Nothing else: in
#     particular no file path, which curl's --pinnedpubkey would otherwise read as a key file.
#   - On success sets the global ILO_PIN (not exported) and defines ilo_pin_explain.
#   - How to read the pin: see the SITE_ILO_PIN comment in site.conf.example.

() {
  emulate -L zsh
  local v=${SITE_ILO_PIN-}
  # One hash: "sha256//" + 43 base64 characters + "=" (32 bytes); the whole value is anchored at both ends.
  local h='sha256//[A-Za-z0-9+/]{43}='
  local re="^${h}(;${h})*\$"
  if [[ -z $v ]]; then
    print -u2 "REFUSED: SITE_ILO_PIN (the iLO's pinned public key) is not set in site.conf; the iLO password is not sent without it. See site.conf.example for how to read it."
    return 1
  fi
  if [[ ! $v =~ $re ]]; then
    print -u2 "REFUSED: SITE_ILO_PIN in site.conf is not valid (want sha256//<44 base64 characters>, several joined by ';'); the iLO password is not sent."
    return 1
  fi
  typeset -g ILO_PIN=$v
  return 0
} || return 1

# ilo_pin_explain RC: after a curl call made with --pinnedpubkey "$ILO_PIN", say on stderr what curl's exit status 90
# (CURLE_SSL_PINNEDPUBKEYNOTMATCH) means. Prints nothing for any other status; always returns 0.
ilo_pin_explain() {
  (( ${1:-0} == 90 )) || return 0
  print -u2 "REFUSED by curl (exit 90): the server answering for the iLO ($SITE_ILO) did not present the public key pinned in SITE_ILO_PIN; the connection was dropped before any request (and so the password) was sent. If the iLO's certificate was renewed on purpose, read its new pin over a path you trust and update site.conf."
  return 0
}
