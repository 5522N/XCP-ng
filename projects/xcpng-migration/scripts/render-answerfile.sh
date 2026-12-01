#!/bin/zsh
# render-answerfile.sh: turn installer/vmh000-answerfile.template.xml into the served answer file.
# Usage: render-answerfile.sh <primary-disk>      e.g. disk/by-id/scsi-3600508b1001c...
#
# - XCPNG_ROOT_PASSWORD comes from the Keychain (secrets.sh). If it is missing, a 40-character one is
#   generated and stored there (never printed).
# - The password is hashed with `openssl passwd -6 -stdin` (SHA-512 crypt), fed on stdin, so it
#   never appears on a command line. Only the hash goes into the rendered file. Homebrew's OpenSSL by its full path
#   (as new-vm.sh does): the system openssl is LibreSSL, which has no -6, and from PATH it produced an EMPTY hash
#   that was written and reported with exit 0 (E126). A hash that is not SHA-512 crypt now stops the script before
#   anything is written, and a failed structural check removes the file and exits 1.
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
OPENSSL=/opt/homebrew/bin/openssl
hash=$(print -rn -- "$XCPNG_ROOT_PASSWORD" | $OPENSSL passwd -6 -stdin 2>/dev/null)
[[ $hash == '$6$'* ]] || { echo "FAILED: password hash (needs OpenSSL with passwd -6 at $OPENSSL); nothing written"; exit 1; }
umask 077
print -r -- "$filled" | sed -e "s|__PRIMARY_DISK__|$disk|" -e "s|__ROOT_HASH__|$hash|" > $out
chmod 600 $out
# Structural check without showing the hash: well-formed XML, placeholders gone, hash shape right.
python3 - "$out" <<'PY' || { \rm -f -- $out; echo "FAILED: structural check; $out removed"; exit 1; }
import sys, xml.etree.ElementTree as ET
t = ET.parse(sys.argv[1]).getroot()
pw = t.find("root-password").text or ""
print("rendered:", sys.argv[1])
print("primary-disk:", t.find("primary-disk").text)
hash_ok = pw.startswith("$6$") and len(pw) > 90
import re
left = bool(re.search(r"__[A-Z][A-Z0-9_]*__", open(sys.argv[1]).read()))   # a placeholder's shape, not any "__"
print("root hash looks like SHA-512 crypt:", hash_ok)
print("placeholders left:", left)
sys.exit(0 if hash_ok and not left else 1)   # E126: a bad file must not look like success
PY
