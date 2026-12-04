#!/bin/bash
# agw-rules-test.sh: unit test for agw-rules.bash (the nftables ruleset and the DHCP reservations file agent-gw-setup.sh
# writes on agent-gw), run on the Mac with test values only. No ssh, no host: the functions only print.
# Run: bash projects/xcpng-migration/scripts/agw-rules-test.sh   (PASS/FAIL per check; exit 1 on a failure)
#
# It checks the properties security finding F25 needs (2026-12-02): every logged rule is metered per sender (input
# interface and source MAC), keeps its log prefix exactly, applies its verdict to every packet whatever the meter says,
# and the old shared bucket survives only as the overflow path; F27's DNS/DHCP limits are unchanged. And for F17/F22:
# the reservations file refuses malformed entries and a MAC or an address reserved twice.
# The real kernel check (`nft -c`) needs a Linux host: see the DEPLOY notes of the 2026-12-02 security round.
set -u
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=agw-rules.bash
source "$here/agw-rules.bash"
fails=0
check() { if [[ $2 == 0 ]]; then echo "PASS  $1"; else echo "FAIL  $1${3:+: $3}"; fails=$((fails + 1)); fi; }
ok() { "$@" >/dev/null 2>&1; echo $?; }

# Test values only: the self-test range 10.99.0.0/16, made-up interface names.
rules=$(agw_nft_ruleset wan0 10.99 ifa:0 ifb:3)

# 1. Every rule that logs is one of exactly two kinds: the per-sender metered rule (update @logm_*) or the overflow
#    rule (shared bucket, no verdict). Nothing else logs.
bad=$(grep 'log prefix' <<< "$rules" | grep -v 'update @logm_[a-z]* { iifname . ether saddr limit rate 20/second burst 50 packets } log prefix "agw-[a-z-]* " \(drop\|accept\)$' |
	grep -v '^ *.*limit rate 20/second burst 50 packets log prefix "agw-[a-z-]* "$' || true)
check "every logging rule is either metered per sender or the overflow rule" "$([[ -z $bad ]]; echo $?)" "$bad"

# 2. Each metered rule is followed by: the over-limit verdict (same match, set lookup), the overflow log (same match,
#    shared bucket, same prefix) and the bare verdict (same match): the verdict reaches every packet.
groups=0 broken=
L=(); while IFS= read -r x; do L+=("$x"); done <<< "$rules"   # (no mapfile: macOS /bin/bash is 3.2)
for ((i = 0; i < ${#L[@]}; i++)); do
	line=${L[$i]}
	[[ $line =~ ^(\ *)(.*)update\ @(logm_[a-z]+)\ \{\ iifname\ \.\ ether\ saddr\ limit\ rate\ 20/second\ burst\ 50\ packets\ \}\ log\ prefix\ \"([a-z-]+\ )\"\ (drop|accept)$ ]] || continue
	ind=${BASH_REMATCH[1]} m=${BASH_REMATCH[2]} set=${BASH_REMATCH[3]} pfx=${BASH_REMATCH[4]} v=${BASH_REMATCH[5]}
	groups=$((groups + 1))
	[[ ${L[$((i + 1))]} == "$ind${m}iifname . ether saddr @$set $v" ]] || broken+=" [over-limit after: $line]"
	[[ ${L[$((i + 2))]} == "$ind${m}limit rate 20/second burst 50 packets log prefix \"$pfx\"" ]] || broken+=" [overflow after: $line]"
	[[ ${L[$((i + 3))]} == "$ind$m$v" ]] || broken+=" [verdict after: $line]"
done
check "each metered rule is followed by its over-limit verdict, overflow log and verdict (same match)" "$([[ -z $broken ]]; echo $?)" "$broken"
# ipv6 1 + per-interface in-drop 2 + catch-all in-drop 1 + spoof 2 + lan 1 + allow 1 + drop 1 = 9
check "nine logged rules for two owner networks (as before the change)" "$([[ $groups == 9 ]]; echo $?)" "got $groups"

# 3. The log prefixes are exactly the ones the guard parses, with their trailing space.
pf=$(grep -o 'log prefix "[^"]*"' <<< "$rules" | sort -u | tr '\n' '|')
check "log prefixes unchanged" "$([[ $pf == 'log prefix "agw-allow "|log prefix "agw-drop "|log prefix "agw-in-drop "|log prefix "agw-lan-drop "|log prefix "agw-spoof-drop "|' ]]; echo $?)" "$pf"
check "each prefix has its own meter set" "$([[ $(grep -c 'update @logm_lan .*"agw-lan-drop "' <<< "$rules") == 1 && $(grep -c 'update @logm_in .*"agw-in-drop "' <<< "$rules") == 4 && $(grep -c 'update @logm_spoof .*"agw-spoof-drop "' <<< "$rules") == 2 && $(grep -c 'update @logm_allow .*"agw-allow "' <<< "$rules") == 1 && $(grep -c 'update @logm_drop .*"agw-drop "' <<< "$rules") == 1 ]]; echo $?)"

# 4. The meter sets are declared in the kept-table block, keyed by interface and MAC, with a size bound and expiry.
for s in "${AGW_METER_SETS[@]}"; do
	grep -qx "  set $s { type ifname . ether_addr; flags dynamic,timeout; timeout 1m; size 4096; }" <<< "$rules"
	check "set $s declared (ifname . ether_addr, dynamic, timeout, size)" $?
done
first_flush=$(grep -n '^flush chain' <<< "$rules" | head -1 | cut -d: -f1)
last_decl=$(grep -n '^  set logm_' <<< "$rules" | tail -1 | cut -d: -f1)
check "the sets are declared before the chains are flushed (kept across runs)" "$([[ $last_decl -lt $first_flush ]]; echo $?)"

# 5. F27's DNS/DHCP limits are there, per interface, unchanged, and before the conntrack accept.
for x in "ifa 10.99.0.1" "ifb 10.99.3.1"; do
	set -- $x
	grep -qx "    iifname \"$1\" ip daddr $2 udp dport 53 limit rate over 100/second burst 300 packets counter drop" <<< "$rules" &&
		grep -qx "    iifname \"$1\" ip daddr $2 tcp dport 53 limit rate over 8 kbytes/second burst 32 kbytes counter drop" <<< "$rules" &&
		grep -qx "    iifname \"$1\" ip daddr { $2, 255.255.255.255 } udp dport 67 limit rate over 10/second burst 40 packets counter drop" <<< "$rules"
	check "F27 DNS/DHCP limits for $1 unchanged" $?
done
dl=$(grep -n 'udp dport 67 limit rate over' <<< "$rules" | tail -1 | cut -d: -f1); ct=$(grep -n 'ct state established,related accept' <<< "$rules" | head -1 | cut -d: -f1)
check "DNS/DHCP limits come before the conntrack accept" "$([[ $dl -lt $ct ]]; echo $?)"

# 6. The other rules are unchanged: spoof per subnet, LAN ranges, allow4 ports, NAT.
grep -q 'iifname "ifb" ip saddr != 10.99.3.0/24 update @logm_spoof' <<< "$rules"; check "spoof rule per owner subnet" $?
grep -q 'iifname != "wan0" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 } update @logm_lan' <<< "$rules"; check "LAN-drop ranges unchanged" $?
grep -qx '    iifname != "wan0" oifname "wan0" ip daddr @allow4 tcp dport { 80, 443 } ct state new accept' <<< "$rules"; check "allow4 accept unchanged (verdict for every packet)" $?
grep -qx '    oifname "wan0" ip saddr 10.99.0.0/16 masquerade' <<< "$rules"; check "NAT unchanged" $?
check "no braces left unbalanced" "$([[ $(tr -cd '{' <<< "$rules" | wc -c) == $(tr -cd '}' <<< "$rules" | wc -c) ]]; echo $?)"

# 7. DHCP reservations.
out=$(agw_dhcp_hosts "02:00:00:00:00:12,10.99.3.150" "02:00:00:00:00:11,10.99.0.120")
check "reservations: sorted MAC,address lines" "$([[ $out == $'02:00:00:00:00:11,10.99.0.120\n02:00:00:00:00:12,10.99.3.150' ]]; echo $?)" "$out"
check "reservations: none is fine (empty file)" "$([[ $(agw_dhcp_hosts) == "" ]] && agw_dhcp_hosts; echo $?)"
check "reservations: a MAC reserved twice is refused" "$([[ $(ok agw_dhcp_hosts 02:00:00:00:00:11,10.99.0.120 02:00:00:00:00:11,10.99.0.121) == 1 ]]; echo $?)"
check "reservations: an address reserved twice is refused" "$([[ $(ok agw_dhcp_hosts 02:00:00:00:00:11,10.99.0.120 02:00:00:00:00:12,10.99.0.120) == 1 ]]; echo $?)"
check "reservations: an upper-case or short MAC is refused" "$([[ $(ok agw_dhcp_hosts 02:00:00:00:00:AA,10.99.0.120) == 1 && $(ok agw_dhcp_hosts 02:00:00:00:00,10.99.0.120) == 1 ]]; echo $?)"
check "reservations: a malformed address or extra field is refused" "$([[ $(ok agw_dhcp_hosts 02:00:00:00:00:11,10.99.0) == 1 && $(ok agw_dhcp_hosts '02:00:00:00:00:11,10.99.0.1,set:x') == 1 && $(ok agw_dhcp_hosts $'02:00:00:00:00:11,10.99.0.1\nx') == 1 ]]; echo $?)"

# 8. The jump user's keys (phase 11): the shared sandbox key may open every owner subnet's .100-.199 on port 22; each
#    owner's certificate line (principal sbx-<owner>) opens ONLY its own subnet; no CA = no certificate line.
K="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIShared"; CA="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICa"
jk=$(agw_jump_keys 10.99 "$K" "$CA" alpha:0 beta:3)
nl() { wc -l | tr -d ' '; }; npo() { grep -o permitopen | wc -l | tr -d ' '; }   # (macOS wc pads with spaces)
check "jump keys: three lines (shared key, two owners)" "$([[ $(nl <<< "$jk") == 3 ]]; echo $?)"
l1=$(sed -n 1p <<< "$jk"); la=$(grep 'principals="sbx-alpha"' <<< "$jk"); lb=$(grep 'principals="sbx-beta"' <<< "$jk")
check "jump keys: shared key line restricted, both subnets, ends with the key" "$([[ $l1 == 'restrict,port-forwarding,permitopen="10.99.0.100:22",'* && $l1 == *'permitopen="10.99.3.199:22" '"$K" && $(npo <<< "$l1") == 200 ]]; echo $?)"
check "jump keys: alpha's certificate opens 10.99.0.100-199 only" "$([[ $la == 'cert-authority,principals="sbx-alpha",restrict,port-forwarding,'* && $la == *" $CA" && $(npo <<< "$la") == 100 && $la != *10.99.3.* && $la == *'"10.99.0.100:22"'* && $la == *'"10.99.0.199:22"'* ]]; echo $?)" 
check "jump keys: beta's certificate opens 10.99.3.x only" "$([[ $(npo <<< "$lb") == 100 && $lb != *10.99.0.* ]]; echo $?)"
check "jump keys: no CA, no certificate line" "$([[ $(agw_jump_keys 10.99 "$K" - alpha:0) != *cert-authority* && $(agw_jump_keys 10.99 "$K" - alpha:0 | nl) == 1 ]]; echo $?)"
check "jump keys: a bad owner, subnet or key is refused" "$([[ $(ok agw_jump_keys 10.99 "$K" "$CA" 'Al pha:0') == 1 && $(ok agw_jump_keys 10.99 "$K" "$CA" alpha:300) == 1 && $(ok agw_jump_keys 10.99 'ssh-rsa AAAA x' "$CA" alpha:0) == 1 && $(ok agw_jump_keys 10.99 "$K" 'ssh-ed25519 AA"x' alpha:0) == 1 ]]; echo $?)"

if (( fails )); then echo "agw-rules-test: $fails FAILED"; exit 1; fi
echo "agw-rules-test: all passed"
