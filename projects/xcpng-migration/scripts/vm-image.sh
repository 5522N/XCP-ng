#!/bin/zsh
# vm-image.sh: fetch and verify the official cloud image for a new VM, on the Mac.
# Usage: vm-image.sh <rocky9|rocky10|arch>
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
#            served). The release key signs every minor release, so a mirror could still serve an OLDER signed image;
#            that is not refused here on the clock (a maximum age would also refuse the genuine image when no release
#            is due): new-vm.sh instead upgrades every package at first boot, so an old image does not stay old.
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
distro=${1:?usage: vm-image.sh <rocky9|rocky10|arch>}
dir=~/VMs/images/$distro; mkdir -p $dir; cd $dir || exit 1
case $distro in
  rocky9|rocky10)
           rv=${distro#rocky}
           base=https://dl.rockylinux.org/pub/rocky/$rv/images/x86_64; f=Rocky-$rv-GenericCloud-Base.latest.x86_64.qcow2
           curl -fsSL -o $f.CHECKSUM $base/$f.CHECKSUM && curl -fsSL -o $f.CHECKSUM.asc $base/$f.CHECKSUM.asc || exit 1
           # The CHECKSUM file is signed by Rocky's release key for that major version. Fingerprints
           # PINNED from https://rockylinux.org/resources/gpg-key-info (checked 2026-11-29); the key
           # itself is fetched from dl.rockylinux.org and must carry the pinned fingerprint.
           case $rv in 9) rfpr=21CB256AE16FC54C6E652949702D426D350D275D ;; 10) rfpr=FC226859C0860BF0DDB95B085B106C736FEDFC85 ;; esac
           g=$(mktemp -d); chmod 700 $g
           curl -fsSL -o $g/k.asc https://dl.rockylinux.org/pub/rocky/RPM-GPG-KEY-Rocky-$rv &&
             GNUPGHOME=$g gpg --batch --quiet --import $g/k.asc 2>/dev/null
           st=$(GNUPGHOME=$g gpg --batch --status-fd 1 --verify $f.CHECKSUM.asc $f.CHECKSUM 2>/dev/null); rm -rf $g
           print -r -- "$st" | grep -q "^\[GNUPG:\] VALIDSIG .* $rfpr\$" && echo "gpg OK: CHECKSUM signed by Rocky $rv release key $rfpr" ||
             { echo "GPG VERIFY FAILED for $f.CHECKSUM"; exit 1; }
           # F31: exactly one line that is not blank or a "#" comment, and it is the checksum of $f itself (compared as
           # exact fields, not as a pattern). Anything else in the signed file is refused.
           other=$(grep -cv -e '^[[:space:]]*$' -e '^#' $f.CHECKSUM)
           want=$(awk -v n="($f)" '$1=="SHA256" && $2==n && $3=="=" && NF==4 && $4 ~ /^[0-9a-f]+$/ && length($4)==64 {print $4}' $f.CHECKSUM)
           if [[ $other != 1 || $want != [0-9a-f]* || $want == *$'\n'* ]]; then
             echo "CHECKSUM REFUSED: the signed $f.CHECKSUM must hold exactly one line 'SHA256 ($f) = <hash>' ($other non-comment line(s))"; exit 1
           fi
           # The version note from the signature's creation date (VALIDSIG field 4, YYYY-MM-DD, in the line that named
           # the pinned key): signed, so the server cannot change it.
           sdate=$(print -r -- "$st" | awk -v p=$rfpr '$1=="[GNUPG:]" && $2=="VALIDSIG" && $NF==p {print $4; exit}')
           [[ $sdate =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' ]] || { echo "GPG: could not read the signature's creation date ('$sdate')"; exit 1; }
           ver=Rocky-$rv-GenericCloud-Base-signed-$sdate
           echo "CHECKSUM signed $sdate"
           # For information only (unsigned): the newest dated image the server's listing names.
           lst=$(curl -fsSL --max-time 30 $base/ | grep -o "Rocky-$rv-GenericCloud-Base-$rv\.[0-9]*-[0-9.]*\.x86_64\.qcow2" | sort -uV | tail -1)
           echo "server listing (unsigned, not recorded) names ${lst:-nothing}" ;;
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
  if print -r -- "$st" | grep -q "^\[GNUPG:\] VALIDSIG .* $ARCH_BOXES_FPR\$"; then
    echo "gpg OK: valid arch-boxes signature (primary $ARCH_BOXES_FPR)"
  else echo "GPG VERIFY FAILED:"; print -r -- "$st" | head -5; exit 1; fi
  # Freshness (rollback guard). Every arch-boxes release carries a valid signature from the same key, so the
  # check above cannot tell this week's image from one a year old. The signature's creation time sits in a
  # HASHED subpacket, i.e. it is covered by the signature and only the key holder could have set it. Take it
  # from the very VALIDSIG line that named the pinned key: field 4 is the creation date (YYYY-MM-DD, UTC) and
  # field 5 the creation time in seconds since the epoch. Anything unexpected there fails closed.
  read -r sdate sepoch <<< "$(print -r -- "$st" |
    awk -v p=$ARCH_BOXES_FPR '$1=="[GNUPG:]" && $2=="VALIDSIG" && $NF==p {print $4, $5; exit}')"
  [[ $sdate =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' && $sepoch =~ '^[0-9]+$' ]] ||
    { echo "GPG: could not read the signature's creation time (date '$sdate', time '$sepoch')"; exit 1; }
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
echo "IMAGE $dir/$f $have ${ver:-unknown}"
