#!/bin/zsh
# new-vm.sh: build a new Rocky Linux 9 or 10, or Arch Linux, VM on vmh000 from the distribution's official
# cloud image, configured by cloud-init, and prove it came up. Run on the Mac.
#
# Usage:
#   new-vm.sh <rocky9|rocky10|arch> <name> <vcpus> <memGiB> <diskGiB> <dhcp|ip/prefix> [gateway]
#   new-vm.sh <rocky9|rocky10|arch> <name> <vcpus> <memGiB> <diskGiB> sandbox <owner>     (a SANDBOX)
#     A sandbox (projects/management-agent/PHASE7.md) gets its only NIC on its OWNER's private network agents-<owner>
#     (created first by agents-net.sh if missing; DHCP from agent-gw, egress only to the allow-list, no LAN and no
#     other owner's network), ONLY the sandbox SSH key (~/.ssh/vmh000_sandbox_ed25519.pub) for user ops, package
#     repositories pointed at allow-listed hosts, tags sandbox / owner:<owner> / no-auto-patch, and a snapshot
#     "clean" at the end (sandbox_reset reverts to it). It is reached through the jump host:
#     ssh -i ~/.ssh/vmh000_sandbox_ed25519 -J jump@<SITE_AGW> ops@<SITE_SBX_PREFIX>.N.x   (N: the owner's subnet)
#     The older form `agents-lan <owner>` is still accepted and means the same.
#   e.g.  new-vm.sh rocky9 lab-rhel-02 2 4 40 <SITE_LAN_PREFIX>.20/24   (gateway defaults to SITE_LAN_GW; Rocky 9 if it must be in Azure Arc/Sentinel)
#         new-vm.sh arch test-arch 1 2 20 dhcp
#
# What the new VM gets:
#   - user `ops` with the agent's SSH key (~/.ssh/vmh000_xcpng_ed25519.pub) and passwordless sudo;
#     SSH password logins off, root SSH login off;
#   - a root password for the CONSOLE only, 40 random alphanumerics, stored in the Keychain as
#     VMCONSOLE_<NAME> (upper case, '-' → '_'); only its SHA-512 crypt hash goes into the seed;
#   - hostname <name>, fqdn <name>.<SITE_DOMAIN>, time zone Europe/London, root grown to <diskGiB>;
#   - the XCP-ng guest agent 7.30 from the host's own guest-tools ISO (rpm on Rocky; the generic
#     tarball plus its systemd unit on Arch, as Arch has no package for it), so XAPI/XO see the IP,
#     the OS and can shut the VM down cleanly;
#   - XO tags `agent-built` and `os:<distro>`; the description records the image and its SHA-256.
# Firmware: UEFI. Secure Boot follows the template ("auto") for Rocky, whose shim is signed; it is
# OFF for Arch, whose cloud image boots an unsigned GRUB.
#
# Steps: verify the image (scripts/vm-image.sh) → copy it to dom0 /root/images (skipped if the hash
# there already matches) → render the NoCloud seed (meta-data, network-config v2 matched by MAC,
# user-data) with the agent package inside → ISO via hdiutil (dom0 has no ISO tools) → upload to the
# "Local ISOs" SR → host/new-vm-dom0.sh (VM, disk, seed CD) → start → wait for the guest agent to
# report an IPv4 → SSH as ops: `cloud-init status --wait` → eject and DELETE the seed ISO (it holds
# the password hash) → print NEWVM_OK.
# The local seed directory is always removed on exit. On failure the VM is left as it is for a look
# and the dom0 seed ISO is left in place: say so, and delete it once done (`rm /var/opt/iso/<seed>`).
#
# Assumptions: Local storage SR, Local ISOs SR (/var/opt/iso), bond network named "bond0 (eth0+eth1)";
# DNS SITE_DNS1 then SITE_DNS2 and search domain SITE_DOMAIN for static addresses (as the xo VM); all addresses
# come from site.conf.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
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
SSH=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
OPENSSL=/opt/homebrew/bin/openssl
log() { echo "$(date +%T) $name: $*"; }
die() { echo "NEWVM_FAILED $name: $*"; exit 1; }

[[ $name =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || die "name must be lower-case letters, digits and '-'"
case $distro in
  rocky9)  tmpl="Rocky Linux 9";  sb=auto ;;   # Azure Arc supports Rocky 9, not 10 (2026-11-29)
  rocky10) tmpl="Rocky Linux 10"; sb=auto ;;
  arch)    tmpl="Generic Linux UEFI"; sb=false ;;
  *) die "distro must be rocky9, rocky10 or arch" ;;
esac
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
  subnet=${${nout##*$'\n'}##* }   # e.g. <SITE_SBX_PREFIX>.1.0/24
  [[ $subnet == ${SITE_SBX_PREFIX}.<0-254>.0/24 ]] || die "unexpected owner subnet '$subnet'"
  log "owner network agents-$owner ($subnet) ready"
fi

# 1. Image, verified (checksum; and for Arch the pinned arch-boxes signature).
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

# 5. Seed. Locally administered unicast MAC (02:…), so it can never clash with a vendor address.
mac=02$(od -An -N5 -tx1 /dev/urandom | tr -s ' ' ':' | sed 's/:$//')
seed=$(mktemp -d); chmod 700 $seed; trap '\rm -rf $seed' EXIT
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
# Sandboxes: only the sandbox key, and repositories on allow-listed hosts (mirror lists point at third-party
# mirrors that agent-gw would block).
repos=
if (( sandbox )); then
  pub=$(<$SK.pub)
  if [[ $distro == rocky* ]]; then repos="sed -i -e 's/^mirrorlist=/#mirrorlist=/' -e 's|^#baseurl=http://dl.rockylinux.org|baseurl=https://dl.rockylinux.org|' /etc/yum.repos.d/rocky*.repo"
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
    groups: [wheel]
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys:
      - $pub
chpasswd:
  expire: false
  users:
    - name: root
      type: hash   # lower case: cloud-init's schema rejects HASH and then skips the whole entry
      password: '$hash'
growpart:
  mode: auto
  devices: ["/"]
resize_rootfs: true
runcmd:
  - [sh, -c, "mkdir -p /run/seed && mount -o ro /dev/sr0 /run/seed && $agent && systemctl enable --now xe-linux-distribution.service; umount /run/seed"]
EOF
(( sandbox )) && print -r -- "  - [sh, -c, \"$repos\"]" >> $seed/root/user-data
siso=seed-$name.iso
hdiutil makehybrid -quiet -iso -joliet -default-volume-name cidata -o $seed/$siso $seed/root || die "hdiutil"
scp -q -o BatchMode=yes -i $K $seed/$siso root@${SITE_DOM0}:/var/opt/iso/$siso || die "upload seed"
log "seed ISO uploaded (MAC $mac, network $ipnet)"

# 6. VM and disk on the host.
if (( sandbox )); then net=$($SSH "xe network-list name-label=agents-$owner --minimal")
else net=$($SSH "xe network-list name-label='bond0 (eth0+eth1)' --minimal"); fi
[[ -n $net && $net != *,* ]] || die "network not found"
desc="$distro, built by new-vm.sh $(date +%F) from ${ver:-${img:t}} sha256 ${sha[1,16]}"
out=$($SSH bash -s -- "$name" "'$tmpl'" uefi $sb $vcpus $memg $diskg $mac $dimg $siso $net "os:$distro" "'$desc'" < $here/../host/new-vm-dom0.sh)
print -r -- "$out" | sed 's/^/  /'
[[ ${out##*$'\n'} == DOM0_OK* ]] || die "host step failed (seed ISO /var/opt/iso/$siso left in place)"
read -r _ vm vdi <<< "${out##*$'\n'}"
# A sandbox is tagged as soon as it exists: a build in progress then counts against the quota, and a failed build
# is still a sandbox the agent may reset or destroy (sandbox-op.sh refuses untagged VMs).
if (( sandbox )); then
  # Joined with && (E116): with ";" only the last tag's failure was seen, and a sandbox without its sandbox or owner
  # tag is one sandbox-op.sh refuses to reset or destroy.
  $SSH "xe vm-param-add uuid=$vm param-name=tags param-key=sandbox && xe vm-param-add uuid=$vm param-name=tags param-key=owner:$owner && xe vm-param-add uuid=$vm param-name=tags param-key=no-auto-patch" || die "tags"
fi

# 7. Boot and wait for the guest agent to report an address (first boot: cloud-init, growpart, agent).
$SSH "xe vm-start uuid=$vm" || die "vm-start"
log "started $vm; waiting for the guest agent to report an IPv4 (up to 10 min)"
ip=
for i in {1..60}; do
  sleep 10
  ip=$($SSH "xe vm-param-get uuid=$vm param-name=networks 2>/dev/null" | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
  [[ -n $ip ]] && break
done
[[ -n $ip ]] || die "no IPv4 from the guest agent after 10 min (VM $vm running; check its console; seed ISO left)"
log "guest agent reports $ip after ~$((i*10)) s"
# A static VM that reports any other address fell back to DHCP: its network-config was ignored.
# A sandbox must have an address in its owner's subnet (it is on that network, and agent-gw's DHCP serves it).
(( sandbox )) && [[ $ip != ${subnet%0/24}* ]] && die "sandbox reports $ip, outside its owner's subnet $subnet"
[[ $ipnet == dhcp || $ipnet == sandbox || $ip == ${ipnet%/*} ]] || die "asked for ${ipnet%/*} but the guest has $ip (network-config not applied; VM $vm running; seed ISO left)"

# 8. Prove cloud-init finished cleanly over SSH as ops. The host key is new, so accept it once
# (LAN only) and keep it in the agent's own known_hosts file.
# Any key already pinned for this ADDRESS belongs to an earlier VM that had it (DHCP and sandbox addresses come from
# pools of 100, and nothing removed a destroyed VM's entry), and made this step fail with a changed host key after
# the VM was built (E037). The address was just reported by XAPI for the VM built above (a static one was also
# checked free by ping), so the old entry is dropped here and the new key accepted. Entries stay keyed by address
# because every other script (patch, runbook, gates, the broker) looks guests up by IP in this same file.
[[ $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || die "unexpected guest address '$ip'"
# (-R exits 0 whether or not it found the address, so -F, which does not, decides whether there is one to drop.)
if ssh-keygen -F "$ip" -f ~/.ssh/known_hosts_vmh000 >/dev/null 2>&1; then
  ssh-keygen -R "$ip" -f ~/.ssh/known_hosts_vmh000 >/dev/null 2>&1 || die "could not drop the old known_hosts entry for $ip"
  log "dropped an old known_hosts entry for $ip (a VM that had this address before)"
fi
SSHG=(ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$ip)
# A sandbox is reached through agent-gw's jump user, with the sandbox key on both hops.
(( sandbox )) && SSHG=(ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $SK
  -o "ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $SK jump@${SITE_AGW}" ops@$ip)
$SSHG 'sudo cloud-init status --wait --long; echo "---"; . /etc/os-release; echo "$PRETTY_NAME"; uname -r; df -h / | tail -1; systemctl is-active xe-linux-distribution; sudo -n true && echo sudo-ok' | sed 's/^/  guest: /'
st=$($SSHG 'cloud-init status --format json' 2>/dev/null | jq -r '.extended_status // .status')
# "done" alone is not enough: a schema error leaves status "done" but "degraded done", and the
# offending section (e.g. the root password) was silently skipped. Gate on each effect itself.
[[ $st == done ]] || die "cloud-init extended status '$st' (run 'sudo cloud-init schema --system --annotate'; seed ISO left)"
$SSHG 'sudo cloud-init schema --system >/dev/null 2>&1' || die "cloud-init schema invalid (seed ISO left)"
[[ "$($SSHG "sudo awk -F: '\$1==\"root\"{print substr(\$2,1,3)}' /etc/shadow")" == '$6$' ]] || die "root console password not set (seed ISO left)"
[[ "$($SSHG 'systemctl is-active xe-linux-distribution')" == active ]] || die "guest agent not running (seed ISO left)"
log "checks passed: cloud-init clean, schema valid, console password set, guest agent active"

# 9. Remove the seed: eject, delete on dom0, rescan.
# The seed holds the root password hash: the deletion is proved on dom0 (the command's status is the final test's)
# before it is reported (E116). The eject stays best effort, as before: the file's absence is what matters.
$SSH "xe vm-cd-eject uuid=$vm; rm -f /var/opt/iso/$siso; xe sr-scan uuid=\$(xe sr-list name-label='Local ISOs' --minimal); test ! -e /var/opt/iso/$siso" ||
  die "seed ISO /var/opt/iso/$siso is still on dom0 (it holds the root password hash): delete it by hand"
log "seed ISO ejected and deleted"
if (( sandbox )); then
  # The baseline is taken from a HALTED VM: a snapshot of a running guest is only crash-consistent, and XFS had
  # not yet written files changed seconds earlier, so the first sandbox's "clean" held 0-byte repo files (2026-11-30).
  $SSH "xe vm-shutdown uuid=$vm" || die "clean shutdown before the baseline snapshot"
  snap=$($SSH "xe vm-snapshot uuid=$vm new-name-label=clean new-name-description='sandbox baseline (taken halted): sandbox_reset reverts to this'") || die "clean snapshot"
  $SSH "xe vm-start uuid=$vm" || die "vm-start after the baseline snapshot"
  for i in {1..30}; do
    sleep 10
    ip=$($SSH "xe vm-param-get uuid=$vm param-name=networks 2>/dev/null" | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
    [[ -n $ip ]] && break
  done
  [[ -n $ip ]] || die "no IPv4 after restarting from the baseline snapshot"
  log "sandbox: tagged sandbox, owner:$owner, no-auto-patch at creation; snapshot clean $snap"
fi
echo "NEWVM_OK $name $vm $ip $mac $item"
