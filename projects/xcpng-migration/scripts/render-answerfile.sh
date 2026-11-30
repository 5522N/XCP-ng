#!/bin/zsh
# render-answerfile.sh: turn installer/vmh000-answerfile.template.xml into the served answer file.
# Usage: render-answerfile.sh <primary-disk>      e.g. disk/by-id/scsi-3600508b1001c...
#
# - XCPNG_ROOT_PASSWORD comes from the Keychain (secrets.sh). If it is missing, a 40-character one is
#   generated and stored there (never printed).
# - The password is hashed with `openssl passwd -6 -stdin` (SHA-512 crypt), fed on stdin, so it
#   never appears on a command line. Only the hash goes into the rendered file.
# - Output: ~/VMs/xcpng-iso/serve/vmh000-answerfile.xml (mode 600, outside git). The script prints
#   only the file path and a structural check, never the hash.
set -u
disk=${1:?usage: render-answerfile.sh <primary-disk>}
here=${0:A:h}; proj=${here:h}
tmpl=$proj/installer/vmh000-answerfile.template.xml
out=~/VMs/xcpng-iso/serve/vmh000-answerfile.xml
mkdir -p ${out:h}
source $here/secrets.sh
# This site's addresses, MAC and host name first (fails, writing nothing, if site.conf lacks one).
filled=$(zsh $here/render-site-template.sh $tmpl) || exit 1
if ! secret_load XCPNG_ROOT_PASSWORD 2>/dev/null; then
  # No root password stored yet: generate one (40 letters and digits) straight into the Keychain.
  secret_new | secret_put XCPNG_ROOT_PASSWORD && secret_load XCPNG_ROOT_PASSWORD || exit 1
  echo "generated a new XCPNG_ROOT_PASSWORD and saved it in the Keychain"
fi
hash=$(print -rn -- "$XCPNG_ROOT_PASSWORD" | openssl passwd -6 -stdin)
umask 077
print -r -- "$filled" | sed -e "s|__PRIMARY_DISK__|$disk|" -e "s|__ROOT_HASH__|$hash|" > $out
chmod 600 $out
# Structural check without showing the hash: well-formed XML, placeholders gone, hash shape right.
python3 - "$out" <<'PY'
import sys, xml.etree.ElementTree as ET
t = ET.parse(sys.argv[1]).getroot()
pw = t.find("root-password").text or ""
print("rendered:", sys.argv[1])
print("primary-disk:", t.find("primary-disk").text)
print("root hash looks like SHA-512 crypt:", pw.startswith("$6$") and len(pw) > 90)
print("placeholders left:", "__" in open(sys.argv[1]).read())
PY
