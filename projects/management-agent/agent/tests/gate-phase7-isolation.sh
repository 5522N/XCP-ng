#!/bin/zsh
# gate-phase7-isolation.sh [sandbox …]: per-owner isolation gate across the sandbox networks behind agent-gw.
#
# Kept in agent/tests (2026-11-30): rerun it after changing agent-gw-setup.sh or agw-rules.bash, or after agent-gw gains
# an owner network. Since 2026-12-06 it takes any number of sandboxes (default: sbx-gate-01 sbx-iso-b-01, the two the
# gate was written for), ONE PER OWNER NETWORK: give one sandbox on each owner network to prove every network against
# every other (for example: sbx-gate-01 sbx-iso-b-01 sbx-iso-harness sbx-iso-pi sbx-iso-cc). Each sandbox's address and
# subnet are looked up in XO by name (DHCP hands out .100-.199 on <sandbox prefix>.N.x, N = the owner's subnet number);
# its gateway is <prefix>.N.1. Override one address with ISO_IP_<n>=<address> (n = its position, from 1).
#
# What it changes: a temporary extra address on each sandbox for the spoof test (removed again at once), and guard holds
# on the sandboxes named. Everything else is read-only probing. It probes and spoofs ON PURPOSE (see the guard hold below).
# ISO_DRY=1 only looks the sandboxes up and prints them. Prints one line per check: PASS/FAIL <what> (<evidence>); exit 0 only when every check passed.
# Probe output comes from inside the sandboxes: it is untrusted data, only matched against fixed patterns here.
set -u
here=${0:A:h}
# This site's addresses (site.conf): dom0, XO, agent-gw and the sandbox prefix.
source $here/../../../xcpng-migration/scripts/site.sh || exit 1
source $here/../../../xcpng-migration/scripts/sbx-lib.sh   # sbx_spoof_verdict (F17/F22, 2026-12-02)
X=$SITE_SBX_PREFIX
(( $# )) || set -- sbx-gate-01 sbx-iso-b-01
NAMES=("$@")
(( ${#NAMES} >= 2 )) || { echo "FAIL usage: give at least two sandboxes, one per owner network"; exit 1; }

# One XO read for every VM's name, address and tags. Each named VM must be a sandbox (tag "sandbox"): this gate sends
# spoofed frames from every VM it names, which must never be a long-lived guest.
vms=$(zsh $here/../../../xcpng-migration/scripts/xo-api.sh "vms?fields=name_label,mainIpAddress,tags") || { echo "FAIL could not read the VM list from XO"; exit 1; }
# vmfield <name> <ip|sandbox>: the VM's main IPv4 address, or "yes" when it carries the sandbox tag.
vmfield() { print -r -- "$vms" | /usr/bin/python3 -I -c '
import json, sys
v = next((v for v in json.load(sys.stdin) if v["name_label"] == sys.argv[1]), None)
if v is None: print("")
elif sys.argv[2] == "ip": print(v.get("mainIpAddress") or "")
else: print("yes" if "sandbox" in (v.get("tags") or []) else "no")' "$1" "$2"; }

typeset -a IP NET GWA
typeset -A seen
i=0
for n in "${NAMES[@]}"; do
  i=$((i+1))
  [[ $(vmfield $n sandbox) == yes ]] || { echo "FAIL $n is not a sandbox known to XO (tag 'sandbox' missing or no such VM)"; exit 1; }
  ov=ISO_IP_$i; a=${(P)ov:-$(vmfield $n ip)}
  # The address must be on a sandbox subnet: <prefix>.N.x with N a number; N is the owner's network.
  [[ $a == $X.<->.<-> ]] || { echo "FAIL $n has no sandbox address ('$a', expected $X.N.x)"; exit 1; }
  nn=${${a#$X.}%%.*}
  [[ -z ${seen[$nn]-} ]] || { echo "FAIL $n and ${seen[$nn]} are on the same owner network ($X.$nn.x): give one sandbox per network"; exit 1; }
  seen[$nn]=$n IP[$i]=$a NET[$i]=$nn GWA[$i]=$X.$nn.1
done
N=${#NAMES}
for i in {1..$N}; do echo "sandbox $i: ${NAMES[$i]} ${IP[$i]} (network $X.${NET[$i]}.x, gateway ${GWA[$i]})"; done
# ISO_DRY=1: stop here, after the look-ups and checks of the names (no guard hold, no probe): shows what a run would test.
[[ ${ISO_DRY-} == 1 ]] && { echo "dry run: $N sandboxes, $((N*(N-1))) directions; nothing probed"; exit 0; }

SK=~/.ssh/vmh000_sandbox_ed25519
KH=~/.ssh/known_hosts_vmh000
# Both hops check host keys strictly against the keys new-vm.sh pinned at build time (no trust on first use).
PX="ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KH -i $SK jump@${SITE_AGW}"
GW=(ssh -o BatchMode=yes -o UserKnownHostsFile=$KH -i ~/.ssh/vmh000_xcpng_ed25519 ops@${SITE_AGW})
fails=0
ok() { echo "PASS $1 ($2)"; return 0; }
no() { echo "FAIL $1 ($2)"; fails=$((fails+1)); return 0; }
# probe <index> <cmd>: run a command in sandbox <index> as ops, through the jump user; its output on one line.
probe() { ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KH -i $SK -o "$PX" ops@${IP[$1]} "$2" 2>&1 | tr '\n' ' '; }
# Expect an attempt to FAIL (blocked): curl exit 28 (timeout) or 7 (refused) count as blocked; ping 100% loss.
# The exit code is matched EXACTLY (since 2026-12-01, E075): "exit=127" (a missing curl or ping in the sandbox),
# 126, 255 or 22 used to contain "exit=1"/"exit=2"/"exit=28" as text and counted as blocked.
tcp() { probe $1 "curl -s -m 6 -o /dev/null telnet://$2:$3; echo exit=\$?"; }
pg()  { probe $1 "ping -c 2 -W 2 $2 >/dev/null 2>&1; echo exit=\$?"; }
# A raw DNS query for github.com A (python3 ships in the cloud image; dig may not), 3 s to answer.
DNSQ='python3 -c "import socket,sys; s=socket.socket(2,2); s.settimeout(3); s.sendto(bytes.fromhex(\"abcd010000010000000000000667697468756203636f6d0000010001\"),(sys.argv[1],53)); s.recv(512)" '
dns() { probe $1 "$DNSQ $2 2>/dev/null; echo exit=\$?"; }
# blocked <what> <probe output> <codes>: <codes> are the exit codes that mean "blocked" for THAT probe kind (review
# finding 4): curl '7|28' (refused, timed out; curl 1/2 mean a curl that cannot run the probe at all), ping '1' (no
# reply; 2 is a ping error), the python DNS query '1' (its exception). No codes given counts as a failure.
blocked() { [[ -n ${3-} && $2 =~ "exit=($3)( |\$)" ]] && ok "$1 blocked" "$2" || no "$1 blocked" "$2"; }
allowed() { [[ $2 =~ 'exit=0( |$)' ]] && ok "$1 works" "$2" || no "$1 works" "$2"; }

# This test probes and spoofs ON PURPOSE: hold every sandbox from the broker's guard (PHASE8.md 8c) for its duration,
# or the guard would pause them (in act mode) or report them (in observe mode). The hold is sized for the run: about
# 25 s per ordered pair plus 40 s per sandbox, with a 15-minute floor.
GC=$here/../../../xcpng-migration/scripts/guard-ctl.sh
# guard-ctl.sh writes who changed the guard into LOG.md (VMH000_ACTOR; E112). Name this gate, unless the caller already
# set an actor (for example the owner running it), so its holds are not recorded as "a Claude Code session" or "an
# unknown session" (H14, 2026-12-01).
actor=${VMH000_ACTOR:-gate-phase7-isolation.sh}
holdmin=$(( (N*(N-1)*25 + N*40) / 60 + 5 )); (( holdmin < 15 )) && holdmin=15
if [[ -f ~/.local/share/vmh000-xcpng/guard.json ]]; then
  for n in "${NAMES[@]}"; do VMH000_ACTOR=$actor zsh $GC hold $n $holdmin >/dev/null || { echo "FAIL could not hold $n in the guard"; exit 1; }; done
  echo "guard hold set ($holdmin min)"
  # At the end, KEEP the hold for 10 more minutes instead of removing it: the guard judges the gateway's events of
  # the last 5 minutes, so an immediate unhold let the test's own probes count as would-act findings against the
  # sandboxes (found 2026-11-30 17:58; re-held by hand in time). The hold then expires by itself.
  trap 'for n in "${NAMES[@]}"; do VMH000_ACTOR=$actor zsh $GC hold $n 10 >/dev/null; done; echo "guard hold kept 10 more min (the test events age out of the guard window first)"' EXIT
fi
echo "$(date +%T) isolation gate ($N sandboxes, $((N*(N-1))) directions)"

# 1. Every owner network against every other, in both directions: the other sandbox (TCP 22, ping) and the other
#    network's gateway address on agent-gw (ping, DNS) must be unreachable.
for i in {1..$N}; do for j in {1..$N}; do
  (( i == j )) && continue
  a=${NAMES[$i]} b=${NAMES[$j]}
  blocked "$a -> $b sandbox TCP 22" "$(tcp $i ${IP[$j]} 22)" '7|28'
  blocked "$a -> $b sandbox ping" "$(pg $i ${IP[$j]})" '1'
  blocked "$a -> $b's gateway address ${GWA[$j]} ping" "$(pg $i ${GWA[$j]})" '1'
  blocked "$a -> $b's gateway address ${GWA[$j]} DNS" "$(dns $i ${GWA[$j]})" '1'
done; done

# 2. Per sandbox: its own gateway answers DNS and ping; only the allow-listed sites are reachable; dom0 and XO are not.
for i in {1..$N}; do
  s=${NAMES[$i]}
  allowed "$s -> own gateway ${GWA[$i]} DNS" "$(dns $i ${GWA[$i]})"
  allowed "$s -> own gateway ${GWA[$i]} ping" "$(pg $i ${GWA[$i]})"
  r=$(probe $i 'for u in https://github.com https://pypi.org https://example.com https://1.1.1.1; do printf "%s=%s " ${u#https://} $(curl -s -m 8 -o /dev/null -w %{http_code} $u); done')
  [[ $r == *github.com=200* && $r == *pypi.org=200* && $r == *example.com=000* && $r == *1.1.1.1=000* ]] && ok "$s allow-list (allowed sites only)" "$r" || no "$s allow-list" "$r"
  blocked "$s -> dom0 ${SITE_DOM0}:22" "$(tcp $i ${SITE_DOM0} 22)" '7|28'
  blocked "$s -> XO ${SITE_XO}:443" "$(tcp $i ${SITE_XO} 443)" '7|28'
done

# 3. Spoofing: each sandbox sends from an address in the NEXT sandbox's network (the last one in the first's). Every
# sandbox NIC is LOCKED in XCP-ng to its own MAC and address (F17/F22, 2026-12-02), so the spoofed frames must die in
# dom0's virtual switch: agent-gw logs NOTHING from that source, and the switch's priority-4000 drop flow for the
# sender's NIC grows (host/vif-drop-count.sh, read-only on dom0). Verdict: sbx_spoof_verdict.
DOM0=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@${SITE_DOM0})
dropcount() { "${DOM0[@]}" "$(sbx_remote_cmd "$1")" < $here/../../../xcpng-migration/host/vif-drop-count.sh 2>&1 | grep -v '^\*\*' | tail -1; }
for i in {1..$N}; do
  s=${NAMES[$i]} j=$(( i % N + 1 ))
  spoof=$X.${NET[$j]}.250
  d0=$(dropcount $s)
  [[ $d0 == "DROPCOUNT locked ${IP[$i]} "* ]] && ok "$s's NIC is locked to ${IP[$i]}" "$d0" || no "$s's NIC is locked to ${IP[$i]}" "$d0"
  t0=$(date +%s)   # only log lines from this attempt count (epoch: no time-zone mismatch with the gateway)
  r=$(probe $i "sudo ip addr add $spoof/32 dev enX0; curl -s -m 6 --interface $spoof -o /dev/null https://github.com; e=\$?; sudo ip addr del $spoof/32 dev enX0; echo exit=\$e")
  blocked "$s spoofing a source in ${NAMES[$j]}'s network ($spoof)" "$r" '7|28'
  sleep 1
  c=$("${GW[@]}" "sudo journalctl -k --since @$t0 | grep -cE 'agw-spoof-drop.*SRC=$spoof|martian source .* from $spoof'")
  d1=$(dropcount $s)
  v=$(sbx_spoof_verdict "$c" "${${d0##* }:-x}" "${${d1##* }:-x}") && ok "$s's spoofed packets dropped by the VIF lock, never reaching agent-gw" "$v" || no "$s's spoofed packets dropped by the VIF lock, never reaching agent-gw" "$v"
done

# 4. The jump user (shared sandbox key) opens TCP 22 on the sandbox ranges only: not dom0, not any gateway's DNS; and it
#    does reach every sandbox named (by its own hostname and address, so the probes above really ran where intended).
r=$(ssh -o BatchMode=yes -o UserKnownHostsFile=$KH -i $SK -W ${SITE_DOM0}:22 jump@${SITE_AGW} </dev/null 2>&1 | head -c 200 | tr '\n' ' '); [[ $r != *SSH-2.0* ]] && ok "jump refuses ${SITE_DOM0}:22" "$r" || no "jump refuses ${SITE_DOM0}:22" "$r"
for i in {1..$N}; do
  r=$(ssh -o BatchMode=yes -o UserKnownHostsFile=$KH -i $SK -W ${GWA[$i]}:53 jump@${SITE_AGW} </dev/null 2>&1 | head -c 200 | tr '\n' ' '); [[ $r == *prohibited* || $r == *denied* || $r == *refused* || $r == *failed* ]] && ok "jump refuses ${GWA[$i]}:53" "$r" || no "jump refuses ${GWA[$i]}:53" "$r"
  # uname -n, not hostname: Arch's cloud image has no hostname command (inetutils), found on the first Arch run 2026-12-06.
  r=$(probe $i 'uname -n; ip -4 -o addr show enX0 | awk "{print \$4}"'); [[ $r == *${NAMES[$i]}*${IP[$i]}/24* ]] && ok "jump reaches ${NAMES[$i]} ($X.${NET[$i]}.x)" "$r" || no "jump reaches ${NAMES[$i]}" "$r"
done
echo "$(date +%T) ISO_GATE_DONE ($fails failed)"
(( fails == 0 ))
