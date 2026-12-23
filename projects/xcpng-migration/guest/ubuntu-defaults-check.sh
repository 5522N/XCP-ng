#!/bin/bash
# ubuntu-defaults-check.sh: are the kernel and the default security of this Ubuntu 24.04 guest still Ubuntu's own? new-vm.sh runs it as
# root in every Ubuntu sandbox before the "clean" baseline, so a template or sandbox that differs is refused, not kept.
#   AppArmor on and enforcing; kernel.apparmor_restrict_unprivileged_userns = 1 (Ubuntu's default: an unconfined program may not use
#   unprivileged user namespaces); Ubuntu's stock signed kernel. Now AND at the next boot, since a first boot has just upgraded packages.
# It only reads: nothing in this repository changes these settings. Prints each value; one DIFFERS line per difference; the last line is
# UBUNTU_DEFAULTS_OK only when there is none. (It speaks for the guest as built. Whoever has root in a sandbox can change it later.)
# UBUNTU_CHECK_ROOT: a made-up root folder, for the test only (scripts/ubuntu-defaults-check-test.sh).
set -u
export LC_ALL=C
R=${UBUNTU_CHECK_ROOT:-}
KEY=apparmor_restrict_unprivileged_userns
OWN=/usr/lib/sysctl.d/10-apparmor.conf   # the one file that sets it on Ubuntu (package apparmor)
bad=0
differs() { printf 'DIFFERS %s\n' "$1" | tr '\001-\011\013-\037\177' ' '; bad=1; }
value() { if [ -r "$R$1" ]; then head -n 1 "$R$1"; else echo missing; fi; }

on=$(value /sys/module/apparmor/parameters/enabled); mode=$(value /sys/module/apparmor/parameters/mode)
unit="$(systemctl is-enabled apparmor.service 2>/dev/null)/$(systemctl is-active apparmor.service 2>/dev/null)"
enforced=$(grep -c '(enforce)$' "$R/sys/kernel/security/apparmor/profiles" 2>/dev/null)
echo "AppArmor enabled: $on; mode: $mode; service: $unit; profiles enforced: ${enforced:-0}"
[ "$on" = Y ] || differs "AppArmor is not on in the kernel ($on)"
[ "$mode" = enforce ] || differs "AppArmor's mode is $mode, not enforce"
[ "$unit" = enabled/active ] || differs "apparmor.service is $unit, not enabled/active"
[ "${enforced:-0}" -gt 0 ] || differs "no AppArmor profile is enforced"
for d in disable force-complain; do
	off=$(ls -A "$R/etc/apparmor.d/$d" 2>/dev/null | head -n 5 | tr '\n' ' ')
	[ -z "$off" ] || differs "profiles switched off in /etc/apparmor.d/$d: $off"
done

now=$(value /proc/sys/kernel/$KEY)
echo "kernel.$KEY: $now"
[ "$now" = 1 ] || differs "kernel.$KEY is $now, not 1"
# What the next boot would set: a key may be written with dots or slashes, with a leading "-", or as a pattern.
own=0
while IFS= read -r f; do
	[ -n "$f" ] || continue
	f=${f#"$R"}
	if [ "$f" = $OWN ]; then own=1; else differs "$f sets kernel.$KEY or a pattern that may cover it"; fi
done <<EOF
$(grep -RlsE "^[[:space:]]*-?[[:space:]]*kernel[./]($KEY|[^=]*[*?[])" "$R/etc/sysctl.conf" "$R/etc/sysctl.d" "$R/run/sysctl.d" "$R/usr/local/lib/sysctl.d" "$R/usr/lib/sysctl.d" "$R/lib/sysctl.d" 2>/dev/null | sed "s|^$R/lib/|$R/usr/lib/|" | sort -u)
EOF
if [ $own = 0 ] || [ "$(grep -cE "^kernel\.$KEY = 1\$" "$R$OWN")" != 1 ] || [ "$(grep -cE "^[^#]*$KEY" "$R$OWN")" != 1 ]; then differs "$OWN does not set kernel.$KEY to 1 as Ubuntu's does"; fi

SWITCH='(^|[[:space:]])(apparmor|security|lsm)='
! grep -qE "$SWITCH" "$R/proc/cmdline" || differs "the running kernel's command line picks its own security module"
[ -r "$R/boot/grub/grub.cfg" ] || differs "/boot/grub/grub.cfg cannot be read"
! grep -E '^[[:space:]]*linux' "$R/boot/grub/grub.cfg" 2>/dev/null | grep -qE "$SWITCH" || differs "grub.cfg picks another security module for the next boot"

STOCK='[0-9.]+-[0-9]+-generic'
run=$(uname -r); next=$(readlink "$R/boot/vmlinuz" 2>/dev/null); next=${next##*/vmlinuz-}; next=${next#vmlinuz-}
echo "kernel: running $run; next boot ${next:-unknown}"
[[ $run =~ ^$STOCK$ ]] || differs "the running kernel $run is not Ubuntu's stock one"
[[ $next =~ ^$STOCK$ ]] || differs "the next boot's kernel ${next:-unknown} is not Ubuntu's stock one"
other=$(dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' 'linux-image-*' | awk '$1 ~ /^.i/ {print $2}' | grep -vE "^linux-image-($STOCK|virtual|generic)\$" | tr '\n' ' ')
[ -z "$other" ] || differs "other kernel packages are installed: $other"
# The packages' own files, by the checksums dpkg recorded (manuals and docs do not matter).
changed=$(dpkg --verify apparmor "linux-image-$run" 2>&1 | grep -vE ' /usr/share/(doc|man|locale)/' | head -n 5 | tr '\n' ' ')
[ -z "$changed" ] || differs "files of the apparmor or kernel package changed: $changed"

[ $bad = 0 ] || exit 1
echo UBUNTU_DEFAULTS_OK
