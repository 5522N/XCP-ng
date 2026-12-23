#!/bin/zsh
# sbx-template.sh: sandbox TEMPLATES (phase 11, PHASE11.md): a profile installed once, so a new sandbox is a
# copy-on-write clone of its disk (new-vm.sh … sandbox <owner> <profile>) instead of an image write plus installs.
#
#   sbx-template.sh build <profile> <distro> [diskGiB]   (under the ops lock: with-ops-lock.sh --vm <name> … -- …)
#   sbx-template.sh list                                   templates with profile, distro, build time and age
#
# build: (1) an ordinary sandbox build by new-vm.sh (owner SBX_TEMPLATE_OWNER, default "harness"; every F17/F22/F31 step:
# verified image, Mac-made host key, VIF locked before first boot, full first-boot upgrade) with NEWVM_TEMPLATE_BUILD=1,
# which installs the profile from sandbox-profiles.json, runs its checks and stops before the "clean" snapshot;
# (2) generalised over SSH: cloud-init cleaned (its logs, seed, generated config and the machine id), every SSH host key,
# the ops user's keys, the sandbox CA trust and principal file (a clone gets its own owner's), the upgrade marker, caches,
# histories and logs removed, free space trimmed; (3) on dom0: shut down, its network interface destroyed (a template
# is on no network), its sandbox tags removed (no quota, no guard, no inventory), tagged sbx-template / profile:<p>,
# other-config vmh000-sbx-template=true, -profile, -distro, -built, and marked a template (is-a-template: it can never
# be started by mistake). Prints TEMPLATE_OK <uuid> <name> <built>.
# Templates are never deleted here: an old one is listed for the owner's OK (destroying needs it, every time).
# The disk size is the smallest a clone can have (new-vm-dom0.sh grows the clone; it never shrinks). Default 12 GiB.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/sbx-lib.sh
K=~/.ssh/vmh000_xcpng_ed25519 SK=~/.ssh/vmh000_sandbox_ed25519
SSH=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
die() { echo "TEMPLATE_FAILED $*"; exit 1; }
log() { echo "$(date +%T) sbx-template: $*"; }

case ${1:-} in
list)
  $SSH 'bash -s' <<'DOM0' | grep -v '^\*\*'
for t in $(xe template-list other-config:vmh000-sbx-template=true --minimal | tr , ' '); do
  g() { xe template-param-get uuid=$t param-name=other-config param-key=$1 2>/dev/null; }
  v=$(xe vbd-list vm-uuid=$t type=Disk params=vdi-uuid --minimal)
  echo "TEMPLATE $t $(xe template-param-get uuid=$t param-name=name-label) profile=$(g vmh000-sbx-profile) distro=$(g vmh000-sbx-distro) built=$(g vmh000-sbx-built) disk_gib=$(( $(xe vdi-param-get uuid=$v param-name=virtual-size) / 1073741824 ))"
done
echo LIST_DONE
DOM0
  ;;
build)
  profile=${2:?usage: sbx-template.sh build <profile> <distro> [diskGiB]} distro=${3:?distro} disk=${4:-12}
  owner=${SBX_TEMPLATE_OWNER:-harness}
  [[ $profile =~ '^[a-z][a-z0-9-]{1,30}$' && $distro =~ '^(rocky9|rocky10|arch|ubuntu2404)$' && $disk =~ '^[0-9]+$' ]] && (( disk >= 10 && disk <= 64 )) || die "bad arguments"
  # The name may be given (SBX_TEMPLATE_NAME) so the caller can name it to the ops lock (--vm) and the guard beforehand.
  name=${SBX_TEMPLATE_NAME:-$(sbx_template_name $profile $distro $(date +%y%m%d%H%M))}
  [[ $name =~ '^tpl-[a-z0-9-]{1,27}[a-z0-9]$' ]] || die "template name must be tpl-<lower-case letters, digits, dashes>, at most 32 characters"
  log "building $name (profile $profile, $distro, $disk GiB) as owner $owner"
  out=$(NEWVM_TEMPLATE_BUILD=1 zsh $here/new-vm.sh $distro $name 2 4 $disk sandbox $owner $profile 2>&1); rc=$?
  print -r -- "$out" | sed 's/^/  /'
  last=${out##*$'\n'}
  (( rc == 0 )) && [[ $last == NEWVM_OK\ $name\ * ]] || die "new-vm.sh failed for $name (left as it is for a look)"
  read -r _ _ vm ip _ <<< "$last"
  [[ $vm =~ '^[0-9a-f-]{36}$' && $ip =~ '^[0-9.]+$' ]] || die "unexpected NEWVM_OK line"
  G=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $SK
     -o "ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $SK jump@${SITE_AGW}" ops@$ip)
  gout=$($G 'sudo bash -s' <<'GEN' 2>&1
set -u
# Generalise: nothing that identifies this VM or trusts anyone may reach a clone (each clone's seed brings its own).
cloud-init clean --logs --seed --machine-id -c all
rm -f /etc/ssh/ssh_host_* /var/lib/vmh000-firstboot-upgrade.ok /home/ops/.ssh/authorized_keys
rm -f /etc/ssh/sshd_config.d/40-vmh000-sbx-ca.conf /etc/ssh/vmh000_sbx_ca.pub; rm -rf /etc/ssh/vmh000_principals
rm -f /etc/netplan/50-cloud-init.yaml   # Ubuntu: it names this VM's MAC (cloud-init clean -c removes it too); each clone writes its own
if command -v dnf >/dev/null; then dnf -q clean all; elif command -v apt-get >/dev/null; then apt-get clean; rm -rf /var/lib/apt/lists/*; else pacman -Scc --noconfirm >/dev/null 2>&1 || true; fi
rm -rf /root/.bash_history /home/ops/.bash_history /root/.npm /home/ops/.npm /root/.cache /home/ops/.cache /var/tmp/* /tmp/* 2>/dev/null
journalctl --rotate >/dev/null 2>&1; journalctl --vacuum-time=1s >/dev/null 2>&1
truncate -s 0 /etc/machine-id 2>/dev/null || true
fstrim -a >/dev/null 2>&1 || true; sync
echo GENERALISED_OK
GEN
)
  print -r -- "$gout" | tail -2 | sed 's/^/  guest: /'
  [[ $gout == *GENERALISED_OK* ]] || die "generalising $name failed (VM $vm left running)"
  out=$($SSH "$(sbx_remote_cmd $vm $profile $distro "$(date -u +%Y-%m-%dT%H:%MZ)")" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
vm=$1 profile=$2 distro=$3 built=$4
xe vm-shutdown uuid=$vm || { echo "TFAIL shutdown"; exit 1; }
for v in $(xe vif-list vm-uuid=$vm --minimal | tr , ' '); do xe vif-destroy uuid=$v || { echo "TFAIL vif-destroy"; exit 1; }; done
for t in $(xe vm-param-get uuid=$vm param-name=tags | tr -d ' ' | tr , ' '); do
  case $t in sandbox|owner:*|no-auto-patch|hostkey-ed25519:*|created:*|profile:*|tpl-built:*|expires:*) xe vm-param-remove uuid=$vm param-name=tags param-key=$t ;; esac
done
xe vm-param-add uuid=$vm param-name=tags param-key=sbx-template && xe vm-param-add uuid=$vm param-name=tags param-key=profile:$profile || { echo "TFAIL tags"; exit 1; }
xe vm-param-set uuid=$vm other-config:vmh000-sbx-template=true other-config:vmh000-sbx-profile=$profile other-config:vmh000-sbx-distro=$distro other-config:vmh000-sbx-built=$built || { echo "TFAIL other-config"; exit 1; }
xe vm-param-set uuid=$vm name-description="sandbox template: profile $profile on $distro, built $built by sbx-template.sh (clone source for new-vm.sh; never start it)" || true
xe vm-param-set uuid=$vm is-a-template=true || { echo "TFAIL is-a-template"; exit 1; }
[ "$(xe template-param-get uuid=$vm param-name=other-config param-key=vmh000-sbx-template)" = true ] && [ -z "$(xe vif-list vm-uuid=$vm --minimal)" ] || { echo "TFAIL read-back"; exit 1; }
echo "TDONE $built"
DOM0
)
  [[ ${out##*$'\n'} == TDONE\ * ]] || die "dom0 step for $name: ${out[1,300]}"
  built=${${out##*$'\n'}#TDONE }
  # The template's old address is free again: drop its pinned host key on the Mac (its keys are gone anyway).
  ssh-keygen -R "$ip" -f ~/.ssh/known_hosts_vmh000 >/dev/null 2>&1
  echo "TEMPLATE_OK $vm $name $built"
  ;;
*) echo "usage: sbx-template.sh build <profile> <distro> [diskGiB] | list"; exit 2 ;;
esac
