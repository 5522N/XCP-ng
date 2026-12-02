#!/bin/zsh
# vm-image-test.sh: tests vm-image.sh's Rocky checksum rules (security finding F31, 2026-12-02) with NO network: `curl`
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
src=$CURL_SRV/${url##*/}; [[ $url == */ ]] && src=$CURL_SRV/listing
[[ -f $src ]] || exit 22
if [[ -n $out ]]; then cp "$src" "$out"; else cat "$src"; fi
C
# gpg stand-in: --verify prints the status the fixture asks for (a good signature by $FPR made on $SIG_DATE).
cat > $T/bin/gpg <<'G'
#!/bin/bash
for a in "$@"; do [[ $a == --verify ]] && { echo "[GNUPG:] GOODSIG 0 Rocky"; echo "[GNUPG:] VALIDSIG $FPR $SIG_DATE 1790000000 0 4 0 1 10 00 $FPR"; exit 0; }; done
exit 0
G
chmod 755 $T/bin/*
print -r -- "Rocky-10-GenericCloud-Base-10.9-20990101.0.x86_64.qcow2" > $T/srv/listing   # an unsigned listing naming a NEWER release
print -n key > $T/srv/RPM-GPG-KEY-Rocky-10

run() {   # run <CHECKSUM content>: vm-image.sh rocky10 against the fixtures; prints its output
  print -r -- "$1" > $T/srv/$F.CHECKSUM; print -n sig > $T/srv/$F.CHECKSUM.asc
  HOME=$T/home PATH=$T/bin:$PATH CURL_SRV=$T/srv FPR=$FPR SIG_DATE=2026-11-14 zsh $here/vm-image.sh rocky10 2>&1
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
check "no maximum age: an old signature date is still accepted (new-vm.sh upgrades at first boot instead)" "$(
  print -r -- "SHA256 ($F) = $H" > $T/srv/$F.CHECKSUM
  o=$(HOME=$T/home PATH=$T/bin:$PATH CURL_SRV=$T/srv FPR=$FPR SIG_DATE=2024-01-02 zsh $here/vm-image.sh rocky10 2>&1)
  [[ ${o##*$'\n'} == *' Rocky-10-GenericCloud-Base-signed-2024-01-02' ]]; echo $?)"

if (( fails )); then echo "vm-image-test: $fails FAILED"; exit 1; fi
echo "vm-image-test: all passed"
