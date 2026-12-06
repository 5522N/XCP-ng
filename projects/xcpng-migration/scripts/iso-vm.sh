#!/bin/zsh
# iso-vm.sh: build a VM on vmh000 from an installer ISO named in projects/xcpng-migration/iso-catalogue.json, installed
# UNATTENDED, and prove it came up. Run on the Mac (the broker runs it for the agent's vm_build_iso, after the owner's
# Touch ID). new-vm.sh builds from cloud images; this is the path for systems that ship only as an installer ISO.
#
# Usage:  iso-vm.sh <catalogue-key> <name> <vcpus> <memGiB> <diskGiB>
#   e.g.  iso-vm.sh omarchy-4.6.0 <name> 4 8 60
# Network: the LAN (bond0), DHCP. Environment: ISOVM_KEEP_ISO=1 keeps the installer ISO afterwards. By default (owner's
# request 2026-12-06: "drop the ISO file when no longer needed") BOTH copies go on every exit, success or failure: the
# one in the "Local ISOs" SR (6+ GiB on dom0's small root partition; kept only while a VM still has it in a drive) and
# the Mac's cache (~/.local/share/vmh000-xcpng/isos). The next build fetches and verifies it again: it is pinned;
# ISOVM_PASSWORDLESS=0 leaves Omarchy's "passwordless login" OFF. By default it is ON (owner's decision 2026-12-06): a
# disk key in the boot image, so the VM boots by itself (autopilot, patching, host restarts) and the disk encryption then
# protects nothing against someone holding the disk; access is by SSH KEY only (passwords, keyboard-interactive and
# root login are off in sshd, checked below). The passphrase stays in the Keychain to turn it off again.
#
# Why each step is the way it is:
#   - Only catalogue entries with a RECIPE can be built: the recipe is the unattended-install method for that ISO (for
#     Omarchy, a second drive labelled "cidata" carrying the installer's own configuration files). Nothing types into an
#     installer here; the only keys this script ever sends to a console are the disk passphrase at the boot prompt.
#   - The ISO is verified on the Mac (iso-image.sh: pinned SHA-256 AND a signature by a pinned key) and again on dom0
#     (SHA-256 after the copy) before it is put where XAPI can see it.
#   - Secrets, in the Keychain only (created once per VM name, so a re-run reuses them):
#       VMLUKS_<NAME>   disk passphrase, 48 lower-case letters and digits (typed through the VNC console, where Shift is
#                       unreliable and the keyboard layout must not matter: those characters are the same on uk and us);
#       VMCONSOLE_<NAME> root password (console only), as for every agent-built VM;
#       VMUSER_<NAME>_<OWNER> the owner's sudo password (the installer's desktop user is SITE_OWNER_USER).
#     Only hashes and the passphrase go onto the seed ISO, which is ejected and deleted as soon as the installed disk
#     has unlocked (not earlier: see step 6), and on every exit (the trap), failure included; the local seed folder likewise.
#   - SSH host key: the installer makes its own and offers no hook to place one made here, so the FIRST connection
#     trusts the key the VM offers (scanned once, on the LAN, minutes after the install). That key is then pinned in
#     ~/.ssh/known_hosts_vmh000 and recorded as the VM tag hostkey-ed25519:<blob>, and every later connection is checked
#     strictly. This is weaker than new-vm.sh (F17), which makes the key on the Mac: the build output says so.
#   - The VM's address: no guest agent yet after the install, so dom0 reads it from the VM's own ARP/IP frames on its vif
#     (host/vif-ipv4.sh); once the agent is installed XAPI reports it like any VM's.
#   - Success is judged from here (pinned-key SSH as ops, a NEW boot id after a reboot, XAPI's own record), never from
#     text the guest writes. Whether the desktop runs is NOT part of success: a console screenshot is saved for a person.
# Output: progress lines, then "NEWVM_OK <name> <vm-uuid> <ip> <mac> <VMCONSOLE item>" or "NEWVM_FAILED <name>: <reason>".
# On failure the VM is left as it is (halted or at its prompt) for a look; nothing is destroyed.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
CAT=$here/../iso-catalogue.json
key=${1:?usage} name=${2:?usage} vcpus=${3:?usage} memg=${4:?usage} diskg=${5:?usage}
K=~/.ssh/vmh000_xcpng_ed25519
SSH=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
OPENSSL=/opt/homebrew/bin/openssl
VNCDO=~/.local/share/vmh000-xcpng/vncvenv/bin/vncdo
KH=~/.ssh/known_hosts_vmh000
log() { echo "$(date +%T) $name: $*"; }
die() { shot failed 2>/dev/null; echo "NEWVM_FAILED $name: $*"; exit 1; }
outdir=~/.local/share/vmh000-xcpng/iso-builds/$name

# 0. Arguments, against the same rules as the broker (plans.ts) and the catalogue's minimum sizes.
[[ $name =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || { echo "NEWVM_FAILED $name: name must be lower-case letters, digits and '-'"; exit 1; }
[[ $key =~ '^[a-z0-9][a-z0-9.-]{1,40}$' ]] || die "catalogue key must be lower-case letters, digits, dots or dashes"
entry=$(jq -ce --arg k $key '.[$k] | objects' $CAT) || die "no entry '$key' in iso-catalogue.json"
recipe=$(jq -r '.recipe // ""' <<<$entry)
[[ $recipe == omarchy ]] || die "entry '$key' has no unattended-install recipe this script knows (recipe '$recipe')"
for v in vcpus memg diskg; do [[ ${(P)v} =~ '^[0-9]+$' ]] || die "$v must be a whole number"; done
(( vcpus >= $(jq -r .min.vcpus <<<$entry) && vcpus <= 8 )) || die "vcpus: from $(jq -r .min.vcpus <<<$entry) to 8"
(( memg >= $(jq -r .min.memory_gib <<<$entry) && memg <= 32 )) || die "memory: from $(jq -r .min.memory_gib <<<$entry) to 32 GiB"
(( diskg >= $(jq -r .min.disk_gib <<<$entry) && diskg <= 200 )) || die "disk: from $(jq -r .min.disk_gib <<<$entry) to 200 GiB"
file=$(jq -r .file <<<$entry) size=$(jq -r .size <<<$entry) sha=$(jq -r .sha256 <<<$entry)
tmpl=$(jq -r .template <<<$entry) sbt=$(jq -r .secure_boot <<<$entry) ostag=$(jq -r .os_tag <<<$entry)
[[ $(jq -r .firmware <<<$entry) == uefi ]] || die "only UEFI ISOs are supported"
[[ $sbt == true || $sbt == false ]] || die "catalogue secure_boot must be true or false"
[[ $ostag =~ '^os:[a-z0-9-]+$' ]] || die "catalogue os_tag must look like os:<name>"
ouser=${SITE_OWNER_USER:-}
[[ $ouser =~ '^[a-z_][a-z0-9_-]{0,31}$' && $ouser != ops && $ouser != root ]] || die "SITE_OWNER_USER in site.conf is missing or not a usable user name"
[[ -r ~/.ssh/vmh000_owner_ed25519.pub && -r $K.pub ]] || die "the owner's or the agent's public key is missing"
$SSH "test -z \"\$(xe vm-list name-label=$name --minimal)\"" || die "a VM called $name already exists"
mkdir -p $outdir && chmod 700 $outdir || die "cannot create $outdir"

# Console screenshots (for a person, and for the record of a failure): a VNC bridge for this VM's CURRENT domain
# (vnc-bridge.py looks the domain up once), one capture, bridge stopped. Never fails the build.
VPORT=$(( 5940 + RANDOM % 50 ))
bridge_pid= blog=
# Ready means the bridge printed its "bridge for" line: only then has it won the lock, removed a stale socket left by an
# earlier bridge (SIGTERM skips its clean-up) and started listening. Testing for the socket FILE is not enough: the
# stale one is there at once, and a client that connects to it fails (first ISO build test, 2026-12-06).
bridge_up() {
  bridge_down
  blog=$outdir/.bridge.log; : > $blog
  python3 $here/vnc-bridge.py $name $VPORT >$blog 2>&1 & bridge_pid=$!
  local i; for i in {1..40}; do grep -q '^bridge for' $blog 2>/dev/null && return 0; kill -0 $bridge_pid 2>/dev/null || break; sleep 0.5; done
  log "console bridge did not start: $(tr '\n' ' ' < $blog | cut -c1-200)"; bridge_down; return 1
}
# Stop the bridge and wait until it has exited, so the next one can take the lock.
bridge_down() {
  [[ -n $bridge_pid ]] || return 0
  kill $bridge_pid 2>/dev/null
  local i; for i in {1..20}; do kill -0 $bridge_pid 2>/dev/null || break; sleep 0.25; done
  bridge_pid=
}
shot() {
  [[ -n ${vm:-} ]] || return 0
  local png=$outdir/$(date +%H%M%S)-$1.png
  bridge_up || return 0
  $VNCDO -s ~/.local/share/vmh000-xcpng/vnc/$VPORT.sock capture $png >/dev/null 2>&1 && log "screenshot $png"
  bridge_down
}

# Cleanup on every exit: the seed (passphrase and hashes) never outlives the script, on the Mac or on dom0.
vm= seedname= seed=
drop_iso=0   # set once the ISO is on dom0 (step 2): from then on every exit drops it
cleanup() {
  bridge_down
  [[ -n $seed ]] && rm -rf $seed
  if [[ -n $seedname ]]; then
    $SSH "for b in \$(xe vbd-list ${vm:+vm-uuid=$vm} type=CD --minimal | tr , ' '); do
            [ \"\$(xe vbd-param-get uuid=\$b param-name=vdi-name-label 2>/dev/null)\" = $seedname ] && xe vbd-eject uuid=\$b 2>/dev/null; done
          rm -f /var/opt/iso/$seedname; xe sr-scan uuid=\$(xe sr-list name-label='Local ISOs' --minimal); test ! -e /var/opt/iso/$seedname" ||
      echo "WARNING $name: the seed ISO $seedname may still be on dom0 (/var/opt/iso): remove it, it holds the disk passphrase"
  fi
  if [[ ${ISOVM_KEEP_ISO:-0} != 1 && $drop_iso == 1 ]]; then
    $SSH "s=\$(xe sr-list name-label='Local ISOs' --minimal); v=\$(xe vdi-list sr-uuid=\$s name-label=$file --minimal)
          if [ -n \"\$v\" ] && [ -n \"\$(xe vbd-list vdi-uuid=\$v --minimal)\" ]; then echo 'ISO_KEPT (still in a drive)'
          else rm -f /var/opt/iso/$file /var/opt/iso/.$file.part; xe sr-scan uuid=\$s; echo ISO_DROPPED; fi" 2>/dev/null | grep -q ISO_DROPPED &&
      echo "$(date +%T) $name: installer ISO removed from dom0" ||
      echo "WARNING $name: the installer ISO stays on dom0 (/var/opt/iso/$file): a VM still has it in a drive, or dom0 did not answer"
    rm -f ~/.local/share/vmh000-xcpng/isos/$file ~/.local/share/vmh000-xcpng/isos/$file.part && echo "$(date +%T) $name: the Mac's copy of the ISO removed"
  fi
}
trap cleanup EXIT

# 1. The ISO, verified on the Mac.
out=$(zsh $here/iso-image.sh $key 2>&1); print -r -- "$out" | sed 's/^/  iso: /'
[[ ${out##*$'\n'} == ISOIMG_OK\ * ]] || die "the ISO did not verify"
isofile=${${out##*$'\n'}#ISOIMG_OK }

# 2. The ISO on dom0, in the "Local ISOs" SR (/var/opt/iso, on dom0's root filesystem). Copied under a name the SR
# ignores, hashed there, then renamed; skipped when the file already there has the pinned hash.
if [[ "$($SSH "sha256sum /var/opt/iso/$file 2>/dev/null | cut -d' ' -f1")" == $sha ]]; then
  log "installer ISO already on dom0 with the pinned hash"
else
  avail=$($SSH "df -B1 --output=avail /var/opt/iso | tail -1 | tr -d ' '")
  [[ $avail =~ '^[0-9]+$' ]] && (( avail > size + 2147483648 )) || die "not enough room on dom0 for the ISO: $avail bytes free, it needs $size plus 2 GiB"
  log "copying the installer ISO to dom0 ($(( size / 1048576 )) MiB)"
  scp -q -o BatchMode=yes -i $K $isofile root@${SITE_DOM0}:/var/opt/iso/.$file.part || { $SSH "rm -f /var/opt/iso/.$file.part"; die "ISO upload failed"; }
  [[ "$($SSH "sha256sum /var/opt/iso/.$file.part | cut -d' ' -f1")" == $sha ]] || { $SSH "rm -f /var/opt/iso/.$file.part"; die "the ISO on dom0 does not have the pinned hash"; }
  $SSH "mv -f /var/opt/iso/.$file.part /var/opt/iso/$file && xe sr-scan uuid=\$(xe sr-list name-label='Local ISOs' --minimal)" || die "could not put the ISO in place"
  log "installer ISO on dom0, hash checked"
fi

drop_iso=1
# 3. Secrets (created once per VM name; a re-run reuses them).
u=${${name:u}//-/_}
litem=VMLUKS_$u citem=VMCONSOLE_$u oitem=VMUSER_${u}_${${ouser:u}//-/_}
secret_get $litem >/dev/null 2>&1 || { LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom | head -c 48 | secret_put $litem || die "could not store $litem"; log "stored the disk passphrase as Keychain item $litem"; }
secret_get $citem >/dev/null 2>&1 || { secret_new | secret_put $citem || die "could not store $citem"; log "stored the console root password as Keychain item $citem"; }
secret_get $oitem >/dev/null 2>&1 || { secret_new | secret_put $oitem || die "could not store $oitem"; log "stored the owner's password as Keychain item $oitem"; }
chash=$(secret_get $citem | $OPENSSL passwd -6 -stdin) && [[ $chash == '$6$'* ]] || die "root password hash"
ohash=$(secret_get $oitem | $OPENSSL passwd -6 -stdin) && [[ $ohash == '$6$'* ]] || die "owner password hash"

# 4. The seed (recipe omarchy): the installer's own two files plus authorized_keys, on an ISO labelled cidata. The JSON
# is the one Omarchy's configurator writes for a full-disk install (omarchy-iso, configurator at the 4.6.0 ISO's commit
# b783bd1c81), with the partition sizes computed from the disk's exact size by the same formula. The disk is
# /dev/xvda: the installer's kernel uses Xen's PV disk driver on XCP-ng.
seed=$(mktemp -d) && chmod 700 $seed && mkdir $seed/root || die "mktemp"
mib=1048576 gib=1073741824
dsize=$(( diskg * gib ))
bstart=$mib bsize=$(( 2 * gib ))
mstart=$(( bstart + bsize )) msize=$(( dsize - bstart - bsize - mib ))
jq -n --arg host $name --argjson bstart $bstart --argjson bsize $bsize --argjson mstart $mstart --argjson msize $msize '
def sz($v): { sector_size: { unit: "B", value: 512 }, unit: "B", value: $v };
{
  app_config: null, "archinstall-language": "English", auth_config: {}, audio_config: { audio: "pipewire" },
  bootloader_config: { bootloader: "Limine", uki: false, removable: false },
  custom_commands: [],
  omarchy_install: {
    input_method: "none", input_xkb_layout: "", language: "en", mode: "full_disk", defer_provisioning: false,
    target_mount: "/mnt",
    boot: { esp_mount: "/boot", esp_path: "/EFI/limine", efi_binary: "limine_x64.efi", enable_fallback: true },
    storage: { kernel: "linux-omarchy" }
  },
  disk_config: {
    config_type: "default_layout",
    device_modifications: [ {
      device: "/dev/xvda",
      partitions: [
        { btrfs: [], dev_path: null, flags: [ "boot", "esp" ], fs_type: "fat32", mount_options: [], mountpoint: "/boot",
          obj_id: "ea21d3f2-82bb-49cc-ab5d-6f81ae94e18d", size: sz($bsize), start: sz($bstart), status: "create", type: "primary" },
        { btrfs: [ { mountpoint: "/", name: "@" }, { mountpoint: "/home", name: "@home" },
                   { mountpoint: "/var/log", name: "@log" }, { mountpoint: "/var/cache/pacman/pkg", name: "@pkg" } ],
          dev_path: null, flags: [], fs_type: "btrfs", mount_options: [ "noatime", "compress=zstd:1" ], mountpoint: null,
          obj_id: "8c2c2b92-1070-455d-b76a-56263bab24aa", size: sz($msize), start: sz($mstart), status: "create", type: "primary" }
      ],
      wipe: true
    } ],
    disk_encryption: { encryption_type: "luks", lvm_volumes: [], iter_time: 2000, partitions: [ "8c2c2b92-1070-455d-b76a-56263bab24aa" ] }
  },
  hostname: $host, kernels: [ "linux-omarchy" ], network_config: { type: "iso" }, ntp: true, parallel_downloads: 8,
  script: null, services: [], swap: true, timezone: "Europe/London",
  locale_config: { kb_layout: "uk", sys_enc: "UTF-8", sys_lang: "en_US.UTF-8" },
  mirror_config: {
    custom_repositories: [],
    custom_servers: [ { url: "https://mirror.omarchy.org/$repo/os/$arch" },
                      { url: "https://mirror.rackspace.com/archlinux/$repo/os/$arch" },
                      { url: "https://geo.mirror.pkgbuild.com/$repo/os/$arch" } ],
    mirror_regions: {}, optional_repositories: []
  },
  packages: [ "base-devel", "git", "omarchy-keyring", "omarchy-settings", "omarchy" ],
  profile_config: { gfx_driver: null, greeter: null, profile: {} },
  version: "3.0.9"
}' > $seed/root/user_configuration.json || die "could not write user_configuration.json"
# The passphrase goes in through jq's environment, never onto a command line.
secret_load $litem || die "could not read $litem"
LUKSPW=${(P)litem} jq -n --arg ch $chash --arg oh $ohash --arg u $ouser \
  '{ encryption_password: env.LUKSPW, root_enc_password: $ch, users: [ { enc_password: $oh, groups: [], sudo: true, username: $u } ] }' \
  > $seed/root/user_credentials.json || die "could not write user_credentials.json"
unset $litem
{ cat ~/.ssh/vmh000_owner_ed25519.pub; cat $K.pub; } > $seed/root/authorized_keys || die "authorized_keys"
seedname=$name-cidata-$(LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom | head -c 8).iso
hdiutil makehybrid -quiet -iso -joliet -default-volume-name cidata -o $seed/$seedname $seed/root || die "hdiutil"
scp -q -o BatchMode=yes -i $K $seed/$seedname root@${SITE_DOM0}:/var/opt/iso/$seedname || die "upload seed"
rm -rf $seed/root
log "seed ISO on dom0 (removed again as soon as the installed disk has unlocked)"

# 5. The VM, halted: empty disk, installer ISO and seed in two CD drives, LAN NIC.
mac=02$(od -An -N5 -tx1 /dev/urandom | tr -s ' ' ':' | sed 's/:$//')
net=$($SSH "xe network-list name-label='bond0 (eth0+eth1)' --minimal")
[[ $net =~ '^[0-9a-f-]{36}$' ]] || die "LAN network not found"
desc="Installed from $file (sha256 $sha, iso-catalogue $key) by iso-vm.sh $(date +%F)"
dout=$($SSH "bash -s -- ${(qq)name} ${(qq)tmpl} $sbt $vcpus $memg $diskg $mac ${(qq)file} ${(qq)seedname} $net ${(qq)ostag} ${(qq)key} ${(qq)desc}" < $here/../host/iso-vm-dom0.sh 2>&1)
print -r -- "$dout" | sed 's/^/  dom0: /'
[[ ${dout##*$'\n'} == DOM0_OK\ * ]] || die "creating the VM failed"
read -r _ vm vdi <<< "${dout##*$'\n'}"

# 6. Install. Start from the ISO; the installer reads the seed, installs and reboots by itself, which XAPI shows as a
# new domain id. A VM that halts instead, or no reboot within 75 minutes, is a failed install.
$SSH "xe vm-start uuid=$vm" || die "vm-start"
dom0id() { $SSH "xe vm-param-get uuid=$vm param-name=dom-id" 2>/dev/null; }
pstate() { $SSH "xe vm-param-get uuid=$vm param-name=power-state" 2>/dev/null; }
d1=$(dom0id); log "started (domain $d1): the installer runs"
sleep 90; shot installer
t0=$SECONDS d2=$d1 n=0
while (( SECONDS - t0 < 4500 )); do
  sleep 20
  ps=$(pstate); d2=$(dom0id)
  [[ $ps == running ]] || die "the VM is $ps during the install"
  [[ -n $d2 && $d2 != $d1 ]] && break
  (( ++n % 15 == 0 )) && { log "installing ($(( (SECONDS - t0) / 60 )) min)"; shot installing; }
done
[[ -n $d2 && $d2 != $d1 ]] || die "the installer did not reboot within 75 minutes"
log "the installer rebooted the VM (domain $d2) after $(( (SECONDS - t0) / 60 )) min"
# The CDs stay in until the disk has unlocked (below). Ejecting them seconds after the installer's reboot, while the
# firmware was still enumerating its boot devices (the VM's order puts CD first), probably hung the firmware: the VM sat
# at the XCP-ng splash with a vCPU at 100 % and never reached the disk (the agent's first build, 2026-12-06 13:48; the
# same step had passed once by timing). Leaving them in is safe: the installer writes its own boot entry FIRST in the
# firmware's boot order (seen with efibootmgr on an installed VM), so the installer CD is not booted again; the seed
# stays readable only by this VM, which is given the passphrase anyway, and the EXIT trap ejects it on any failure.

# unlock <label>: type the disk passphrase at the boot prompt (the only console input this script ever sends), then
# learn the address from the VM's own traffic. Up to three tries: a prompt that was not ready drops the keys.
ip=
unlock() {
  local d try out
  for try in 1 2 3; do
    sleep $(( try == 1 ? 45 : 20 ))
    shot $1-prompt
    bridge_up || { log "no console bridge (try $try)"; continue; }
    # vnc-type-secret.sh prints only "typed <ITEM> (<n> characters) + Enter" or an error line, never the value.
    out=$(zsh $here/vnc-type-secret.sh $VPORT $litem enter 2>&1) && log "${out##*$'\n'}" || log "typing failed (try $try): ${out##*$'\n'}"
    bridge_down
    d=$(dom0id)
    out=$($SSH "bash -s -- $d 90" < $here/../host/vif-ipv4.sh 2>&1)
    if [[ ${out##*$'\n'} == IPV4\ * ]]; then ip=${${out##*$'\n'}#IPV4 }; log "unlocked; the VM speaks from $ip"; return 0; fi
    # Frames without a usable address mean the disk IS open (there is no network at the prompt): never type again.
    [[ ${out##*$'\n'} == "IPV4_NONE traffic" ]] && { log "the disk is open (the VM sends frames) but no address was seen: not typing again"; return 1; }
    [[ ${out##*$'\n'} == "IPV4_NONE quiet" ]] || { log "address finder failed: ${out##*$'\n'}"; return 1; }
    log "no traffic from the VM after typing the passphrase (try $try)"
  done
  return 1
}
unlock firstboot || die "the disk did not unlock (see the screenshots in $outdir)"
# Now the firmware is long finished: both CDs out, the seed ISO deleted.
$SSH "for b in \$(xe vbd-list vm-uuid=$vm type=CD --minimal | tr , ' '); do xe vbd-eject uuid=\$b 2>/dev/null; done
      rm -f /var/opt/iso/$seedname; xe sr-scan uuid=\$(xe sr-list name-label='Local ISOs' --minimal); test ! -e /var/opt/iso/$seedname" ||
  die "could not eject and delete the seed ISO"
seedname=
log "seed ejected and deleted"
[[ $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || die "no usable address ($ip)"
[[ $ip == $SITE_LAN_PREFIX.* ]] || die "the VM's address $ip is not on the LAN"

# 7. The host key: trusted on first use (see the header), then pinned and recorded.
hk=
for i in {1..30}; do
  hk=$(ssh-keyscan -T 5 -t ed25519 $ip 2>/dev/null | awk '$2=="ssh-ed25519"{print $3; exit}')
  [[ -n $hk ]] && break; sleep 5
done
[[ $hk =~ '^[A-Za-z0-9+/]+=*$' ]] || die "sshd did not answer on $ip"
if ssh-keygen -F $ip -f $KH >/dev/null 2>&1; then ssh-keygen -R $ip -f $KH >/dev/null 2>&1 || die "could not drop the old known_hosts entry for $ip"; fi
print -r -- "$ip ssh-ed25519 $hk" >> $KH || die "could not pin the host key"
$SSH "xe vm-param-add uuid=$vm param-name=tags param-key=hostkey-ed25519:$hk" || die "could not record the host key tag"
log "host key pinned for $ip (TRUSTED ON FIRST USE: the installer made it; see the header)"
SO=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=$KH -o ConnectTimeout=10 -i $K)

# 8. Make it an agent-built VM like the others: user ops (agent key, passwordless sudo), the guest agent, SSH keys only.
# Run as the owner's user with sudo, whose password goes in on stdin from the Keychain (first line; the script follows).
tiso=$($SSH 'ls /opt/xensource/packages/iso/guest-tools-*.iso | tail -1')
[[ $tiso == /*.iso ]] || die "no guest-tools ISO on dom0"
tcache=~/VMs/images/guest-tools/${tiso:t:r}; mkdir -p $tcache
if [[ ! -s $tcache/xe-gu.tgz || ! -s $tcache/xe-ld.service ]]; then
  $SSH "m=\$(mktemp -d) && mount -o loop,ro $tiso \$m && t=\$(mktemp -d) && cd \$m/Linux &&
        cp xe-guest-utilities-*[0-9].x86_64.rpm \$t/xe-gu.rpm && cp xe-guest-utilities_*_x86_64.tgz \$t/xe-gu.tgz &&
        cp xe-linux-distribution.service \$t/xe-ld.service && tar -C \$t -cf - .; r=\$?; cd /; umount \$m; rmdir \$m; rm -rf \$t; exit \$r" |
    tar -C $tcache -xf -
  [[ -s $tcache/xe-gu.tgz && -s $tcache/xe-ld.service ]] || die "guest agent files not fetched"
fi
scp -q ${SO[@]} $tcache/xe-gu.tgz $tcache/xe-ld.service $K.pub $ouser@$ip:/tmp/ || die "copy the guest agent files to the VM"
cat > $seed/post.sh <<'POST'
set -eu
# ops: the agent's account on every agent-built VM (vm_exec, vm_setup, patching), key only, passwordless sudo.
id ops >/dev/null 2>&1 || useradd -m -s /bin/bash ops
install -d -m 700 -o ops -g ops /home/ops/.ssh
install -m 600 -o ops -g ops /tmp/vmh000_xcpng_ed25519.pub /home/ops/.ssh/authorized_keys
printf 'ops ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/90-vmh000-ops && chmod 440 /etc/sudoers.d/90-vmh000-ops
visudo -cf /etc/sudoers.d/90-vmh000-ops >/dev/null
# SSH: keys only, no root login (the installer left the distribution's defaults).
install -d /etc/ssh/sshd_config.d
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/10-vmh000.conf
sshd -t && systemctl reload sshd
# The XCP-ng guest agent (generic tarball; Arch's /usr/sbin is a symlink, which --keep-directory-symlink keeps).
tar --keep-directory-symlink -xzf /tmp/xe-gu.tgz -C / usr etc/udev
install -m 0644 /tmp/xe-ld.service /etc/systemd/system/xe-linux-distribution.service
install -d /etc/systemd/system/xe-linux-distribution.service.d
printf '[Unit]\nAfter=network-online.target\nWants=network-online.target\n' > /etc/systemd/system/xe-linux-distribution.service.d/10-after-network.conf
systemctl daemon-reload && systemctl enable --now xe-linux-distribution.service
rm -f /tmp/xe-gu.tgz /tmp/xe-ld.service /tmp/vmh000_xcpng_ed25519.pub
echo POST_OK
POST
secret_load $oitem || die "could not read $oitem"
pout=$({ print -r -- "${(P)oitem}"; cat $seed/post.sh } | ssh ${SO[@]} $ouser@$ip 'sudo -S -p "" bash -s' 2>&1)
unset $oitem
print -r -- "$pout" | tail -5 | sed 's/^/  guest: /'
SA=(ssh ${SO[@]} ops@$ip)
[[ "$(${SA[@]} 'sudo -n true && systemctl is-active xe-linux-distribution' 2>/dev/null)" == active ]] || die "ops, sudo or the guest agent is not working"
log "ops, passwordless sudo and the guest agent are in place"
# Logins by key only: the effective sshd settings, read back (not the drop-in's text; sshd -T prints mixed-case names here).
sshd_eff=$(${SA[@]} 'sudo -n sshd -T 2>/dev/null' | tr 'A-Z' 'a-z' | grep -E '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin|pubkeyauthentication) ' | sort | tr '\n' ' ')
[[ $sshd_eff == "kbdinteractiveauthentication no passwordauthentication no permitrootlogin no pubkeyauthentication yes " ]] ||
  die "sshd is not key-only: $sshd_eff"
log "sshd accepts keys only (passwords, keyboard-interactive and root login off)"
# Passwordless boot (default on): Omarchy's own command, through its non-interactive "__enable" (the interactive form
# needs a terminal and refused over SSH, 2026-12-06), the passphrase on stdin from the Keychain, then --active must
# confirm it. The reboot proof below then boots with nothing typed.
if [[ ${ISOVM_PASSWORDLESS:-1} == 1 ]]; then
  secret_load $litem || die "could not read $litem"
  print -rn -- "${(P)litem}" | ${SA[@]} 'sudo -n omarchy-setup-security-passwordless-login __enable always >/dev/null 2>&1'
  unset $litem
  ${SA[@]} 'sudo -n omarchy-setup-security-passwordless-login --active >/dev/null 2>&1' || die "passwordless boot did not turn on"
  log "passwordless boot on (always): the VM boots without the passphrase"
fi

# 9. Prove a reboot: a clean one through XAPI (the guest agent), a new boot id, the disk unlocked again (typed here
# unless passwordless login is on), XAPI reporting the address itself.
b1=$(${SA[@]} 'cat /proc/sys/kernel/random/boot_id') || die "could not read the boot id"
$SSH "xe vm-reboot uuid=$vm" || die "clean reboot failed"
if [[ ${ISOVM_PASSWORDLESS:-1} == 1 ]]; then sleep 30; else ip_was=$ip; unlock reboot || die "the disk did not unlock after the reboot"; [[ $ip == $ip_was ]] || die "the address changed across the reboot ($ip_was then $ip): pin it before use"; fi
b2=
for i in {1..36}; do b2=$(${SA[@]} 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null) && [[ -n $b2 ]] && break; sleep 5; done
[[ -n $b2 && $b2 != $b1 ]] || die "no new boot id after the reboot"
xip=
for i in {1..24}; do xip=$($SSH "xe vm-param-get uuid=$vm param-name=networks 2>/dev/null" | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}'); [[ -n $xip ]] && break; sleep 5; done
[[ $xip == $ip ]] || die "XAPI reports '$xip', the VM is at $ip"
os=$(${SA[@]} '. /etc/os-release; echo "$PRETTY_NAME"; uname -r' 2>/dev/null | tr '\n' ' ')
log "rebooted cleanly (new boot id), XAPI reports $xip; $os"

# 10. The desktop, for a person to judge (not a success criterion): one screenshot a minute after the boot.
sleep 60; shot desktop

# 11. The installer ISO is dropped by cleanup, on success and failure alike. On success it runs HERE, before the last
# line: the broker reads NEWVM_OK from the job's LAST line, so nothing may print after it (the trap then has nothing left).
cleanup; drop_iso=0 seed= seedname=
echo "NEWVM_OK $name $vm $ip $mac $citem"
