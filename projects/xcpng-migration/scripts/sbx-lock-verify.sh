#!/bin/zsh
# sbx-lock-verify.sh: prove on the live host that a LOCKED sandbox VIF drops frames sent under a forged source MAC
# (security findings F17/F22, 2026-12-02), so the source MAC agent-gw logs (the guard's attribution) is the sender's.
# Run on the Mac AFTER sbx-vif-lock.sh lock <vm> and sbx-hostkey-repin.sh <vm> (or on a sandbox built since then):
#   zsh projects/xcpng-migration/scripts/sbx-lock-verify.sh <vm>
#
# What it does (a live test that sends crafted frames from inside a sandbox: tell the owner first):
#   1. holds <vm> in the guard for 15 minutes (guard-ctl.sh hold), so the test frames cannot get it paused;
#   2. reads on dom0 the packet count of the VIF's "drop everything else" flow (priority 4000 in the virtual switch,
#      written by dom0's setup-vif-rules for a locked VIF);
#   3. in the sandbox (ssh as ops through agent-gw's jump user, host key checked against the Mac's pin), sends 20 UDP
#      frames to the gateway's own address, port 9, with its REAL MAC, then 20 with a FORGED MAC (02:00:00:00:00:99),
#      over a raw socket (python3, as root): both carry its own address, and port 9 is dropped and logged by agent-gw's
#      input chain as agw-in-drop with the sender's MAC (the very line the guard reads);
#   4. reads agent-gw's kernel log since step 3: lines from the real MAC must be there (the test reached agent-gw), and
#      none from the forged MAC; and the dom0 drop count must have grown by at least 20.
# One port and one target only, so it stays far below the guard's G1/G5 thresholds even without the hold.
# Changes nothing on the host except the guard hold (it expires by itself). Output: last line VERIFY_OK or VERIFY_FAILED.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/sbx-lib.sh
K=~/.ssh/vmh000_xcpng_ed25519 SK=~/.ssh/vmh000_sandbox_ed25519 KH=~/.ssh/known_hosts_vmh000
DOM0=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i $K root@$SITE_DOM0)
AGW=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o UserKnownHostsFile=$KH -i $K ops@$SITE_AGW)
die() { echo "VERIFY_FAILED: $*"; exit 1; }
vmname=${1:?usage: sbx-lock-verify.sh <vm>}
[[ $vmname =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' ]] || die "bad VM name"
FORGED=02:00:00:00:00:99

# The VIF: locked to its address; its switch port and drop-flow count.
flows() {
  "${DOM0[@]}" bash -s -- "$vmname" <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
vm=$(xe vm-list name-label="$1" is-a-snapshot=false --minimal); case $vm in ""|*,*) echo "FAIL no single VM $1"; exit 1 ;; esac
vif=$(xe vif-list vm-uuid=$vm --minimal); case $vif in ""|*,*) echo "FAIL not one NIC"; exit 1 ;; esac
lm=$(xe vif-param-get uuid=$vif param-name=locking-mode) a4=$(xe vif-param-get uuid=$vif param-name=ipv4-allowed | tr -d ' ')
mac=$(xe vif-param-get uuid=$vif param-name=MAC) dom=$(xe vm-param-get uuid=$vm param-name=dom-id) dev=$(xe vif-param-get uuid=$vif param-name=device)
port=vif$dom.$dev; br=$(ovs-vsctl port-to-br $port) || { echo "FAIL no switch port $port"; exit 1; }
ofp=$(ovs-vsctl get Interface $port ofport)
n=$(ovs-ofctl dump-flows $br "in_port=$ofp" | grep 'priority=4000' | grep -o 'n_packets=[0-9]*' | cut -d= -f2 | head -1)
echo "OK $lm $a4 $mac ${n:-none}"
DOM0
}
f0=$(flows); l0=${f0##*$'\n'}
[[ $l0 == OK\ * ]] || die "dom0: ${l0#FAIL }"
read -r _ lm ip mac n0 <<< "$l0"
sbx_lock_state_ok $lm $ip $ip || die "$vmname's VIF is not locked (locking-mode $lm): run sbx-vif-lock.sh lock $vmname first"
[[ $n0 == <-> ]] || die "no drop flow found for $vmname's switch port (is the lock applied in the switch?)"
gwip=${ip%.*}.1
echo "  $vmname: $mac / $ip, locked; drop flow count before: $n0"

zsh $here/guard-ctl.sh hold $vmname 15 | sed 's/^/  guard: /' || die "could not hold $vmname in the guard"
start=$("${AGW[@]}" 'date -u "+%Y-%m-%d %H:%M:%S"') || die "agent-gw unreachable"

# The frames, from inside the sandbox (its host key checked against the Mac's pin for its address).
PY='import socket,struct,sys
ifc,src_ip,dst_ip,dst_mac,real,forged=sys.argv[1:7]
def mac(m): return bytes.fromhex(m.replace(":",""))
def csum(b):
    s=sum(struct.unpack("!%dH"%(len(b)//2),b)); s=(s>>16)+(s&0xffff); s+=s>>16; return (~s)&0xffff
def frame(smac):
    udp=struct.pack("!HHHH",40009,9,8,0)
    ip=struct.pack("!BBHHHBBH4s4s",0x45,0,28,0,0,64,17,0,socket.inet_aton(src_ip),socket.inet_aton(dst_ip))
    ip=ip[:10]+struct.pack("!H",csum(ip))+ip[12:]
    return mac(dst_mac)+mac(smac)+b"\x08\x00"+ip+udp
s=socket.socket(socket.AF_PACKET,socket.SOCK_RAW); s.bind((ifc,0))
for smac in (real,forged):
    for i in range(20): s.send(frame(smac))
print("SENT")'
REMOTE="ifc=\$(ip -o -4 addr show | awk '\$4 ~ /^${ip//./\\.}\\// {print \$2; exit}'); gmac=\$(ip neigh show $gwip | awk '{print \$5; exit}'); [ -n \"\$gmac\" ] || { ping -c1 -W2 $gwip >/dev/null; gmac=\$(ip neigh show $gwip | awk '{print \$5; exit}'); }; sudo python3 -c ${(qq)PY} \"\$ifc\" $ip $gwip \"\$gmac\" $mac $FORGED"
sent=$(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile=$KH -i $SK \
  -o "ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=$KH -i $SK jump@$SITE_AGW" ops@$ip "$REMOTE" 2>&1)
[[ $sent == *SENT* ]] || die "could not send the test frames from $vmname: $sent"
sleep 3

logs=$("${AGW[@]}" "sudo journalctl -k --since ${(qq)start} --no-pager -o cat | grep 'agw-in-drop' | grep 'DPT=9 '" 2>&1)
real_n=$(print -r -- "$logs" | grep -ci "MAC=[0-9a-f:]*:${mac}:08:00" || true)
forged_n=$(print -r -- "$logs" | grep -ci "MAC=[0-9a-f:]*:${FORGED}:08:00" || true)
f1=$(flows); l1=${f1##*$'\n'}; read -r _ _ _ _ n1 <<< "$l1"
echo "  agent-gw logged $real_n line(s) from the real MAC and $forged_n from the forged one (log rate limit: up to 20 a second each)"
echo "  dom0 drop flow count after: ${n1:-?} (was $n0)"
(( real_n > 0 )) || die "no line from the real MAC reached agent-gw: the test did not get through, so it proves nothing"
(( forged_n == 0 )) || die "frames with the FORGED MAC reached agent-gw: the VIF lock is not working"
[[ $n1 == <-> ]] && (( n1 - n0 >= 20 )) || die "the switch's drop count did not grow by 20 (before $n0, after ${n1:-?})"
echo "  forged-MAC frames were dropped in the virtual switch; the MAC agent-gw logs is the sender's"
echo VERIFY_OK
