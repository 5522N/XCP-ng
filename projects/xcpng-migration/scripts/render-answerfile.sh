#!/bin/zsh
# render-answerfile.sh: turn installer/vmh000-answerfile.template.xml into the answer file for the unattended
# reinstall, and put it INSIDE a copy of the installer's ramdisk for the SD card (security finding F12, 2026-12-02).
# Usage: render-answerfile.sh <primary-disk> [<stock install.img>]
#          <primary-disk>       e.g. disk/by-id/scsi-3600508b1001c...
#          <stock install.img>  default ~/VMs/xcpng-iso/tree/install.img (from the signature-checked ISO)
#
# Why on the card (F12): the unattended entry used to fetch the answer file over plain HTTP from the admin Mac
# (http://<SITE_WORKSTATION>:8099/), with no TLS, signature or pinned hash. Any LAN host that answered for the Mac's
# address could hand the installer its own file (its own root-password hash, another target disk, other packages),
# and anyone on the LAN could download the real root hash. Now the answer file travels on the boot medium: the
# installer reads it with answerfile=file:///answerfile.xml from its own ramdisk, so the network is not asked for it.
# This is the recipe the XCP-ng documentation gives ("Unattended installation ISO with embedded config": a
# file:/// URL names a file inside install.img). Only the packages still come over HTTP from the Mac (<source> in the
# template), with GPG checks of the RPMs and the repository metadata set explicitly; see the template.
#
# How the file gets into the ramdisk: install.img is a bzip2-compressed cpio archive. Instead of unpacking and
# repacking it (it holds device nodes and root-owned files the Mac cannot recreate faithfully), this script writes a
# small UNCOMPRESSED cpio (newc) archive holding only /answerfile.xml, pads it with zeros to a 512-byte boundary, and
# puts the stock install.img after it, byte for byte. The Linux kernel unpacks concatenated initramfs archives in
# order (the same mechanism that loads early CPU microcode in front of a distribution's initrd), so the installer
# starts with /answerfile.xml in its root. The result is ONE file, because Xen hands dom0 a single initrd module.
# Status: set, not tested on the host (a reinstall wipes it). Check it first with the SD card's "CHECK the
# unattended image" entry: it boots the same image into the installer's shell and installs nothing; there
# `ls -l /answerfile.xml` must show the file (see sdcard/EFI/xenserver/grub.cfg).
#
# - XCPNG_ROOT_PASSWORD comes from the Keychain (secrets.sh). If it is missing, a 40-character one is
#   generated and stored there (never printed).
# - The password is hashed with `openssl passwd -6 -stdin` (SHA-512 crypt), fed on stdin, so it
#   never appears on a command line. Only the hash goes into the rendered file. Homebrew's OpenSSL by its full path
#   (as new-vm.sh does): the system openssl is LibreSSL, which has no -6, and from PATH it produced an EMPTY hash
#   that was written and reported with exit 0 (E126). A hash that is not SHA-512 crypt now stops the script before
#   anything is written, and a failed structural check removes the file and exits 1.
# - Output: ~/VMs/xcpng-iso/sdcard/install-unattended.img (mode 600, outside git), to be copied to the root of the SD
#   card's FAT partition next to install.img. The answer file itself is only built in a private temporary folder
#   and deleted; nothing is written to the HTTP-served folder any more (an old copy there is reported).
# - The card's copy holds the root-password HASH of the password current when it was rendered: re-render and copy it
#   again after a root-password rotation, before relying on the card for a reinstall (an old hash only gives the old
#   password, which no longer opens anything, but the reinstalled host would get it).
# - The script prints only file paths, sizes, a structural check and the image's SHA-256, never the hash.
set -u
disk=${1:?usage: render-answerfile.sh <primary-disk> [<stock install.img>]}
stock=${2:-~/VMs/xcpng-iso/tree/install.img}
here=${0:A:h}; proj=${here:h}
tmpl=$proj/installer/vmh000-answerfile.template.xml
outdir=~/VMs/xcpng-iso/sdcard
img=$outdir/install-unattended.img
served=~/VMs/xcpng-iso/serve/vmh000-answerfile.xml     # where the HTTP-served copy used to go (before F12)
[[ -r $stock ]] || { echo "FAILED: stock install.img not readable at $stock; nothing written"; exit 1; }
# The stock image must be the bzip2 ramdisk the ISO ships (magic "BZh"), not an already-combined image (which starts
# with the cpio magic 070701) or anything else.
[[ $(head -c 3 -- $stock) == BZh ]] || { echo "FAILED: $stock is not a bzip2 install.img (an already-combined image?); nothing written"; exit 1; }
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
work=$(mktemp -d "${TMPDIR:-/tmp}/render-answerfile.XXXXXX") || exit 1
trap 'command rm -rf -- "$work"' EXIT          # top level: the rendered XML never outlives the run
out=$work/answerfile.xml
print -r -- "$filled" | sed -e "s|__PRIMARY_DISK__|$disk|" -e "s|__ROOT_HASH__|$hash|" > $out
unset hash
# Structural check without showing the hash: well-formed XML, placeholders gone, hash shape right, and the package
# source GPG-checked (F12: the packages are the one thing still fetched over the network).
python3 -I - "$out" <<'PY' || { echo "FAILED: structural check; nothing written"; exit 1; }
import sys, re, xml.etree.ElementTree as ET
t = ET.parse(sys.argv[1]).getroot()
pw = t.find("root-password").text or ""
print("primary-disk:", t.find("primary-disk").text)
hash_ok = pw.startswith("$6$") and len(pw) > 90
left = bool(re.search(r"__[A-Z][A-Z0-9_]*__", open(sys.argv[1]).read()))   # a placeholder's shape, not any "__"
src = t.find("source")
gpg_ok = src is not None and src.get("gpgcheck") == "true" and src.get("repo-gpgcheck") == "true"
print("root hash looks like SHA-512 crypt:", hash_ok)
print("placeholders left:", left)
print("package source GPG-checked (gpgcheck and repo-gpgcheck true):", gpg_ok)
sys.exit(0 if hash_ok and not left and gpg_ok else 1)   # E126: a bad file must not look like success
PY
mkdir -p $outdir
# Build <newc cpio holding /answerfile.xml> + zero padding + <stock install.img> into a temporary file next to the
# result, prove it, then move it into place (a failed run never leaves a half-written image behind).
part=$img.part
python3 -I - "$out" "$stock" "$part" <<'PY' || { command rm -f -- $part; echo "FAILED: building $img; nothing written"; exit 1; }
import sys, os, hashlib
xml_path, stock_path, out_path = sys.argv[1:4]
data = open(xml_path, "rb").read()

def newc(name, body, mode, ino):
    # One "070701" (newc) header: 13 fields of 8 hex digits, then the NUL-terminated name, padded to 4 bytes, then
    # the body, padded to 4 bytes. Owner root, mtime 0: nothing about the Mac leaks into the image.
    nm = name.encode() + b"\0"
    fields = [ino, mode, 0, 0, 1, 0, len(body), 0, 0, 0, 0, len(nm), 0]
    h = b"070701" + b"".join(b"%08X" % f for f in fields) + nm
    h += b"\0" * (-len(h) % 4)
    return h + body + b"\0" * (-len(body) % 4)

# Mode 0100600: a regular file readable by root only (the installer runs as root).
early = newc("answerfile.xml", data, 0o100600, 1) + newc("TRAILER!!!", b"", 0, 0)
early += b"\0" * (-len(early) % 512)
with open(out_path, "wb") as o, open(stock_path, "rb") as s:
    o.write(early)
    sh = hashlib.sha256()
    for chunk in iter(lambda: s.read(1 << 20), b""):
        sh.update(chunk); o.write(chunk)
os.chmod(out_path, 0o600)

# Proof, read back from the written file: the first archive holds exactly the rendered answer file, and everything
# after the padding is the stock install.img unchanged.
b = open(out_path, "rb")
head = b.read(len(early))
assert head[:6] == b"070701", "no cpio header at the start"
namesize = int(head[94:102], 16); filesize = int(head[54:62], 16)
start = 110 + namesize; start += -start % 4
assert head[110:110 + namesize - 1] == b"answerfile.xml", "first entry is not answerfile.xml"
assert head[start:start + filesize] == data, "embedded answer file differs from the rendered one"
assert b"TRAILER!!!" in head, "no cpio trailer"
assert set(head[head.rindex(b"TRAILER!!!") + 11:]) <= {0}, "something other than zero padding after the trailer"
th = hashlib.sha256()
first = b.read(3)
assert first == b"BZh", "the stock image does not follow the padding"
th.update(first)
for chunk in iter(lambda: b.read(1 << 20), b""):
    th.update(chunk)
assert th.digest() == sh.digest(), "the stock install.img was not copied unchanged"
print("answer file embedded:", filesize, "bytes; padding to", len(early), "bytes; stock install.img appended unchanged")
PY
command mv -f -- $part $img || exit 1
echo "written: $img ($(stat -f %z $img) bytes, mode 600)"
echo "sha256: $(shasum -a 256 $img | awk '{print $1}')"
echo "next: copy it to the root of the SD card's FAT partition (next to install.img), with grub.cfg rendered from"
echo "      sdcard/EFI/xenserver/grub.cfg; check it with the card's CHECK entry before an unattended install"
[[ -e $served ]] && echo "NOTE: an old HTTP-served answer file still exists at $served: delete it (it holds a root-password hash and is no longer used)"
exit 0
