#!/bin/zsh
# vm-guest-op.sh: change the INSIDE of one agent-built VM, or (phase 10 stage 5, 2026-12-04) one long-lived guest
# that has the agent's own logged account (tag vmh-agent: the RHEL guest, the Xen Orchestra VM), as an owner-approved
# broker plan (2026-12-03).
#
# Usage: vm-guest-op.sh setup|exec <vm-name> <vm-uuid> <spec.json> [plan-id] [no-snapshot]
#   setup  the typed set-up (broker/guestops.ts checkSetup): users (sudo, password kept in the Keychain as
#          VMUSER_<VM>_<USER>, SSH keys, Rust), packages from the distribution's repositories, global npm packages,
#          services to enable and start. Every value is checked AGAIN here with the same rules.
#   exec   one shell command line, exactly as the owner approved it, as ops or root, in a directory, with a time limit.
#
# In order: the VM must be the one XO calls <vm-name> with <vm-uuid>, running, tagged agent-built, NOT sandbox or
# contained; the host answering at its address must report that uuid (the same identity check as patch-linux.sh, F28);
# then a snapshot through XO; then the work; then checks. The snapshot is deleted only when everything passed (the
# last line is VMSETUP_OK / VMEXEC_OK <vm>); on any failure it is kept and the last line is VMSETUP_FAILED /
# VMEXEC_FAILED <vm>: <reason>. Every message is one line, control characters as "?" (guest text cannot forge the
# last line, as in patch-linux.sh F20). Run by the broker as a job under the operation lock; by hand, wrap it in
# with-ops-lock.sh --vm <vm>.
set -u
emulate -L zsh
setopt pipefail
here=${0:A:h}
mode=${1:?usage: vm-guest-op.sh setup|exec <vm-name> <vm-uuid> <spec.json> [plan-id]}
vmname=${2:?vm name}; expect=${3:?vm uuid}; spec=${4:?spec file}; planid=${5:-by-hand}
[[ $planid =~ '^[A-Za-z0-9._:-]{1,50}$' ]] || { print -r -- "bad plan id"; exit 2; }
case $mode in setup) TOK=VMSETUP ;; exec) TOK=VMEXEC ;; *) print -r -- "unknown mode $mode"; exit 2 ;; esac
log() { local m="$*"; print -r -- "$(date +%T) $vmname: ${m//[[:cntrl:]]/?}"; }
die() { local m="$*"; print -r -- "${TOK}_FAILED $vmname: ${m//[[:cntrl:]]/?}"; exit 1; }
# meta <line>: a fact about this run for the broker's activity log (phase 10 stage 4), written to the side file the broker
# names in VMGOP_META (<plan>.meta, mode 600), NEVER read back from the job log: the job log also carries the guest's
# output, which could imitate any line. Lines: "route gate|legacy", "snapshot <uuid>|window", "snapshot-deleted",
# "snapshot-kept", "payload-sha256 <hex>". Without VMGOP_META (a run by hand) nothing is written.
meta() { [[ -n ${VMGOP_META:-} ]] || return 0; (umask 077; print -r -- "$*" >> $VMGOP_META); }
xo() { zsh $here/xo-api.sh "$@"; }
source $here/site.sh || { print -r -- "${TOK}_FAILED $vmname: site.conf not readable"; exit 1; }
# dom0 (xe), for the Xen Orchestra VM's own snapshot: XO cannot be trusted to snapshot and later delete a snapshot of
# itself when the change may restart it.
D() { ssh -o BatchMode=yes -o ConnectTimeout=8 -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 "$@"; }
[[ -r $spec ]] || die "spec file not readable"
jq -e 'type == "object"' $spec >/dev/null 2>&1 || die "spec file is not a JSON object"

# --- the VM: exactly one by this name, this uuid, running, agent-built, not a sandbox, not contained -----------------
vm=$(xo "vms?fields=uuid,name_label,mainIpAddress,tags,power_state" | jq -c --arg n $vmname '[.[] | select(.name_label == $n)]') || die "could not list VMs in XO"
[[ $(jq length <<< $vm) == 1 ]] || die "expected exactly one VM called $vmname in XO"
uuid=$(jq -r '.[0].uuid' <<< $vm); ip=$(jq -r '.[0].mainIpAddress // empty' <<< $vm)
[[ ${(L)uuid} == ${(L)expect} ]] || die "the VM called $vmname is not the one this plan was approved for (uuid $uuid, expected $expect): nothing done"
jq -e '.[0].tags | type == "array"' <<< $vm >/dev/null || die "could not read the VM's tags: nothing done"
jq -e '.[0].tags | (index("sandbox") or index("contained"))' <<< $vm >/dev/null && die "tagged sandbox or contained: nothing done"
# Agent-built, or a long-lived guest given the agent's account (vmh-agent), never the gateway (infra). Windows (stage 6,
# 2026-12-04): only with the agent's account (its gate, guest/vmh-agent-gate.ps1), only exec; the command is PowerShell.
built=0; jq -e '.[0].tags | index("agent-built")' <<< $vm >/dev/null && built=1
win=0; jq -e '.[0].tags | index("os:windows")' <<< $vm >/dev/null && { win=1; built=0; }
if (( ! built )); then
  jq -e '.[0].tags | index("vmh-agent")' <<< $vm >/dev/null || die "neither agent-built nor given the agent's account (vmh-agent): nothing done"
  jq -e '.[0].tags | index("infra")' <<< $vm >/dev/null && die "tagged infra: nothing done"
fi
(( win )) && [[ $mode == setup ]] && die "the typed set-up is for Linux; on Windows use exec with a PowerShell script: nothing done"
[[ $(jq -r '.[0].power_state' <<< $vm) == Running && -n $ip ]] || die "VM not running or no IP reported"
isxo=0; [[ $ip == $SITE_XO ]] && isxo=1

K=~/.ssh/vmh000_xcpng_ed25519
G=(ssh -o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR
   -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o StrictHostKeyChecking=yes
   -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$ip)
# R <seconds> <command>: run <command> on the guest as root through sudo, stopped after <seconds> (perl alarm: exit 142).
R() { perl -e 'alarm shift; exec @ARGV' $1 $G "sudo -n sh -c $(printf %q "$2")"; }
# Phase 10 (stage 2): a VM tagged vmh-agent is reached as the agent's OWN account through its forced command
# (guest/vmh-agent-gate): every request is a bash script on stdin, logged in the guest's journal with its SHA-256 before
# it runs. The admin key (ops) is the legacy route, used only for VMs not yet given the account (agent-access.sh).
if jq -e '.[0].tags | index("vmh-agent")' <<< $vm >/dev/null; then
  route=gate
  G=(ssh -o BatchMode=yes -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none -o LogLevel=ERROR
     -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes
     -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i ~/.ssh/vmh000_agent_ed25519 vmh-agent@$ip)
  R() { print -r -- "$2" | perl -e 'alarm shift; exec @ARGV' $1 $G "run-root probe-$planid"; }
else
  (( built )) || die "a long-lived guest is changed only through the agent's gate: nothing done"
  route=legacy
fi

# --- identity: the host at $ip must report THIS VM's uuid (copied from patch-linux.sh, F28; keep the two alike) ----
uuidre='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
vu=${(L)uuid}
[[ $vu =~ $uuidre ]] || die "XO gave no usable uuid for the VM"
vu_le="${vu[7,8]}${vu[5,6]}${vu[3,4]}${vu[1,2]}-${vu[12,13]}${vu[10,11]}-${vu[17,18]}${vu[15,16]}-${vu[20,36]}"
# Windows reports the SMBIOS UUID (Win32_ComputerSystemProduct), which Xen sets from the VM's uuid (either byte order
# is accepted below, as on Linux). Its output ends lines with CR LF: the loop strips all white space.
if (( win )); then ids=$(R 60 '(Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID'); rc=$?
else ids=$(R 60 'cat /sys/hypervisor/uuid /sys/class/dmi/id/product_uuid 2>/dev/null; true'); rc=$?; fi
(( rc == 255 )) && die "SSH to the guest at $ip failed"
(( rc == 0 )) || die "could not read the system UUID of the host at $ip (exit $rc)"
seen=() same=0
for l in ${(f)ids}; do
  l=${(L)l//[[:space:]]/}
  [[ $l =~ $uuidre ]] || continue
  (( ${seen[(Ie)$l]} )) || seen+=$l
  [[ $l == $vu || $l == $vu_le ]] && same=1
done
(( ${#seen} )) || die "could not read the system UUID of the host at $ip"
(( same )) || die "the host at $ip is not this VM (its uuid ${seen[*]}, XO's $uuid): nothing done"
if (( win )); then osid=windows
else osid=$(R 60 '. /etc/os-release; echo $ID') || die "could not read the guest's OS"; fi
log "identity checked (uuid $uuid, $osid; route $route); plan $planid"
# Azure Arc (the RHEL guest feeds Sentinel): its status before, compared after the work. An agent that was not Connected
# before does not fail the run; one that WAS and is not afterwards does (snapshot kept).
if (( win )); then
  # The Windows agent: azcmagent.exe in Program Files, the same "Agent Status : Connected" line (PowerShell through the gate).
  arc() { R 60 '$a = Join-Path $env:ProgramFiles "AzureConnectedMachineAgent\azcmagent.exe"; if (-not (Test-Path -LiteralPath $a)) { "none"; exit 0 }; $m = & $a show 2>$null | Select-String -Pattern "^Agent Status\s*:\s*(.*)$" | Select-Object -First 1; if ($m) { $m.Matches[0].Groups[1].Value.Trim() }' 2>/dev/null; }
else
  arc() { R 60 'command -v azcmagent >/dev/null 2>&1 || { echo none; exit 0; }; azcmagent show 2>/dev/null | sed -n "s/^Agent Status *: *//p" | head -1' 2>/dev/null; }
fi
arc0=$(arc); arc0=${arc0//[[:space:]]/}
[[ $arc0 == none || -z $arc0 ]] || log "Azure Arc agent before: $arc0"

# --- the second check of every value (the broker checked them first; this script trusts nothing it is given) --------
USER_RE='^[a-z_][a-z0-9_-]{0,31}$'
KEY_RE='^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|sk-ssh-ed25519@openssh\.com|ssh-rsa) [A-Za-z0-9+/]{40,}={0,2}( [A-Za-z0-9_.@:+-]{1,80})?$'   # ERE bounds stop at 255: the length is capped below
PKG_RE='^[a-z0-9][a-z0-9+._-]{0,99}$'
NPM_RE='^(@[a-z0-9][a-z0-9._-]{0,50}/)?[a-z0-9][a-z0-9._-]{0,100}$'
UNIT_RE='^[A-Za-z0-9][A-Za-z0-9@._-]{0,80}$'
reserved=(root ops bin daemon nobody sshd systemd-network dbus polkitd jump)
# q <value>: the value single-quoted for the guest's bash (the rules above allow no quote characters at all).
q() { print -rn -- "'$1'"; }
# qa <values…>: each value quoted with q, joined by spaces.
qa() { local o=() x; for x in "$@"; do o+=("$(q $x)"); done; print -rn -- ${(j: :)o}; }

if [[ $mode == setup ]]; then
  case $osid in arch) fam=pacman ;; rocky|rhel) fam=dnf ;; debian) fam=apt ;; *) die "set-up knows Rocky Linux, RHEL, Debian and Arch Linux, not '$osid'" ;; esac
  # The admin group: Debian's is sudo (its /etc/sudoers already lets it run anything with the user's password).
  [[ $fam == apt ]] && adm=sudo || adm=wheel
  pk=() np=() sv=()
  for x in ${(f)"$(jq -r '.packages // [] | .[]' $spec)"}; do [[ $x =~ $PKG_RE ]] || die "package '$x' not allowed"; pk+=$x; done
  for x in ${(f)"$(jq -r '.npm_global // [] | .[]' $spec)"}; do [[ $x =~ $NPM_RE ]] || die "npm package '$x' not allowed"; np+=$x; done
  for x in ${(f)"$(jq -r '.services // [] | .[]' $spec)"}; do [[ $x =~ $UNIT_RE ]] || die "unit '$x' not allowed"; sv+=$x; done
  source $here/secrets.sh
  nusers=$(jq '.users // [] | length' $spec)
  (( nusers <= 5 && ${#pk} <= 50 && ${#np} <= 20 && ${#sv} <= 10 )) || die "spec over its limits"
  anyrust=$(jq '[.users // [] | .[] | select(.rust == true)] | length' $spec)
  # The guest script, built from checked values only. Run as root with bash -e: the first failing step stops it.
  gs=(
    'set -euo pipefail'
    'export LC_ALL=C'
  )
  # 1. Packages first (users' Rust and npm need them). Arch: always a full -Syu (never a partial upgrade).
  extra=(); (( anyrust )) && { case $fam in pacman) extra+=(rustup base-devel) ;; apt) extra+=(rustc cargo) ;; *) extra+=(rust cargo) ;; esac; }
  (( ${#np} )) && extra+=(nodejs npm)
  allpk=(${(u)pk} ${(u)extra})
  if (( ${#allpk} )); then
    case $fam in
      pacman) gs+="pacman -Syu --noconfirm --needed $(qa $allpk)" ;;
      apt) gs+="export DEBIAN_FRONTEND=noninteractive; apt-get update -q; apt-get -y -q install $(qa $allpk)" ;;
      *) gs+="dnf -y install $(qa $allpk)" ;;
    esac
  fi
  (( ${#np} )) && gs+="npm install -g $(qa $np)"
  # 2. Users.
  # Passwords (review 2026-12-03): a password is made only for a user that does NOT exist yet (password: true), or when
  # reset_password is true. It is kept first as <item>_PENDING and moved to <item> only after the guest's shadow entry is
  # proven to hold its hash, so a failed or partial run never leaves the Keychain holding a password the VM never got.
  # A dry run makes no password at all and prints a placeholder instead of a hash.
  sudoers=0; pwitems=(); typeset -A pwval pwhash
  for (( i = 0; i < nusers; i++ )); do
    u=$(jq -r ".users[$i].name" $spec)
    [[ $u =~ $USER_RE ]] || die "user name '$u' not allowed"; (( ${reserved[(Ie)$u]} )) && die "user name '$u' is reserved"
    # An existing account is only extended if it is an ordinary user (uid 1000 or more): never a system account.
    gs+="if id $(q $u) >/dev/null 2>&1; then [ \"\$(id -u $(q $u))\" -ge 1000 ] || { echo 'refusing: $u is a system account' >&2; exit 3; }; else useradd -m -s /bin/bash $(q $u); fi"
    if [[ $(jq -r ".users[$i].sudo" $spec) == true ]]; then gs+="usermod -aG $adm $(q $u)"; [[ $adm == wheel ]] && sudoers=1; fi
    existed=$(R 60 "id -u $(q $u) 2>/dev/null || true")
    if [[ ( $(jq -r ".users[$i].password" $spec) == true && -z $existed ) || $(jq -r ".users[$i].reset_password" $spec) == true ]]; then
      # A fresh password; only its SHA-512 crypt hash goes to the guest (chpasswd -e).
      item="VMUSER_${(U)vmname//-/_}_${(U)u//-/_}"
      if [[ ${VMGOP_DRYRUN:-} == 1 ]]; then hash='<hash made at the real run>'
      else
        pw=$(secret_new); print -rn -- "$pw" | secret_put ${item}_PENDING || die "could not store ${item}_PENDING in the Keychain"
        hash=$(print -r -- "$pw" | openssl passwd -6 -stdin)
        [[ $hash == '$6$'* ]] || die "could not hash the password for $u"
        pwval[$item]=$pw pwhash[$item]=$u; unset pw
      fi
      gs+="printf '%s:%s\\n' $(q $u) $(q $hash) | chpasswd -e"; pwitems+=$item
    elif [[ -n $existed && $(jq -r ".users[$i].password" $spec) == true ]]; then log "user $u exists already: its password is left as it is (reset_password was not asked)"
    fi
    keys=()
    for k in ${(f)"$(jq -r ".users[$i].ssh_keys // [] | .[]" $spec)"}; do [[ $k =~ $KEY_RE && ${#k} -le 1300 ]] || die "an SSH key for $u is not allowed"; keys+=$k; done
    if (( ${#keys} )); then
      gs+="install -d -m 700 -o $(q $u) -g $(q $u) /home/$(q $u)/.ssh"
      for k in $keys; do gs+="grep -qxF $(q $k) /home/$(q $u)/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' $(q $k) >> /home/$(q $u)/.ssh/authorized_keys"; done
      gs+="chown $(q $u):$(q $u) /home/$(q $u)/.ssh/authorized_keys; chmod 600 /home/$(q $u)/.ssh/authorized_keys"
      # SELinux (RHEL, Rocky): the key file must carry ssh_home_t or sshd will not read it.
      gs+="if command -v restorecon >/dev/null 2>&1; then restorecon -R /home/$(q $u)/.ssh; fi"
    fi
    if [[ $(jq -r ".users[$i].rust" $spec) == true && $fam == pacman ]]; then gs+="sudo -u $(q $u) -H rustup default stable"; fi
  done
  # sudo for wheel WITH a password (Arch ships the wheel line commented out; Rocky has it on already: harmless there).
  (( sudoers )) && gs+="printf '%s\\n' '# vmh000 vm_setup: members of wheel may run any command after giving their own password.' '%wheel ALL=(ALL:ALL) ALL' > /etc/sudoers.d/20-wheel; chmod 440 /etc/sudoers.d/20-wheel; visudo -cf /etc/sudoers.d/20-wheel"
  # 3. Services.
  for x in $sv; do gs+="systemctl enable --now $(q $x)"; done
  gs+='echo GUEST_STEPS_DONE'
fi

meta "route $route"

# VMGOP_DRYRUN=1 (by hand only; the broker never sets it): print what would run on the guest and stop here, after the
# identity check and before any snapshot or change. It stores nothing in the Keychain and prints no password hash.
if [[ ${VMGOP_DRYRUN:-} == 1 ]]; then
  if [[ $mode == setup ]]; then print -rl -- "--- guest script (dry run) ---" $gs; else print -rl -- "--- command (dry run) ---" "$(jq -r .command $spec)"; fi
  print -r -- "DRYRUN $vmname"; exit 0
fi

# --- snapshot, then the work ----------------------------------------------------------------------------------------
# Inside a delegated window (6th argument "no-snapshot", passed by the broker only for a plan the window approved) the
# window's own snapshot, taken when it opened, is the undo for every action in it: none is taken per action.
if [[ ${6:-} == no-snapshot ]]; then
  snapid=; log "inside a delegated window: the window's snapshot covers this action"; meta "snapshot window"
  fail() { die "$* (inside a window: its snapshot is the undo)"; }
else
  snapname="pre ${mode} ${planid} $(date +%F)"
  if (( isxo )); then
    snapid=$(D "xe vm-snapshot uuid=$uuid new-name-label=$(printf %q "$snapname")" | tr -d '[:space:]')
  else
    snapid=$(xo "vms/$uuid/actions/snapshot?sync=true" -X POST -H 'Content-Type: application/json' -d "$(jq -cn --arg n $snapname '{name_label: $n}')" |
             jq -r 'if type == "object" then .id else . end' | sed 's#.*/##')
  fi
  [[ $snapid =~ '^[0-9a-f-]{36}$' ]] || die "snapshot failed: nothing done"
  log "snapshot '$snapname' $snapid"; meta "snapshot $snapid"
  fail() { meta snapshot-kept; die "$* (snapshot $snapid kept)"; }
fi

if [[ $mode == setup ]]; then
  # One bash run on the guest; its output goes to this job's log, flattened line by line (guest text).
  # The payload's SHA-256, as the gate computes it on the guest (print adds one line feed: the gate hashes exactly that),
  # so the broker's activity log and the guest's journal can be matched.
  psum=$(print -r -- ${(F)gs} | shasum -a 256 | cut -d' ' -f1); log "payload sha256 $psum"; meta "payload-sha256 $psum"
  if [[ $route == gate ]]; then out=$(print -r -- ${(F)gs} | perl -e 'alarm shift; exec @ARGV' 7200 $G "run-root $planid" 2>&1); rc=$?
  else out=$(print -r -- ${(F)gs} | perl -e 'alarm shift; exec @ARGV' 7200 $G 'sudo -n bash -s' 2>&1); rc=$?; fi
  for l in ${(f)out}; do log "guest: $l"; done
  (( rc == 0 )) && [[ $out == *GUEST_STEPS_DONE* ]] || fail "the set-up stopped (exit $rc)"
  # Checks: every user exists with its groups; every service is active; every package is installed.
  for (( i = 0; i < nusers; i++ )); do
    u=$(jq -r ".users[$i].name" $spec)
    R 60 "id $(q $u)" >/dev/null || fail "user $u missing after the set-up"
    if [[ $(jq -r ".users[$i].sudo" $spec) == true ]]; then R 60 "id -nG $(q $u) | tr ' ' '\\n' | grep -qx $adm" || fail "user $u is not in $adm"; fi
  done
  for x in $sv; do R 60 "systemctl is-active --quiet $(q $x)" || fail "service $x is not active"; done
  if (( ${#pk} )); then
    case $fam in
      pacman) R 120 "pacman -Q $(qa $pk) >/dev/null" || fail "a package is not installed" ;;
      # Each package on its own: an unknown name prints nothing on stdout, which a single grep over all would pass.
      apt) R 120 "for p in $(qa $pk); do dpkg-query -W -f='\${Status}' \"\$p\" 2>/dev/null | grep -qx 'install ok installed' || exit 1; done" || fail "a package is not installed" ;;
      *) R 120 "rpm -q --whatprovides $(qa $pk) >/dev/null" || fail "a package is not installed" ;;
    esac
  fi
  # Promote each pending password only once the guest holds its hash.
  for item in ${(k)pwval}; do
    u=${pwhash[$item]}
    h=$(R 60 "getent shadow $(q $u) | cut -d: -f2")
    [[ -n $h && $(print -r -- "${pwval[$item]}" | openssl passwd -6 -salt "$(print -r -- $h | cut -d'$' -f3)" -stdin) == $h ]] || fail "the password for $u did not reach the guest (${item}_PENDING kept in the Keychain)"
    print -rn -- "${pwval[$item]}" | secret_put $item || fail "could not store $item in the Keychain (${item}_PENDING kept)"
    security delete-generic-password -s $VMH_SERVICE -a ${item}_PENDING >/dev/null 2>&1
  done
  unset pwval
  (( ${#pwitems} )) && log "passwords stored in the Keychain: ${pwitems[*]}"
  if [[ $fam == pacman ]]; then
    newk=$(R 60 "pacman -Q linux | awk '{print \$2}'"); runk=$(R 60 'uname -r | sed s/-arch/.arch/')
    [[ $newk == $runk ]] || log "NOTE: the kernel was updated ($runk running, $newk installed): reboot it when convenient (vm_clean_reboot)"
  fi
else
  as=$(jq -r '.as' $spec); cwd=$(jq -r '.cwd' $spec); tmin=$(jq -r '.timeout_min' $spec); cmd=$(jq -r '.command' $spec)
  [[ $as == root || $as == ops ]] || fail "as: root or ops"
  [[ $tmin == <1-120> ]] || fail "timeout_min out of range"
  if (( win )); then
    # The same rule as the broker's WIN_CWD_RE: a drive path, no spaces, quotes, wildcards, redirection or control characters.
    [[ $as == root && $cwd =~ '^[A-Za-z]:\\[^"*?<>|[:space:][:cntrl:]'"'"']*$' ]] || fail "Windows: as root, cwd a drive path without spaces or quotes"
  else
    [[ $cwd == /* && $cwd != *[[:cntrl:]]* ]] || fail "cwd not allowed"
  fi
  # The command goes to the guest on STDIN, exactly as approved, never through another layer of quoting.
  # The whole command is read from stdin FIRST, then run with stdin from /dev/null (review 2026-12-03): with `bash -s` a
  # line that reads stdin (a prompt, read, a nested ssh) would swallow the lines after it, so what ran would differ from
  # what was approved.
  inner="cd \"\$1\" && c=\$(cat) && exec bash -c \"\$c\" </dev/null"
  if [[ $as == root ]]; then remote="sudo -n bash -c '$inner' _ $(printf %q $cwd)"
  else remote="bash -c '$inner' _ $(printf %q $cwd)"; fi
  log "running as $as in $cwd, limit $tmin min"
  if [[ $route == gate ]]; then
    # The gate reads the whole command before running it with stdin from /dev/null; "as ops" means the agent's own
    # account there (run-user), which can also become root: treat it as root, as the approval card says.
    [[ $cwd != *[[:space:]]* ]] || fail "cwd with spaces cannot go through the gate"
    [[ $as == root ]] && gv=run-root || gv=run-user
    # "As ops" goes through the gate as the agent's own account, which cannot enter ops's home (mode 700): the default
    # directory /home/ops then means the agent's own home (the gate's default). Seen live 2026-12-04: exit 126.
    [[ $gv == run-user && $cwd == /home/ops ]] && cwd=
    # Windows: the command is a PowerShell script, run by the gate in a new powershell.exe with an empty stdin.
    psum=$(print -r -- $cmd | shasum -a 256 | cut -d' ' -f1); log "payload sha256 $psum"; meta "payload-sha256 $psum"
    out=$(print -r -- $cmd | perl -e 'alarm shift; exec @ARGV' $(( tmin * 60 )) $G "$gv $planid${cwd:+ $cwd}" 2>&1); rc=$?
  else
    out=$(print -r -- $cmd | perl -e 'alarm shift; exec @ARGV' $(( tmin * 60 )) $G $remote 2>&1); rc=$?
  fi
  for l in ${(f)out}; do log "out: $l"; done
  (( rc == 142 )) && fail "stopped by its time limit ($tmin min)"
  (( rc == 0 )) || fail "the command exited $rc"
fi

# After the work: Xen Orchestra must answer again (up to 5 min: a change may restart xo-server), and an Azure Arc agent
# that was Connected must still be (up to 2 min for it to reconnect).
if (( isxo )); then
  for (( t = 0; t < 30; t++ )); do xo 'hosts?fields=name_label' -o /dev/null 2>/dev/null && break; sleep 10; done
  (( t < 30 )) || fail "Xen Orchestra does not answer after the change"
  log "Xen Orchestra answers"
fi
if [[ $arc0 == Connected ]]; then
  for (( t = 0; t < 12; t++ )); do a1=$(arc); a1=${a1//[[:space:]]/}; [[ $a1 == Connected ]] && break; sleep 10; done
  [[ $a1 == Connected ]] || fail "the Azure Arc agent is no longer Connected ($a1)"
  log "Azure Arc agent after: Connected"
fi
if [[ -n $snapid ]]; then
  if (( isxo )); then D "xe snapshot-uninstall snapshot-uuid=$snapid force=true" >/dev/null && ok=1 || ok=0
  else xo "vm-snapshots/$snapid" -X DELETE -o /dev/null && ok=1 || ok=0; fi
  (( ok )) && { log "snapshot deleted"; meta snapshot-deleted; } || { log "WARNING: could not delete snapshot $snapid"; meta snapshot-kept; }
fi
print -r -- "${TOK}_OK $vmname"
