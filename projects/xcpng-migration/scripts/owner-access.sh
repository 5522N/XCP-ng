#!/bin/zsh
# owner-access.sh: the owner's own account on the lab VMs (phase 10, projects/management-agent/PHASE10.md, stage 1).
#
#   owner-access.sh ssh-entry <vm> <address>   add or replace the VM's block in ~/.ssh/vmh000_hosts.conf (included
#                                              by ~/.ssh/config), so `ssh <vm>` logs in as the owner with the owner's
#                                              key and the host key pinned in ~/.ssh/known_hosts_vmh000
#   owner-access.sh retrofit <vm>              give an EXISTING agent-built VM the owner's account, exactly as
#                                              new-vm.sh makes it at build time: user $SITE_OWNER_USER in wheel, sudo
#                                              WITH a password (made only if the user is new; Keychain item
#                                              VMUSER_<VM>_<USER>), the key ~/.ssh/vmh000_owner_ed25519.pub; then
#                                              the SSH entry. It runs through vm-guest-op.sh setup (identity check,
#                                              snapshot first, deleted only on success). Run it under the ops lock:
#                                              with-ops-lock.sh --vm <vm> "<what>" -- zsh owner-access.sh retrofit <vm>
#
# The user name comes from site.conf (SITE_OWNER_USER) and is never written in a tracked file (the pre-commit hook
# refuses every site.conf value there).
set -u
emulate -L zsh
here=${0:A:h}
source $here/site.sh || exit 1
OKEY=~/.ssh/vmh000_owner_ed25519
HOSTS=~/.ssh/vmh000_hosts.conf
[[ -n ${SITE_OWNER_USER:-} ]] || { print -u2 "owner-access.sh: SITE_OWNER_USER is not set in site.conf"; exit 1; }

# ssh_entry <vm> <address>: write (or replace) one Host block. A VM name is 3-32 of [a-z0-9-] (new-vm.sh's rule), so
# it is safe as a Host pattern (no wildcards, no spaces); the address must be four dotted numbers.
ssh_entry() {
  local vm=$1 ip=$2 tmp
  # 1-32 of [a-z0-9-], starting with a letter, not ending with a dash (the Xen Orchestra VM's two-letter name included).
  [[ $vm =~ '^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$' ]] || { print -u2 "owner-access.sh: bad VM name $vm"; return 1; }
  [[ $ip =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] || { print -u2 "owner-access.sh: bad address $ip"; return 1; }
  [[ -e $HOSTS ]] || { print -r -- "# vmh000_hosts.conf: the owner's SSH entries for the lab VMs (written by owner-access.sh)." > $HOSTS; chmod 600 $HOSTS; }
  tmp=$(mktemp "$HOSTS.XXXXXX") || return 1
  # Drop the VM's old block: from its "Host <vm>" line to the next blank line or Host line.
  awk -v h="Host $vm" '$0 == h {skip=1; next} skip && (/^Host / || /^$/) {skip=0} !skip' $HOSTS > $tmp
  print -r -- "
Host $vm
    HostName $ip
    User $SITE_OWNER_USER
    IdentityFile $OKEY
    IdentitiesOnly yes
    UserKnownHostsFile ~/.ssh/known_hosts_vmh000" >> $tmp
  chmod 600 $tmp && \mv -f $tmp $HOSTS
  grep -q '^Include ~/.ssh/vmh000_hosts.conf' ~/.ssh/config 2>/dev/null ||
    print -u2 "owner-access.sh: NOTE: ~/.ssh/config does not include $HOSTS; add 'Include ~/.ssh/vmh000_hosts.conf' at its top"
  print -r -- "ssh entry for $vm ($ip) written"
}

case ${1:-} in
  ssh-entry) ssh_entry ${2:?vm} ${3:?address} ;;
  retrofit)
    vm=${2:?vm}
    [[ -r $OKEY.pub ]] || { print -u2 "owner-access.sh: no owner key $OKEY.pub"; exit 1; }
    info=$(zsh $here/xo-api.sh "vms?fields=uuid,name_label,mainIpAddress" | jq -c --arg n $vm '[.[] | select(.name_label == $n)]')
    [[ $(jq length <<< $info) == 1 ]] || { print -u2 "owner-access.sh: expected exactly one VM called $vm"; exit 1; }
    uuid=$(jq -r '.[0].uuid' <<< $info); ip=$(jq -r '.[0].mainIpAddress // empty' <<< $info)
    spec=$(mktemp "${TMPDIR:-/tmp}/owner-access.XXXXXX") || exit 1
    trap 'command rm -f -- $spec' EXIT
    jq -n --arg u $SITE_OWNER_USER --arg k "$(<$OKEY.pub)" \
      '{users: [{name: $u, sudo: true, password: true, reset_password: false, ssh_keys: [$k], rust: false}], packages: [], npm_global: [], services: []}' > $spec
    zsh $here/vm-guest-op.sh setup $vm $uuid $spec owner-access || exit 1
    ssh_entry $vm $ip
    ;;
  *) print -u2 "usage: owner-access.sh ssh-entry <vm> <address> | retrofit <vm>"; exit 2 ;;
esac
