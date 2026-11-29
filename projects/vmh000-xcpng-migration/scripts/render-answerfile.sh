#!/bin/zsh
# render-answerfile.sh: turn installer/vmh000-answerfile.template.xml into the served answer file.
# Usage: render-answerfile.sh <primary-disk>      e.g. disk/by-id/scsi-3600508b1001c...
#
# - XCPNG_ROOT_PASSWORD comes from the project's .env. If it is empty, a strong one is generated
#   and written back into .env (never printed).
# - The password is hashed with `openssl passwd -6 -stdin` (SHA-512 crypt), fed on stdin, so it
#   never appears on a command line. Only the hash goes into the rendered file.
# - Output: ~/VMs/xcpng-iso/serve/vmh000-answerfile.xml (mode 600, outside git). The script prints
#   only the file path and a structural check, never the hash.
set -u
disk=${1:?usage: render-answerfile.sh <primary-disk>}
here=${0:A:h}; proj=${here:h}; envf=$proj/.env
tmpl=$proj/installer/vmh000-answerfile.template.xml
out=~/VMs/xcpng-iso/serve/vmh000-answerfile.xml
mkdir -p ${out:h}
set -a; source $envf; set +a
if [[ -z "${XCPNG_ROOT_PASSWORD:-}" ]]; then
  XCPNG_ROOT_PASSWORD=$(LC_ALL=C tr -dc 'A-Za-z0-9_.:+=@%-' < /dev/urandom | head -c 24)
  # Replace the empty assignment in .env with the generated value (single-quoted, no quotes in it).
  NEWPW=$XCPNG_ROOT_PASSWORD python3 - "$envf" <<'PY'
import os, sys, re
p = sys.argv[1]; v = os.environ["NEWPW"]
s = open(p).read()
s = re.sub(r"^XCPNG_ROOT_PASSWORD=''$", "XCPNG_ROOT_PASSWORD='" + v + "'", s, count=1, flags=re.M)
open(p, "w").write(s)
PY
  echo "generated a new XCPNG_ROOT_PASSWORD and saved it in .env"
fi 2>&1
hash=$(print -rn -- "$XCPNG_ROOT_PASSWORD" | openssl passwd -6 -stdin)
umask 077
sed -e "s|__PRIMARY_DISK__|$disk|" -e "s|__ROOT_HASH__|$hash|" $tmpl > $out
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
