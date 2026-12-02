#!/bin/zsh
# xapi-import-raw.sh: stream a raw disk image from the Mac straight into an existing XCP-ng VDI,
# through XAPI's HTTP handler `/import_raw_vdi` (no copy to dom0's small root filesystem).
# Usage: xapi-import-raw.sh <vdi-uuid> <raw-image-file>
#
# Auth: root on the host with XCPNG_ROOT_PASSWORD from the Keychain (secrets.sh), handed to curl as a config
# file on stdin (`-K -`), so the password never appears on a command line or in output.
#
# TLS (CWE-295, 2026-12-02): curl keeps -k (dom0's certificate is self-signed and does not name its address), but it
# now also pins dom0's TLS public key with --pinnedpubkey. Before, whatever answered TCP 443 on dom0's address (a LAN
# host ARP-spoofing it) received root's password and the whole image; now curl ends the connection right after the
# TLS handshake, before it sends the password or any byte of the image, unless the server shows dom0's own key
# (curl exit 90). The pin is not stored anywhere: each run reads it from dom0 over SSH, where ssh checks dom0's host
# key (BatchMode plus StrictHostKeyChecking=yes: an unknown or changed key refuses the connection; it never prompts
# and never accepts a new key), so a certificate renewed on dom0 is followed without an edit here. The key read is
# the one in /etc/xensource/xapi-ssl.pem, the certificate XAPI's HTTPS listener presents to a client that sends no
# TLS server name, as curl does for an IP address.
# Needs (set, not tested live): the admin key ~/.ssh/vmh000_xcpng_ed25519 logs in as root on dom0 (as in
# host-health.sh), dom0's host key is already in the Mac's known hosts, and openssl on the Mac and on dom0.
# The VDI must already exist and be at least as large as the image (create it with xe vdi-create).
# Prints curl's transfer summary; exits non-zero on HTTP errors.
set -u
vdi=${1:?usage: xapi-import-raw.sh <vdi-uuid> <raw-file>}; img=${2:?raw file}
source ${0:A:h}/site.sh || exit 1
# dom0's TLS public key as curl's pin: the base64 SHA-256 of its DER SubjectPublicKeyInfo (`sha256//<44 characters>`).
# - Read BEFORE the password is loaded, so a failure here never touches the Keychain and nothing is sent.
# - ssh -n takes stdin from /dev/null: this step must not read the caller's stdin (nothing else in the script does),
#   or a `while read …; do xapi-import-raw.sh …; done < list` loop would lose the rest of its list, and a run started
#   in the background from a terminal would stop for terminal input.
# - Only the public key leaves dom0 (`-noout -pubkey`; openssl skips the private-key block in the same file).
# - pipefail is set inside the command substitution's subshell only, so a failed ssh or openssl stage is caught here
#   while the upload pipeline below keeps its exit status (curl's).
pin=$(setopt pipefail
      ssh -n -o BatchMode=yes -o StrictHostKeyChecking=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 \
          'openssl x509 -in /etc/xensource/xapi-ssl.pem -noout -pubkey' |
        openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A) \
  && [[ $pin =~ '^[A-Za-z0-9+/]{43}=$' ]] \
  || { print -u2 "xapi-import-raw.sh: could not read dom0's TLS public key over SSH (root@$SITE_DOM0); nothing was sent"; exit 1; }
source ${0:A:h}/secrets.sh; secret_load XCPNG_ROOT_PASSWORD || exit 1
{ print -r -- "user = \"root:${XCPNG_ROOT_PASSWORD}\""; } | \
  curl -sk --pinnedpubkey "sha256//$pin" --fail -K - -T "$img" \
       -w 'imported %{size_upload} bytes in %{time_total}s (%{speed_upload} B/s), HTTP %{http_code}\n' \
       "https://$SITE_DOM0/import_raw_vdi?vdi=${vdi}&format=raw"
rc=$?   # curl's status (no pipefail in this shell), returned unchanged below
# Exit 90 (CURLE_SSL_PINNEDPUBKEYNOTMATCH): the server on dom0's address showed another key; curl -s prints nothing.
(( rc == 90 )) && print -u2 "xapi-import-raw.sh: the server at $SITE_DOM0 did not show dom0's TLS key (curl exit 90): password and image NOT sent"
exit $rc
