#!/bin/zsh
# agent-gw-setup.sh: make the VM `agent-gw` the gateway of every sandbox owner network `agents-<owner>`
# (projects/management-agent, PHASE7.md, "Per-owner isolation"). Run on the Mac, after
# `new-vm.sh rocky10 agent-gw 1 1 10 <SITE_AGW>/24 <SITE_LAN_GW>`. Idempotent: agents-net.sh runs it after adding an owner
# network, and you run it again after changing the allow-list below.
#
# Owner networks and their NICs are made by agents-net.sh (one XCP-ng network per owner, one agent-gw NIC on each).
# NIC device d serves the subnet <SITE_SBX_PREFIX>.(d-1).0/24: gateway .1, DHCP .100-.199.
#
# It does, in order:
#   1. dom0: list agent-gw's NICs on networks called agents-* (owner, device, MAC);
#   2. in the guest (ssh ops@<SITE_AGW>, sudo), for each owner network: <SITE_SBX_PREFIX>.N.1/24 on its NIC (NetworkManager
#      connection agents-<owner>); IPv4 forwarding;
#      dnsmasq on those NICs ONLY: DHCP .100-.199 per subnet (router, DNS and NTP = the gateway's own address on
#      that subnet), no client hostnames in DNS, and DNS that answers ONLY allow-listed names (everything else gets
#      0.0.0.0); the service agw-dnsset reads dnsmasq's query log and adds (and refreshes) each IPv4 answer,
#      forwarded or cached, in the nftables set agw/allow4 (Rocky's dnsmasq is built without nftset), so a sandbox
#      can connect only to what an allowed name resolved to. The first SYN may race the set update by a few ms;
#      TCP's retransmit (1 s) then gets through. journald's rate limit is lifted for dnsmasq (a dropped log line
#      is a missing allow4 entry, for every owner), and the input chain caps DNS and DHCP per owner network
#      instead, so one sandbox's query flood cannot cut the other owners' allow-listed egress;
#      nftables, FAIL-CLOSED: every interface except the WAN NIC and lo is treated as a sandbox interface, so a NIC
#      hot-plugged before this script runs is already restricted. From a sandbox interface the gateway answers
#      only DNS, DHCP, NTP and ping on its OWN address in that subnet; forwarding accepts only packets whose source
#      is that interface's own subnet (no spoofing), drops every private and link-local range (the LAN, the host,
#      XO, the Mac AND every other owner's subnet), and allows the internet only to @allow4 on TCP 80/443, logged
#      per new connection; NAT out of the WAN NIC. The allow4 set is kept across re-runs (only the chains are
#      rewritten, in one transaction), so adding an owner does not cut other owners' allowed connections;
#      every logged rule is rate-limited PER SENDER (input interface and source MAC, F25 2026-12-02; see
#      agw-rules.bash), so one sandbox's flood cannot sample another sandbox's probes out of the log;
#      strict reverse-path filtering with martian logging (a spoofed source is dropped and logged by the kernel);
#      DHCP only by RESERVATION (dnsmasq "static" mode, F17/F22 2026-12-02): every sandbox VIF that XCP-ng has locked
#      to its MAC and ONE IPv4 address (locking-mode=locked, ipv4-allowed; new-vm.sh sets it at build time,
#      sbx-vif-lock.sh for older sandboxes) gets exactly that address, read from XAPI at every run; any other
#      machine on an owner network (an unlocked VIF) gets no lease at all;
#      chrony serves time to <SITE_SBX_PREFIX>.0.0/16;
#      user `jump` (no shell, no password) whose only key is the SANDBOX key, restricted to opening TCP 22 on
#      .100-.199 of the subnets in use, so `ssh -J jump@<SITE_AGW> ops@<SITE_SBX_PREFIX>.N.x` works and the key opens nothing else.
#   Services are restarted only when their configuration changed.
# Logs: `journalctl -k | grep agw-` on the gateway (prefixes agw-allow, agw-lan-drop, agw-spoof-drop, agw-drop,
# agw-in-drop).
# new-vm.sh runs this script after creating a sandbox's locked VIF and BEFORE starting the VM, so the reservation is in
# place for its first DHCP request; sbx-vif-lock.sh runs it after locking an older sandbox's VIF.
# Addresses (agent-gw, dom0, the upstream DNS, the sandbox prefix) come from site.conf; the guest-side script
# receives the prefix and the DNS server as arguments.
set -u
here=${0:A:h}
K=~/.ssh/vmh000_xcpng_ed25519
source $here/site.sh || exit 1
GW=$SITE_AGW
DOM0=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
G=(ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$GW)
SANDBOX_PUB=$(cat ~/.ssh/vmh000_sandbox_ed25519.pub) || { echo "no sandbox key (~/.ssh/vmh000_sandbox_ed25519.pub)"; exit 1; }
# Phase 11 (PHASE11.md): the sandbox CA's public half (sbx-ca.sh init). With it, the jump user gets one
# cert-authority line PER OWNER: a certificate for principal sbx-<owner> may open TCP 22 on that owner's subnet only.
# "-" (no CA yet): only the shared sandbox key line, as before.
CA_PUB=-
if [[ -r ~/.ssh/vmh000_sbx_ca.pub ]]; then
  CA_PUB=$(<~/.ssh/vmh000_sbx_ca.pub)
  [[ $CA_PUB =~ '^ssh-ed25519 [A-Za-z0-9+/]+=* ?[A-Za-z0-9_. ()-]*$' ]] || { echo "the sandbox CA key is not one ssh-ed25519 line"; exit 1; }
  CA_PUB=${CA_PUB%% *}' '${${CA_PUB#* }%% *}   # type and key only: the comment never reaches authorized_keys
fi
# The egress allow-list (owner's decision S3, 2026-11-30). A name also allows its subdomains (dnsmasq rule), and
# for an hour every other site on the same addresses (the firewall's allow4 set holds addresses, not names), on ports 80 and 443.
# archive and security.ubuntu.com, download.docker.com: Ubuntu 24.04 sandboxes and Docker's packages (owner's decision, 2026-12-23), for every
# owner's sandboxes. Docker Hub is not among them.
ALLOW=(dl.rockylinux.org mirrors.rockylinux.org geo.mirror.pkgbuild.com archlinux.org
       github.com githubusercontent.com pypi.org files.pythonhosted.org registry.npmjs.org huggingface.co hf.co
       archive.ubuntu.com security.ubuntu.com download.docker.com)
log() { echo "$(date +%T) agent-gw: $*"; }
die() { echo "AGW_FAILED: $*"; exit 1; }

# 1. agent-gw's NICs on owner networks (dom0). One line per NIC: NET <owner>/<device>/<mac>.
out=$("${DOM0[@]}" 'gw=$(xe vm-list name-label=agent-gw --minimal); [ -n "$gw" ] || { echo "FAIL no agent-gw VM"; exit 1; }
  for v in $(xe vif-list vm-uuid=$gw --minimal | tr , " "); do
    n=$(xe vif-param-get uuid=$v param-name=network-uuid); name=$(xe network-param-get uuid=$n param-name=name-label)
    case $name in agents-*) echo "NET ${name#agents-}/$(xe vif-param-get uuid=$v param-name=device)/$(xe vif-param-get uuid=$v param-name=MAC)" ;; esac
  done
  for n in $(xe network-list --minimal | tr , " "); do
    name=$(xe network-param-get uuid=$n param-name=name-label)
    case $name in agents-*) ;; *) continue ;; esac
    for v in $(xe vif-list network-uuid=$n --minimal | tr , " "); do
      vm=$(xe vif-param-get uuid=$v param-name=vm-uuid)
      [ "$vm" = "$gw" ] && continue
      [ "$(xe vm-param-get uuid=$vm param-name=is-a-snapshot)" = true ] && continue
      echo "HOST ${name#agents-}/$(xe vif-param-get uuid=$v param-name=MAC)/$(xe vif-param-get uuid=$v param-name=locking-mode)/$(xe vif-param-get uuid=$v param-name=ipv4-allowed | tr -d " " | tr ";" "+")"
    done
  done; echo DONE' 2>&1 | grep -v '^\*\*')
[[ ${out##*$'\n'} == DONE ]] || die "dom0: $out"
nets=()
for l in ${(f)out}; do
  [[ $l == NET\ * ]] || continue
  e=${l#NET }; o=${e%%/*}; rest=${e#*/}; d=${rest%%/*}; m=${rest#*/}
  [[ $o =~ '^[a-z][a-z0-9-]{0,30}$' && $d =~ '^[0-9]+$' && $m =~ '^[0-9a-f]{2}(:[0-9a-f]{2}){5}$' ]] || die "unexpected NIC line '$l'"
  (( d >= 1 && d <= 15 )) || die "agents-$o is on agent-gw NIC device $d (only 1-15 map to a subnet)"
  nets+=("$o/$d/$m")
done
(( ${#nets} )) || die "agent-gw has no NIC on any agents-* network (run agents-net.sh ensure <owner>)"
log "owner networks: ${nets[*]}"

# DHCP reservations (F17/F22, 2026-12-02): one per sandbox VIF (VM or halted VM; snapshots left out, since a revert
# re-locks the VIF with the values it had: sandbox-op.sh) that XCP-ng has LOCKED to exactly one IPv4 address inside
# its owner's subnet's DHCP range (.100-.199, the jump user's permitopen range). XAPI is the only record: the
# reservation is the lock's own ipv4-allowed, so the address dnsmasq hands out and the one the VIF may send from can
# never differ. Any other VIF on an owner network gets no lease (dnsmasq serves only reserved MACs) and is named here.
# (sbx_reservations in sbx-lib.sh, tested by sbx-lock-test.sh.)
source $here/sbx-lib.sh
hosts=()
res=$(print -r -- "$out" | sbx_reservations $SITE_SBX_PREFIX $nets); rs=$?
for l in ${(f)res}; do
  case $l in
    RES\ *) hosts+=("${l#RES }") ;;
    WARN\ *) log "WARNING: ${l#WARN }" ;;
    DIE\ *) die "${l#DIE }" ;;
  esac
done
(( rs == 0 )) || die "could not decide the DHCP reservations"
log "DHCP reservations: ${#hosts} locked sandbox VIF(s)"

# 2. Guest configuration (one root script on stdin; values passed as arguments, never spliced into code).
# ssh joins its arguments into one remote command line, so each argument is quoted for the remote shell.
# The shared functions (agw-rules.bash: the nftables ruleset, the DHCP reservations file) go first on the same stdin,
# so the gateway runs exactly the code agw-rules-test.sh tests on the Mac. The pipeline's status is ssh's.
# The reservations travel as ONE argument ("-" when there are none), entries joined by ";".
{ cat $here/agw-rules.bash; cat <<'EOS'
set -euo pipefail
pub=$1; netlist=$2; sbx=$3; dns=$4; hostlist=$5; capub=$6; shift 6; allow=("$@")   # capub: the sandbox CA or "-"   # sbx: SITE_SBX_PREFIX; dns: SITE_DNS1 (upstream)
wan=$(ip -o -4 route show default | awk '{print $5; exit}')
[[ -n $wan ]] || { echo "no default route (WAN interface not found)"; exit 1; }
dnf -y -q install dnsmasq nftables chrony >/dev/null
systemctl disable --now firewalld 2>/dev/null || true
# Write $2 to file $1 only when different; returns 0 when it changed (so the caller restarts only then).
put() { if [[ -f $1 ]] && cmp -s "$1" <(printf '%s' "$2"); then return 1; fi; printf '%s' "$2" > "$1"; return 0; }

# Per owner network: interface (by MAC), subnet index, NetworkManager connection agents-<owner>.
ifs=(); subs=(); cons=(); owners=()
IFS=, read -r -a entries <<< "$netlist"
for e in "${entries[@]}"; do
  IFS=/ read -r owner dev mac <<< "$e"
  ifc=$(ip -o link | awk -v m="$mac" 'tolower($0) ~ tolower(m) {sub(":","",$2); sub("@.*","",$2); print $2}')
  [[ -n $ifc && $ifc != "$wan" ]] || { echo "no interface with MAC $mac for agents-$owner"; exit 1; }
  n=$((dev - 1)); con="agents-$owner"
  # A connection for this interface under an older name (agents-lan, before per-owner networks) is replaced.
  # (Names may contain spaces, e.g. NetworkManager's automatic "Wired connection 2": read them line by line.)
  while IFS= read -r c; do
    [[ -z $c || $c == "$con" ]] && continue
    if [[ $(nmcli -g connection.interface-name con show "$c" 2>/dev/null) == "$ifc" ]]; then nmcli con delete "$c" >/dev/null; echo "removed old connection '$c' on $ifc"; fi
  done < <(nmcli -t -f NAME,TYPE con show | awk -F: '$2=="802-3-ethernet"{print $1}')
  nmcli -t -f NAME con show | grep -qx "$con" || nmcli con add type ethernet con-name "$con" ifname "$ifc" >/dev/null
  nmcli con mod "$con" connection.interface-name "$ifc" ipv4.method manual ipv4.addresses "$sbx.$n.1/24" ipv4.gateway "" ipv4.never-default yes ipv6.method disabled connection.autoconnect yes
  ip -4 -o addr show dev "$ifc" | grep -q " $sbx.$n.1/24 " || nmcli con up "$con" >/dev/null
  ifs+=("$ifc"); subs+=("$n"); cons+=("$con"); owners+=("$owner")
  echo "agents-$owner: $ifc $sbx.$n.1/24"
done
# Connections of owner networks that no longer exist (agents-net.sh remove) are deleted.
for c in $(nmcli -t -f NAME con show | grep '^agents-' || true); do
  [[ " ${cons[*]} " == *" $c "* ]] || { nmcli con delete "$c" >/dev/null; echo "removed connection $c (network gone)"; }
done
# Forwarding on; strict reverse-path filtering on every interface (a sandbox sending from another subnet's address
# is dropped by the kernel before the forward chain, which checks it again), and such packets logged as martians.
printf '%s\n' 'net.ipv4.ip_forward = 1' 'net.ipv4.conf.all.rp_filter = 1' 'net.ipv4.conf.default.rp_filter = 1' \
  'net.ipv4.conf.all.log_martians = 1' 'net.ipv4.conf.default.log_martians = 1' > /etc/sysctl.d/90-agent-gw.conf
sysctl -q -p /etc/sysctl.d/90-agent-gw.conf

# nftables. The table and its sets (allow4, and the per-sender log meters) are declared (kept if present), the chains
# flushed and refilled in ONE transaction: allowed addresses survive, and there is no moment without rules. The rules
# themselves come from agw_nft_ruleset (agw-rules.bash): every logged rule is metered per sender (F25, 2026-12-02),
# which replaces the sed that used to split each logged rule into one shared 20/s limit and the verdict.
pairs=(); for i in "${!ifs[@]}"; do pairs+=("${ifs[$i]}:${subs[$i]}"); done
agw_nft_ruleset "$wan" "$sbx" "${pairs[@]}" > /etc/nftables/agent-gw.nft.new
nft -c -f /etc/nftables/agent-gw.nft.new
mv -f /etc/nftables/agent-gw.nft.new /etc/nftables/agent-gw.nft; restorecon /etc/nftables/agent-gw.nft 2>/dev/null || true
grep -q 'agent-gw.nft' /etc/sysconfig/nftables.conf || echo 'include "/etc/nftables/agent-gw.nft"' >> /etc/sysconfig/nftables.conf
systemctl enable -q nftables; nft -f /etc/nftables/agent-gw.nft

# dnsmasq: the owner networks only; everything not allow-listed resolves to 0.0.0.0.
conf="# agents-<owner> DNS and DHCP (written by scripts/agent-gw-setup.sh; PHASE7.md)
"
for i in "${!ifs[@]}"; do conf+="interface=${ifs[$i]}
"; done
# bind-dynamic: dnsmasq may start before NetworkManager has brought the interfaces up at boot.
conf+="bind-dynamic
except-interface=lo
no-resolv
domain-needed
bogus-priv
log-queries=extra
dhcp-ignore-names
dhcp-option=option:ntp-server,0.0.0.0
"
# Router and DNS server default to the gateway's own address on each subnet; 0.0.0.0 above means the same for NTP.
# DHCP by reservation only (F17/F22, 2026-12-02): "static" serves no address from a pool, only the MAC-to-address
# entries in the hosts file below, which hold each locked sandbox VIF's own ipv4-allowed. dnsmasq re-reads that file
# on SIGHUP, so a new sandbox's reservation needs no restart (other owners' DNS is not interrupted).
for i in "${!ifs[@]}"; do conf+="dhcp-range=$sbx.${subs[$i]}.0,static,255.255.255.0,12h
"; done
conf+="dhcp-hostsfile=/etc/agw-dhcp-hosts
"
conf+="address=/#/0.0.0.0
address=/#/::
"
for d in "${allow[@]}"; do conf+="server=/$d/$dns
"; done
rm -f /etc/dnsmasq.d/agents-lan.conf   # the single-network file before per-owner networks
grep -q '^conf-dir=/etc/dnsmasq.d' /etc/dnsmasq.conf || echo 'conf-dir=/etc/dnsmasq.d,.rpmnew,.rpmsave,.rpmorig' >> /etc/dnsmasq.conf
dns_changed=0; put /etc/dnsmasq.d/agents.conf "$conf" && dns_changed=1
# The reservations, checked again here (agw_dhcp_hosts refuses a malformed entry or a MAC or address given twice).
res=(); [[ $hostlist == - ]] || IFS=';' read -r -a res <<< "$hostlist"
hfile=$(agw_dhcp_hosts "${res[@]}") || { echo "bad DHCP reservation list"; exit 1; }
hosts_changed=0; put /etc/agw-dhcp-hosts "${hfile:+$hfile$'\n'}" && hosts_changed=1
chmod 644 /etc/agw-dhcp-hosts; restorecon /etc/agw-dhcp-hosts 2>/dev/null || true
echo "DHCP reservations: ${#res[@]}"
# journald drops a unit's lines above its rate limit (by default 10000 per 30 s), and agw-dnsset builds allow4 from
# dnsmasq's lines, so one sandbox's query flood used to drop the lines of every other owner's lookups (F27). dnsmasq
# gets a limit far above anything it can write; the per-owner-network DNS and DHCP limits in the input chain bound
# its log instead. Both values are explicit and non-zero, because a per-unit 0 probably means "journald's default",
# not "no limit" (not tested). No log-async: with it dnsmasq keeps its own small queue and drops lines on overflow.
# A changed drop-in needs a daemon-reload and a dnsmasq restart (which restarts agw-dnsset too, Requires=).
install -d -m 755 /etc/systemd/system/dnsmasq.service.d
put /etc/systemd/system/dnsmasq.service.d/agw-log.conf $'[Service]\nLogRateLimitIntervalSec=1s\nLogRateLimitBurst=1000000\n' && { systemctl daemon-reload; dns_changed=1; }
dnsmasq --test
systemctl enable -q dnsmasq
if (( dns_changed )) || ! systemctl is-active -q dnsmasq; then systemctl restart dnsmasq; echo "dnsmasq restarted"
elif (( hosts_changed )); then systemctl kill -s HUP dnsmasq; echo "dnsmasq re-read the DHCP reservations"; fi

# agw-dnsset: answers to allowed names -> nft set allow4 (an hour after the last lookup they expire).
read -r -d '' py <<'PY' || true
#!/usr/bin/python3
# agw-dnsset: follow dnsmasq's query log; put each IPv4 answer for an allow-listed name (forwarded "reply" or a
# "cached" answer; names not on the list are answered "config ... is 0.0.0.0" and never appear here) into the nft
# set inet agw allow4 with a fresh 1 h expiry. nft's "add" does NOT refresh an existing element's expiry (tested
# 2026-11-30), so each refresh is add + delete + add in ONE nft transaction; at most once per 5 min per address.
# Private, loopback, link-local and multicast answers are ignored (the forward chain drops those ranges anyway).
# Written by agent-gw-setup.sh.
import ipaddress, re, subprocess, time
pat = re.compile(r" (?:reply|cached) (\S+) is (\d+\.\d+\.\d+\.\d+)$")
last = {}
log = subprocess.Popen(["journalctl", "-u", "dnsmasq", "-f", "-n", "0", "-o", "cat"], stdout=subprocess.PIPE, text=True)
for line in log.stdout:
    m = pat.search(line.rstrip())
    if not m: continue
    ip = ipaddress.ip_address(m.group(2))
    if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast: continue
    now = time.monotonic()
    if now - last.get(str(ip), -1e9) < 300: continue
    last[str(ip)] = now
    e = f"inet agw allow4 {{ {ip} timeout 1h }}"
    subprocess.run(["nft", "-f", "-"], input=f"add element {e}\ndelete element inet agw allow4 {{ {ip} }}\nadd element {e}\n", text=True, check=False)
PY
read -r -d '' unit <<'UNIT' || true
[Unit]
Description=agent-gw: add allow-listed DNS answers to the nftables set agw/allow4
After=dnsmasq.service nftables.service
Requires=dnsmasq.service
[Service]
ExecStart=/usr/local/sbin/agw-dnsset
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
set_changed=0
put /usr/local/sbin/agw-dnsset "$py"$'\n' && set_changed=1
chmod 755 /usr/local/sbin/agw-dnsset
put /etc/systemd/system/agw-dnsset.service "$unit"$'\n' && set_changed=1
systemctl daemon-reload; systemctl enable -q agw-dnsset
# dnsmasq's restart also restarts agw-dnsset (Requires=); otherwise only when its own files changed.
if (( set_changed )) || ! systemctl is-active -q agw-dnsset; then systemctl restart agw-dnsset; echo "agw-dnsset restarted"; fi

# Time for the sandboxes (all owner subnets).
chrony_changed=0
grep -qx "allow $sbx.0.0/24" /etc/chrony.conf && { sed -i "\\|^allow $sbx.0.0/24\$|d" /etc/chrony.conf; chrony_changed=1; }
grep -qx "allow $sbx.0.0/16" /etc/chrony.conf || { echo "allow $sbx.0.0/16" >> /etc/chrony.conf; chrony_changed=1; }
if (( chrony_changed )); then systemctl restart chronyd; echo "chronyd restarted"; fi

# The jump user: the sandbox key, and nothing but TCP 22 on the DHCP ranges of the subnets in use.
id jump >/dev/null 2>&1 || useradd -m -s /sbin/nologin -c "ProxyJump into the agents networks (sandbox key only)" jump
# The keys come from agw_jump_keys (agw-rules.bash, tested by agw-rules-test.sh): the shared sandbox key for every owner
# subnet, and (phase 11) one certificate line per owner for that owner's subnet only.
jk=(); for k in "${!owners[@]}"; do jk+=("${owners[$k]}:${subs[$k]}"); done
keys=$(agw_jump_keys "$sbx" "$(cut -d' ' -f1,2 <<< "$pub")" "$capub" "${jk[@]}") || { echo "could not build the jump user's keys"; exit 1; }
install -d -m 700 -o jump -g jump /home/jump/.ssh
put /home/jump/.ssh/authorized_keys "$keys"$'\n' && echo "jump user: authorized_keys updated ($(grep -c '^cert-authority' <<< "$keys" || true) owner certificate line(s))"
chown jump:jump /home/jump/.ssh/authorized_keys; chmod 600 /home/jump/.ssh/authorized_keys
restorecon -R /home/jump/.ssh 2>/dev/null || true

# Proof before AGW_OK (E109, 2026-12-01): agents-net.sh and new-vm.sh take AGW_OK as "the owner network is ready".
# `systemctl is-active -q a b c` succeeds when ANY of them is active, so each unit is checked on its own, a few
# seconds after the restarts above (a unit that starts and dies at once, hidden by Restart=always, is then caught
# in most cases; a crash loop slower than that is not). nftables is a oneshot unit that this script never starts (it
# loads the rules with `nft -f` itself), so for it the proof is the loaded forward chain, which must hold every owner
# subnet, plus the unit being enabled so the rules come back at boot.
# (No message below may contain the text the callers look for, or a failure would read as success.)
sleep 3
down=
for u in dnsmasq chronyd agw-dnsset; do
  systemctl is-active -q "$u" || down+=" $u=$(systemctl is-active "$u" 2>/dev/null || true)"
done
systemctl is-enabled -q nftables || down+=" nftables=not-enabled"
if [[ -n $down ]]; then echo "services NOT active:$down"; exit 1; fi
echo "services active: dnsmasq chronyd agw-dnsset; nftables enabled"
# Shown, not checked: the journal rate limit dnsmasq runs with (expected 1s and 1000000, from the drop-in above).
echo "dnsmasq journal limit: $(systemctl show -p LogRateLimitIntervalUSec -p LogRateLimitBurst dnsmasq 2>/dev/null | tr '\n' ' ' || true)"
fwd=$(nft list chain inet agw forward) || { echo "cannot list the nftables forward chain"; exit 1; }
for n in "${subs[@]}"; do
  grep -qF "$sbx.$n.0/24" <<< "$fwd" || { echo "the forward chain has no rule for $sbx.$n.0/24"; exit 1; }
done
nft list set inet agw allow4 >/dev/null && echo "nft set agw/allow4 present ($(nft list set inet agw allow4 | grep -o 'expires' | wc -l) addresses)"
# The per-sender log meters (F25) must be loaded, or a logged rule refers to nothing.
for s in "${AGW_METER_SETS[@]}"; do nft list set inet agw "$s" >/dev/null || { echo "nft set agw/$s missing"; exit 1; }; done
echo "per-sender log meters present: ${AGW_METER_SETS[*]}"
echo AGW_OK
EOS
} | "${G[@]}" "sudo bash -s -- ${(qq)SANDBOX_PUB} ${(qq)${(j:,:)nets}} ${(qq)SITE_SBX_PREFIX} ${(qq)SITE_DNS1} ${(qq)${${(j:;:)hosts}:--}} ${(qq)CA_PUB} ${(qq)ALLOW[@]}" || die "guest configuration (see above)"
log "done"
