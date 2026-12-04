#!/bin/zsh
# agent-access.sh: the management agent's OWN account on the lab VMs (phase 10, PHASE10.md stage 2).
#
#   agent-access.sh key            make the agent's key ~/.ssh/vmh000_agent_ed25519 if it is missing (used only by the
#                                  broker's guest jobs, scripts/vm-guest-op.sh; Claude Code keeps the admin key)
#   agent-access.sh line           print the authorized_keys line for vmh-agent (restrict, the forced command, and
#                                  from="<SITE_MAC_ADDR>" once the Mac's address is reserved and set in site.conf)
#   agent-access.sh install <vm>   give an EXISTING Linux VM the account: user vmh-agent (no password, login only by
#                                  that key), the gate /usr/local/sbin/vmh-agent-gate (guest/vmh-agent-gate), sudo
#                                  without password for vmh-agent (it acts for the owner); then prove the route from
#                                  this Mac (the gate answers, runs as root, writes the journal) and tag the VM
#                                  "vmh-agent", which tells vm-guest-op.sh to use it. Snapshot first, deleted on success.
#                                  Under the ops lock: with-ops-lock.sh --vm <vm> "<what>" -- zsh agent-access.sh install <vm>
#
# Reaches an existing VM over the ADMIN route it already has: ops (agent-built), root (migrated Linux guests) or
# xoadmin (xo), as the broker's guestSshArgs does. Windows (stage 6) goes through agent-access-win.zsh (Administrator).
set -u
emulate -L zsh
here=${0:A:h}
source $here/site.sh || exit 1
AKEY=~/.ssh/vmh000_agent_ed25519
GATE=$here/../guest/vmh-agent-gate
xo() { zsh $here/xo-api.sh "$@"; }

line() {
  [[ -r $AKEY.pub ]] || { print -u2 "agent-access.sh: no agent key $AKEY.pub (run: agent-access.sh key)"; return 1; }
  local opts='restrict,command="/usr/local/sbin/vmh-agent-gate"'
  [[ -n ${SITE_MAC_ADDR:-} ]] && opts="restrict,from=\"$SITE_MAC_ADDR\",command=\"/usr/local/sbin/vmh-agent-gate\""
  print -r -- "$opts $(<$AKEY.pub)"
}

case ${1:-} in
  key)
    [[ -e $AKEY ]] && { print -r -- "agent key exists: $(ssh-keygen -lf $AKEY.pub)"; exit 0; }
    ssh-keygen -q -t ed25519 -N '' -C 'vmh-agent@vmh000-broker' -f $AKEY && print -r -- "agent key made: $(ssh-keygen -lf $AKEY.pub)" ;;
  line) line ;;
  install)
    vm=${2:?vm}
    [[ -r $GATE ]] || { print -u2 "agent-access.sh: gate script missing: $GATE"; exit 1; }
    info=$(xo "vms?fields=uuid,name_label,mainIpAddress,tags,power_state" | jq -c --arg n $vm '[.[] | select(.name_label == $n)]')
    [[ $(jq length <<< $info) == 1 ]] || { print -u2 "agent-access.sh: expected exactly one VM called $vm"; exit 1; }
    uuid=$(jq -r '.[0].uuid' <<< $info); ip=$(jq -r '.[0].mainIpAddress // empty' <<< $info)
    jq -e '.[0].tags | (index("sandbox") or index("contained"))' <<< $info >/dev/null && { print -u2 "agent-access.sh: $vm is a sandbox or contained: not this script"; exit 1; }
    [[ $(jq -r '.[0].power_state' <<< $info) == Running && -n $ip ]] || { print -u2 "agent-access.sh: $vm not running or no address"; exit 1; }
    # Windows (stage 6, 2026-12-04): its own steps (shared admin keys file, PowerShell gate, dead-man rollback).
    if jq -e '.[0].tags | index("os:windows")' <<< $info >/dev/null; then source $here/agent-access-win.zsh; fi
    kl=$(line) || exit 1
    # The admin route this VM already has (as broker.ts guestSshArgs).
    # KH: agent-built VMs have their host keys in known_hosts_vmh000; the migrated guests and xo in the default file.
    KH=()
    if jq -e '.[0].tags | index("agent-built")' <<< $info >/dev/null; then KH=(-o UserKnownHostsFile=$HOME/.ssh/known_hosts_vmh000); auser=ops
    elif [[ $ip == $SITE_XO ]]; then auser=xoadmin
    else auser=root; fi
    # LogLevel=ERROR: an older guest sshd makes this client print a post-quantum key-exchange WARNING on stderr, which
    # would be read as part of the answer (seen on the RHEL guest, 2026-12-04).
    A=(ssh -o BatchMode=yes -o LogLevel=ERROR -o StrictHostKeyChecking=yes $KH -i ~/.ssh/vmh000_xcpng_ed25519 $auser@$ip)
    # Stage 5: the broker's guest jobs (vm-guest-op.sh) check host keys against known_hosts_vmh000 only. A migrated guest's
    # or xo's key is in the default file (already verified there): copy its entry across once, never a key seen fresh.
    if (( ! ${#KH} )); then
      if ! ssh-keygen -F $ip -f ~/.ssh/known_hosts_vmh000 >/dev/null 2>&1; then
        ent=$(ssh-keygen -F $ip 2>/dev/null | grep -v '^#')
        [[ -n $ent ]] || { print -u2 "agent-access.sh: no verified host key for $ip in ~/.ssh/known_hosts: nothing done"; exit 1; }
        print -r -- $ent >> ~/.ssh/known_hosts_vmh000 && print -r -- "$(date +%T) $vm: host key entry copied to known_hosts_vmh000"
      fi
    fi
    G=(ssh -o BatchMode=yes -o LogLevel=ERROR -o StrictHostKeyChecking=yes $KH -o IdentitiesOnly=yes -i $AKEY vmh-agent@$ip)
    snapid=$(xo "vms/$uuid/actions/snapshot?sync=true" -X POST -H 'Content-Type: application/json' -d "$(jq -cn --arg n "pre agent-access $(date +%F)" '{name_label: $n}')" | jq -r 'if type == "object" then .id else . end' | sed 's#.*/##')
    [[ $snapid =~ '^[0-9a-f-]{36}$' ]] || { print -u2 "agent-access.sh: snapshot failed: nothing done"; exit 1; }
    print -r -- "$(date +%T) $vm: snapshot $snapid"
    # The guest steps, as root (sudo is a no-op for root). The gate travels base64-encoded, the key line single-quoted
    # (it holds double quotes but no single quote).
    g64=$(base64 < $GATE | tr -d '\n')
    payload="set -euo pipefail
id vmh-agent >/dev/null 2>&1 || useradd -m -s /bin/bash -c 'management agent (phase 10)' vmh-agent
passwd -l vmh-agent >/dev/null
printf '%s' '$g64' | base64 -d > /usr/local/sbin/vmh-agent-gate.new
chown root:root /usr/local/sbin/vmh-agent-gate.new; chmod 0755 /usr/local/sbin/vmh-agent-gate.new
mv -f /usr/local/sbin/vmh-agent-gate.new /usr/local/sbin/vmh-agent-gate
printf '%s\n' '# vmh000 phase 10: the management agent acts for the owner (its key runs only through the gate).' 'Defaults:vmh-agent !requiretty' 'vmh-agent ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/30-vmh-agent
chmod 0440 /etc/sudoers.d/30-vmh-agent; visudo -cf /etc/sudoers.d/30-vmh-agent >/dev/null
install -d -m 700 -o vmh-agent -g vmh-agent /home/vmh-agent/.ssh
printf '%s\n' '$kl' > /home/vmh-agent/.ssh/authorized_keys
chown vmh-agent:vmh-agent /home/vmh-agent/.ssh/authorized_keys; chmod 600 /home/vmh-agent/.ssh/authorized_keys
command -v restorecon >/dev/null && restorecon -R /home/vmh-agent/.ssh /usr/local/sbin/vmh-agent-gate || true
echo AGENT_ACCOUNT_DONE"
    out=$(print -r -- $payload | $A 'sudo -n bash -s' 2>&1)
    [[ $out == *AGENT_ACCOUNT_DONE* ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the guest steps stopped (snapshot $snapid kept): ${${out//[[:cntrl:]]/?}[1,300]}"; exit 1; }
    # Prove the route from this Mac: the gate answers, runs as root, and its journal has this probe.
    ref=probe-$(date +%s)
    who=$(print -r -- 'id -un' | $G "run-root $ref" 2>&1)
    # The answer's LAST LINE (an array first: on a one-line string a nested ${…[-1]} takes the last character, 2026-12-04).
    wl=("${(@f)who}")
    [[ ${wl[-1]} == root ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the gate did not run the probe as root ('${who//[[:cntrl:]]/?}'; snapshot $snapid kept)"; exit 1; }
    j=$($A "sudo -n journalctl -t vmh-agent --since -10min -o cat" 2>/dev/null | grep -c "ref=$ref")
    (( j >= 2 )) || { print -r -- "AGENT_ACCESS_FAILED $vm: the journal does not show the probe $ref (snapshot $snapid kept)"; exit 1; }
    # A key that is NOT the agent's must not get in as vmh-agent, and the agent's key must not run anything but the gate.
    other=$(print -r -- 'id -un' | $G "id -un" 2>&1)
    [[ $other == *refused* ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the agent's key ran a request that is not the gate's ('${other//[[:cntrl:]]/?}'; snapshot $snapid kept)"; exit 1; }
    ssh -o BatchMode=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 "xe vm-param-add uuid=$uuid param-name=tags param-key=vmh-agent" || { print -r -- "AGENT_ACCESS_FAILED $vm: could not tag it vmh-agent (snapshot $snapid kept)"; exit 1; }
    xo "vm-snapshots/$snapid" -X DELETE -o /dev/null && print -r -- "$(date +%T) $vm: snapshot deleted"
    print -r -- "AGENT_ACCESS_OK $vm (gate answers as root, journal records it, other requests refused; tagged vmh-agent)" ;;
  *) print -u2 "usage: agent-access.sh key | line | install <vm>"; exit 2 ;;
esac
