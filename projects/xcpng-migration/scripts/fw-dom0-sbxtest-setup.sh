#!/bin/bash
# fw-dom0-sbxtest-setup.sh: runs INSIDE a disposable sandbox (as root), never on dom0. Builds the fixtures for
# fw-dom0-sbxtest.sh: two throwaway GPG keys ("good", whose public half is imported into the sandbox's rpm database,
# and "other", which is not), and a tiny RPM shaped like an HPE smart component (a folder
# /usr/lib/x86_64-linux-gnu/firmware-fwtest-9.99-1.1/ holding an executable `setup`) in three copies: signed by the good
# key, signed by the other key, and unsigned. The fake `setup` exits with the number in /etc/fwtest-mode, or sleeps 25 s
# and exits 1 when that file says "hang" (to run past fw-dom0.sh install's time limit).
# Prints, one per line: KEYID_GOOD <16 hex>, KEYID_OTHER <16 hex>, RPMS <folder>.
set -euo pipefail
W=/root/fwtest
rm -rf "$W"; mkdir -p "$W/src" "$W/out"; cd "$W"
dnf -y -q install rpm-build rpm-sign gnupg2 >/dev/null 2>&1
export GNUPGHOME=$W/gnupg
mkdir -m 700 "$GNUPGHOME"
for k in good other; do
  gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "fwtest-$k <fwtest-$k@example.invalid>" rsa2048 sign never 2>/dev/null
done
fpr() { gpg --with-colons --fingerprint "fwtest-$1" 2>/dev/null | awk -F: '/^fpr/{print $10; exit}'; }

cat > "$W/src/setup" <<'SETUPEOF'
#!/bin/bash
# fake HPE smart component: the exit code comes from /etc/fwtest-mode ("hang" = sleep past the caller's limit)
m=$(cat /etc/fwtest-mode 2>/dev/null || echo 1)
echo "fwtest setup ran with: $*"
if [ "$m" = hang ]; then sleep 25; exit 1; fi
exit "$m"
SETUPEOF
cat > "$W/fwtest.spec" <<'SPECEOF'
Name: firmware-fwtest
Version: 9.99
Release: 1.1
Summary: fake smart component for fw-dom0.sh tests
License: none
BuildArch: noarch
Source0: setup
%description
Test fixture only.
%install
d=%{buildroot}/usr/lib/x86_64-linux-gnu/firmware-fwtest-9.99-1.1
mkdir -p $d
install -m 755 %{SOURCE0} $d/setup
%files
/usr/lib/x86_64-linux-gnu/firmware-fwtest-9.99-1.1
SPECEOF
rpmbuild -bb --quiet --define "_topdir $W/rpmbuild" --define "_sourcedir $W/src" "$W/fwtest.spec" >/dev/null 2>&1
r=$W/rpmbuild/RPMS/noarch/firmware-fwtest-9.99-1.1.noarch.rpm
cp "$r" "$W/out/unsigned.rpm"
for k in good other; do
  cp "$r" "$W/out/$k.rpm"
  rpmsign --addsign --define "_gpg_name fwtest-$k" --define "_gpg_path $GNUPGHOME" "$W/out/$k.rpm" >/dev/null 2>&1
  gpg --armor --export "fwtest-$k" > "$W/out/$k.pub"
done
# Only the good key is trusted by the rpm database (as HPE's is on dom0). Earlier runs' keys are removed first.
for p in $(rpm -q gpg-pubkey --qf '%{NAME}-%{VERSION}-%{RELEASE} %{SUMMARY}\n' 2>/dev/null | awk '/fwtest-/{print $1}'); do rpm -e "$p" >/dev/null 2>&1 || true; done
rpm --import "$W/out/good.pub"
g=$(fpr good); o=$(fpr other)
g=${g,,}; o=${o,,}
echo "KEYID_GOOD ${g: -16}"
echo "KEYID_OTHER ${o: -16}"
echo "RPMS $W/out"
