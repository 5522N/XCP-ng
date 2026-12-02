#!/bin/bash
# xo-trust-dom0.sh: make xo-server (on the XO VM) verify dom0's TLS certificate, by trusting exactly dom0's own
# self-signed certificate (security finding F2, 2026-12-02). Runs ON the XO VM as root; the Mac drives it through
# scripts/xo-dom0-trust.sh (`ssh xoadmin@<xo> 'sudo -n bash -s -- <mode> …' < xo-trust-dom0.sh`). Never run it by
# hand on its own: the Mac script also takes the XO server entry offline around the restart (see there).
#
# Why: XO registered dom0 with root's password and `allowUnauthorized: true`, so on every (re)connection it sent root's
# password to whatever answered TLS on dom0's address. The fix has two halves:
#   1. this script: xo-server starts with NODE_EXTRA_CA_CERTS=/etc/xo-server/dom0-ca.pem, a file holding dom0's
#      certificate. Node adds it to the trust store that xen-api and undici use when no `ca` option is given (they
#      give none), so dom0's self-signed certificate verifies; anything else on dom0's address does not.
#   2. the XO server entry gets `allowUnauthorized: false` (xo-rotate.mjs, xo-setup.mjs), so xo-server actually
#      checks the certificate and the host name before it logs in.
# dom0's certificate carries dom0's address as an IP SAN (XCP-ng 8.3 writes it into the self-signed certificate), so
# XO keeps connecting by address: no hosts entry and no change on dom0. The install step proves this with a real
# handshake to dom0, as user xo, before anything is changed (no credentials are sent by that test).
#
# Modes (one result line on stdout; nothing secret is read or printed: the certificate is public):
#   check   <pins>                     TRUST_OK, or TRUST_MISSING <reason>; then HOLD yes|no (XO's setup hold).
#                                      Changes nothing.
#   install <dom0-addr> <pins> <b64>   <b64> = base64 of dom0's certificate (PEM). Checks it is ONE certificate whose
#                                      public-key pin is in <pins> and whose SAN holds <dom0-addr>, proves a verified
#                                      Node handshake to <dom0-addr> as user xo with it, then writes dom0-ca.pem and
#                                      the systemd drop-in and reloads systemd. INSTALLED or FAILED <reason>.
#                                      Does NOT restart xo-server (the caller decides when).
#   restart                            restarts xo-server, waits up to 120 s for HTTPS, checks the running process
#                                      has the variable. RESTARTED or FAILED <reason>.
# <pins> is SITE_DOM0_PIN's value: sha256//<base64>, several joined by ";".
# Exit status 0 only for TRUST_OK / INSTALLED / RESTARTED; 3 for TRUST_MISSING; 1 otherwise.
set -uo pipefail
CA=/etc/xo-server/dom0-ca.pem
DROPIN_DIR=/etc/systemd/system/xo-server.service.d
DROPIN=$DROPIN_DIR/dom0-ca.conf
ENVLINE="NODE_EXTRA_CA_CERTS=$CA"
NODE=/usr/local/bin/node
HOLD_TAG='vmh000-setup-hold'   # the tag xo-configure.sh puts on a fresh, loopback-only XO (F19)

# pin_of <cert file>: the curl-style pin of the certificate's public key, or nothing.
pin_of() {
  openssl x509 -in "$1" -noout -pubkey 2>/dev/null | openssl pkey -pubin -outform DER 2>/dev/null |
    openssl dgst -sha256 -binary | openssl base64 -A
}
# pin_in <pin> <pins>: is "sha256//<pin>" one of the ";"-separated values?
pin_in() {
  local one; IFS=';' read -r -a list <<< "$2"
  for one in "${list[@]}"; do [[ $one == "sha256//$1" ]] && return 0; done
  return 1
}
# running_has_env: the running xo-server's environment holds exactly ENVLINE (printed nowhere).
running_has_env() {
  local pid; pid=$(systemctl show -p MainPID --value xo-server 2>/dev/null)
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  tr '\0' '\n' < /proc/$pid/environ 2>/dev/null | grep -qxF -- "$ENVLINE"
}
# is_ca <cert file>: status 0 when the certificate could act as a certificate authority: basicConstraints CA:TRUE or
# keyUsage "Certificate Sign" (review note n1, 2026-12-02), or the legacy Netscape Cert Type "SSL CA" (re-review,
# 2026-12-02: some TLS stacks still honour it). NODE_EXTRA_CA_CERTS adds the file to the trust store
# for EVERY TLS connection xo-server makes (plugins, updates, remotes), so only a plain end-entity certificate is
# accepted: one that cannot vouch for any other certificate. dom0's own certificate has neither extension. Read
# from the text form, which every openssl prints the same way; unreadable counts as a CA (fail closed).
is_ca() {
  local txt; txt=$(openssl x509 -in "$1" -noout -text 2>/dev/null) || return 0
  grep -q 'CA:TRUE' <<< "$txt" && return 0
  grep -q 'Certificate Sign' <<< "$txt" && return 0
  grep -q 'SSL CA' <<< "$txt" && return 0
  return 1
}
dropin_ok() { [[ -f $DROPIN ]] && grep -qxF -- "Environment=$ENVLINE" "$DROPIN"; }
hold() { grep -q -- "$HOLD_TAG" /etc/xo-server/config.toml 2>/dev/null && echo yes || echo no; }

mode=${1:-}
case $mode in
  check)
    pins=${2:?pins}
    if [[ ! -s $CA ]]; then echo "TRUST_MISSING no $CA"
    elif ! pin_in "$(pin_of $CA)" "$pins"; then echo "TRUST_MISSING $CA is not the certificate pinned in SITE_DOM0_PIN"
    elif is_ca $CA; then echo "TRUST_MISSING $CA is a CA certificate (CA:TRUE, Certificate Sign or SSL CA): it is replaced"
    elif ! dropin_ok; then echo "TRUST_MISSING the systemd drop-in $DROPIN is missing or changed"
    elif ! running_has_env; then echo "TRUST_MISSING the running xo-server was started without $ENVLINE"
    else echo TRUST_OK; echo "HOLD $(hold)"; exit 0
    fi
    echo "HOLD $(hold)"; exit 3 ;;

  install)
    addr=${2:?addr} pins=${3:?pins} b64=${4:?certificate}
    [[ $addr =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "FAILED not an IPv4 address"; exit 1; }
    install -d -m 750 -o root -g xo /etc/xo-server
    new=$CA.new; rm -f -- "$new"
    # 0644 root:xo: the certificate is public, and user xo (xo-server, and the handshake test below) must read it.
    ( umask 022; printf '%s' "$b64" | base64 -d > "$new" ) || { rm -f -- "$new"; echo "FAILED certificate not base64"; exit 1; }
    chown root:xo "$new"; chmod 644 "$new"
    # Exactly one certificate, nothing else (a private key or a second certificate would widen what is trusted).
    n=$(grep -c -- '-----BEGIN ' "$new"); c=$(grep -c -- '-----BEGIN CERTIFICATE-----' "$new")
    [[ $n == 1 && $c == 1 ]] || { rm -f -- "$new"; echo "FAILED want exactly one PEM certificate"; exit 1; }
    pin_in "$(pin_of "$new")" "$pins" || { rm -f -- "$new"; echo "FAILED the certificate's key is not the one pinned in SITE_DOM0_PIN"; exit 1; }
    is_ca "$new" && { rm -f -- "$new"; echo "FAILED the certificate could act as a CA (basicConstraints CA:TRUE, keyUsage Certificate Sign or Netscape SSL CA); it is not trusted for xo-server"; exit 1; }
    openssl x509 -in "$new" -noout -checkip "$addr" 2>/dev/null | grep -q 'does match' ||
      { rm -f -- "$new"; echo "FAILED the certificate does not name $addr (no IP SAN): XO could not verify it by address, and fixing that is a change on dom0 that this script does not make"; exit 1; }
    # Proof, as the service user, with the exact mechanism xo-server will use: a handshake with verification ON. Only
    # the TLS handshake happens; no request and no credentials are sent.
    res=$(cd / && sudo -u xo env NODE_EXTRA_CA_CERTS="$new" DOM0="$addr" "$NODE" -e '
      const s = require("node:tls").connect({ host: process.env.DOM0, port: 443, rejectUnauthorized: true, minVersion: "TLSv1" },
        () => { console.log(s.authorized ? "VERIFIED" : "NOT_AUTHORIZED"); s.destroy() })
      s.on("error", e => console.log("REFUSED " + (e.code || e.message)))
      s.setTimeout(15000, () => { console.log("NO_ANSWER"); s.destroy() })' 2>&1 < /dev/null)   # stdin: this script (bash -s)
    [[ $res == VERIFIED ]] || { rm -f -- "$new"; echo "FAILED handshake to $addr with this certificate as the only extra trust: ${res:0:120}"; exit 1; }
    mv -f -- "$new" "$CA"
    install -d -m 755 "$DROPIN_DIR"
    cat > "$DROPIN.new" <<EOF
# Installed by xo-trust-dom0.sh (security finding F2, 2026-12-02): xo-server trusts dom0's own self-signed
# certificate, so XO's server entry can run with allowUnauthorized: false. To undo: FIRST set XO's server entry
# back to allowUnauthorized: true (this re-opens finding F2), or XO loses the host; then remove this file and
# $CA, run systemctl daemon-reload and restart xo-server.
[Service]
Environment=$ENVLINE
EOF
    chmod 644 "$DROPIN.new"; mv -f -- "$DROPIN.new" "$DROPIN"
    systemctl daemon-reload || { echo "FAILED systemctl daemon-reload"; exit 1; }
    echo INSTALLED; exit 0 ;;

  restart)
    systemctl restart xo-server || { echo "FAILED systemctl restart xo-server"; exit 1; }
    for _ in $(seq 1 60); do ss -ltn | grep -q ':443 ' && break; sleep 2; done
    ss -ltn | grep ':443 ' >/dev/null || { echo "FAILED xo-server is not listening on 443 after the restart"; exit 1; }
    running_has_env || { echo "FAILED the restarted xo-server does not carry $ENVLINE"; exit 1; }
    echo RESTARTED; exit 0 ;;

  *) echo "FAILED usage: check <pins> | install <addr> <pins> <b64> | restart"; exit 1 ;;
esac
