#!/bin/zsh
# ubuntu-defaults-check-test.sh: guest/ubuntu-defaults-check.sh over a made-up root folder and stub commands. No VM is touched.
# Each refusal is checked for its REASON: a check that fails for another cause would otherwise look like a pass.
set -u
here=${0:A:h}
chk=$here/../guest/ubuntu-defaults-check.sh
[[ -r $chk ]] || { echo "FAIL no script $chk"; exit 1; }
tmp=$(mktemp -d) || exit 1
trap '\rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; return 0; }
no() { echo "FAIL $1: ${2:-}"; fails=$((fails + 1)); return 0; }

# A root as Ubuntu 24.04's cloud image has it (read from the real image, 2026-12-23).
fresh() {
  \rm -rf $tmp/r $tmp/b; mkdir -p $tmp/b
  mkdir -p $tmp/r/{sys/module/apparmor/parameters,sys/kernel/security/apparmor,proc/sys/kernel,usr/lib/sysctl.d,var/lib/dpkg/info,etc/sysctl.d,etc/apparmor.d/disable,boot/grub}
  echo Y > $tmp/r/sys/module/apparmor/parameters/enabled
  echo enforce > $tmp/r/sys/module/apparmor/parameters/mode
  echo "/usr/bin/man (enforce)" > $tmp/r/sys/kernel/security/apparmor/profiles
  echo 1 > $tmp/r/proc/sys/kernel/apparmor_restrict_unprivileged_userns
  echo "BOOT_IMAGE=/vmlinuz-6.8.0-155-generic root=LABEL=cloudimg-rootfs ro console=tty1 console=ttyS0" > $tmp/r/proc/cmdline
  print -l "# profile loaded which specifies the userns" "kernel.apparmor_restrict_unprivileged_userns = 1" > $tmp/r/usr/lib/sysctl.d/10-apparmor.conf
  echo "kernel.printk = 4 4 1 7" > $tmp/r/etc/sysctl.d/10-console-messages.conf
  echo "	linux	/vmlinuz-6.8.0-160-generic root=LABEL=cloudimg-rootfs ro console=tty1 console=ttyS0" > $tmp/r/boot/grub/grub.cfg
  ln -s vmlinuz-6.8.0-160-generic $tmp/r/boot/vmlinuz
  for p in apparmor linux-image-6.8.0-{155,160}-generic; do echo "0123 usr/x" > $tmp/r/var/lib/dpkg/info/$p.md5sums; done
  echo "net.ipv4.conf.*.rp_filter = 2" > $tmp/r/usr/lib/sysctl.d/50-default.conf   # a pattern that cannot reach the key
  print -l '#!/bin/sh' 'echo 6.8.0-155-generic' > $tmp/b/uname
  print -l '#!/bin/sh' 'case $1 in is-enabled) echo enabled;; is-active) echo active;; esac' > $tmp/b/systemctl
  print -l '#!/bin/sh' 'printf "ii  linux-image-6.8.0-155-generic\nii  linux-image-6.8.0-160-generic\nii  linux-image-virtual\nun  linux-image-unsigned-6.8.0-160-generic\n"' > $tmp/b/dpkg-query
  print -l '#!/bin/sh' 'exit 0' > $tmp/b/dpkg
  chmod 755 $tmp/b/*
}
run() { out=$(PATH=$tmp/b:$PATH UBUNTU_CHECK_ROOT=$tmp/r bash $chk 2>&1); rc=$?; }
# refused <name> <pattern the reason must hold>
refused() { run; if (( rc )) && [[ $out == *"DIFFERS "*${~2}* && $out != *UBUNTU_DEFAULTS_OK* && ${#${(M)${(f)out}:#DIFFERS *}} == 1 ]]; then ok $1; else no $1 "rc $rc: $out"; fi }

fresh; run
(( rc == 0 )) && [[ ${out##*$'\n'} == UBUNTU_DEFAULTS_OK ]] && ok "Ubuntu's own defaults pass" || no "Ubuntu's own defaults pass" "rc $rc: $out"
[[ $out == *"AppArmor enabled: Y"* && $out == *"apparmor_restrict_unprivileged_userns: 1"* && $out == *"6.8.0-155-generic"* ]] && ok "it prints both settings and the kernel" || no "it prints both settings and the kernel" $out

r=$tmp/r
fresh; echo N > $r/sys/module/apparmor/parameters/enabled; refused "AppArmor off in the kernel" "AppArmor"
fresh; echo complain > $r/sys/module/apparmor/parameters/mode; refused "AppArmor in complain mode" "mode"
fresh; : > $r/sys/kernel/security/apparmor/profiles; refused "no profile enforced" "profile"
fresh; print -l '#!/bin/sh' 'case $1 in is-enabled) echo masked; exit 1;; is-active) echo active;; esac' > $tmp/b/systemctl; refused "apparmor.service masked" "masked"
fresh; ln -s x $r/etc/apparmor.d/disable/usr.bin.man; refused "a profile switched off" "disable"
fresh; echo 0 > $r/proc/sys/kernel/apparmor_restrict_unprivileged_userns; refused "the userns restriction off now" "userns*0"
fresh; \rm -f $r/proc/sys/kernel/apparmor_restrict_unprivileged_userns; refused "a kernel without the userns restriction" "userns*missing"
fresh; echo "kernel.apparmor_restrict_unprivileged_userns=0" > $r/etc/sysctl.d/60-userns.conf; refused "a file that would switch it off at the next boot" "60-userns.conf"
fresh; echo "-kernel/apparmor_restrict_unprivileged_userns = 0" > $r/etc/sysctl.conf; refused "the same in sysctl.conf, in its other spelling" "sysctl.conf"
fresh; echo "kernel.apparmor_* = 0" > $r/etc/sysctl.d/60-glob.conf; refused "the same through a pattern" "60-glob.conf"
fresh; echo "kernel.apparmor_restrict_unprivileged_userns = 0" > $r/usr/lib/sysctl.d/10-apparmor.conf; refused "Ubuntu's own file changed" "10-apparmor.conf"
fresh; echo "root=x apparmor=0" > $r/proc/cmdline; refused "AppArmor off on the running kernel's command line" "command line"
fresh; echo "	linux /vmlinuz-6.8.0-160-generic root=x lsm=yama" >> $r/boot/grub/grub.cfg; refused "another security module list at the next boot" "grub.cfg"
fresh; print -l '#!/bin/sh' 'echo 7.1.0-custom' > $tmp/b/uname; refused "a kernel that is not Ubuntu's stock one" "7.1.0-custom"
fresh; ln -sfh vmlinuz-7.1.0-custom $r/boot/vmlinuz; refused "another kernel at the next boot" "7.1.0-custom"
fresh; print -l '#!/bin/sh' 'printf "ii  linux-image-6.8.0-155-generic\nii  linux-image-6.8.0-160-generic\nii  linux-image-6.17.0-9-oem\n"' > $tmp/b/dpkg-query; refused "another kernel package" "6.17.0-9-oem"
fresh; print -l '#!/bin/sh' 'echo "??5?????? c /etc/apparmor.d/abstractions/base"' > $tmp/b/dpkg; refused "a changed file of the apparmor package" "abstractions/base"
fresh; print -l '#!/bin/sh' 'echo "missing     /usr/share/doc/apparmor/README"' > $tmp/b/dpkg; run
(( rc == 0 )) && ok "a missing manual or doc file is no difference" || no "a missing manual or doc file is no difference" $out

# A read that fails is a refusal, always (review of 2026-12-23, I2: each of the first six used to pass).
fresh; print -l '#!/bin/sh' 'exit 2' > $tmp/b/dpkg-query; refused "the list of kernels cannot be read" "kernel packages cannot be read"
fresh; print -l '#!/bin/sh' 'exit 2' > $tmp/b/dpkg; refused "dpkg cannot verify" "dpkg --verify failed"
fresh; \rm -f $r/proc/cmdline; refused "no kernel command line to read" "command line cannot be read"
fresh; echo "set default=0" > $r/boot/grub/grub.cfg; refused "grub.cfg without a kernel line" "grub.cfg names no kernel"
fresh; echo "	linux /vmlinuz-6.8.0-160-generic root=x sysctl.kernel.apparmor_restrict_unprivileged_userns=0" >> $r/boot/grub/grub.cfg; refused "the restriction switched off on the next boot's command line" "grub.cfg*security"
for pat in '*.apparmor_restrict_unprivileged_userns' 'k*/apparmor_restrict_*' '*'; do fresh; echo "$pat = 0" > $r/etc/sysctl.d/60-any.conf; refused "a pattern that does not start with kernel ($pat)" "60-any.conf"; done
fresh; echo "root=x sysctl.kernel/apparmor_restrict_unprivileged_userns=0" > $r/proc/cmdline; refused "the same on the running kernel's command line" "command line"
fresh; print -l '#!/bin/sh' 'printf "ii  linux-image-virtual\n"' > $tmp/b/dpkg-query; refused "a running kernel that no package owns" "no installed package*155"
fresh; print -l '#!/bin/sh' 'echo "missing     /usr/share/doc/apparmor/README"; exit 1' > $tmp/b/dpkg; refused "dpkg fails after a harmless line" "dpkg --verify failed"
fresh; \rm -f $r/var/lib/dpkg/info/apparmor.md5sums; refused "no recorded checksums to verify against" "checksums*apparmor"
fresh; \rm -f $r/boot/grub/grub.cfg; refused "no grub.cfg" "grub.cfg cannot be read"
fresh; : > $r/etc/sysctl.d/10-apparmor.conf; refused "an empty file that hides Ubuntu's own" "hides"
fresh; chmod 000 $r/etc/sysctl.d/10-console-messages.conf; refused "a sysctl file that cannot be read" "10-console-messages.conf cannot be read"
fresh; chmod 000 $r/etc/apparmor.d/disable; refused "a profile folder that cannot be read" "disable cannot be read"; chmod 755 $r/etc/apparmor.d/disable

# No script of ours may write either setting: only the check (and this test) may name them.
hits=$(cd $here/../../.. && git grep -lE 'apparmor_restrict_unprivileged_userns|apparmor=0|aa-(disable|complain|teardown)' -- projects/xcpng-migration projects/management-agent ':!*ubuntu-defaults-check*')
[[ -z $hits ]] && ok "no other script names AppArmor's switches" || no "no other script names AppArmor's switches" $hits
echo; (( fails == 0 )) && echo "all passed" || { echo "$fails FAILED"; exit 1; }
