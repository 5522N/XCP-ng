#!/bin/zsh
# new-vm.sh: build a new Rocky Linux 9 or 10, or Arch Linux, VM on vmh000 (or an Ubuntu 24.04 SANDBOX) from the distribution's official
# cloud image, configured by cloud-init, and prove it came up. Run on the Mac.
#
# Usage:
#   new-vm.sh <rocky9|rocky10|arch> <name> <vcpus> <memGiB> <diskGiB> <dhcp|ip/prefix> [gateway]
#   new-vm.sh <rocky9|rocky10|arch|ubuntu2404> <name> <vcpus> <memGiB> <diskGiB> sandbox <owner>     (a SANDBOX)
#     A sandbox (projects/management-agent/PHASE7.md) gets its only NIC on its OWNER's private network agents-<owner>
#     (created first by agents-net.sh if missing; DHCP from agent-gw, egress only to the allow-list, no LAN and no
#     other owner's network), ONLY the sandbox SSH key (~/.ssh/vmh000_sandbox_ed25519.pub) for user ops, package
#     repositories pointed at allow-listed hosts, tags sandbox / owner:<owner> / no-auto-patch, and a snapshot
#     "clean" at the end (sandbox_reset reverts to it). It is reached through the jump host:
#     ssh -i ~/.ssh/vmh000_sandbox_ed25519 -J jump@<SITE_AGW> ops@<SITE_SBX_PREFIX>.N.x   (N: the owner's subnet)
#     The older form `agents-lan <owner>` is still accepted and means the same.
#   new-vm.sh <distro> <name> <vcpus> <memGiB> <diskGiB> sandbox <owner> <profile>   (phase 11, PHASE11.md)
#     A sandbox with a PROFILE (projects/xcpng-migration/sandbox-profiles.json: base, dev, harness …). When a sandbox
#     template exists for that profile and distro (scripts/sbx-template.sh), the disk is a copy-on-write clone of the
#     newest one (host/new-vm-dom0.sh vdi:<uuid>) instead of a fresh image write, and everything else is unchanged:
#     new Mac-made host key, VIF locked before first boot, cloud-init as a new instance, the F31 first-boot upgrade (now
#     incremental: only what changed since the template was built), checks, the halted "clean" snapshot. Without a
#     template the profile is installed over SSH after cloud-init (slower, same result). Either way the profile's checks
#     must pass before "clean" is taken. Tags profile:<p> and, for a clone, tpl-built:<date> (template age, monitored).
#     Every new sandbox also trusts the sandbox CA (~/.ssh/vmh000_sbx_ca.pub, sbx-ca.sh) for user ops, principal
#     sbx-<owner> only: the per-owner certificates the broker signs for harnesses (`sbx` on the Mac).
#     Environment: NEWVM_EXPIRES=<YYYY-MM-DDTHH:MMZ> tags the sandbox expires:<that> (the sandboxes duty reports it);
#     NEWVM_TEMPLATE_BUILD=1 (sbx-template.sh only) builds the profile from the image and stops before "clean".
#   e.g.  new-vm.sh rocky9 lab-rhel-02 2 4 40 <SITE_LAN_PREFIX>.20/24   (gateway defaults to SITE_LAN_GW; Rocky 9 if it must be in Azure Arc/Sentinel)
#         new-vm.sh arch test-arch 1 2 20 dhcp
#   ubuntu2404 is for sandboxes only: monthly patching, the VM setup and the owner's account (group wheel) know no Ubuntu.
#
# What the new VM gets:
#   - user `ops` with the agent's SSH key (~/.ssh/vmh000_xcpng_ed25519.pub) and passwordless sudo;
#   - (not sandboxes; phase 10) the OWNER's account SITE_OWNER_USER from site.conf: wheel, sudo WITH a password kept in
#     the Keychain as VMUSER_<NAME>_<USER>, the owner's key ~/.ssh/vmh000_owner_ed25519.pub, and an SSH entry on the Mac;
#     SSH password logins off, root SSH login off;
#   - a root password for the CONSOLE only, 40 random alphanumerics, stored in the Keychain as
#     VMCONSOLE_<NAME> (upper case, '-' → '_'); only its SHA-512 crypt hash goes into the seed;
#   - hostname <name>, fqdn <name>.<SITE_DOMAIN>, time zone Europe/London, root grown to <diskGiB>;
#   - the XCP-ng guest agent 7.30 from the host's own guest-tools ISO (rpm on Rocky; the generic
#     tarball plus its systemd unit on Arch and Ubuntu, for which the ISO has no package), so XAPI/XO see the IP,
#     the OS and can shut the VM down cleanly;
#   - XO tags `agent-built` and `os:<distro>`; the description records the image and its SHA-256.
#   - an SSH host key (ed25519) made HERE on the Mac and put in by cloud-init (F17, 2026-12-02): its public half is
#     the VM tag hostkey-ed25519:<blob> and is pinned in ~/.ssh/known_hosts_vmh000 before the first connection, so
#     no step ever trusts whatever key answers first; the agent pins sandboxes from the same tag (broker host_key);
#   - a full package upgrade at first boot (F31, 2026-12-02: `dnf -y upgrade --refresh` on Rocky, `pacman -Syu` on
#     Arch, `apt-get full-upgrade` on Ubuntu), checked in step 8 (its success marker), then a reboot onto the new kernel. What this does and does not
#     guarantee: the VM runs the newest packages its REPOSITORIES offer at build time, sandboxes and their "clean"
#     baseline included. It does NOT help when the repository metadata itself is frozen at an old state: dnf then
#     finds nothing to upgrade and the build still passes. LAN VMs use Rocky's mirror list (other origins than the
#     image's); sandboxes use baseurl=https://dl.rockylinux.org (below), the same origin as the image, because agent-gw
#     only lets them reach allow-listed hosts and the mirror list sends them to third-party mirrors. The image itself
#     cannot be rolled back below the newest release this Mac has accepted (vm-image.sh, monotonic floor);
#     a frozen (never-updated) origin is the case that stays open;
#   - a SANDBOX's only NIC is locked in XCP-ng to its MAC and one address of its owner's subnet (F17/F22,
#     2026-12-02): the address is chosen here (sbx_pick_ip), the lock set by host/new-vm-dom0.sh as the VIF is made
#     (before the VM first runs), the DHCP reservation written on agent-gw (agent-gw-setup.sh) before the VM starts,
#     and the lock read back before every start; any failure stops the build with the VM halted (fail closed).
#   - an Ubuntu sandbox keeps Ubuntu's stock kernel and default security (AppArmor on, unprivileged user namespaces restricted): nothing here
#     changes them, and step 8c refuses the build when guest/ubuntu-defaults-check.sh finds a difference.
# Firmware: UEFI. Secure Boot follows the template ("auto") for Rocky and Ubuntu, whose shim is signed; it is
# OFF for Arch, whose cloud image boots an unsigned GRUB.
#
# Steps: verify the image (scripts/vm-image.sh) → copy it to dom0 /root/images (skipped if the hash
# there already matches) → render the NoCloud seed (meta-data, network-config v2 matched by MAC,
# user-data) with the agent package inside → ISO via hdiutil (dom0 has no ISO tools) → upload to the
# "Local ISOs" SR → host/new-vm-dom0.sh (VM, disk, seed CD) → start → wait for the guest agent to
# report an IPv4 → SSH as ops: `cloud-init status --wait` → eject and DELETE the seed ISO (it holds
# the password hash) → print NEWVM_OK.
# The local seed directory AND the dom0 seed ISO are removed on every exit, failure included (it holds the password
# hash and the VM's private host key; since 2026-12-02). On failure the VM is left as it is for a look.
#
# Assumptions: Local storage SR, Local ISOs SR (/var/opt/iso), bond network named "bond0 (eth0+eth1)";
# DNS SITE_DNS1 then SITE_DNS2 and search domain SITE_DOMAIN for static addresses (as the xo VM); all addresses
# come from site.conf.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
source $here/sbx-lib.sh
distro=${1:?usage} name=${2:?usage} vcpus=${3:?usage} memg=${4:?usage} diskg=${5:?usage} ipnet=${6:?usage} gw=${7:-$SITE_LAN_GW}
K=~/.ssh/vmh000_xcpng_ed25519
sandbox=0 owner=
if [[ $ipnet == sandbox || $ipnet == agents-lan ]]; then
  ipnet=sandbox
  sandbox=1 owner=${7:?a sandbox needs an owner: new-vm.sh ... sandbox <owner>}
  [[ $owner =~ '^[a-z][a-z0-9-]{0,30}$' ]] || { echo "NEWVM_FAILED $name: owner must be lower-case letters, digits and '-'"; exit 1; }
  SK=~/.ssh/vmh000_sandbox_ed25519
  [[ -r $SK && -r $SK.pub ]] || { echo "NEWVM_FAILED $name: no sandbox key $SK"; exit 1; }
fi
# Phase 11: the sandbox's profile (8th argument; none = the image as it is, as before phase 11).
profile=${8:-} tbuild=${NEWVM_TEMPLATE_BUILD:-0} expires=${NEWVM_EXPIRES:-}
PROF=(node $here/../../management-agent/broker/sbxprofiles.ts)
if [[ -n $profile ]]; then
  (( sandbox )) || { echo "NEWVM_FAILED $name: a profile is for sandboxes only"; exit 1; }
  [[ $profile =~ '^[a-z][a-z0-9-]{1,30}$' ]] && $PROF list | jq -e --arg p $profile 'has($p)' >/dev/null ||
    { echo "NEWVM_FAILED $name: unknown sandbox profile '$profile' (sandbox-profiles.json)"; exit 1; }
fi
[[ $tbuild == 1 && -z $profile ]] && { echo "NEWVM_FAILED $name: a template build needs a profile"; exit 1; }
[[ -z $expires || $expires =~ '^20[0-9]{2}-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]Z$' ]] || { echo "NEWVM_FAILED $name: NEWVM_EXPIRES must be YYYY-MM-DDTHH:MMZ"; exit 1; }
# The sandbox CA's public half (sbx-ca.sh init): new sandboxes trust certificates for principal sbx-<owner> (phase 11).
CAPUB=~/.ssh/vmh000_sbx_ca.pub
SSH=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
OPENSSL=/opt/homebrew/bin/openssl
log() { echo "$(date +%T) $name: $*"; }
die() { echo "NEWVM_FAILED $name: $*"; exit 1; }

[[ $name =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || die "name must be lower-case letters, digits and '-'"
case $distro in
  rocky9)  tmpl="Rocky Linux 9";  sb=auto ;;   # Azure Arc supports Rocky 9, not 10 (2026-11-29)
  rocky10) tmpl="Rocky Linux 10"; sb=auto ;;
  arch)    tmpl="Generic Linux UEFI"; sb=false ;;
  ubuntu2404) tmpl="Ubuntu Noble Numbat 24.04"; sb=auto
    (( sandbox )) || die "ubuntu2404 is for sandboxes only: there is no monthly patching or inventory for Ubuntu" ;;
  *) die "distro must be rocky9, rocky10 or arch (or ubuntu2404 for a sandbox)" ;;
esac
# A sandbox whose package archives agent-gw does not allow could never finish its first boot: refused here, before anything is made.
if (( sandbox )); then ready=$($PROF ready $distro) && [[ ${ready##*$'\n'} == DISTRO_READY ]] || die "${${ready##*$'\n'}:-sbxprofiles.ts ready gave no answer}"; fi   # (its last line; warnings go to stderr)
if [[ $ipnet != dhcp && $ipnet != sandbox ]]; then
  lanre=${SITE_LAN_PREFIX//./\\.}   # the LAN prefix with its dots escaped for the regex
  [[ $ipnet =~ "^$lanre\\.[0-9]{1,3}/[0-9]{1,2}\$" ]] || die "static address must be $SITE_LAN_PREFIX.x/prefix"
  # An address that answers is in use. Wi-Fi clients can be slow to answer, so wait 3 s, twice.
  ping -c 2 -t 3 ${ipnet%/*} >/dev/null 2>&1 && die "${ipnet%/*} answers ping: already in use"
fi

# 0. A sandbox's owner network first (agents-net.sh: the network, agent-gw's NIC on it, the gateway serving it),
# so running out of gateway NICs fails here, before anything is built.
subnet=
if (( sandbox )); then
  nout=$(zsh $here/agents-net.sh ensure $owner 2>&1); print -r -- "$nout" | sed 's/^/  net: /'
  [[ ${nout##*$'\n'} == AGENTS_NET_OK* ]] || die "owner network agents-$owner not ready"
  # F17/F22: a new sandbox is safe only if every VM already on its owner network is locked too (an unlocked one could
  # answer for the new sandbox's address). ensure says so with a NOTE; nothing has been built yet.
  [[ $nout == *"NOTE network agents-$owner keeps"* ]] && die "owner network agents-$owner holds VMs whose network interface is not locked (see the NOTE above): lock them first with sbx-vif-lock.sh lock <vm>"
  subnet=${${nout##*$'\n'}##* }   # e.g. <SITE_SBX_PREFIX>.1.0/24
  [[ $subnet == ${SITE_SBX_PREFIX}.<0-254>.0/24 ]] || die "unexpected owner subnet '$subnet'"
  log "owner network agents-$owner ($subnet) ready"
fi

# 0b. Phase 11: the newest sandbox template for this profile and distro, if any (sbx-template.sh marks them in
# other-config). A template build never clones (it is how a template is made).
tvm= tvdi= tbuilt=
if [[ -n $profile && $tbuild != 1 ]]; then
  tline=$($SSH "$(sbx_remote_cmd $profile $distro)" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
best= bestd=
for t in $(xe template-list other-config:vmh000-sbx-template=true other-config:vmh000-sbx-profile=$1 other-config:vmh000-sbx-distro=$2 --minimal | tr , ' '); do
  d=$(xe template-param-get uuid=$t param-name=other-config param-key=vmh000-sbx-built)
  if [ -z "$best" ] || [ "$d" \> "$bestd" ]; then best=$t; bestd=$d; fi
done
if [ -n "$best" ]; then echo "TPL $best $bestd $(xe vbd-list vm-uuid=$best type=Disk params=vdi-uuid --minimal)"; else echo "TPL none"; fi
DOM0
)
  tline=${tline##*$'\n'}
  if [[ $tline == TPL\ none ]]; then log "no template for profile $profile on $distro: building from the image and installing the profile"
  elif [[ $tline =~ '^TPL ([0-9a-f-]{36}) (20[0-9-]{8}T[0-9:]{5}Z) ([0-9a-f-]{36})$' ]]; then
    tvm=$match[1] tbuilt=$match[2] tvdi=$match[3]; log "cloning template $tvm (profile $profile, built $tbuilt)"
  else die "could not look up sandbox templates on dom0: ${tline[1,200]}"; fi
fi

# 1. Image, verified (checksum; and for Arch the pinned arch-boxes signature). Skipped for a template clone (the
# template was built from a verified image; its description names it).
if [[ -n $tvdi ]]; then dimg=vdi:$tvdi img=template sha=$tvm ver="template $tvm built $tbuilt"
else
out=$(zsh $here/vm-image.sh $distro) || { print -r -- "$out"; die "image verification failed"; }
print -r -- "$out" | sed 's/^/  /'
read -r _ img sha ver <<< "${out##*$'\n'}"
dimg=/root/images/${img:t:r}-${sha[1,12]}.qcow2

# 2. Image on dom0 (kept as a cache; re-hashed each time, re-sent only when it does not match).
if [[ "$($SSH "sha256sum $dimg 2>/dev/null" | awk '{print $1}')" != $sha ]]; then
  log "copying image to dom0 $dimg"
  $SSH "mkdir -p /root/images" && scp -q -o BatchMode=yes -i $K $img root@${SITE_DOM0}:$dimg.part &&
    $SSH "mv -f $dimg.part $dimg" || die "copy to dom0"
  [[ "$($SSH "sha256sum $dimg" | awk '{print $1}')" == $sha ]] || die "image hash on dom0 does not match"
fi
vsize=$($SSH "qemu-img info --output=json $dimg" | jq -r '."virtual-size"')
# An unreadable image gave an empty size, and the comparison below then passed or blamed the disk size (E116).
[[ $vsize == <-> ]] || die "could not read the image's virtual size on dom0 (qemu-img info $dimg)"
(( diskg * 1073741824 >= vsize )) || die "disk ${diskg} GiB is smaller than the image ($vsize bytes)"
fi

# 3. Guest agent files from the host's guest-tools ISO (cached per ISO name).
# The pipeline's status is tail's, so the result itself is checked (E116).
tiso=$($SSH 'ls /opt/xensource/packages/iso/guest-tools-*.iso | tail -1')
[[ $tiso == /*.iso ]] || die "no guest-tools ISO on dom0"
tcache=~/VMs/images/guest-tools/${tiso:t:r}; mkdir -p $tcache
if [[ ! -s $tcache/xe-gu.rpm || ! -s $tcache/xe-gu.tgz || ! -s $tcache/xe-ld.service ]]; then
  log "fetching guest agent files from ${tiso:t}"
  # The globs must expand INSIDE the mounted Linux/ folder (cd first; tar -C does not affect them),
  # and the remote side renames to fixed names so no glob is needed on the Mac.
  $SSH "m=\$(mktemp -d) && mount -o loop,ro $tiso \$m && t=\$(mktemp -d) && cd \$m/Linux &&
        cp xe-guest-utilities-*[0-9].x86_64.rpm \$t/xe-gu.rpm && cp xe-guest-utilities_*_x86_64.tgz \$t/xe-gu.tgz &&
        cp xe-linux-distribution.service \$t/xe-ld.service && tar -C \$t -cf - .; r=\$?; cd /; umount \$m; rmdir \$m; rm -rf \$t; exit \$r" |
    tar -C $tcache -xf -
  [[ -s $tcache/xe-gu.rpm && -s $tcache/xe-gu.tgz && -s $tcache/xe-ld.service ]] || die "guest agent files not fetched"
fi

# 4. Console root password: a Keychain item per VM, created once; only the hash leaves the Keychain.
item=VMCONSOLE_${${name:u}//-/_}
secret_get $item >/dev/null 2>&1 || { secret_new | secret_put $item || die "could not store $item"; log "stored console password as Keychain item $item"; }
hash=$(secret_get $item | $OPENSSL passwd -6 -stdin) && [[ $hash == '$6$'* ]] || die "password hash"

# 4b. Phase 10 (PHASE10.md, stage 1): the OWNER's own account on every non-sandbox VM (sandboxes host other agents and
# stay untrusted): user $SITE_OWNER_USER (site.conf; never written in a tracked file), in wheel, sudo WITH its own
# password (a Keychain item per VM, VMUSER_<VM>_<USER>, created once; only the hash goes into the seed), and the
# owner's key ~/.ssh/vmh000_owner_ed25519.pub. scripts/owner-access.sh gives existing VMs the same.
ouser= oitem= ousers= owf=
if (( ! sandbox )); then
  ouser=${SITE_OWNER_USER:-}
  [[ $ouser =~ '^[a-z_][a-z0-9_-]{0,31}$' && $ouser != ops && $ouser != root ]] || die "SITE_OWNER_USER in site.conf is missing or not a usable user name (phase 10)"
  [[ -r ~/.ssh/vmh000_owner_ed25519.pub ]] || die "no owner key ~/.ssh/vmh000_owner_ed25519.pub (phase 10)"
  opub=$(<~/.ssh/vmh000_owner_ed25519.pub)
  [[ $opub =~ '^ssh-ed25519 [A-Za-z0-9+/]+=* ?[A-Za-z0-9_.@:+-]*$' ]] || die "the owner key is not one ssh-ed25519 line"
  oitem=VMUSER_${${name:u}//-/_}_${${ouser:u}//-/_}
  secret_get $oitem >/dev/null 2>&1 || { secret_new | secret_put $oitem || die "could not store $oitem"; log "stored the owner's sudo password as Keychain item $oitem"; }
  ohash=$(secret_get $oitem | $OPENSSL passwd -6 -stdin) && [[ $ohash == '$6$'* ]] || die "owner password hash"
  # Lines spliced into the user data below (YAML, indented to fit): the user, its password, and sudo for wheel WITH a
  # password (Arch ships the wheel line commented out; Rocky has it on already: the drop-in is harmless there).
  ousers="  - name: $ouser
    gecos: The owner's own account
    groups: [wheel]
    shell: /bin/bash
    lock_passwd: false
    hashed_passwd: '$ohash'
    ssh_authorized_keys:
      - $opub"
  # (The hash goes on the user entry itself: cloud-init unlocks a password only when the entry carries it; set
  # through chpasswd it left the build 'degraded', 2026-12-03 test build.)
  owf="write_files:
  - path: /etc/sudoers.d/20-wheel
    permissions: '0440'
    content: |
      # vmh000 phase 10: members of wheel may run any command after giving their own password.
      %wheel ALL=(ALL:ALL) ALL"
  # Phase 10 stage 2: the management agent's OWN account vmh-agent, reachable only with the agent's key and only
  # through the forced command /usr/local/sbin/vmh-agent-gate (guest/vmh-agent-gate: every request logged in the
  # guest's journal with its SHA-256 before it runs). No password; passwordless sudo (it acts for the owner).
  aline=$(zsh $here/agent-access.sh line) || die "no agent key (run: agent-access.sh key)"
  [[ $aline != *\'* ]] || die "the agent key line holds a single quote"
  ousers="$ousers
  - name: vmh-agent
    gecos: management agent (phase 10)
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - '$aline'"
  owf="$owf
  - path: /etc/sudoers.d/30-vmh-agent
    permissions: '0440'
    content: |
      # vmh000 phase 10: the management agent acts for the owner (its key runs only through the gate).
      Defaults:vmh-agent !requiretty
      vmh-agent ALL=(ALL) NOPASSWD: ALL
  - path: /usr/local/sbin/vmh-agent-gate
    permissions: '0755'
    encoding: b64
    content: $(base64 < $here/../guest/vmh-agent-gate | tr -d '\n')"
fi

# 4c. Phase 11: a sandbox trusts the sandbox CA for user ops, for ONE principal: sbx-<its owner>. The broker signs
# short-lived certificates for a harness's own key with that principal (POST /v1/sandboxes/<name>/access), and agent-gw's
# jump user lets each owner's certificate open only that owner's subnet. Without the CA (sbx-ca.sh init not run yet) the
# sandbox is built as before (the agent's sandbox key only).
if (( sandbox )); then
  if [[ -r $CAPUB ]]; then
    capub=$(<$CAPUB)
    [[ $capub =~ '^ssh-ed25519 [A-Za-z0-9+/]+=* ?[A-Za-z0-9_. -]*$' ]] || die "the sandbox CA key $CAPUB is not one ssh-ed25519 line"
    owf="write_files:
  - path: /etc/ssh/vmh000_sbx_ca.pub
    permissions: '0644'
    content: |
      $capub
  - path: /etc/ssh/vmh000_principals/ops
    permissions: '0644'
    content: |
      sbx-$owner
  - path: /etc/ssh/sshd_config.d/40-vmh000-sbx-ca.conf
    permissions: '0600'
    content: |
      # vmh000 phase 11: harness certificates signed by the sandbox CA (the broker), principal sbx-$owner only.
      TrustedUserCAKeys /etc/ssh/vmh000_sbx_ca.pub
      AuthorizedPrincipalsFile /etc/ssh/vmh000_principals/%u"
  else log "WARNING: no sandbox CA ($CAPUB; sbx-ca.sh init): harness certificates will not open this sandbox"; fi
fi

# 4d. Every VM: the guest agent starts after the network is up (phase 11 timing, 2026-12-04). Started earlier, its first
# report to XAPI had no address and the next came a minute later: XAPI showed a sandbox's address 124 s after start
# although the guest had it at 20 s (58 s with this ordering). Appended to the same write_files list (a second
# write_files key in the YAML would replace the first).
[[ -n $owf ]] || owf="write_files:"
owf="$owf
  - path: /etc/systemd/system/xe-linux-distribution.service.d/10-after-network.conf
    permissions: '0644'
    content: |
      # vmh000 (new-vm.sh): report the guest's address to XAPI only once the network is up.
      [Unit]
      After=network-online.target
      Wants=network-online.target"

# 5. Seed. Locally administered unicast MAC (02:…), so it can never clash with a vendor address.
mac=02$(od -An -N5 -tx1 /dev/urandom | tr -s ' ' ':' | sed 's/:$//')
seed=$(mktemp -d); chmod 700 $seed
# Clean-up on EVERY exit, success or failure (review of 2026-12-02): the local seed folder, and the seed ISO on dom0
# once it may exist there, because it holds the console password hash AND, since F17, the VM's private SSH host key.
# A failed build used to leave the ISO for a look; now it is ejected and deleted whatever happened, and the outcome
# is printed (a deletion that fails says so, with the path to delete by hand). Set at the top level (not in a
# function), so the trap fires when the SCRIPT exits.
siso= vm= seed_up=0
cleanup() {
  \rm -rf $seed
  (( seed_up )) || return 0
  if $SSH "${vm:+xe vm-cd-eject uuid=$vm 2>/dev/null; }rm -f /var/opt/iso/$siso; xe sr-scan uuid=\$(xe sr-list name-label='Local ISOs' --minimal); test ! -e /var/opt/iso/$siso"; then
    echo "$(date +%T) $name: seed ISO removed from dom0 (it held the password hash and the host key)"
  else
    echo "$(date +%T) $name: WARNING: could not remove /var/opt/iso/$siso on dom0 (it holds the password hash and the host private key): delete it by hand"
  fi
}
trap cleanup EXIT
mkdir $seed/root
cat > $seed/root/meta-data <<EOF
instance-id: $name-$(date +%Y%m%d%H%M%S)
local-hostname: $name
EOF
# Default route as 0.0.0.0/0, never "default": Rocky 10's cloud-init 24.4 rejects "default" (not a
# valid ip network) and falls back to DHCP. Keep comments OUT of this string: a quote in it ends it.
if [[ $ipnet == dhcp || $ipnet == sandbox ]]; then netblock="    dhcp4: true"
else netblock="    addresses: [$ipnet]
    routes:
      - to: 0.0.0.0/0
        via: $gw
    nameservers:
      addresses: [$SITE_DNS1, $SITE_DNS2]
      search: [$SITE_DOMAIN]"
fi
cat > $seed/root/network-config <<EOF
version: 2
ethernets:
  lan:
    match:
      macaddress: "$mac"
$netblock
EOF
if [[ $distro == rocky* ]]; then
  \cp -f $tcache/xe-gu.rpm $seed/root/ || die "copy agent rpm into seed"
  agent="rpm -Uvh --replacepkgs /run/seed/xe-gu.rpm"
else
  \cp -f $tcache/xe-gu.tgz $tcache/xe-ld.service $seed/root/ || die "copy agent files into seed"
  # Arch's /usr/sbin is a symlink to bin: --keep-directory-symlink stops tar replacing it with a
  # real directory (which would break the system). The SysV init script is not wanted under systemd.
  agent="tar --keep-directory-symlink -xzf /run/seed/xe-gu.tgz -C / usr etc/udev && install -m 0644 /run/seed/xe-ld.service /etc/systemd/system/xe-linux-distribution.service && systemctl daemon-reload"
fi
pub=$(<$K.pub)
# The VM's SSH host key, made here (F17, 2026-12-02). The private half goes only into the seed (deleted after first
# boot, step 9) and $seed (removed on exit); the public half becomes a VM tag and the known_hosts pin (steps 6 and 8).
hkdir=$seed/hostkey; mkdir -m 700 $hkdir
hkblob=$(hostkey_new $hkdir "$name host key (new-vm.sh $(date +%F))") || die "could not make the VM's SSH host key"
hkpriv=$(sed 's/^/    /' $hkdir/ssh_host_ed25519_key)
# Sandboxes: only the sandbox key, and repositories on allow-listed hosts (mirror lists point at third-party
# mirrors that agent-gw would block).
repos=
# Sandbox repositories (see the header on F31): baseurl on dl.rockylinux.org, the one Rocky host on agent-gw's
# allow-list. A metalink (mirrors.rockylinux.org, which publishes the current repomd.xml checksums, so dnf would refuse
# frozen metadata from any mirror) would close the freeze for sandboxes, but was NOT adopted here: the metalink also
# hands dnf third-party mirror URLs that agent-gw blocks, and whether dnf then still downloads from dl.rockylinux.org
# with the metalink used only to check repomd.xml could not be tested without building a sandbox (no host changes in
# this round). Open: try `metalink=` alongside `baseurl=` in a test sandbox and keep it if dnf honours both.
admins=wheel   # the group of people who may use sudo; Ubuntu calls it sudo
if (( sandbox )); then
  pub=$(<$SK.pub)
  if [[ $distro == rocky* ]]; then repos="sed -i -e 's/^mirrorlist=/#mirrorlist=/' -e 's|^#baseurl=http://dl.rockylinux.org|baseurl=https://dl.rockylinux.org|' /etc/yum.repos.d/rocky*.repo"
  elif [[ $distro == ubuntu* ]]; then
    admins=sudo
    # Ubuntu's archives are named to cloud-init (apt:, before anything is installed): the two origins themselves, over HTTPS; the image has
    # plain HTTP. And no apt run by itself, as in Rocky and Arch sandboxes (owner's decision, 2026-12-23): apt's timers would hold its locks during the first
    # upgrade and the profile's install, and change a sandbox under a running test. Nothing else about apt differs from Ubuntu's; the vmh-sandbox skill
    # names both changes and how to switch the automatic runs on (delete this file).
    owf="$owf
  - path: /etc/apt/apt.conf.d/99vmh000-sandbox
    permissions: '0644'
    content: |
      // vmh000 (new-vm.sh): no automatic apt runs in a sandbox. Delete this file for Ubuntu's automatic updates.
      APT::Periodic::Enable \"0\";
apt:
  primary:
    - arches: [default]
      uri: https://archive.ubuntu.com/ubuntu
  security:
    - arches: [default]
      uri: https://security.ubuntu.com/ubuntu"
    # The login news and the Ubuntu Pro (ESM) news and cache call hosts that agent-gw does not allow: switched off. No security default is
    # among them (no sandbox is attached to Ubuntu Pro).
    repos="sed -i 's/^ENABLED=.*/ENABLED=0/' /etc/default/motd-news; systemctl disable --now motd-news.timer ua-timer.timer; systemctl mask apt-news.service esm-cache.service"
  else repos="echo 'Server = https://geo.mirror.pkgbuild.com/\$repo/os/\$arch' > /etc/pacman.d/mirrorlist"; fi
fi
cat > $seed/root/user-data <<EOF
#cloud-config
# Built by new-vm.sh ($distro) on $(date +%F) for vmh000. Seed is deleted after first boot.
hostname: $name
fqdn: $name.$SITE_DOMAIN
timezone: Europe/London
ssh_pwauth: false
disable_root: true
users:
  - name: ops
    gecos: Agent operations account
    groups: [$admins]
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys:
      - $pub
$ousers
chpasswd:
  expire: false
  users:
    - name: root
      type: hash   # lower case: cloud-init's schema rejects HASH and then skips the whole entry
      password: '$hash'
$owf
growpart:
  mode: auto
  devices: ["/"]
resize_rootfs: true
# The host key made on the Mac (F17): every key the image had is deleted and this one written. (With ssh_keys given,
# cloud-init generates no keys of its own; Rocky's sshd-keygen may still add rsa/ecdsa keys at sshd start: unused,
# since every client here pins ed25519 and asks for nothing else.)
ssh_deletekeys: true
ssh_keys:
  ed25519_private: |
$hkpriv
  ed25519_public: ssh-ed25519 $hkblob $name
runcmd:
  - [sh, -c, "mkdir -p /run/seed && mount -o ro /dev/sr0 /run/seed && $agent && systemctl enable --now xe-linux-distribution.service; umount /run/seed"]
EOF
(( sandbox )) && print -r -- "  - [sh, -c, \"$repos\"]" >> $seed/root/user-data
# F31 (2026-12-02): upgrade every package at first boot, AFTER the sandbox repositories are pointed at allow-listed
# hosts (so not cloud-init's package_upgrade, which runs earlier, in the config stage). The marker is written only on
# success and step 8 refuses the build without it. (On Arch the keyring is updated first: an image's keyring can be
# older than the packagers' current keys. Set, not tested on Arch.)
if [[ $distro == rocky* ]]; then upg="dnf -y upgrade --refresh && touch /var/lib/vmh000-firstboot-upgrade.ok"
# (apt-get update says 0 even when a list could not be read; Error-Mode=any makes that a failure. confold: keep the files cloud-init wrote.)
elif [[ $distro == ubuntu* ]]; then upg="export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1; apt-get -o APT::Update::Error-Mode=any update && apt-get -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade && touch /var/lib/vmh000-firstboot-upgrade.ok"
else upg="pacman -Sy --noconfirm archlinux-keyring && pacman -Su --noconfirm && touch /var/lib/vmh000-firstboot-upgrade.ok"; fi
print -r -- "  - [sh, -c, \"$upg\"]" >> $seed/root/user-data
siso=seed-$name.iso
hdiutil makehybrid -quiet -iso -joliet -default-volume-name cidata -o $seed/$siso $seed/root || die "hdiutil"
seed_up=1   # from here the ISO may exist on dom0 (even a failed copy can leave part of it): cleanup removes it
scp -q -o BatchMode=yes -i $K $seed/$siso root@${SITE_DOM0}:/var/opt/iso/$siso || die "upload seed"
log "seed ISO uploaded (MAC $mac, network $ipnet)"

# 6. VM and disk on the host.
if (( sandbox )); then net=$($SSH "xe network-list name-label=agents-$owner --minimal")
else net=$($SSH "xe network-list name-label='bond0 (eth0+eth1)' --minimal"); fi
[[ -n $net && $net != *,* ]] || die "network not found"
[[ $net =~ '^[0-9a-f-]{36}$' ]] || die "unexpected network uuid '$net'"
# A sandbox's address, chosen now and locked into its VIF as the VIF is made (F17/F22). Taken: every address any VIF on
# the owner network may send from (XAPI's ipv4-allowed; snapshots too: a revert brings theirs back) and every address
# in agent-gw's lease file (dnsmasq does not hand a reserved address to a new MAC while an old lease holds it). NOT the
# addresses the guests report (review of 2026-12-02): a guest controls its report and could claim the whole range to
# stop new builds; it is not needed either, because step 0 refuses an owner network with any unlocked VM, so every
# address in use there is a lock (XAPI) or a lease (agent-gw). Builds run one at a time (the broker's job lock, or with-ops-lock.sh by hand), so two builds cannot pick
# the same address.
sip=-
if (( sandbox )); then
  used=$($SSH "$(sbx_remote_cmd $net)" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
for v in $(xe vif-list network-uuid=$1 --minimal | tr , ' '); do
  echo "$(xe vif-param-get uuid=$v param-name=ipv4-allowed | tr -d ' ' | tr ';' ' ')"
done
echo USED_DONE
DOM0
)
  [[ ${used##*$'\n'} == USED_DONE ]] || die "could not list the addresses in use on agents-$owner"
  leases=$(ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$SITE_AGW 'cat /var/lib/dnsmasq/dnsmasq.leases 2>/dev/null; echo LEASES_DONE' | awk '$NF=="LEASES_DONE"{print; next} {print $3}')
  [[ ${leases##*$'\n'} == LEASES_DONE ]] || die "could not read agent-gw's DHCP leases"
  sip=$(sbx_pick_ip ${subnet%0/24} ${(f)used} ${(f)leases}) || die "no free address left in ${subnet%0/24}100-199"
  log "sandbox address $sip (locked to MAC $mac)"
fi
if [[ -n $tvdi ]]; then desc="$distro sandbox (profile $profile), cloned by new-vm.sh $(date +%F) from sandbox template $tvm (built $tbuilt)"
else desc="$distro, built by new-vm.sh $(date +%F) from ${ver:-${img:t}} sha256 ${sha[1,16]}${profile:+ (profile $profile)}"; fi
# Every argument quoted for dom0's shell by sbx_remote_cmd (ssh joins them into one command line).
out=$($SSH "$(sbx_remote_cmd "$name" "$tmpl" uefi $sb $vcpus $memg $diskg $mac $dimg $siso $net "os:$distro" "$desc" $sip)" < $here/../host/new-vm-dom0.sh)
print -r -- "$out" | sed 's/^/  /'
[[ ${out##*$'\n'} == DOM0_OK* ]] || die "host step failed"
read -r _ vm vdi <<< "${out##*$'\n'}"
[[ $vm =~ '^[0-9a-f-]{36}$' ]] || die "unexpected VM uuid '$vm'"
# A sandbox is tagged as soon as it exists: a build in progress then counts against the quota, and a failed build
# is still a sandbox the agent may reset or destroy (sandbox-op.sh refuses untagged VMs).
if (( sandbox )); then
  # Joined with && (E116): with ";" only the last tag's failure was seen, and a sandbox without its sandbox or owner
  # tag is one sandbox-op.sh refuses to reset or destroy.
  $SSH "xe vm-param-add uuid=$vm param-name=tags param-key=sandbox && xe vm-param-add uuid=$vm param-name=tags param-key=owner:$owner && xe vm-param-add uuid=$vm param-name=tags param-key=no-auto-patch" || die "tags"
  # Phase 11 tags (read by the broker for monitoring): when it was made, its profile, its template's build time, expiry.
  ptags=("created:$(date -u +%Y-%m-%dT%H:%MZ)")
  [[ -n $profile ]] && ptags+=("profile:$profile")
  [[ -n $tbuilt ]] && ptags+=("tpl-built:$tbuilt")
  [[ -n $expires ]] && ptags+=("expires:$expires")
  [[ -n ${capub:-} ]] && ptags+=("sbx-ca")   # it trusts harness certificates (the broker's access route needs this)
  for t in $ptags; do $SSH "xe vm-param-add uuid=$vm param-name=tags param-key=$t" || die "tag $t"; done
fi
# The host key's public half, recorded with the VM (F17): the broker reports it and the agent pins it (sandboxes).
$SSH "xe vm-param-add uuid=$vm param-name=tags param-key=$SBX_HOSTKEY_TAG$hkblob" || die "host key tag"

# A sandbox's VIF must be locked to $mac and $sip, and agent-gw must hold the reservation, BEFORE it first runs (F17/F22).
# lock_ok reads the lock back on dom0 (every VIF of the VM); start_locked starts the VM only when it holds.
lock_ok() {
  local r
  r=$($SSH "$(sbx_remote_cmd $vm)" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
for v in $(xe vif-list vm-uuid=$1 --minimal | tr , ' '); do
  echo "VIF $(xe vif-param-get uuid=$v param-name=MAC) $(xe vif-param-get uuid=$v param-name=locking-mode) $(xe vif-param-get uuid=$v param-name=ipv4-allowed | tr -d ' ')"
done
echo VIFS_DONE
DOM0
)
  [[ ${r##*$'\n'} == VIFS_DONE ]] || return 1
  local n=0 l f
  for l in ${(f)r}; do
    [[ $l == VIF\ * ]] || continue
    f=(${=l}); (( n++ ))
    [[ ${f[2]} == $mac ]] && sbx_lock_state_ok "${f[3]}" "${f[4]:-}" $sip || return 1
  done
  (( n == 1 ))
}
start_locked() {
  if (( sandbox )); then
    lock_ok || die "the sandbox's VIF is not locked to $mac / $sip: NOT started (VM $vm halted)"
  fi
  $SSH "xe vm-start uuid=$vm" || die "vm-start"
}
if (( sandbox )); then
  # The reservation: agent-gw-setup.sh reads every locked sandbox VIF from XAPI (this one included, VM halted) and
  # writes the MAC-to-address list dnsmasq serves (nothing else gets an address on an owner network).
  gwout=$(zsh $here/agent-gw-setup.sh 2>&1); print -r -- "$gwout" | grep -E 'DHCP reservations|WARNING|AGW_' | sed 's/^/  gw: /'
  [[ $gwout == *AGW_OK* ]] || die "agent-gw-setup.sh failed: no DHCP reservation for $sip (VM $vm halted)"
fi

# pin_key <address>: pin this VM's host key (made in step 5) for the address in the agent's known_hosts, replacing any
# key an earlier VM had there (E037; see step 8).
pin_key() {
  if ssh-keygen -F "$1" -f ~/.ssh/known_hosts_vmh000 >/dev/null 2>&1; then
    ssh-keygen -R "$1" -f ~/.ssh/known_hosts_vmh000 >/dev/null 2>&1 || die "could not drop the old known_hosts entry for $1"
    log "dropped an old known_hosts entry for $1 (a VM that had this address before)"
  fi
  print -r -- "$1 ssh-ed25519 $hkblob" >> ~/.ssh/known_hosts_vmh000 || die "could not pin the host key for $1"
}
# wait_ssh <seconds>: until the sandbox answers SSH on its locked address with its own pinned host key.
wait_ssh() {
  local t=$SECONDS
  until $SSHG true 2>/dev/null; do (( SECONDS - t < $1 )) || return 1; sleep 3; done
  log "SSH answers on $sip with the pinned host key after $((SECONDS - t)) s"
}

# 7. Boot and wait (first boot: cloud-init, growpart, agent). A SANDBOX: its address is its VIF lock ($sip, set on dom0
# before it ever ran) and its host key the one made in step 5, so the build waits for SSH on that address with that key
# pinned: a stronger proof than the guest agent's own report, which XAPI can show a minute or more after the guest has
# its address (phase 11 timing, 2026-12-04). Other VMs: wait for the guest agent's report, as before.
start_locked
ip=
if (( sandbox )); then
  ip=$sip
  pin_key $ip
  SSHG=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -o ConnectTimeout=8 -i $SK
    -o "ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -o ConnectTimeout=8 -i $SK jump@${SITE_AGW}" ops@$ip)
  log "started $vm; waiting for SSH on its locked address $sip (up to 10 min)"
  wait_ssh 600 || die "no SSH on $sip after 10 min (VM $vm running; check its console)"
else
log "started $vm; waiting for the guest agent to report an IPv4 (up to 10 min)"
for i in {1..60}; do
  sleep 10
  ip=$($SSH "xe vm-param-get uuid=$vm param-name=networks 2>/dev/null" | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
  [[ -n $ip ]] && break
done
[[ -n $ip ]] || die "no IPv4 from the guest agent after 10 min (VM $vm running; check its console)"
log "guest agent reports $ip after ~$((i*10)) s"
fi
# A static VM that reports any other address fell back to DHCP: its network-config was ignored.
# A sandbox must have an address in its owner's subnet (it is on that network, and agent-gw's DHCP serves it).
(( sandbox )) && [[ $ip != $sip ]] && die "sandbox reports $ip, not its locked address $sip (VM $vm running, but its VIF can send only from $sip)"
[[ $ipnet == dhcp || $ipnet == sandbox || $ip == ${ipnet%/*} ]] || die "asked for ${ipnet%/*} but the guest has $ip (network-config not applied; VM $vm running)"

# 8. Prove cloud-init finished cleanly over SSH as ops. The host key is the one made in step 5 (F17, 2026-12-02): it is
# pinned for this address in the agent's own known_hosts file BEFORE the first connection, and checked strictly
# (no accept-new: the first key to answer is no longer trusted, on the LAN or on an owner network).
# Any key already pinned for this ADDRESS belongs to an earlier VM that had it (DHCP and sandbox addresses come from
# pools of 100, and nothing removed a destroyed VM's entry), and made this step fail with a changed host key after
# the VM was built (E037). The address was just reported by XAPI for the VM built above (a static one was also
# checked free by ping), so the old entry is dropped here and the new key accepted. Entries stay keyed by address
# because every other script (patch, runbook, gates, the broker) looks guests up by IP in this same file.
[[ $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || die "unexpected guest address '$ip'"
# (-R exits 0 whether or not it found the address, so -F, which does not, decides whether there is one to drop.)
# A sandbox was pinned and reached in step 7 (through agent-gw's jump user, with the sandbox key on both hops).
if (( ! sandbox )); then
  pin_key $ip
  SSHG=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$ip)
fi
$SSHG 'sudo cloud-init status --wait --long; echo "---"; . /etc/os-release; echo "$PRETTY_NAME"; uname -r; df -h / | tail -1; systemctl is-active xe-linux-distribution; sudo -n true && echo sudo-ok' | sed 's/^/  guest: /'
# As root (2026-12-04): Rocky 10's current image keeps /run/cloud-init unreadable for other users, and an unprivileged
# `cloud-init status --format json` then dies with a traceback, which read as an empty status and failed a good build.
st=$($SSHG 'sudo cloud-init status --format json' 2>/dev/null | jq -r '.extended_status // .status')
# "done" alone is not enough: a schema error leaves status "done" but "degraded done", and the
# offending section (e.g. the root password) was silently skipped. Gate on each effect itself.
[[ $st == done ]] || die "cloud-init extended status '$st' (run 'sudo cloud-init schema --system --annotate')"
$SSHG 'sudo cloud-init schema --system >/dev/null 2>&1' || die "cloud-init schema invalid"
# The EXACT hash from the seed (phase 11): a template clone already had a \$6\$ hash from the template's own build, so
# "starts with \$6\$" no longer proved that cloud-init set this VM's console password.
[[ "$($SSHG "sudo awk -F: '\$1==\"root\"{print \$2}' /etc/shadow")" == "$hash" ]] || die "root console password not set to this VM's own (Keychain $item)"
[[ "$($SSHG 'systemctl is-active xe-linux-distribution')" == active ]] || die "guest agent not running"
# F31: the first-boot upgrade must have finished (its marker is written only on success).
$SSHG 'test -e /var/lib/vmh000-firstboot-upgrade.ok' || die "the first-boot package upgrade did not complete (see /var/log/cloud-init-output.log)"
log "checks passed: cloud-init clean, schema valid, console password set, guest agent active, host key pinned, packages upgraded"
# 8b. Phase 11: the profile. Installed now when there was no template (or for a template build), then its checks, which
# must all pass before the baseline is taken. (Check output comes from the guest: a tooling check, not a security one.)
if [[ -n $profile ]]; then
  if [[ -z $tvdi ]]; then
    log "installing profile $profile (no template)"
    pout=$($PROF install $profile $distro | $SSHG 'sudo bash -s' 2>&1); prc=$?
    print -r -- "$pout" | tail -3 | sed 's/^/  install: /'
    (( prc == 0 )) && [[ ${pout##*$'\n'} == "PROFILE_INSTALL_OK $profile" ]] || die "profile $profile did not install (exit $prc)"
  fi
  cout=$($PROF check $profile $distro | $SSHG 'bash -s' 2>&1)
  print -r -- "$cout" | grep -E ' FAIL |^PROFILE_CHECKS' | sed 's/^/  check: /'
  [[ ${cout##*$'\n'} =~ '^PROFILE_CHECKS ([0-9]+) 0$' ]] || die "profile $profile checks failed (see above)"
  log "profile $profile: all $match[1] checks pass"
fi
# 8c. Ubuntu: its stock kernel and default security, as Ubuntu ships them, now and at the next boot. Every value is printed; a sandbox or
# template that differs is refused before the baseline is taken.
# (First that automatic apt runs really are off, asked in the very words of Ubuntu's own apt.systemd.daily.)
if [[ $distro == ubuntu* ]]; then
  [[ "$($SSHG 'apt-config shell AutoAptEnable APT::Periodic::Enable')" == "AutoAptEnable='0'" ]] || die "automatic apt runs are not off in the guest"
  dout=$($SSHG 'sudo bash -s' < $here/../guest/ubuntu-defaults-check.sh 2>&1); drc=$?
  print -r -- "$dout" | tr -d '\000-\010\013-\037\177' | cut -c1-300 | head -40 | sed 's/^/  defaults: /'
  (( drc == 0 )) && [[ ${dout##*$'\n'} == UBUNTU_DEFAULTS_OK ]] || die "this guest differs from Ubuntu's own defaults (DIFFERS lines above; VM $vm left running)"
fi

# 9. Remove the seed: eject, delete on dom0, rescan.
# The seed holds the root password hash: the deletion is proved on dom0 (the command's status is the final test's)
# before it is reported (E116). The eject stays best effort, as before: the file's absence is what matters.
$SSH "xe vm-cd-eject uuid=$vm; rm -f /var/opt/iso/$siso; xe sr-scan uuid=\$(xe sr-list name-label='Local ISOs' --minimal); test ! -e /var/opt/iso/$siso" ||
  die "seed ISO /var/opt/iso/$siso is still on dom0 (it holds the root password hash): delete it by hand"
seed_up=0
log "seed ISO ejected and deleted"
if [[ $tbuild == 1 ]]; then
  log "template build: left running for sbx-template.sh to generalise (no clean snapshot)"
elif (( sandbox )); then
  # The baseline is taken from a HALTED VM: a snapshot of a running guest is only crash-consistent, and XFS had
  # not yet written files changed seconds earlier, so the first sandbox's "clean" held 0-byte repo files (2026-11-30).
  $SSH "xe vm-shutdown uuid=$vm" || die "clean shutdown before the baseline snapshot"
  snap=$($SSH "xe vm-snapshot uuid=$vm new-name-label=clean new-name-description='sandbox baseline (taken halted): sandbox_reset reverts to this'") || die "clean snapshot"
  start_locked
  # Up again: SSH on the locked address with the pinned host key (as in step 7), then the lock read back on dom0.
  wait_ssh 300 || die "no SSH on $sip within 5 min of restarting from the baseline snapshot (VM $vm running)"
  lock_ok || { $SSH "xe vm-shutdown uuid=$vm force=true"; die "the VIF lock was gone after the restart: VM $vm forced off"; }
  log "sandbox: tagged sandbox, owner:$owner, no-auto-patch at creation; snapshot clean $snap (VIF locked to $mac / $sip, host key pinned)"
else
  # F31: the upgrade may have brought a new kernel and libraries; boot onto them now (a clean reboot through XAPI).
  # (A sandbox has just done this through its halted baseline snapshot.)
  $SSH "xe vm-reboot uuid=$vm" || die "clean reboot after the first-boot upgrade"
  sleep 20; nip=
  for i in {1..30}; do
    nip=$($SSH "xe vm-param-get uuid=$vm param-name=networks 2>/dev/null" | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
    [[ -n $nip ]] && $SSHG true 2>/dev/null && break
    sleep 10
  done
  [[ $nip == $ip ]] || die "after the reboot the guest reports '${nip:-nothing}', not $ip"
  log "rebooted onto the upgraded system: $($SSHG 'uname -r')"
  # Phase 10: the owner's account must be there, in wheel, with its key; then the owner's SSH entry on this Mac.
  $SSHG "id -nG $ouser | tr ' ' '\\n' | grep -qx wheel && sudo -n grep -qF ${(qq)opub} /home/$ouser/.ssh/authorized_keys" ||
    die "the owner's account $ouser is missing, not in wheel or without its key"
  zsh $here/owner-access.sh ssh-entry $name $ip || log "WARNING: could not write the owner's SSH entry (owner-access.sh ssh-entry $name $ip)"
  log "owner's account $ouser ready (sudo password: Keychain item $oitem)"
  # Stage 2: the agent's gate must answer as root and refuse anything else; then the tag tells vm-guest-op.sh to use it.
  AG=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -o IdentitiesOnly=yes -i ~/.ssh/vmh000_agent_ed25519 vmh-agent@$ip)
  [[ $(print -r -- 'id -un' | $AG "run-root probe-build" 2>&1) == root ]] || die "the agent's gate did not answer as root"
  [[ $(print -r -- 'id -un' | $AG "id -un" 2>&1) == *refused* ]] || die "the agent's key ran a request that is not the gate's"
  $SSH "xe vm-param-add uuid=$vm param-name=tags param-key=vmh-agent" || die "tag vmh-agent"
  log "agent account vmh-agent ready (gate answers as root, other requests refused; tagged vmh-agent)"
fi
echo "NEWVM_OK $name $vm $ip $mac $item"
