#!/bin/zsh
# vm-image-test.sh: tests vm-image.sh's Rocky and Ubuntu checksum rules (security finding F31, 2026-12-02) with NO network: `curl`
# and `gpg` are stand-ins on PATH that serve fixture files and a fixture signature status, and HOME points at a scratch
# folder (vm-image.sh caches images under ~/VMs/images). The image is a few bytes of test data.
# Run: zsh projects/xcpng-migration/scripts/vm-image-test.sh   (PASS/FAIL per check; exit 1 on a failure)
set -u
here=${0:A:h}
fails=0
check() { if [[ $2 == 0 ]]; then echo "PASS  $1"; else echo "FAIL  $1${3:+: $3}"; (( fails++ )); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/vm-image-test.XXXXXX")
trap '\rm -rf $T' EXIT
mkdir -p $T/bin $T/srv $T/home
F=Rocky-10-GenericCloud-Base.latest.x86_64.qcow2
FPR=FC226859C0860BF0DDB95B085B106C736FEDFC85
print -n "test image bytes" > $T/srv/$F
H=$(shasum -a 256 $T/srv/$F | awk '{print $1}')
# curl stand-in: -o <file> <url> copies the fixture named by the URL's last part; a bare URL prints it (the listing).
cat > $T/bin/curl <<'C'
#!/bin/bash
out= url=
while (( $# )); do case $1 in -o) out=$2; shift 2 ;; --max-time) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
src=$CURL_SRV/${url##*/}; src=${src%%\?*}; [[ $url == */ ]] && src=$CURL_SRV/listing
[[ -f $src ]] || exit 22
if [[ -n $out ]]; then cp "$src" "$out"; else cat "$src"; fi
C
# gpg stand-in: `--verify <sig> <data>` reports a good signature by $FPR whose creation date and time are read from the
# signature FILE itself ("sig <epoch> <YYYY-MM-DD>"), so each fixture pair carries its own signed time.
cat > $T/bin/gpg <<'G'
#!/bin/bash
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [[ ${args[$i]} == --verify ]]; then
    read -r _ e d < "${args[$((i + 1))]}" || exit 2
    # (KEYSTATE: what the real gpg says beside VALIDSIG, still with exit 0, when the key is revoked or has expired.)
    echo "[GNUPG:] ${KEYSTATE:-GOODSIG} 0 Rocky"; echo "[GNUPG:] VALIDSIG $FPR $d $e 0 4 0 1 10 00 $FPR"
    [[ ${KEYSTATE:-} == REVKEYSIG ]] && echo "[GNUPG:] KEYREVOKED"; exit 0
  fi
  [[ ${args[$i]} == --list-keys ]] && echo "fpr:::::::::$FPR:"
done
exit 0
G
chmod 755 $T/bin/*
print -r -- "Rocky-10-GenericCloud-Base-10.9-20990101.0.x86_64.qcow2" > $T/srv/listing   # an unsigned listing naming a NEWER release
print -n key > $T/srv/RPM-GPG-KEY-Rocky-10

D=$T/home/VMs/images/rocky10   # vm-image.sh's cache folder for rocky10 (with signed-floor)
run() {   # run <CHECKSUM content> [<sig epoch> <sig date>]: vm-image.sh rocky10 against the fixtures; prints its output
  print -r -- "$1" > $T/srv/$F.CHECKSUM; print -r -- "sig ${2:-1794700000} ${3:-2026-11-14}" > $T/srv/$F.CHECKSUM.asc
  HOME=$T/home PATH=$T/bin:$PATH CURL_SRV=$T/srv FPR=$FPR zsh $here/vm-image.sh rocky10 2>&1
}
o=$(run "# $F: 16 bytes
SHA256 ($F) = $H")
check "a signed CHECKSUM with exactly the one line for the .latest. file is accepted" "$([[ ${o##*$'\n'} == "IMAGE $T/home/VMs/images/rocky10/$F $H Rocky-10-GenericCloud-Base-signed-2026-11-14" ]]; echo $?)" "${o##*$'\n'}"
check "the version note is the signed date, never the unsigned listing's newer name" "$([[ ${o##*$'\n'} != *20990101* && $o == *'listing (unsigned, not recorded) names Rocky-10-GenericCloud-Base-10.9-20990101'* ]]; echo $?)"
o=$(run "SHA256 ($F) = $H
SHA256 (Rocky-10-GenericCloud-Base-10.0-20250101.0.x86_64.qcow2) = $H")
check "a second checksum line in the signed file is refused" "$([[ $o == *'CHECKSUM REFUSED'* && ${o##*$'\n'} != IMAGE* ]]; echo $?)" "${o##*$'\n'}"
o=$(run "SHA256 (Rocky-10-GenericCloud-Base-10.0-20250101.0.x86_64.qcow2) = $H")
check "a single line naming another file is refused" "$([[ $o == *'CHECKSUM REFUSED'* ]]; echo $?)" "${o##*$'\n'}"
o=$(run "SHA256 ($F) = $H
garbage")
check "any other non-comment line is refused" "$([[ $o == *'CHECKSUM REFUSED'* ]]; echo $?)" "${o##*$'\n'}"
o=$(run "SHA256 ($F) = ${H}0")
check "a hash of the wrong length is refused" "$([[ $o == *'CHECKSUM REFUSED'* ]]; echo $?)" "${o##*$'\n'}"
o=$(run "SHA256 ($F) = $(print -r -- $H | tr a-f A-F)")
check "an upper-case hash is refused (exact form only)" "$([[ $o == *'CHECKSUM REFUSED'* ]]; echo $?)" "${o##*$'\n'}"
o=$(run "SHA256 ($F) = $(print -r -- $H | sed 's/^./0/;s/^00/11/')")
check "a hash that does not match the image fails" "$([[ ${o##*$'\n'} != IMAGE* && $o == *MISMATCH* ]]; echo $?)" "${o##*$'\n'}"

# The monotonic floor (F31, 2026-12-02). Fresh cache each time: rm the folder.
GOOD="SHA256 ($F) = $H"
\rm -rf $T/home/VMs
o=$(run "$GOOD" 1704153600 2024-01-02)
check "first use: an old signature is accepted (no clock), and says FIRST USE" "$([[ ${o##*$'\n'} == *' Rocky-10-GenericCloud-Base-signed-2024-01-02' && $o == *'FIRST USE'* ]]; echo $?)" "$o"
check "first use: the floor records that signature" "$([[ $(cat $D/signed-floor) == '1704153600 2024-01-02' ]]; echo $?)"
o=$(run "$GOOD" 1794700000 2026-11-14)
check "a newer signature is accepted and raises the floor" "$([[ ${o##*$'\n'} == IMAGE* && $o != *'FIRST USE'* && $(cat $D/signed-floor) == '1794700000 2026-11-14' ]]; echo $?)" "$o"
o=$(run "$GOOD" 1794700000 2026-11-14)
check "the same signature again is accepted" "$([[ ${o##*$'\n'} == IMAGE* ]]; echo $?)" "${o##*$'\n'}"
o=$(run "$GOOD" 1704153600 2024-01-02)
check "an OLDER signed release (rollback) is refused" "$([[ $o == *'SIGNATURE OLDER THAN THE FLOOR'* && ${o##*$'\n'} != IMAGE* ]]; echo $?)" "${o##*$'\n'}"
check "a refused run leaves the floor where it was" "$([[ $(cat $D/signed-floor) == '1794700000 2026-11-14' ]]; echo $?)"
print -r -- "garbage" > $D/signed-floor
o=$(run "$GOOD" 1794700000 2026-11-14)
check "an unreadable floor fails closed" "$([[ $o == *'FLOOR UNREADABLE'* && ${o##*$'\n'} != IMAGE* ]]; echo $?)" "${o##*$'\n'}"
# Seed: a cache from before the floor existed (a CHECKSUM pair accepted earlier, no signed-floor file).
\rm -rf $T/home/VMs; mkdir -p $D
print -r -- "$GOOD" > $D/$F.CHECKSUM; print -r -- "sig 1794700000 2026-11-14" > $D/$F.CHECKSUM.asc
o=$(run "$GOOD" 1704153600 2024-01-02)
check "seed: with no floor, the pair accepted on an earlier run sets it, so an older release is still refused" "$([[ $o == *'floor seeded'* && $o == *'SIGNATURE OLDER THAN THE FLOOR'* && $o != *'FIRST USE'* ]]; echo $?)" "$o"
# The cached pair seeds the floor only if it passes the same one-line format rule (review of 2026-12-02): a Rocky-signed
# CHECKSUM of another shape (two lines, another image's name) seeds nothing, so it cannot lift the floor.
for bad in "SHA256 ($F) = $H"$'\n'"SHA256 (Rocky-10-Other.qcow2) = $H" "SHA256 (Rocky-10-Other.qcow2) = $H"; do
  \rm -rf $T/home/VMs; mkdir -p $D
  print -r -- "$bad" > $D/$F.CHECKSUM; print -r -- "sig 1899999999 2030-03-17" > $D/$F.CHECKSUM.asc
  o=$(run "$GOOD" 1794700000 2026-11-14)
  check "seed: a cached CHECKSUM of the wrong shape does not seed (or lift) the floor" "$([[ $o != *'floor seeded'* && $o == *'FIRST USE'* && ${o##*$'\n'} == IMAGE* && $(cat $D/signed-floor) == '1794700000 2026-11-14' ]]; echo $?)" "$o"
done
\rm -rf $T/home/VMs

# Ubuntu 24.04: Ubuntu's SHA256SUMS lists every file of the release folder, so exactly ONE line must name the image; the signature must be
# by the pinned key, and the same floor applies.
UF=ubuntu-24.04-server-cloudimg-amd64.img UFPR=D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81 UD=$T/home/VMs/images/ubuntu2404
\cp -f $T/srv/$F $T/srv/$UF; print -n key > $T/srv/lookup
urun() {   # urun <SHA256SUMS content> [<sig epoch> <sig date> [<signer>]]
  print -r -- "$1" > $T/srv/SHA256SUMS; print -r -- "sig ${2:-1797206400} ${3:-2026-12-14}" > $T/srv/SHA256SUMS.gpg
  HOME=$T/home PATH=$T/bin:$PATH CURL_SRV=$T/srv FPR=${4:-$UFPR} zsh $here/vm-image.sh ubuntu2404 2>&1
}
UGOOD="${H/#?/0} *ubuntu-24.04-server-cloudimg-arm64.img
$H *$UF
${H/#?/1} *$UF.manifest"
o=$(urun "$UGOOD")
check "ubuntu: a signed SHA256SUMS with one line for the image is accepted; the note is the signed date" "$([[ ${o##*$'\n'} == "IMAGE $UD/$UF $H Ubuntu-24.04-server-cloudimg-signed-2026-12-14" && $o == *"gpg OK"*$UFPR* ]]; echo $?)" "$o"
o=$(urun "$UGOOD" 1797206400 2026-12-14 843938DF228D22F7B3742BC0D94AA3F0EFE21092)
check "ubuntu: a good signature by another Ubuntu key is refused" "$([[ $o == *'GPG VERIFY FAILED'* && ${o##*$'\n'} != IMAGE* ]]; echo $?)" "${o##*$'\n'}"
o=$(urun "$UGOOD
$H *$UF")
check "ubuntu: a second line for the image is refused" "$([[ $o == *'SHA256SUMS REFUSED'* && ${o##*$'\n'} != IMAGE* ]]; echo $?)" "${o##*$'\n'}"
o=$(urun "$H *noble-server-cloudimg-amd64.img")
check "ubuntu: a list without the image (another folder's, another release's) is refused" "$([[ $o == *'SHA256SUMS REFUSED'* ]]; echo $?)" "${o##*$'\n'}"
o=$(urun "${H}0 *$UF")
check "ubuntu: a hash of the wrong length is refused" "$([[ $o == *'SHA256SUMS REFUSED'* ]]; echo $?)" "${o##*$'\n'}"
o=$(urun "${H/#?/$([[ $H == 0* ]] && echo 1 || echo 0)} *$UF")
check "ubuntu: a hash that does not match the image fails" "$([[ ${o##*$'\n'} != IMAGE* && $o == *MISMATCH* ]]; echo $?)" "${o##*$'\n'}"
o=$(urun "$UGOOD" 1704153600 2024-01-02)
check "ubuntu: an older signed release is refused by the floor" "$([[ $o == *'SIGNATURE OLDER THAN THE FLOOR'* && ${o##*$'\n'} != IMAGE* && $(cat $UD/signed-floor) == '1797206400 2026-12-14' ]]; echo $?)" "${o##*$'\n'}"
# A signing key that its owner has revoked, or that has expired, is refused for every distro, and moves no floor (review of 2026-12-23, M1).
AF=Arch-Linux-x86_64-cloudimg.qcow2 AFPR=1B9A16984A4E8CB448712D2AE0B78BF4326C6F8F
\cp -f $T/srv/$F $T/srv/$AF; print -r -- "$H  $AF" > $T/srv/$AF.SHA256; print -r -- "sig $(date +%s) $(date -u +%F)" > $T/srv/$AF.sig; print -n key > $T/srv/README.md
arun() { HOME=$T/home PATH=$T/bin:$PATH CURL_SRV=$T/srv FPR=$AFPR zsh $here/vm-image.sh arch 2>&1; }
o=$(arun); check "arch: a good signature is accepted" "$([[ ${o##*$'\n'} == IMAGE* ]]; echo $?)" "$o"
for KEYSTATE in REVKEYSIG EXPKEYSIG EXPSIG; do
  export KEYSTATE; \rm -rf $T/home/VMs
  o=$(run "$GOOD"); check "rocky10: $KEYSTATE is refused" "$([[ $o == *'SIGNATURE REFUSED'*$KEYSTATE* && ${o##*$'\n'} != IMAGE* && ! -e $D/signed-floor ]]; echo $?)" "$o"
  o=$(urun "$UGOOD"); check "ubuntu: $KEYSTATE is refused" "$([[ $o == *'SIGNATURE REFUSED'*$KEYSTATE* && ${o##*$'\n'} != IMAGE* && ! -e $UD/signed-floor ]]; echo $?)" "$o"
  o=$(arun); check "arch: $KEYSTATE is refused" "$([[ $o == *'SIGNATURE REFUSED'*$KEYSTATE* && ${o##*$'\n'} != IMAGE* && ! -e $T/home/VMs/images/arch/signed-floor ]]; echo $?)" "$o"
done
unset KEYSTATE
o=$(urun "$UGOOD")
print -r -- "garbage" > $UD/signed-floor
o=$(urun "$UGOOD")
check "ubuntu: an unreadable floor fails closed" "$([[ $o == *'FLOOR UNREADABLE'* && ${o##*$'\n'} != IMAGE* ]]; echo $?)" "${o##*$'\n'}"
\rm -rf $T/home/VMs

if (( fails )); then echo "vm-image-test: $fails FAILED"; exit 1; fi
echo "vm-image-test: all passed"
