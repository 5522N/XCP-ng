#!/bin/zsh
# xapi-import-raw.sh: stream a raw disk image from the Mac straight into an existing XCP-ng VDI,
# through XAPI's HTTP handler `/import_raw_vdi` (no copy to dom0's small root filesystem).
# Usage: xapi-import-raw.sh <vdi-uuid> <raw-image-file>
#
# Auth: root on the host with XCPNG_ROOT_PASSWORD from the Keychain (secrets.sh), handed to curl as a config
# file on stdin (`-K -`), so the password never appears on a command line or in output.
#
# TLS (CWE-295, 2026-12-02; F9): curl keeps -k (dom0's certificate is self-signed, so there is no chain to check), but
# it also pins dom0's TLS public key with --pinnedpubkey. Before, whatever answered TCP 443 on dom0's address (a LAN
# host ARP-spoofing it) received root's password and the whole image; now curl ends the connection right after the
# TLS handshake, before it sends the password or any byte of the image, unless the server shows dom0's own key
# (curl exit 90, explained on stderr).
# The pin is SITE_DOM0_PIN in site.conf, checked by dom0-pin.sh: the one dom0 pin, shared with xapi-login-test.sh and
# xo-dom0-trust.sh (F4/F2, 2026-12-02). Until then this script read the key from dom0 over SSH on every run; one
# site.conf key keeps a single source for dom0's identity and needs no SSH access here. A missing or malformed pin
# stops the script before the Keychain is read. When dom0's certificate changes, update SITE_DOM0_PIN (see
# site.conf.example), or every dom0 TLS script stops with exit 90 until then.
# The VDI must already exist and be at least as large as the image (create it with xe vdi-create).
# Prints curl's transfer summary; exits non-zero on HTTP errors.
set -u
vdi=${1:?usage: xapi-import-raw.sh <vdi-uuid> <raw-file>}; img=${2:?raw file}
source ${0:A:h}/site.sh || exit 1
source ${0:A:h}/dom0-pin.sh || exit 1   # sets DOM0_PIN; a refusal here reads no secret and sends nothing
source ${0:A:h}/secrets.sh; secret_load XCPNG_ROOT_PASSWORD || exit 1
{ print -r -- "user = \"root:${XCPNG_ROOT_PASSWORD}\""; } | \
  curl -sk --pinnedpubkey "$DOM0_PIN" --fail -K - -T "$img" \
       -w 'imported %{size_upload} bytes in %{time_total}s (%{speed_upload} B/s), HTTP %{http_code}\n' \
       "https://$SITE_DOM0/import_raw_vdi?vdi=${vdi}&format=raw"
rc=$?   # curl's status (no pipefail in this shell), returned unchanged below
# Exit 90 (CURLE_SSL_PINNEDPUBKEYNOTMATCH): the server on dom0's address showed another key; curl -s prints nothing.
dom0_pin_explain $rc   # curl exit 90 (CURLE_SSL_PINNEDPUBKEYNOTMATCH): password and image NOT sent
exit $rc
