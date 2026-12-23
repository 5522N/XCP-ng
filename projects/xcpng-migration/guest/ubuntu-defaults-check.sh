#!/bin/bash
# ubuntu-defaults-check.sh: are the kernel and the default security of this Ubuntu 24.04 guest still Ubuntu's own? new-vm.sh runs it as
# root in every Ubuntu sandbox before the "clean" baseline, so a template or sandbox that differs is refused, not kept.
#   AppArmor on and enforcing; kernel.apparmor_restrict_unprivileged_userns = 1 (Ubuntu's default: an unconfined program may not use
#   unprivileged user namespaces); Ubuntu's stock signed kernel. Now AND at the next boot, since a first boot has just upgraded packages.
# A read that fails is a difference, never a pass: whatever could not be looked at is not known to be Ubuntu's.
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
	[ -e "$R/etc/apparmor.d/$d" ] || continue
	off=$(ls -A "$R/etc/apparmor.d/$d" 2>/dev/null) || { differs "/etc/apparmor.d/$d cannot be read"; continue; }
	off=$(head -n 5 <<< "$off" | tr '\n' ' '); off=${off% }
	[ -z "$off" ] || differs "profiles switched off in /etc/apparmor.d/$d: $off"
done

now=$(value /proc/sys/kernel/$KEY)
echo "kernel.$KEY: $now"
[ "$now" = 1 ] || differs "kernel.$KEY is $now, not 1"
# What the next boot would set. In sysctl files a key may be written with dots or slashes, with a leading "-", or as a pattern, so each key
# is compared as a pattern with every separator made a slash ("*" then also crosses a slash: wider than systemd reads it, never narrower).
own=0
for d in /etc/sysctl.conf /etc/sysctl.d /run/sysctl.d /usr/local/lib/sysctl.d /usr/lib/sysctl.d; do
	[ -e "$R$d" ] || continue
	if [ -d "$R$d" ]; then
		files=$(ls -A "$R$d" 2>/dev/null) || { differs "$d cannot be read"; continue; }
		files=$(grep '\.conf$' <<< "$files" | sed "s|^|$d/|")
	else files=$d; fi
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		text=$(cat "$R$f" 2>/dev/null) || { differs "$f cannot be read"; continue; }
		# (A file of the same name in another folder replaces Ubuntu's whole, whatever it holds.)
		if [ "$f" != $OWN ] && [ "${f##*/}" = "${OWN##*/}" ]; then differs "$f hides $OWN"; continue; fi
		n=0
		while IFS= read -r line; do
			[[ $line =~ ^[[:space:]]*-?[[:space:]]*([^#\;=[:space:]][^=]*) ]] || continue
			key=${BASH_REMATCH[1]}; key=${key%"${key##*[![:space:]]}"}; key=${key//.//}
			# shellcheck disable=SC2053  (the key IS the pattern)
			[[ kernel/$KEY == $key ]] && n=$((n + 1))
		done <<< "$text"
		if [ "$f" = $OWN ]; then [ $n = 1 ] && grep -qxE "kernel\.$KEY = 1" <<< "$text" && own=1
		elif [ $n != 0 ]; then differs "$f sets kernel.$KEY, by name or by a pattern"; fi
	done <<< "$files"
done
[ $own = 1 ] || differs "$OWN does not set kernel.$KEY to 1 as Ubuntu's does"

# Kernel arguments that pick a security module or set a sysctl (Ubuntu's image has none of either), quoted or not.
SWITCH="(^|[[:space:]\"'])(apparmor|security|lsm|sysctl[./][^=[:space:]]*)="
line=$(cat "$R/proc/cmdline" 2>/dev/null)
if [ -z "$line" ]; then differs "the running kernel's command line cannot be read"
elif grep -qE "$SWITCH" <<< "$line"; then differs "the running kernel's command line sets its own security module or sysctl"; fi
if ! text=$(cat "$R/boot/grub/grub.cfg" 2>/dev/null); then differs "/boot/grub/grub.cfg cannot be read"
elif ! line=$(grep -E '^[[:space:]]*linux' <<< "$text"); then differs "grub.cfg names no kernel"
elif grep -qE "$SWITCH" <<< "$line"; then differs "grub.cfg sets another security module or sysctl for the next boot"; fi

STOCK='[0-9.]+-[0-9]+-generic'
run=$(uname -r); next=$(readlink "$R/boot/vmlinuz" 2>/dev/null); next=${next##*/vmlinuz-}; next=${next#vmlinuz-}
echo "kernel: running $run; next boot ${next:-unknown}"
[[ $run =~ ^$STOCK$ ]] || differs "the running kernel $run is not Ubuntu's stock one"
[[ $next =~ ^$STOCK$ ]] || differs "the next boot's kernel ${next:-unknown} is not Ubuntu's stock one"
if ! list=$(dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' 'linux-image-*' 2>/dev/null); then differs "the installed kernel packages cannot be read"
else
	list=$(awk '$1 ~ /^.i/ {print $2}' <<< "$list")
	other=$(grep -vE "^linux-image-($STOCK|virtual|generic)\$" <<< "$list" | tr '\n' ' ')
	[ -z "${other% }" ] || differs "other kernel packages are installed: $other"
	for k in "$run" "$next"; do [[ ! $k =~ ^$STOCK$ ]] || grep -qxF "linux-image-$k" <<< "$list" || { differs "no installed package holds the kernel $k"; break; }; done
fi
# The packages' own files, by the checksums dpkg recorded (manuals and docs do not matter). dpkg --verify ends with 0 even when files
# differ (it prints them), so any other status means that it could not do its work; without recorded checksums it would say nothing.
pkgs=(apparmor)
for k in "$run" "$next"; do [[ $k =~ ^$STOCK$ ]] && [[ " ${pkgs[*]} " != *" linux-image-$k "* ]] && pkgs+=("linux-image-$k"); done
none=
for k in "${pkgs[@]}"; do [ -s "$R/var/lib/dpkg/info/$k.md5sums" ] || none="$none $k"; done
if [ -n "$none" ]; then differs "no recorded checksums for$none"
elif ! out=$(dpkg --verify "${pkgs[@]}" 2>&1); then differs "dpkg --verify failed: $(head -n 3 <<< "$out" | cut -c1-200 | tr '\n' ' ')"
else
	changed=$(grep -vE '^$| /usr/share/(doc|man|locale)/' <<< "$out" | head -n 5 | tr '\n' ' ')
	[ -z "$changed" ] || differs "files of the apparmor or kernel package changed: $changed"
fi

[ $bad = 0 ] || exit 1
echo UBUNTU_DEFAULTS_OK
