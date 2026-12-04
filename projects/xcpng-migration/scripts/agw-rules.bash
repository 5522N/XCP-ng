# agw-rules.bash: functions shared by agent-gw-setup.sh (prepended to the root script it runs on agent-gw) and by
# agw-rules-test.sh (which runs them on the Mac with test values). Plain bash, no side effects: every function only
# prints. Security findings F25 and F22/F17 (network side), 2026-12-02.
#
# Nothing here may hold a site value: the prefix, interface names and addresses arrive as arguments.

# agw_log_rule <indent> <match> <prefix> <verdict> <meter-set>
#   Prints the four rules that replace one "<match> log prefix <prefix> <verdict>" rule (F25, 2026-12-02).
#   Before, every logged rule carried ONE token bucket (20/s, burst 50) shared by every sender, so one sandbox that
#   kept a rule busy (a flood to a single target) left the other sandboxes' probes almost never logged, and the guard
#   (which only sees logged lines) never counted them. Now each SENDER has its own bucket: the dynamic set <meter-set>
#   holds one element per (input interface, source MAC), each with its own limit. Since the sandbox VIFs are locked
#   to their MAC and address in XCP-ng (F22/F17, sbx-vif-lock.sh), a sandbox cannot send under another MAC, so the
#   source MAC names the sender and one sandbox's flood uses up only its own budget.
#     1. under the sender's own limit: logged (same prefix and line format as before: the guard parses them) and the
#        verdict applied;
#     2. the sender is in the set but over its limit: the verdict, NOT logged (its flood costs nobody else's lines);
#     3. the sender could not be added (the set is full: only possible with forged MACs, i.e. an unlocked VIF, or a
#        packet with no link-layer header): the old shared bucket, so such packets are still sampled, never silent;
#     4. the verdict for everything that rule 3's bucket did not log.
#   The verdict applies to every packet in every case: only the logging is metered.
#   Not covered here (F25's remaining half, guard side): a sandbox flooding ONE target can still use up its OWN budget
#   and so thin out the logging of its own scan; the guard would have to treat a sender at its ceiling as a signal.
agw_log_rule() {
	local ind=$1 match=$2 prefix=$3 verdict=$4 set=$5
	[[ -n $match ]] && match="$match "
	printf '%s%supdate @%s { iifname . ether saddr limit rate 20/second burst 50 packets } log prefix "%s" %s\n' "$ind" "$match" "$set" "$prefix" "$verdict"
	printf '%s%siifname . ether saddr @%s %s\n' "$ind" "$match" "$set" "$verdict"
	printf '%s%slimit rate 20/second burst 50 packets log prefix "%s"\n' "$ind" "$match" "$prefix"
	printf '%s%s%s\n' "$ind" "$match" "$verdict"
}

# The per-sender meter sets, one per log prefix, so a flood that fills one kind of log line (say, the gateway's own
# ports) does not thin out another kind (the LAN probes) for the same sender either. Elements expire a minute after
# the sender's last packet of that kind. 4096 senders per set is far more than the VMs on the owner networks; only
# forged MACs could fill it, and then rule 3 above still logs. CHANGING a definition here makes the next run fail
# ("set exists" with other properties): delete the old set by hand first (nft delete set inet agw <name>), after the
# chains no longer refer to it.
AGW_METER_SETS=(logm_in logm_spoof logm_lan logm_allow logm_drop)
agw_meter_set_decls() {
	local s
	for s in "${AGW_METER_SETS[@]}"; do
		printf '  set %s { type ifname . ether_addr; flags dynamic,timeout; timeout 1m; size 4096; }\n' "$s"
	done
}

# agw_nft_ruleset <wan-ifname> <sandbox-prefix> <ifname>:<subnet-index> ...
#   Prints the whole nftables file agent-gw loads (/etc/nftables/agent-gw.nft). The rules are the ones agent-gw-setup.sh
#   wrote before 2026-12-02 (F27's DNS/DHCP limits included, unchanged), with every logged rule metered per sender
#   (agw_log_rule above) instead of being split by a sed with one shared limit.
agw_nft_ruleset() {
	local wan=$1 sbx=$2; shift 2
	local e ifc sub gwip
	echo "# agent-gw: egress control for the agents-<owner> networks (written by scripts/agent-gw-setup.sh; PHASE7.md)"
	echo "table inet agw {"
	echo "  set allow4 { type ipv4_addr; flags timeout; timeout 1h; }"
	agw_meter_set_decls
	echo "  chain input { type filter hook input priority 0; policy accept; }"
	echo "  chain forward { type filter hook forward priority 0; policy drop; }"
	echo "  chain postrouting { type nat hook postrouting priority 100; }"
	echo "}"
	echo "flush chain inet agw input"; echo "flush chain inet agw forward"; echo "flush chain inet agw postrouting"
	echo "table inet agw {"
	echo "  chain input {"
	echo "    iifname { \"lo\", \"$wan\" } accept"
	echo "    # No IPv6 from sandbox networks at all (they are IPv4-only; a locked VIF drops it in XCP-ng too)."
	agw_log_rule "    " "meta nfproto ipv6" "agw-in-drop " drop logm_in
	# DNS and DHCP limits, one set per owner network (F27). dnsmasq logs every query and lease, agw-dnsset builds
	# allow4 from that log, and journald no longer caps dnsmasq (see agent-gw-setup.sh), so these rules are what
	# bound the log volume a sandbox can cause. Separate limiters per interface, so one owner's flood never uses up
	# another owner's share, and per service, so a DNS flood does not starve that owner's DHCP leases. Placed before
	# the conntrack accept, so a flood on one UDP flow or inside one TCP connection is counted too; TCP is limited in
	# bytes because one segment can carry many pipelined queries. Only packets to the gateway's own address (and DHCP
	# broadcasts) are counted: everything else from a sandbox is dropped and logged by the rules after, as before.
	# No "log prefix" here (the guard counts agw-in-drop lines): a counter.
	for e in "$@"; do
		ifc=${e%%:*} sub=${e#*:} gwip="$sbx.${e#*:}.1"
		echo "    iifname \"$ifc\" ip daddr $gwip udp dport 53 limit rate over 100/second burst 300 packets counter drop"
		echo "    iifname \"$ifc\" ip daddr $gwip tcp dport 53 limit rate over 8 kbytes/second burst 32 kbytes counter drop"
		echo "    iifname \"$ifc\" ip daddr { $gwip, 255.255.255.255 } udp dport 67 limit rate over 10/second burst 40 packets counter drop"
	done
	echo "    ct state established,related accept"
	echo "    # From a sandbox network: only the gateway's own address there (and DHCP broadcasts)."
	for e in "$@"; do
		ifc=${e%%:*} sub=${e#*:}
		agw_log_rule "    " "iifname \"$ifc\" ip daddr != { $sbx.$sub.1, 255.255.255.255 }" "agw-in-drop " drop logm_in
	done
	echo "    udp dport { 53, 67, 123 } accept"
	echo "    tcp dport 53 accept"
	echo "    icmp type echo-request accept"
	echo "    # Everything else from any non-WAN interface, including a NIC this script has not configured yet."
	agw_log_rule "    " "" "agw-in-drop " drop logm_in
	echo "  }"
	echo "  chain forward {"
	echo "    ct state established,related accept"
	echo "    # A sandbox network may only send from its own subnet."
	for e in "$@"; do
		ifc=${e%%:*} sub=${e#*:}
		agw_log_rule "    " "iifname \"$ifc\" ip saddr != $sbx.$sub.0/24" "agw-spoof-drop " drop logm_spoof
	done
	echo "    # Never to private or link-local ranges: the LAN, the host, XO, the Mac and every other owner's subnet."
	agw_log_rule "    " "iifname != \"$wan\" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 }" "agw-lan-drop " drop logm_lan
	agw_log_rule "    " "iifname != \"$wan\" oifname \"$wan\" ip daddr @allow4 tcp dport { 80, 443 } ct state new" "agw-allow " accept logm_allow
	agw_log_rule "    " "" "agw-drop " drop logm_drop
	echo "  }"
	echo "  chain postrouting {"
	echo "    oifname \"$wan\" ip saddr $sbx.0.0/16 masquerade"
	echo "  }"
	echo "}"
}

# agw_dhcp_hosts <mac>,<ip> ...
#   Prints dnsmasq's dhcp-hostsfile (one "<mac>,<ip>" per line, sorted), after checking every entry's form again on
#   the gateway (the Mac built the list from XAPI and checked it already; this side trusts nothing it did not check).
#   Returns 1, printing nothing useful, on any malformed entry, a MAC given twice or an address given twice.
#   The reservations are what makes the VIF lock work (F17/F22, 2026-12-02): each sandbox VIF is locked in XCP-ng to
#   one IPv4 address, and dnsmasq (DHCP in "static" mode) hands that VIF's MAC exactly that address and serves no one
#   else, so the address a sandbox asks for is always the one its VIF may send from.
agw_dhcp_hosts() {
	local e mac ip seen_m=" " seen_i=" " out=()
	for e in "$@"; do
		mac=${e%%,*} ip=${e#*,}
		[[ $mac =~ ^[0-9a-f]{2}(:[0-9a-f]{2}){5}$ && $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "bad reservation '$e'" >&2; return 1; }
		[[ $seen_m == *" $mac "* ]] && { echo "MAC $mac reserved twice" >&2; return 1; }
		[[ $seen_i == *" $ip "* ]] && { echo "address $ip reserved twice" >&2; return 1; }
		seen_m+="$mac " seen_i+="$ip "
		out+=("$mac,$ip")
	done
	(( ${#out[@]} )) && printf '%s\n' "${out[@]}" | sort
	return 0
}

# agw_jump_keys <sbx-prefix> <shared-key> <ca-key|-> <owner:subnet>...: the jump user's authorized_keys (phase 11,
# PHASE11.md), one entry per line, on stdout. Line 1: the shared sandbox key (the agent's), restricted to port
# forwarding to TCP 22 on .100-.199 of EVERY owner subnet given. Then, when a CA key is given, one
# `cert-authority,principals="sbx-<owner>"` line per owner whose permitopen covers ONLY that owner's subnet: a harness
# certificate the broker signed for one owner opens that owner's sandboxes and nothing else. Keys are "<type> <blob>"
# (no comment); anything malformed is refused (exit 1, nothing printed), as a bad line could widen what the jump allows.
agw_jump_keys() {
	local sbx=$1 pub=$2 ca=$3; shift 3
	local keyre='^ssh-ed25519 [A-Za-z0-9+/]+=*$' e o n i po all=() out
	[[ $pub =~ $keyre ]] || { echo "agw_jump_keys: the shared key must be '<ssh-ed25519> <blob>'" >&2; return 1; }
	[[ $ca == - || $ca =~ $keyre ]] || { echo "agw_jump_keys: the CA key must be '<ssh-ed25519> <blob>' or -" >&2; return 1; }
	[[ $sbx =~ ^[0-9]{1,3}\.[0-9]{1,3}$ ]] || { echo "agw_jump_keys: bad sandbox prefix" >&2; return 1; }
	for e in "$@"; do
		o=${e%%:*} n=${e#*:}
		[[ $o =~ ^[a-z][a-z0-9-]{0,30}$ && $n =~ ^[0-9]{1,3}$ ]] && (( n <= 254 )) || { echo "agw_jump_keys: bad owner:subnet '$e'" >&2; return 1; }
		all+=("$n")
	done
	po=$(for n in "${all[@]}"; do for i in $(seq 100 199); do printf 'permitopen="%s.%s.%s:22",' "$sbx" "$n" "$i"; done; done)
	out=$(printf 'restrict,port-forwarding,%s %s' "${po%,}" "$pub")
	if [[ $ca != - ]]; then
		for e in "$@"; do
			o=${e%%:*} n=${e#*:}
			po=$(for i in $(seq 100 199); do printf 'permitopen="%s.%s.%s:22",' "$sbx" "$n" "$i"; done)
			out+=$'\n'$(printf 'cert-authority,principals="sbx-%s",restrict,port-forwarding,%s %s' "$o" "${po%,}" "$ca")
		done
	fi
	printf '%s\n' "$out"
}
