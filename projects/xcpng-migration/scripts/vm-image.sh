#!/bin/zsh
# vm-image.sh: fetch and verify the official cloud image for a new VM, on the Mac.
# Usage: vm-image.sh <rocky9|rocky10|arch|ubuntu2404>
# Prints, as its LAST line: "IMAGE <path> <sha256> <version-note>"; earlier lines are the evidence.
#
# Sources (official, HTTPS):
#   rocky10: https://dl.rockylinux.org/pub/rocky/10/images/x86_64/Rocky-10-GenericCloud-Base.latest.x86_64.qcow2
#            checked against the .CHECKSUM file next to it (SHA-256), whose detached signature (.asc) must be made by
#            Rocky's release key for that major version (fingerprint PINNED below).
#            F31 (2026-12-02): the signed file must hold exactly ONE checksum line, "SHA256 (<that .latest. name>) = <hash>":
#            a file with any other or any further checksum line is refused, so the hash can only be the one signed for
#            the file downloaded. The version note comes from SIGNED data only: the signature's own creation date
#            (Rocky-<v>-GenericCloud-Base-signed-YYYY-MM-DD). The server's directory listing is unsigned, so the newest
#            name in it is printed for information and never recorded (it could name a newer release than the one
#            served). The release key signs every minor release, so a mirror could serve an OLDER signed image
#            (rollback). Guard, without a clock: the MONOTONIC FLOOR below.
#   ubuntu2404: https://cloud-images.ubuntu.com/releases/noble/release/ubuntu-24.04-server-cloudimg-amd64.img, Ubuntu's own current
#            RELEASED image of 24.04 (not the daily one), checked against SHA256SUMS next to it, whose detached signature
#            (SHA256SUMS.gpg) must be made by Ubuntu's cloud image key (fingerprint PINNED below). Unlike Rocky's CHECKSUM the
#            signed file lists the whole folder, so the rule is: exactly one line names this image. The name carries the
#            release (24.04), so another release's signed list has no such line. Same floor as Rocky: the key signs every
#            image of every release. The version note is the signature's date.
#   Monotonic floor (F31, 2026-12-02; Rocky, Arch and Ubuntu): ~/VMs/images/<distro>/signed-floor keeps the creation time of
#            the newest signature this Mac has ever accepted for that distro; a signature older than it is REFUSED.
#            What it guarantees: once this Mac has accepted a release, no older signed release can be served to it.
#            What it does NOT: (1) on FIRST use (no floor yet) the first signed image is accepted as it comes (said so
#            in the output; for Rocky the floor is first seeded from the pair already in the cache, when there is
#            one); (2) a server may keep serving the newest release this Mac has seen while withholding a newer one
#            (a freeze): no check here can see a release it was never shown; (3) the floor never lowers by itself:
#            if upstream really withdraws a release, a human checks and edits or deletes the file.
#            New VMs then run a full package upgrade at first boot (new-vm.sh). That narrows a freeze ONLY if the
#            package repositories are fresher than the image: a sandbox's repositories point at dl.rockylinux.org
#            itself (baseurl, no metalink: see new-vm.sh), which a party that freezes the image can freeze too.
#   arch:    https://geo.mirror.pkgbuild.com/images/latest/Arch-Linux-x86_64-cloudimg.qcow2 (arch-boxes)
#            checked against .SHA256 AND its detached GPG signature (.sig). The signing key is the
#            arch-boxes CI key published in the project README on Arch's GitLab
#            (gitlab.archlinux.org/archlinux/arch-boxes), imported into a throwaway keyring; its primary
#            fingerprint must equal the one PINNED below (ARCH_BOXES_FPR), and the signature must be made by
#            that key. A checksum from the same server only proves the transfer; the signature proves who
#            built it. The key signs EVERY arch-boxes release, so a valid signature alone would also accept an
#            old release the mirror chose to serve (a rollback). The signature's creation time (signed, so the
#            mirror cannot change it) is therefore also checked: images signed more than
#            VMH000_ARCH_IMAGE_MAX_DAYS days ago (default 45; arch-boxes releases about twice a month) are
#            refused, and the version note is that signed date, not the mirror's unsigned directory listing.
# Images are cached in ~/VMs/images/<distro>/ and reused while the checksum still matches upstream.
set -u
distro=${1:?usage: vm-image.sh <rocky9|rocky10|arch|ubuntu2404>}
dir=~/VMs/images/$distro; mkdir -p $dir; cd $dir || exit 1
# The monotonic floor (F31, see above): "<epoch> <YYYY-MM-DD>" of the newest signature accepted here.
FLOOR=$dir/signed-floor
# floor_check <epoch> <date>: refuse a signature older than the floor; say so plainly on first use. A floor file that
# cannot be read fails closed (a human looks), rather than silently starting again from nothing.
floor_check() {
  local e=$1 d=$2 fe fd
  if [[ ! -e $FLOOR ]]; then
    echo "FIRST USE: no earlier signature recorded in $FLOOR; accepting this one (signed $d) as the floor."
    echo "  Rollback protection for $distro starts from this image: check it is the newest release if in doubt."
    return 0
  fi
  read -r fe fd < $FLOOR
  [[ ${fe:-} =~ '^[0-9]+$' ]] || { echo "FLOOR UNREADABLE: $FLOOR does not hold '<epoch> <date>': inspect it (delete it only knowingly)"; return 1; }
  if (( e < fe )); then
    echo "SIGNATURE OLDER THAN THE FLOOR: this $distro image's signature was made $d, but this Mac has already accepted one"
    echo "  made ${fd:-?}. The server may be serving an older release (rollback): refused. If upstream really withdrew"
    echo "  the newer release, check by hand, then edit or delete $FLOOR."
    return 1
  fi
  echo "signature $d is not older than the floor (${fd:-?})"
}
# one_line_hash <checksum-file> <image-name>: F31's format rule for a Rocky CHECKSUM: exactly one line that is not blank
# or a "#" comment, and it is "SHA256 (<image-name>) = <64 lower-case hex>" (fields compared exactly, not as a pattern).
# Prints the hash; returns 1 for any other content. Used for the downloaded file AND for the cached one that may seed
# the floor, so a different Rocky-signed CHECKSUM (another image's, say) can never lift the floor either.
one_line_hash() {
  local other h
  other=$(grep -cv -e '^[[:space:]]*$' -e '^#' $1)
  h=$(awk -v n="($2)" '$1=="SHA256" && $2==n && $3=="=" && NF==4 && $4 ~ /^[0-9a-f]+$/ && length($4)==64 {print $4}' $1)
  [[ $other == 1 && $h =~ '^[0-9a-f]{64}$' ]] || return 1
  print -r -- $h
}
# floor_write <epoch> <date>: raise the floor (never lowers it), atomically.
floor_write() {
  local fe=0
  [[ -e $FLOOR ]] && read -r fe _ < $FLOOR
  [[ ${fe:-0} =~ '^[0-9]+$' ]] || fe=0
  (( $1 >= fe )) || return 0
  print -r -- "$1 $2" > $FLOOR.tmp && \mv -f $FLOOR.tmp $FLOOR
}
# signed_by <gpg status> <pinned fingerprint>: prints the signature's creation "<YYYY-MM-DD> <epoch>" when the pinned key made a valid one. gpg says
# VALIDSIG, and ends with 0, for a revoked or expired key or signature too, so those are refused by their own words (review of 2026-12-23,
# M1): the key is fetched each time, so an upstream revocation reaches us and must count. On 2026-12-23 none of the pinned keys is revoked or
# expired (Rocky's and Ubuntu's never expire; the arch-boxes signing subkey expires 2027-05-28, unless they renew it).
signed_by() {
  local why
  why=$(print -r -- "$1" | awk '$1=="[GNUPG:]" && $2 ~ /^(REVKEYSIG|KEYREVOKED|EXPKEYSIG|EXPSIG)$/ {print $2; exit}')
  [[ -z $why ]] || { echo "SIGNATURE REFUSED: the signing key or signature is revoked or expired ($why)" >&2; return 1; }
  print -r -- "$1" | awk -v p=$2 '$1=="[GNUPG:]" && $2=="VALIDSIG" && $NF==p {print $4, $5; ok=1; exit} END {exit !ok}'
}
case $distro in
  rocky9|rocky10)
           rv=${distro#rocky}
           base=https://dl.rockylinux.org/pub/rocky/$rv/images/x86_64; f=Rocky-$rv-GenericCloud-Base.latest.x86_64.qcow2
           # The pair from the last run is kept aside first (cached.*): it seeds the floor below if none is recorded.
           [[ -s $f.CHECKSUM && -s $f.CHECKSUM.asc ]] && { \cp -f $f.CHECKSUM cached.CHECKSUM; \cp -f $f.CHECKSUM.asc cached.CHECKSUM.asc; }
           curl -fsSL -o $f.CHECKSUM $base/$f.CHECKSUM && curl -fsSL -o $f.CHECKSUM.asc $base/$f.CHECKSUM.asc || exit 1
           # The CHECKSUM file is signed by Rocky's release key for that major version. Fingerprints
           # PINNED from https://rockylinux.org/resources/gpg-key-info (checked 2026-11-29); the key
           # itself is fetched from dl.rockylinux.org and must carry the pinned fingerprint.
           case $rv in 9) rfpr=21CB256AE16FC54C6E652949702D426D350D275D ;; 10) rfpr=FC226859C0860BF0DDB95B085B106C736FEDFC85 ;; esac
           g=$(mktemp -d); chmod 700 $g
           curl -fsSL -o $g/k.asc https://dl.rockylinux.org/pub/rocky/RPM-GPG-KEY-Rocky-$rv &&
             GNUPGHOME=$g gpg --batch --quiet --import $g/k.asc 2>/dev/null
           # Floor seed (F31): with no floor recorded yet, the CHECKSUM pair this cache accepted on an earlier run (the
           # files are only replaced below) is verified the same way, and its signature time becomes the floor.
           # The cached file must pass the same one-line format rule as a download (one_line_hash), or it seeds nothing.
           if [[ ! -e $FLOOR && -s cached.CHECKSUM && -s cached.CHECKSUM.asc ]] && one_line_hash cached.CHECKSUM $f >/dev/null; then
             read -r pd pe <<< "$(signed_by "$(GNUPGHOME=$g gpg --batch --status-fd 1 --verify cached.CHECKSUM.asc cached.CHECKSUM 2>/dev/null)" $rfpr 2>/dev/null)"
             if [[ ${pd:-} =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' && ${pe:-} =~ '^[0-9]+$' ]]; then
               floor_write $pe $pd && echo "floor seeded from the CHECKSUM accepted on an earlier run (signed $pd)"
             fi
           fi
           st=$(GNUPGHOME=$g gpg --batch --status-fd 1 --verify $f.CHECKSUM.asc $f.CHECKSUM 2>/dev/null); rm -rf $g
           sig=$(signed_by "$st" $rfpr) && echo "gpg OK: CHECKSUM signed by Rocky $rv release key $rfpr" ||
             { echo "GPG VERIFY FAILED for $f.CHECKSUM"; exit 1; }
           # F31: exactly one line that is not blank or a "#" comment, and it is the checksum of $f itself (compared as
           # exact fields, not as a pattern). Anything else in the signed file is refused.
           want=$(one_line_hash $f.CHECKSUM $f) ||
             { echo "CHECKSUM REFUSED: the signed $f.CHECKSUM must hold exactly one line 'SHA256 ($f) = <hash>' (and nothing else but comments)"; exit 1; }
           # The version note from the signature's creation date (VALIDSIG field 4, YYYY-MM-DD, in the line that named
           # the pinned key): signed, so the server cannot change it.
           read -r sdate sepoch <<< "$sig"
           [[ ${sdate:-} =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' && ${sepoch:-} =~ '^[0-9]+$' ]] || { echo "GPG: could not read the signature's creation time ('${sdate:-}', '${sepoch:-}')"; exit 1; }
           floor_check $sepoch $sdate || exit 1
           ver=Rocky-$rv-GenericCloud-Base-signed-$sdate
           echo "CHECKSUM signed $sdate"
           # For information only (unsigned): the newest dated image the server's listing names.
           lst=$(curl -fsSL --max-time 30 $base/ | grep -o "Rocky-$rv-GenericCloud-Base-$rv\.[0-9]*-[0-9.]*\.x86_64\.qcow2" | sort -uV | tail -1)
           echo "server listing (unsigned, not recorded) names ${lst:-nothing}" ;;
  ubuntu2404)
           base=https://cloud-images.ubuntu.com/releases/noble/release; f=ubuntu-24.04-server-cloudimg-amd64.img
           curl -fsSL -o SHA256SUMS $base/SHA256SUMS && curl -fsSL -o SHA256SUMS.gpg $base/SHA256SUMS.gpg || exit 1
           # "UEC Image Automatic Signing Key". PINNED 2026-12-23 from two origins that agree: keyserver.ubuntu.com, and the
           # package ubuntu-keyring (usr/share/keyrings/ubuntu-cloudimage-keyring.gpg) of the noble archive, whose hash was followed up to
           # the InRelease signed by the archive's own key. The key itself is fetched each time and must carry this fingerprint.
           ufpr=D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81
           g=$(mktemp -d); chmod 700 $g
           curl -fsSL --max-time 30 -o $g/k.asc "https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x$ufpr" &&
             GNUPGHOME=$g gpg --batch --quiet --import $g/k.asc 2>/dev/null
           st=$(GNUPGHOME=$g gpg --batch --status-fd 1 --verify SHA256SUMS.gpg SHA256SUMS 2>/dev/null); \rm -rf $g
           sig=$(signed_by "$st" $ufpr) && echo "gpg OK: SHA256SUMS signed by Ubuntu's cloud image key $ufpr" ||
             { echo "GPG VERIFY FAILED for SHA256SUMS"; exit 1; }
           # Every line naming the image counts ("*" before a name: a binary file); there must be one, of the exact form.
           want=$(awk -v n=$f '{x = $2; sub(/^\*/, "", x)} x == n {c++; if (NF == 2 && $1 ~ /^[0-9a-f]+$/ && length($1) == 64) h = $1} END {if (c == 1 && h != "") print h}' SHA256SUMS)
           [[ $want =~ '^[0-9a-f]{64}$' ]] ||
             { echo "SHA256SUMS REFUSED: the signed list must hold exactly one line '<hash> *$f'"; exit 1; }
           read -r sdate sepoch <<< "$sig"
           [[ ${sdate:-} =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' && ${sepoch:-} =~ '^[0-9]+$' ]] || { echo "GPG: could not read the signature's creation time ('${sdate:-}', '${sepoch:-}')"; exit 1; }
           floor_check $sepoch $sdate || exit 1
           ver=Ubuntu-24.04-server-cloudimg-signed-$sdate
           echo "SHA256SUMS signed $sdate" ;;
  arch)    base=https://geo.mirror.pkgbuild.com/images/latest; f=Arch-Linux-x86_64-cloudimg.qcow2
           curl -fsSL -o $f.SHA256 $base/$f.SHA256 && curl -fsSL -o $f.sig $base/$f.sig || exit 1
           want=$(awk '{print $1}' $f.SHA256)
           # No version from the mirror's directory listing: it is unsigned, so it could name a newer build than
           # the one served. The version note is set below from the signature's own (signed) creation date.
           ;;
  *) echo "unknown distro $distro"; exit 2 ;;
esac
[[ $want =~ '^[0-9a-f]{64}$' ]] || { echo "no checksum found"; exit 1; }
have=$( [[ -f $f ]] && shasum -a 256 $f | awk '{print $1}' )
if [[ $have != $want ]]; then
  echo "downloading $f"
  curl -fsSL -o $f.part $base/$f || exit 1
  \mv -f $f.part $f
  have=$(shasum -a 256 $f | awk '{print $1}')
fi
[[ $have == $want ]] && echo "sha256 OK $have" || { echo "SHA256 MISMATCH have=$have want=$want"; exit 1; }
if [[ $distro == arch ]]; then
  # arch-boxes signs every release with its CI key, published in the project README on Arch's own
  # GitLab (not by WKD, not on keys.openpgp.org; checked 2026-11-29). The primary key is PINNED here:
  # if the README ever carries a different key, stop and have a human look rather than trust it.
  ARCH_BOXES_FPR=1B9A16984A4E8CB448712D2AE0B78BF4326C6F8F
  g=$(mktemp -d); chmod 700 $g
  curl -fsSL --max-time 30 https://gitlab.archlinux.org/archlinux/arch-boxes/-/raw/master/README.md |
    sed -n '/BEGIN PGP PUBLIC KEY BLOCK/,/END PGP PUBLIC KEY BLOCK/p' > $g/k.asc
  GNUPGHOME=$g gpg --batch --quiet --import $g/k.asc 2>/dev/null
  pfpr=$(GNUPGHOME=$g gpg --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')
  [[ $pfpr == $ARCH_BOXES_FPR ]] || { rm -rf $g; echo "GPG: README key $pfpr is not the pinned $ARCH_BOXES_FPR"; exit 1; }
  # VALIDSIG's last field is the primary key fingerprint of whichever (sub)key made the signature.
  st=$(GNUPGHOME=$g gpg --batch --status-fd 1 --verify $f.sig $f 2>/dev/null)
  rm -rf $g
  if sig=$(signed_by "$st" $ARCH_BOXES_FPR); then
    echo "gpg OK: valid arch-boxes signature (primary $ARCH_BOXES_FPR)"
  else echo "GPG VERIFY FAILED:"; print -r -- "$st" | head -5; exit 1; fi
  # Freshness (rollback guard). Every arch-boxes release carries a valid signature from the same key, so the
  # check above cannot tell this week's image from one a year old. The signature's creation time sits in a
  # HASHED subpacket, i.e. it is covered by the signature and only the key holder could have set it. Take it
  # from the very VALIDSIG line that named the pinned key: field 4 is the creation date (YYYY-MM-DD, UTC) and
  # field 5 the creation time in seconds since the epoch. Anything unexpected there fails closed.
  read -r sdate sepoch <<< "$sig"
  [[ $sdate =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' && $sepoch =~ '^[0-9]+$' ]] ||
    { echo "GPG: could not read the signature's creation time (date '$sdate', time '$sepoch')"; exit 1; }
  floor_check $sepoch $sdate || exit 1
  # Maximum age in whole days; arch-boxes publishes about every two weeks, so 45 days allows for a couple of
  # missed releases. Override with VMH000_ARCH_IMAGE_MAX_DAYS=<days> after checking upstream really has
  # published nothing newer (a positive integer; anything else fails closed).
  maxd=${VMH000_ARCH_IMAGE_MAX_DAYS:-45}
  [[ $maxd =~ '^[1-9][0-9]{0,4}$' ]] || { echo "VMH000_ARCH_IMAGE_MAX_DAYS must be a whole number of days, not '$maxd'"; exit 1; }
  now=$(date +%s)
  if (( now - sepoch > maxd * 86400 )); then
    echo "IMAGE TOO OLD: the arch-boxes signature was made on $sdate, more than $maxd days ago;"
    echo "  the mirror may be serving an old release (rollback). Check the newest image upstream before overriding."
    exit 1
  fi
  echo "signature made $sdate ($(( (now - sepoch) / 86400 )) days ago, limit $maxd)"
  # The version note comes from the signed date only: one token of letters, digits, '_' and '-' (new-vm.sh puts
  # it inside a single-quoted XO description), e.g. Arch-Linux-x86_64-cloudimg-signed-2026-11-15.
  ver=${f%.qcow2}-signed-$sdate
fi
# Every check passed: raise the floor to this signature (F31).
floor_write $sepoch $sdate || { echo "could not record the signature floor in $FLOOR"; exit 1; }
echo "IMAGE $dir/$f $have ${ver:-unknown}"
