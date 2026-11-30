#!/bin/zsh
# agent-gw-setup.sh: make the VM `agent-gw` the gateway of the private network `agents-lan` (projects/vmh000-agent,
# PHASE7.md). Run on the Mac, after `new-vm.sh rocky10 agent-gw 1 1 10 192.0.2.9/24 192.0.2.1`. Idempotent: run it
# again after changing the allow-list below.
#
# It does, in order:
#   1. dom0: give agent-gw a second NIC (device 1) on agents-lan, hot-plugged;
#   2. in the guest (ssh ops@192.0.2.9, sudo): 10.66.0.1/24 on that NIC; IPv4 forwarding;
#      dnsmasq on agents-lan ONLY: DHCP 10.66.0.100-199 (router, DNS and NTP = 10.66.0.1), and DNS that answers
#      ONLY allow-listed names (everything else gets 0.0.0.0); the service agw-dnsset reads dnsmasq's query log and
#      adds (and refreshes) each IPv4 answer, forwarded or cached, in the nftables set agw/allow4 (Rocky's dnsmasq is built without nftset), so a sandbox
#      can connect only to what an allowed name resolved to. The first SYN may race the set update by a few ms;
#      TCP's retransmit (1 s) then gets through;
#      nftables: sandboxes may reach the gateway for DNS, DHCP, NTP and ping only; forwarding to private and
#      link-local ranges (the LAN, the host, XO, the Mac) is dropped and logged; forwarding to the internet is
#      allowed only to @allow4 on TCP 80/443, logged per new connection; NAT out of NIC 0;
#      chrony serves time to agents-lan;
#      user `jump` (no shell, no password) whose only key is the SANDBOX key, restricted to opening TCP 22 on
#      10.66.0.100-199, so `ssh -J jump@192.0.2.9 ops@10.66.0.x` works and the key opens nothing else.
# Logs: `journalctl -k | grep agw-` on the gateway (prefixes agw-allow, agw-lan-drop, agw-drop, agw-in-drop).
set -u
here=${0:A:h}
K=~/.ssh/vmh000_xcpng_ed25519
GW=192.0.2.9
DOM0=(ssh -o BatchMode=yes -i $K root@192.0.2.7)
G=(ssh -o BatchMode=yes -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$GW)
SANDBOX_PUB=$(cat ~/.ssh/vmh000_sandbox_ed25519.pub) || { echo "no sandbox key (~/.ssh/vmh000_sandbox_ed25519.pub)"; exit 1; }
# The egress allow-list (owner's decision S3, 2026-11-30). A name also allows its subdomains (dnsmasq rule).
ALLOW=(dl.rockylinux.org mirrors.rockylinux.org geo.mirror.pkgbuild.com archlinux.org
       github.com githubusercontent.com pypi.org files.pythonhosted.org registry.npmjs.org huggingface.co hf.co)
log() { echo "$(date +%T) agent-gw: $*"; }
die() { echo "AGW_FAILED: $*"; exit 1; }

# 1. Second NIC on agents-lan (dom0).
out=$("${DOM0[@]}" 'vm=$(xe vm-list name-label=agent-gw --minimal); net=$(xe network-list name-label=agents-lan --minimal)
  [ -n "$vm" ] && [ -n "$net" ] || { echo "missing vm or network"; exit 1; }
  v=$(xe vif-list vm-uuid=$vm network-uuid=$net --minimal)
  # An explicit, locally administered unicast MAC: `mac=random` gave c6:c6:c6:c6:c6:c6 here (2026-11-30).
  if [ -z "$v" ]; then m=$(printf "02:%02x:%02x:%02x:%02x:%02x" $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)))
    v=$(xe vif-create vm-uuid=$vm network-uuid=$net device=1 mac=$m) && xe vif-plug uuid=$v && echo "added $v"; else echo "present $v"; fi
  echo "mac $(xe vif-param-get uuid=$v param-name=MAC)"' 2>&1 | grep -v '^\*\*') || die "dom0: $out"
log "NIC on agents-lan: ${out//$'\n'/; }"
mac=${out##*mac }
[[ $mac == ??:??:??:??:??:?? ]] || die "could not read the new NIC's MAC"

# 2. Guest configuration (one root script on stdin; values passed as arguments, never spliced into code).
# ssh joins its arguments into one remote command line, so each argument is quoted for the remote shell.
"${G[@]}" "sudo bash -s -- ${(qq)mac} ${(qq)SANDBOX_PUB} ${(qq)ALLOW[@]}" <<'EOS' || die "guest configuration (see above)"
set -euo pipefail
mac=$1; pub=$2; shift 2; allow=("$@")
lan=$(ip -o link | awk -v m="$mac" 'tolower($0) ~ tolower(m) {sub(":","",$2); print $2}')
wan=$(ip -o -4 route show default | awk '{print $5; exit}')
[[ -n $lan && -n $wan && $lan != "$wan" ]] || { echo "interfaces not found (lan '$lan', wan '$wan')"; exit 1; }
echo "wan=$wan lan=$lan"
dnf -y -q install dnsmasq nftables chrony >/dev/null
systemctl disable --now firewalld 2>/dev/null || true

# Address on agents-lan (NetworkManager, persistent).
nmcli -t -f NAME con show | grep -qx agents-lan || nmcli con add type ethernet con-name agents-lan ifname "$lan" >/dev/null
nmcli con mod agents-lan ipv4.method manual ipv4.addresses 10.66.0.1/24 ipv4.gateway "" ipv4.never-default yes ipv6.method disabled connection.autoconnect yes
nmcli con up agents-lan >/dev/null
echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/90-agent-gw.conf; sysctl -q -p /etc/sysctl.d/90-agent-gw.conf

# nftables: written first, so dnsmasq's nftset target exists when it starts.
cat > /etc/nftables/agent-gw.nft <<NFT
# agent-gw: egress control for agents-lan (written by scripts/agent-gw-setup.sh; PHASE7.md)
table inet agw
delete table inet agw
table inet agw {
  # Addresses that dnsmasq resolved for allow-listed names; entries expire an hour after the last lookup.
  set allow4 { type ipv4_addr; flags timeout; timeout 1h; }
  chain input {
    type filter hook input priority 0; policy accept;
    iifname "$lan" ct state established,related accept
    iifname "$lan" udp dport { 53, 67, 123 } accept
    iifname "$lan" tcp dport 53 accept
    iifname "$lan" icmp type echo-request accept
    iifname "$lan" log prefix "agw-in-drop " drop
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state established,related accept
    iifname "$lan" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 } log prefix "agw-lan-drop " drop
    iifname "$lan" oifname "$wan" ip daddr @allow4 tcp dport { 80, 443 } ct state new log prefix "agw-allow " accept
    iifname "$lan" log prefix "agw-drop " drop
  }
  chain postrouting {
    type nat hook postrouting priority 100;
    oifname "$wan" ip saddr 10.66.0.0/24 masquerade
  }
}
NFT
grep -q 'agent-gw.nft' /etc/sysconfig/nftables.conf || echo 'include "/etc/nftables/agent-gw.nft"' >> /etc/sysconfig/nftables.conf
systemctl enable -q nftables; nft -f /etc/nftables/agent-gw.nft

# dnsmasq: agents-lan only; everything not allow-listed resolves to 0.0.0.0.
{
  echo "# agents-lan DNS and DHCP (written by scripts/agent-gw-setup.sh; PHASE7.md)"
  # bind-dynamic: dnsmasq may start before NetworkManager has brought the interface up at boot.
  echo "interface=$lan"; echo "bind-dynamic"; echo "except-interface=lo"
  # Queries go to the journal (journalctl -u dnsmasq): which names each sandbox asked for, allowed or not.
  echo "no-resolv"; echo "domain-needed"; echo "bogus-priv"; echo "log-queries=extra"
  echo "dhcp-range=10.66.0.100,10.66.0.199,255.255.255.0,12h"
  echo "dhcp-option=option:router,10.66.0.1"; echo "dhcp-option=option:dns-server,10.66.0.1"; echo "dhcp-option=option:ntp-server,10.66.0.1"
  echo "domain=agents.lan"
  echo "address=/#/0.0.0.0"; echo "address=/#/::"
  for d in "${allow[@]}"; do echo "server=/$d/192.0.2.1"; done
} > /etc/dnsmasq.d/agents-lan.conf
# Only our file: the package's default dnsmasq.conf includes /etc/dnsmasq.d.
grep -q '^conf-dir=/etc/dnsmasq.d' /etc/dnsmasq.conf || echo 'conf-dir=/etc/dnsmasq.d,.rpmnew,.rpmsave,.rpmorig' >> /etc/dnsmasq.conf
dnsmasq --test
systemctl enable -q dnsmasq; systemctl restart dnsmasq

# agw-dnsset: answers to allowed names -> nft set allow4 (an hour after the last lookup they expire).
cat > /usr/local/sbin/agw-dnsset <<'PY'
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
chmod 755 /usr/local/sbin/agw-dnsset
cat > /etc/systemd/system/agw-dnsset.service <<'UNIT'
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
systemctl daemon-reload; systemctl enable -q agw-dnsset; systemctl restart agw-dnsset

# Time for the sandboxes.
grep -q '^allow 10.66.0.0/24' /etc/chrony.conf || echo 'allow 10.66.0.0/24' >> /etc/chrony.conf
systemctl restart chronyd

# The jump user: the sandbox key, and nothing but TCP 22 on the DHCP range.
id jump >/dev/null 2>&1 || useradd -m -s /sbin/nologin -c "ProxyJump into agents-lan (sandbox key only)" jump
po=$(for i in $(seq 100 199); do printf 'permitopen="10.66.0.%s:22",' "$i"; done)
install -d -m 700 -o jump -g jump /home/jump/.ssh
printf 'restrict,port-forwarding,%s %s\n' "${po%,}" "$pub" > /home/jump/.ssh/authorized_keys
chown jump:jump /home/jump/.ssh/authorized_keys; chmod 600 /home/jump/.ssh/authorized_keys
restorecon -R /home/jump/.ssh 2>/dev/null || true

systemctl is-active -q nftables dnsmasq chronyd agw-dnsset && echo "services active: nftables dnsmasq chronyd agw-dnsset"
nft list set inet agw allow4 >/dev/null && echo "nft set agw/allow4 present"
echo AGW_OK
EOS
log "done"
