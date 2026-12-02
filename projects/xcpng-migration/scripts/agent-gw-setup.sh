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
#      strict reverse-path filtering with martian logging (a spoofed source is dropped and logged by the kernel);
#      chrony serves time to <SITE_SBX_PREFIX>.0.0/16;
#      user `jump` (no shell, no password) whose only key is the SANDBOX key, restricted to opening TCP 22 on
#      .100-.199 of the subnets in use, so `ssh -J jump@<SITE_AGW> ops@<SITE_SBX_PREFIX>.N.x` works and the key opens nothing else.
#   Services are restarted only when their configuration changed.
# Logs: `journalctl -k | grep agw-` on the gateway (prefixes agw-allow, agw-lan-drop, agw-spoof-drop, agw-drop,
# agw-in-drop).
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
# The egress allow-list (owner's decision S3, 2026-11-30). A name also allows its subdomains (dnsmasq rule).
ALLOW=(dl.rockylinux.org mirrors.rockylinux.org geo.mirror.pkgbuild.com archlinux.org
       github.com githubusercontent.com pypi.org files.pythonhosted.org registry.npmjs.org huggingface.co hf.co)
log() { echo "$(date +%T) agent-gw: $*"; }
die() { echo "AGW_FAILED: $*"; exit 1; }

# 1. agent-gw's NICs on owner networks (dom0). One line per NIC: NET <owner>/<device>/<mac>.
out=$("${DOM0[@]}" 'gw=$(xe vm-list name-label=agent-gw --minimal); [ -n "$gw" ] || { echo "FAIL no agent-gw VM"; exit 1; }
  for v in $(xe vif-list vm-uuid=$gw --minimal | tr , " "); do
    n=$(xe vif-param-get uuid=$v param-name=network-uuid); name=$(xe network-param-get uuid=$n param-name=name-label)
    case $name in agents-*) echo "NET ${name#agents-}/$(xe vif-param-get uuid=$v param-name=device)/$(xe vif-param-get uuid=$v param-name=MAC)" ;; esac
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

# 2. Guest configuration (one root script on stdin; values passed as arguments, never spliced into code).
# ssh joins its arguments into one remote command line, so each argument is quoted for the remote shell.
"${G[@]}" "sudo bash -s -- ${(qq)SANDBOX_PUB} ${(qq)${(j:,:)nets}} ${(qq)SITE_SBX_PREFIX} ${(qq)SITE_DNS1} ${(qq)ALLOW[@]}" <<'EOS' || die "guest configuration (see above)"
set -euo pipefail
pub=$1; netlist=$2; sbx=$3; dns=$4; shift 4; allow=("$@")   # sbx: SITE_SBX_PREFIX; dns: SITE_DNS1 (upstream)
wan=$(ip -o -4 route show default | awk '{print $5; exit}')
[[ -n $wan ]] || { echo "no default route (WAN interface not found)"; exit 1; }
dnf -y -q install dnsmasq nftables chrony >/dev/null
systemctl disable --now firewalld 2>/dev/null || true
# Write $2 to file $1 only when different; returns 0 when it changed (so the caller restarts only then).
put() { if [[ -f $1 ]] && cmp -s "$1" <(printf '%s' "$2"); then return 1; fi; printf '%s' "$2" > "$1"; return 0; }

# Per owner network: interface (by MAC), subnet index, NetworkManager connection agents-<owner>.
ifs=(); subs=(); cons=()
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
  ifs+=("$ifc"); subs+=("$n"); cons+=("$con")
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

# nftables. The table and the allow4 set are declared (kept if present), the chains flushed and refilled in ONE
# transaction: allowed addresses survive, and there is no moment without rules.
{
  echo "# agent-gw: egress control for the agents-<owner> networks (written by scripts/agent-gw-setup.sh; PHASE7.md)"
  echo "table inet agw {"
  echo "  set allow4 { type ipv4_addr; flags timeout; timeout 1h; }"
  echo "  chain input { type filter hook input priority 0; policy accept; }"
  echo "  chain forward { type filter hook forward priority 0; policy drop; }"
  echo "  chain postrouting { type nat hook postrouting priority 100; }"
  echo "}"
  echo "flush chain inet agw input"; echo "flush chain inet agw forward"; echo "flush chain inet agw postrouting"
  echo "table inet agw {"
  echo "  chain input {"
  echo "    iifname { \"lo\", \"$wan\" } accept"
  echo "    # No IPv6 from sandbox networks at all (they are IPv4-only)."
  echo "    meta nfproto ipv6 log prefix \"agw-in-drop \" drop"
  # DNS and DHCP limits, one set per owner network (F27). dnsmasq logs every query and lease, agw-dnsset builds
  # allow4 from that log, and journald no longer caps dnsmasq (see the drop-in below), so these rules are what
  # bound the log volume a sandbox can cause. Separate limiters per interface, so one owner's flood never uses up
  # another owner's share, and per service, so a DNS flood does not starve that owner's DHCP leases. Placed before
  # the conntrack accept, so a flood on one UDP flow or inside one TCP connection is counted too; TCP is limited in
  # bytes because one segment can carry many pipelined queries. Only packets to the gateway's own address (and DHCP
  # broadcasts) are counted: everything else from a sandbox is dropped and logged by the rules after, as before.
  # No "log prefix" here (the sed below would split the rule, and the guard counts agw-in-drop lines): a counter.
  for i in "${!ifs[@]}"; do
    gwip="$sbx.${subs[$i]}.1"
    echo "    iifname \"${ifs[$i]}\" ip daddr $gwip udp dport 53 limit rate over 100/second burst 300 packets counter drop"
    echo "    iifname \"${ifs[$i]}\" ip daddr $gwip tcp dport 53 limit rate over 8 kbytes/second burst 32 kbytes counter drop"
    echo "    iifname \"${ifs[$i]}\" ip daddr { $gwip, 255.255.255.255 } udp dport 67 limit rate over 10/second burst 40 packets counter drop"
  done
  echo "    ct state established,related accept"
  echo "    # From a sandbox network: only the gateway's own address there (and DHCP broadcasts)."
  for i in "${!ifs[@]}"; do echo "    iifname \"${ifs[$i]}\" ip daddr != { $sbx.${subs[$i]}.1, 255.255.255.255 } log prefix \"agw-in-drop \" drop"; done
  echo "    udp dport { 53, 67, 123 } accept"
  echo "    tcp dport 53 accept"
  echo "    icmp type echo-request accept"
  echo "    # Everything else from any non-WAN interface, including a NIC this script has not configured yet."
  echo "    log prefix \"agw-in-drop \" drop"
  echo "  }"
  echo "  chain forward {"
  echo "    ct state established,related accept"
  echo "    # A sandbox network may only send from its own subnet."
  for i in "${!ifs[@]}"; do echo "    iifname \"${ifs[$i]}\" ip saddr != $sbx.${subs[$i]}.0/24 log prefix \"agw-spoof-drop \" drop"; done
  echo "    # Never to private or link-local ranges: the LAN, the host, XO, the Mac and every other owner's subnet."
  echo "    iifname != \"$wan\" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 } log prefix \"agw-lan-drop \" drop"
  echo "    iifname != \"$wan\" oifname \"$wan\" ip daddr @allow4 tcp dport { 80, 443 } ct state new log prefix \"agw-allow \" accept"
  echo "    log prefix \"agw-drop \" drop"
  echo "  }"
  echo "  chain postrouting {"
  echo "    oifname \"$wan\" ip saddr $sbx.0.0/16 masquerade"
  echo "  }"
  echo "}"
} > /etc/nftables/agent-gw.nft.new
# Log rate limit (PHASE8.md 8c): every "<match> log prefix ... <verdict>" rule becomes two rules, a rate-limited log
# (20/s, burst 50) and the verdict on its own, so a flooding sandbox cannot fill the gateway's disk with log lines,
# while the verdict still applies to every packet. (The limit is per rule, not per sandbox.)
sed -E -i 's/^( *)(.*[^ ]|) *log prefix ("[^"]*") (drop|accept)$/\1\2 limit rate 20\/second burst 50 packets log prefix \3\n\1\2 \4/; s/^( +) +(limit|drop|accept)/\1\2/' /etc/nftables/agent-gw.nft.new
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
for i in "${!ifs[@]}"; do conf+="dhcp-range=$sbx.${subs[$i]}.100,$sbx.${subs[$i]}.199,255.255.255.0,12h
"; done
conf+="address=/#/0.0.0.0
address=/#/::
"
for d in "${allow[@]}"; do conf+="server=/$d/$dns
"; done
rm -f /etc/dnsmasq.d/agents-lan.conf   # the single-network file before per-owner networks
grep -q '^conf-dir=/etc/dnsmasq.d' /etc/dnsmasq.conf || echo 'conf-dir=/etc/dnsmasq.d,.rpmnew,.rpmsave,.rpmorig' >> /etc/dnsmasq.conf
dns_changed=0; put /etc/dnsmasq.d/agents.conf "$conf" && dns_changed=1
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
if (( dns_changed )) || ! systemctl is-active -q dnsmasq; then systemctl restart dnsmasq; echo "dnsmasq restarted"; fi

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
po=$(for n in "${subs[@]}"; do for i in $(seq 100 199); do printf 'permitopen="%s.%s.%s:22",' "$sbx" "$n" "$i"; done; done)
install -d -m 700 -o jump -g jump /home/jump/.ssh
put /home/jump/.ssh/authorized_keys "$(printf 'restrict,port-forwarding,%s %s\n' "${po%,}" "$pub")"$'\n' && echo "jump user: authorized_keys updated"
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
echo AGW_OK
EOS
log "done"
