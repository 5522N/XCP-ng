#!/bin/zsh
# render-answerfile-test.sh: offline test of render-answerfile.sh (security finding F12, 2026-12-02). No Keychain, no
# host: secrets.sh is a stub with a fake password, site.conf a fixture with documentation addresses, HOME a temporary
# folder (so ~/VMs/... is too), and the "stock install.img" a small bzip2-compressed cpio made here.
# Checks: the image starts with a newc cpio holding exactly /answerfile.xml (root-only mode, owner root), then zero
# padding, then the stock image byte for byte; the embedded answer file names file-local delivery's needs (hash
# shape, GPG checks on <source>); no rendered answer file is left on disk; a non-bzip2 or missing stock image is
# refused; the libarchive cpio reader on the Mac lists the embedded file; the bzip2 tail still decompresses.
# Usage: zsh projects/xcpng-migration/scripts/render-answerfile-test.sh
set -u
src=${0:A:h}
T=$(mktemp -d "${TMPDIR:-/tmp}/render-answerfile-test.XXXXXX") || exit 1
trap 'command rm -rf -- "$T"' EXIT
fails=0 n=0
t() { n=$((n+1)); if eval "$2"; then print -r -- "PASS  $1"; else fails=$((fails+1)); print -r -- "FAIL  $1"; fi; }

P=$T/proj; mkdir -p $P/scripts $P/installer $T/home
for f in render-answerfile.sh render-site-template.sh site.sh; do command cp $src/$f $P/scripts/; done
command cp $src/../installer/vmh000-answerfile.template.xml $P/installer/
print -r -- 'SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_ILO=192.0.2.3
SITE_AGW=192.0.2.9
SITE_LAN_PREFIX=192.0.2
SITE_LAN_GW=192.0.2.1
SITE_DNS1=192.0.2.1
SITE_DNS2=198.51.100.254
SITE_DOMAIN=lab.example
SITE_SBX_PREFIX=10.99
SITE_GUESTS="win-01 rhel-01"
SITE_LINUX_GUEST=rhel-01
SITE_LINUX_GUEST_ADDR=192.0.2.17
SITE_WINDOWS_GUEST=win-01
SITE_WORKSTATION=192.0.2.100
SITE_HOST_MAC=02:00:00:00:00:01' > $P/site.conf
cat > $P/scripts/secrets.sh <<'EOF'
secret_load() { typeset -g XCPNG_ROOT_PASSWORD=not-a-real-password-for-tests; }
secret_put()  { cat >/dev/null; }
secret_new()  { print -rn -- x; }
EOF
# A stand-in stock image: a bzip2-compressed newc cpio with one file, made with the Mac's libarchive cpio.
mkdir -p $T/stocktree; print -r -- "stock ramdisk content" > $T/stocktree/hello.txt
( cd $T/stocktree && print hello.txt | cpio -o -H newc 2>/dev/null ) | bzip2 -9 > $T/install.img
mkdir -p $T/home/VMs/xcpng-iso/tree
OUT=$T/home/VMs/xcpng-iso/sdcard/install-unattended.img
run() { HOME=$T/home TMPDIR=$T zsh $P/scripts/render-answerfile.sh "$@" 2>&1; }

out=$(run disk/by-id/scsi-test $T/install.img); rc=$?
t "render: succeeds"                        '(( rc == 0 )) && [[ -f $OUT ]]'
t "render: image is mode 600"               '[[ $(stat -f %Lp $OUT) == 600 ]]'
t "render: the hash is never printed"       '[[ $out != *"\$6\$"* ]]'
t "render: no rendered answer file left"    '[[ -z $(find $T -name "answerfile.xml" -o -name "vmh000-answerfile.xml" | grep -v stocktree) ]]'
t "render: no temporary folder left"        '[[ -z $(find $T -maxdepth 1 -name "render-answerfile.*") ]]'
# Parse the image independently of the script.
check=$(/usr/bin/python3 -I - $OUT $T/install.img <<'PY'
import sys, bz2, xml.etree.ElementTree as ET
img = open(sys.argv[1], "rb").read(); stock = open(sys.argv[2], "rb").read()
assert img[:6] == b"070701"
mode = int(img[14:22], 16); uid = int(img[22:30], 16); gid = int(img[30:38], 16)
size = int(img[54:62], 16); ns = int(img[94:102], 16)
name = img[110:110 + ns - 1]
start = 110 + ns; start += -start % 4
body = img[start:start + size]
root = ET.fromstring(body)
src = root.find("source")
tail_at = img.index(b"BZh")
print("name", name.decode(), "mode", oct(mode), "owner", uid, gid)
print("gpg", src.get("gpgcheck"), src.get("repo-gpgcheck"))
print("hash6", (root.find("root-password").text or "").startswith("$6$"))
print("disk", root.find("primary-disk").text)
print("pad-aligned", tail_at % 512 == 0, "zeros", set(img[img.index(b"TRAILER!!!") + 11:tail_at]) <= {0})
print("tail-equal", img[tail_at:] == stock)
print("tail-decompresses", bz2.decompress(img[tail_at:])[:6] == b"070701")
PY
)
t "image: first entry is answerfile.xml, mode 0100600, owner root" '[[ $check == *"name answerfile.xml mode 0o100600 owner 0 0"* ]]'
t "image: <source> has gpgcheck and repo-gpgcheck true"          '[[ $check == *"gpg true true"* ]]'
t "image: root hash is SHA-512 crypt, disk filled in"            '[[ $check == *"hash6 True"* && $check == *"disk disk/by-id/scsi-test"* ]]'
t "image: zero padding to a 512-byte boundary"                   '[[ $check == *"pad-aligned True zeros True"* ]]'
t "image: stock install.img follows unchanged and decompresses"  '[[ $check == *"tail-equal True"* && $check == *"tail-decompresses True"* ]]'
t "image: the Mac's cpio reader lists answerfile.xml"            '[[ $(cpio -it < $OUT 2>/dev/null) == answerfile.xml ]]'
out=$(run disk/by-id/scsi-test $OUT); rc=$?
t "render: refuses an already-combined image as the stock one"   '(( rc == 1 )) && [[ $out == *"not a bzip2"* ]]'
out=$(run disk/by-id/scsi-test $T/missing.img); rc=$?
t "render: refuses a missing stock image"                        '(( rc == 1 ))'
# A template without the GPG attributes must be refused (and leave no image behind).
command rm -f -- $OUT
sed -i '' -e 's/ gpgcheck="true" repo-gpgcheck="true"//' $P/installer/vmh000-answerfile.template.xml
out=$(run disk/by-id/scsi-test $T/install.img); rc=$?
t "render: refuses a <source> without explicit GPG checks"       '(( rc == 1 )) && [[ ! -e $OUT ]]'

print -r -- "$((n-fails))/$n passed"
(( fails == 0 )) && print RENDER_ANSWERFILE_TEST_PASS || { print RENDER_ANSWERFILE_TEST_FAIL; exit 1; }
