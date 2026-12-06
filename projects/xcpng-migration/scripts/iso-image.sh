#!/bin/zsh
# iso-image.sh: fetch one installer ISO named in projects/xcpng-migration/iso-catalogue.json to the Mac's cache and
# prove it is the file the catalogue pins, before anything sends it to the host. Run on the Mac.
#
# Usage: iso-image.sh <catalogue-key>          e.g. iso-image.sh omarchy-4.6.0
# Output: progress lines, then a last line "ISOIMG_OK <absolute path>" or "ISOIMG_FAILED <reason>".
#
# The two checks (both must pass; either failing deletes nothing but the file is never reported OK):
#   1. SHA-256 of the whole file equals the catalogue's "sha256" (pinned when the entry was reviewed in);
#   2. the detached OpenPGP signature ("signature.url") verifies against a key fetched from "signature.key_url" (another
#      origin, at a pinned commit) whose primary fingerprint equals "signature.fingerprint", and gpg's VALIDSIG line names
#      that same fingerprint. A key with any other fingerprint, a missing signature or a bad one fails closed.
# The cache: ~/.local/share/vmh000-xcpng/isos/<file>. A download goes to <file>.part and is renamed only when curl
# finished, so a cut download is never mistaken for a whole one; the checks run on every call, cached or not.
set -u
here=${0:A:h}
CAT=$here/../iso-catalogue.json
key=${1:?usage: iso-image.sh <catalogue-key>}
die() { echo "ISOIMG_FAILED $key: $*"; exit 1; }
# Only a plain key; it is used in a jq lookup and a file name below.
[[ $key =~ '^[a-z0-9][a-z0-9.-]{1,40}$' ]] || die "key must be lower-case letters, digits, dots or dashes"
[[ -r $CAT ]] || die "no catalogue $CAT"
entry=$(jq -ce --arg k $key '.[$k] | objects' $CAT) || die "no entry '$key' in iso-catalogue.json"
url=$(jq -r .url <<<$entry) file=$(jq -r .file <<<$entry) size=$(jq -r .size <<<$entry) sha=$(jq -r .sha256 <<<$entry)
surl=$(jq -r .signature.url <<<$entry) kurl=$(jq -r .signature.key_url <<<$entry) fpr=$(jq -r .signature.fingerprint <<<$entry)
# The catalogue is reviewed, but a typo must not turn into a path or an empty pin.
[[ $file =~ '^[A-Za-z0-9][A-Za-z0-9._-]*\.iso$' ]] || die "catalogue 'file' is not a plain .iso name"
[[ $sha =~ '^[0-9a-f]{64}$' ]] || die "catalogue 'sha256' is not 64 hex digits"
[[ $fpr =~ '^[0-9A-F]{40}$' ]] || die "catalogue 'signature.fingerprint' is not 40 upper-case hex digits"
[[ $url == https://* && $surl == https://* && $kurl == https://* ]] || die "catalogue URLs must be https"
[[ $size =~ '^[0-9]+$' ]] || die "catalogue 'size' is not a number"

dir=~/.local/share/vmh000-xcpng/isos; mkdir -p $dir || die "cannot create $dir"
f=$dir/$file
if [[ ! -f $f ]]; then
  echo "$(date +%T) downloading $url ($(( size / 1024 / 1024 )) MiB)"
  curl -fL --retry 3 -sS -o $f.part $url || die "download failed"
  \mv -f $f.part $f || die "could not rename the download"
fi
have=$(stat -f %z $f)
[[ $have == $size ]] || die "size $have bytes, the catalogue says $size (delete $f to fetch again)"

echo "$(date +%T) checking SHA-256"
got=$(shasum -a 256 $f | awk '{print $1}')
[[ $got == $sha ]] || die "SHA-256 mismatch: got $got, pinned $sha"
echo "sha256 OK: $sha"

# Signature: a throwaway keyring per run, holding only the fetched key.
g=$(mktemp -d) || die "mktemp"
trap 'rm -rf $g' EXIT
curl -fsSL --max-time 60 -o $g/key $kurl || die "could not fetch the signing key"
curl -fsSL --max-time 60 -o $g/sig $surl || die "could not fetch the signature"
GNUPGHOME=$g gpg --batch --quiet --import $g/key 2>/dev/null || die "the signing key does not import"
pfpr=$(GNUPGHOME=$g gpg --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')
[[ $pfpr == $fpr ]] || die "the fetched key is $pfpr, not the pinned $fpr"
echo "$(date +%T) checking the signature"
st=$(GNUPGHOME=$g gpg --batch --status-fd 1 --verify $g/sig $f 2>/dev/null)
# VALIDSIG's last field is the PRIMARY key fingerprint of whichever (sub)key made the signature.
print -r -- "$st" | grep -q "^\[GNUPG:\] VALIDSIG .* $fpr\$" || die "no valid signature by $fpr"
echo "gpg OK: signed by $fpr"
echo "ISOIMG_OK $f"
