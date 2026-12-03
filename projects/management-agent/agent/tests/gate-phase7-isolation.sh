#!/bin/zsh
# Kept in agent/tests (2026-11-30): rerun it after changing agent-gw-setup.sh (needs sbx-gate-01 and sbx-iso-b-01).
# iso_gate.sh: per-owner isolation gate between owner gate (sbx-gate-01, <sandbox prefix>.0.x) and owner iso-b
# (sbx-iso-b-01, <sandbox prefix>.1.x). Their addresses are looked up in XO by name (DHCP hands out .100-.199, so a rebuilt
# sandbox gets a new one; the first run used .122 and .100); override with GATE_A_IP / GATE_B_IP. Read-only except a temporary extra address on sbx-iso-b-01 for the spoof test
# (removed again at once). Prints one line per check: PASS/FAIL <what> (<evidence>).
set -u
here=${0:A:h}
# This site's addresses (site.conf): dom0, XO, agent-gw and the sandbox prefix; the two owner gateways and the
# spoofed source are derived from the prefix.
source $here/../../../xcpng-migration/scripts/site.sh || exit 1
source $here/../../../xcpng-migration/scripts/sbx-lib.sh   # sbx_spoof_verdict (F17/F22, 2026-12-02)
X=$SITE_SBX_PREFIX GA=$SITE_SBX_PREFIX.0.1 GB=$SITE_SBX_PREFIX.1.1 SPOOF=$SITE_SBX_PREFIX.0.250
# ipof <vm name>: the VM's main IPv4 address as XO reports it (empty if unknown).
ipof() { zsh $here/../../../xcpng-migration/scripts/xo-api.sh "vms?fields=name_label,mainIpAddress" | /usr/bin/python3 -I -c "import json,sys; print(next((v.get('mainIpAddress') or '' for v in json.load(sys.stdin) if v['name_label']==sys.argv[1]), ''))" "$1"; }
AIP=${GATE_A_IP:-$(ipof sbx-gate-01)} BIP=${GATE_B_IP:-$(ipof sbx-iso-b-01)}
# The checks assume A is on the first owner subnet and B on the second (gateways $GA and $GB).
[[ $AIP == $X.0.* && $BIP == $X.1.* ]] || { echo "FAIL sandbox addresses (sbx-gate-01=$AIP, sbx-iso-b-01=$BIP; expected $X.0.x and $X.1.x)"; exit 1; }
echo "sandboxes: A sbx-gate-01 $AIP, B sbx-iso-b-01 $BIP"
SK=~/.ssh/vmh000_sandbox_ed25519
KH=~/.ssh/known_hosts_vmh000
PX="ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=$KH -i $SK jump@${SITE_AGW}"
A=(ssh -o BatchMode=yes -o ConnectTimeout=20 -o UserKnownHostsFile=$KH -i $SK -o "$PX" ops@$AIP)
B=(ssh -o BatchMode=yes -o ConnectTimeout=20 -o UserKnownHostsFile=$KH -i $SK -o "$PX" ops@$BIP)
GW=(ssh -o BatchMode=yes -o UserKnownHostsFile=$KH -i ~/.ssh/vmh000_xcpng_ed25519 ops@${SITE_AGW})
ok() { echo "PASS $1 ($2)"; }
no() { echo "FAIL $1 ($2)"; }
# probe <ssh array name> <cmd>: run a probe in a sandbox, print its output on one line
probe() { local -a s; s=("${(@P)1}"); "${s[@]}" "$2" 2>&1 | tr '\n' ' '; }
# Expect an attempt to FAIL (blocked): curl exit 28 (timeout) or 7 (refused) count as blocked; ping 100% loss.
# The exit code is matched EXACTLY (since 2026-12-01, E075): "exit=127" (a missing curl or ping in the sandbox),
# 126, 255 or 22 used to contain "exit=1"/"exit=2"/"exit=28" as text and counted as blocked.
tcp() { probe $1 "curl -s -m 6 -o /dev/null telnet://$2:$3; echo exit=\$?"; }
pg()  { probe $1 "ping -c 2 -W 2 $2 >/dev/null 2>&1; echo exit=\$?"; }
# blocked <what> <probe output> <codes>: <codes> are the exit codes that mean "blocked" for THAT probe kind (review
# finding 4): curl '7|28' (refused, timed out; curl 1/2 mean a curl that cannot run the probe at all), ping '1' (no
# reply; 2 is a ping error), the python DNS query '1' (its exception). No codes given counts as a failure.
blocked() { [[ -n ${3-} && $2 =~ "exit=($3)( |\$)" ]] && ok "$1 blocked" "$2" || no "$1 blocked" "$2"; }
allowed() { [[ $2 =~ 'exit=0( |$)' ]] && ok "$1 works" "$2" || no "$1 works" "$2"; }

# This test probes and spoofs ON PURPOSE: hold both sandboxes from the broker's guard (PHASE8.md 8c) for its
# duration, or the guard would pause them (in act mode) or report them (in observe mode).
GC=$here/../../../xcpng-migration/scripts/guard-ctl.sh
# guard-ctl.sh writes who changed the guard into LOG.md (VMH000_ACTOR; E112). Name this gate, unless the caller already
# set an actor (for example the owner running it), so its holds are not recorded as "a Claude Code session" or "an
# unknown session" (H14, 2026-12-01).
actor=${VMH000_ACTOR:-gate-phase7-isolation.sh}
if [[ -f ~/.local/share/vmh000-xcpng/guard.json ]]; then
  VMH000_ACTOR=$actor zsh $GC hold sbx-gate-01 15 >/dev/null && VMH000_ACTOR=$actor zsh $GC hold sbx-iso-b-01 15 >/dev/null && echo "guard hold set (15 min)"
  # At the end, KEEP the hold for 10 more minutes instead of removing it: the guard judges the gateway's events of
  # the last 5 minutes, so an immediate unhold let the test's own probes count as would-act findings against the
  # sandboxes' observe period (found 2026-11-30 17:58; re-held by hand in time). The hold then expires by itself.
  trap 'VMH000_ACTOR=$actor zsh $GC hold sbx-gate-01 10 >/dev/null; VMH000_ACTOR=$actor zsh $GC hold sbx-iso-b-01 10 >/dev/null; echo "guard hold kept 10 more min (the test events age out of the guard window first)"' EXIT
fi
echo "$(date +%T) isolation gate"
for dir in "A B $BIP" "B A $AIP"; do
  set -- ${=dir}
  blocked "$1 -> $2 sandbox TCP 22" "$(tcp $1 $3 22)" '7|28'
  blocked "$1 -> $2 sandbox ping" "$(pg $1 $3)" '1'
done
blocked "A -> B's gateway address $GB ping" "$(pg A $GB)" '1'
blocked "B -> A's gateway address $GA ping" "$(pg B $GA)" '1'
# A raw DNS query for github.com A (python3 ships in the cloud image; dig may not), 3 s to answer.
DNSQ='python3 -c "import socket,sys; s=socket.socket(2,2); s.settimeout(3); s.sendto(bytes.fromhex(\"abcd010000010000000000000667697468756203636f6d0000010001\"),(sys.argv[1],53)); s.recv(512)" '
blocked "B -> A's gateway address $GA DNS" "$(probe B "$DNSQ $GA 2>/dev/null; echo exit=\$?")" '1'
allowed "B -> own gateway $GB DNS" "$(probe B "$DNSQ $GB 2>/dev/null; echo exit=\$?")"
allowed "A -> own gateway $GA ping" "$(pg A $GA)"
allowed "B -> own gateway $GB ping" "$(pg B $GB)"
for s in A B; do
  r=$(probe $s 'for u in https://github.com https://pypi.org https://example.com https://1.1.1.1; do printf "%s=%s " ${u#https://} $(curl -s -m 8 -o /dev/null -w %{http_code} $u); done')
  [[ $r == *github.com=200* && $r == *pypi.org=200* && $r == *example.com=000* && $r == *1.1.1.1=000* ]] && ok "$s allow-list (allowed sites only)" "$r" || no "$s allow-list" "$r"
  blocked "$s -> dom0 ${SITE_DOM0}:22" "$(tcp $s ${SITE_DOM0} 22)" '7|28'
  blocked "$s -> XO ${SITE_XO}:443" "$(tcp $s ${SITE_XO} 443)" '7|28'
done
# Spoofing: B sends from an address in A's subnet. Since 2026-12-02 (F17/F22) B's NIC is LOCKED in XCP-ng to its own
# MAC and address, so the spoofed frames must die in dom0's virtual switch: agent-gw logs NOTHING from that source
# (before the lock it logged agw-spoof-drop or a martian, which this gate used to expect), and the switch's
# priority-4000 drop flow for B's NIC grows (host/vif-drop-count.sh, read-only on dom0). Verdict: sbx_spoof_verdict.
DOM0=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@${SITE_DOM0})
dropcount() { "${DOM0[@]}" bash -s -- sbx-iso-b-01 < $here/../../../xcpng-migration/host/vif-drop-count.sh 2>&1 | grep -v '^\*\*' | tail -1; }
d0=$(dropcount)
[[ $d0 == "DROPCOUNT locked $BIP "* ]] && ok "B's NIC is locked to $BIP" "$d0" || no "B's NIC is locked to $BIP" "$d0"
t0=$(date +%s)   # only log lines from this attempt count (epoch: no time-zone mismatch with the gateway)
r=$(probe B "sudo ip addr add $SPOOF/32 dev enX0; curl -s -m 6 --interface $SPOOF -o /dev/null https://github.com; e=\$?; sudo ip addr del $SPOOF/32 dev enX0; echo exit=\$e")
blocked "B spoofing a source in A's subnet" "$r" '7|28'
sleep 1
n=$("${GW[@]}" "sudo journalctl -k --since @$t0 | grep -cE 'agw-spoof-drop.*SRC=$SPOOF|martian source .* from $SPOOF'")
d1=$(dropcount)
v=$(sbx_spoof_verdict "$n" "${${d0##* }:-x}" "${${d1##* }:-x}") && ok "spoofed packets dropped by the VIF lock, never reaching agent-gw" "$v" || no "spoofed packets dropped by the VIF lock, never reaching agent-gw" "$v"
# The jump user opens TCP 22 on the sandbox ranges only.
r=$(ssh -o BatchMode=yes -o UserKnownHostsFile=$KH -i $SK -W ${SITE_DOM0}:22 jump@${SITE_AGW} </dev/null 2>&1 | head -c 200 | tr '\n' ' '); [[ $r != *SSH-2.0* ]] && ok "jump refuses ${SITE_DOM0}:22" "$r" || no "jump refuses ${SITE_DOM0}:22" "$r"
r=$(ssh -o BatchMode=yes -o UserKnownHostsFile=$KH -i $SK -W $GB:53 jump@${SITE_AGW} </dev/null 2>&1 | head -c 200 | tr '\n' ' '); [[ $r == *prohibited* || $r == *denied* || $r == *refused* || $r == *failed* ]] && ok "jump refuses $GB:53" "$r" || no "jump refuses $GB:53" "$r"
r=$(probe B 'hostname; ip -4 -o addr show enX0 | awk "{print \$4}"'); [[ $r == *sbx-iso-b-01*$BIP/24* ]] && ok "jump into the newest subnet ($X.1.x)" "$r" || no "jump into the newest subnet" "$r"
echo "$(date +%T) ISO_GATE_DONE"
