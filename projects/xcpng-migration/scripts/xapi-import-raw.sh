#!/bin/zsh
# xapi-import-raw.sh: stream a raw disk image from the Mac straight into an existing XCP-ng VDI,
# through XAPI's HTTP handler `/import_raw_vdi` (no copy to dom0's small root filesystem).
# Usage: xapi-import-raw.sh <vdi-uuid> <raw-image-file>
#
# Auth: root on the host with XCPNG_ROOT_PASSWORD from the Keychain (secrets.sh), handed to curl as a config
# file on stdin (`-K -`), so the password never appears on a command line or in output.
# The VDI must already exist and be at least as large as the image (create it with xe vdi-create).
# Prints curl's transfer summary; exits non-zero on HTTP errors.
set -u
vdi=${1:?usage: xapi-import-raw.sh <vdi-uuid> <raw-file>}; img=${2:?raw file}
source ${0:A:h}/site.sh || exit 1
source ${0:A:h}/secrets.sh; secret_load XCPNG_ROOT_PASSWORD || exit 1
{ print -r -- "user = \"root:${XCPNG_ROOT_PASSWORD}\""; } | \
  curl -sk --fail -K - -T "$img" \
       -w 'imported %{size_upload} bytes in %{time_total}s (%{speed_upload} B/s), HTTP %{http_code}\n' \
       "https://$SITE_DOM0/import_raw_vdi?vdi=${vdi}&format=raw"
