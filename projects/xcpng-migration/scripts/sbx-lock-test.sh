#!/bin/zsh
# sbx-lock-test.sh: tests for the sandbox VIF lock and host key record (security findings F17/F22, 2026-12-02), on the
# Mac, with no host: sbx-lib.sh's functions, and the dom0 halves of new-vm-dom0.sh and sandbox-op.sh (reset) run
# against a FAKE `xe` that keeps its state in a scratch folder and logs every call.
# Run: zsh projects/xcpng-migration/scripts/sbx-lock-test.sh   (PASS/FAIL per check; exit 1 on a failure)
# Test values only (10.99.0.0/16, MACs 02:00:00:00:00:xx).
set -u
here=${0:A:h}
source $here/sbx-lib.sh
fails=0
check() { if [[ $2 == 0 ]]; then echo "PASS  $1"; else echo "FAIL  $1${3:+: $3}"; (( fails++ )); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/sbx-lock-test.XXXXXX")
trap '\rm -rf $T' EXIT

# --- 1. sbx-lib.sh ---------------------------------------------------------------------------------------------------
mkdir $T/hk
blob=$(hostkey_new $T/hk "test host key"); r=$?
check "hostkey_new makes an ed25519 key and prints a well-formed blob" $(( r != 0 )) "$blob"
check "hostkey_new's blob is the public key file's" "$([[ $(awk '{print $2}' $T/hk/ssh_host_ed25519_key.pub) == $blob ]]; echo $?)"
check "hostkey_new's private key has no passphrase and matches" "$([[ $(ssh-keygen -y -f $T/hk/ssh_host_ed25519_key | awk '{print $2}') == $blob ]]; echo $?)"
hostkey_blob_ok "$blob"; check "hostkey_blob_ok accepts a real key" $?
ssh-keygen -q -t ecdsa -N '' -f $T/hk/ec </dev/null
hostkey_blob_ok "$(awk '{print $2}' $T/hk/ec.pub)"; check "hostkey_blob_ok refuses an ecdsa key" $(( $? == 0 ))
hostkey_blob_ok "${blob}A"; check "hostkey_blob_ok refuses a longer value" $(( $? == 0 ))
hostkey_blob_ok "${blob[1,-2]}"; check "hostkey_blob_ok refuses a shorter value" $(( $? == 0 ))
hostkey_blob_ok "$blob x"; check "hostkey_blob_ok refuses a second word" $(( $? == 0 ))
hostkey_blob_ok "$blob"$'\n'"$blob"; check "hostkey_blob_ok refuses two lines" $(( $? == 0 ))
check "sbx_pick_ip: first free from .100" "$([[ $(sbx_pick_ip 10.99.3. 10.99.3.100 10.99.3.101 10.99.2.102) == 10.99.3.102 ]]; echo $?)"
check "sbx_pick_ip: an address in another subnet does not count" "$([[ $(sbx_pick_ip 10.99.3. 10.99.2.100) == 10.99.3.100 ]]; echo $?)"
check "sbx_pick_ip: a prefix of a used address is not taken for it (10.99.3.10 vs .100)" "$([[ $(sbx_pick_ip 10.99.3. 10.99.3.10 10.99.3.1000) == 10.99.3.100 ]]; echo $?)"
check "sbx_pick_ip: words with several addresses count (ipv4-allowed lists)" "$([[ $(sbx_pick_ip 10.99.3. "10.99.3.100 10.99.3.101") == 10.99.3.102 ]]; echo $?)"
all=(); for i in {100..199}; do all+=(10.99.3.$i); done
sbx_pick_ip 10.99.3. $all >/dev/null; check "sbx_pick_ip: a full range fails" $(( $? == 0 ))
sbx_lock_state_ok locked 10.99.3.150 10.99.3.150; check "sbx_lock_state_ok: locked to the address" $?
sbx_lock_state_ok network_default 10.99.3.150 10.99.3.150; check "sbx_lock_state_ok: network_default is not locked" $(( $? == 0 ))
sbx_lock_state_ok locked "10.99.3.150; 10.99.3.151" 10.99.3.150; check "sbx_lock_state_ok: two allowed addresses are refused" $(( $? == 0 ))
sbx_lock_state_ok locked "" ""; check "sbx_lock_state_ok: an empty address is refused" $(( $? == 0 ))

# sbx_reservations: who gets a DHCP lease on the owner networks (agent-gw-setup.sh).
NETS=(alice/1/02:00:00:00:00:01 bob/4/02:00:00:00:00:04)
res() { print -r -- "$1" | sbx_reservations 10.99 $NETS; }
r=$(res $'HOST alice/02:00:00:00:00:21/locked/10.99.0.150\nHOST bob/02:00:00:00:00:22/locked/10.99.3.199')
check "reservations: locked VIFs in their owner's range get their address" "$([[ $r == $'RES 02:00:00:00:00:21,10.99.0.150\nRES 02:00:00:00:00:22,10.99.3.199' ]]; echo $?)" "$r"
r=$(res 'HOST alice/02:00:00:00:00:21/locked/10.99.0.150+10.99.0.151')
check "reservations: a VIF allowed two addresses gets none (named)" "$([[ $r == WARN*'02:00:00:00:00:21'*'NO DHCP lease'* ]]; echo $?)" "$r"
r=$(res 'HOST alice/02:00:00:00:00:21/network_default/')
check "reservations: an unlocked VIF gets none (named)" "$([[ $r == WARN*'locking-mode network_default'* ]]; echo $?)" "$r"
r=$(res 'HOST alice/02:00:00:00:00:21/locked/10.99.3.150')
check "reservations: an address in ANOTHER owner's subnet gets none" "$([[ $r == WARN* ]]; echo $?)" "$r"
r=$(res 'HOST alice/02:00:00:00:00:21/locked/10.99.0.99'); r2=$(res 'HOST alice/02:00:00:00:00:21/locked/10.99.0.200'); r3=$(res 'HOST alice/02:00:00:00:00:21/locked/10.99.0.0150')
check "reservations: outside .100-.199 (or a leading zero) gets none" "$([[ $r == WARN* && $r2 == WARN* && $r3 == WARN* ]]; echo $?)" "$r | $r2 | $r3"
r=$(res $'HOST alice/02:00:00:00:00:21/locked/10.99.0.150\nHOST alice/02:00:00:00:00:22/locked/10.99.0.150'); rc=$?
check "reservations: one address locked to two VIFs stops the run" "$([[ $rc != 0 && ${r##*$'\n'} == DIE*'locked to two VIFs'* ]]; echo $?)" "$r"
r=$(res 'HOST carol/02:00:00:00:00:21/locked/10.99.5.150')
check "reservations: a VIF on a network agent-gw does not serve gets none" "$([[ $r == WARN*'does not serve'* ]]; echo $?)" "$r"
r=$(res 'HOST alice/02:00:00:00:00:21/locked/10.99.0.150;rm'); rc=$?
check "reservations: a malformed line stops the run" "$([[ $rc != 0 && $r == DIE* ]]; echo $?)" "$r"
r=$(res 'HOST alice/02:00:00:00:00:2G/locked/10.99.0.150'); rc=$?
check "reservations: a malformed MAC stops the run" "$([[ $rc != 0 && $r == DIE* ]]; echo $?)" "$r"

# --- the fake xe -----------------------------------------------------------------------------------------------------
# State: $S/<object>.<param> files. One VM (vm-1), one network (net-1), VIFs vif-N. Every call is logged to $S/log with
# the VIF's lock state at the time of a vm-start, so the tests can see whether a VM was ever started unlocked.
mkdir -p $T/bin
cat > $T/bin/xe <<'XE'
#!/bin/bash
# (bash 3.2 compatible, as macOS /bin/bash is: no associative arrays.) arg <name>: the value of <name>=..., or status 1.
S=$XE_STATE; cmd=$1; shift
ARGS=("$@")
arg() { local x; for x in "${ARGS[@]}"; do case $x in "$1="*) printf '%s' "${x#*=}"; return 0 ;; esac; done; return 1; }
get() { cat "$S/$1" 2>/dev/null; }
put() { printf '%s' "$2" > "$S/$1"; }
echo "$cmd $*" >> "$S/log"
case $cmd in
  sr-list) echo sr-1 ;;
  sr-scan|vdi-destroy|vm-memory-limits-set|vm-cd-add|vbd-plug|vbd-unplug|vbd-destroy|vbd-param-set) ;;
  vdi-list) echo vdi-iso ;;
  vm-list)
    if [[ $(arg is-control-domain) == true ]]; then echo dom0-1
    elif [[ $(arg name-label) == agent-gw ]]; then echo gw-1
    elif [[ -n $(arg name-label) && $(arg name-label) == "$(get vm.name)" && -e $S/vm.exists ]]; then echo vm-1
    fi ;;
  vm-install) touch $S/vm.exists; put vm.name "$(arg new-name-label)"; put vm.power halted; put vm.tags ""; echo vm-1 ;;
  vbd-list) echo "" ;;
  vm-param-set) ;;
  vm-param-add) t=$(get vm.tags); put vm.tags "${t:+$t, }$(arg param-key)" ;;
  vm-param-remove) put vm.tags "$(get vm.tags | tr -d ' ' | tr , '\n' | grep -vx -- "$(arg param-key)" | paste -sd, - | sed 's/,/, /g')" ;;
  vm-param-get)
    case $(arg param-name) in tags) get vm.tags ;; power-state) get vm.power ;; dom-id) echo 7 ;; networks) get vm.networks ;; *) ;; esac ;;
  vif-create) n=$(( $(get vif.count || echo 0) + 1 )); put vif.count $n; v=vif-$n
    put $v.mac "$(arg mac)"; put $v.lock network_default; put $v.ipv4 ""; put $v.net "$(arg network-uuid)"; put vm.vif $v; echo $v ;;
  vif-list) v=$(get vm.vif)
    if [[ $(arg vm-uuid) == gw-1 ]]; then [[ $(arg params) == device ]] && echo 1 || echo gw-vif
    elif [[ $(arg params) == network-uuid ]]; then get $v.net; else echo "$v"; fi ;;
  vif-param-set) v=$(arg uuid)
    [[ -n ${XE_LOCK_IGNORED:-} ]] && exit 0       # the host accepts the command but nothing changes
    arg locking-mode >/dev/null && put $v.lock "$(arg locking-mode)"
    arg ipv4-allowed >/dev/null && put $v.ipv4 "$(arg ipv4-allowed)" ;;
  vif-param-get) v=$(arg uuid)
    case $(arg param-name) in MAC) get $v.mac ;; locking-mode) get $v.lock ;; ipv4-allowed) get $v.ipv4 ;; network-uuid) get $v.net ;; vm-uuid) echo vm-1 ;; device) echo 0 ;; esac ;;
  network-list) echo net-1 ;;
  snapshot-list) echo snap-1 ;;
  snapshot-revert)
    # A revert brings back the snapshot's VIF (a new object: same MAC, the snapshot's own lock) and its tags.
    n=$(( $(get vif.count) + 1 )); put vif.count $n; v=vif-$n; old=$(get vm.vif)
    put $v.mac "$(get $old.mac)"; put $v.lock "$(get snap.lock)"; put $v.ipv4 "$(get snap.ipv4)"; put $v.net "$(get $old.net)"; put vm.vif $v
    put vm.tags "$(get snap.tags)"; put vm.power halted ;;
  vm-start) v=$(get vm.vif); echo "START lock=$(get $v.lock) ipv4=$(get $v.ipv4)" >> "$S/log"; put vm.power running ;;
  vm-shutdown) put vm.power halted ;;
  vdi-create) echo vdi-1 ;;
  vbd-create) echo vbd-1 ;;
  vbd-param-get) echo xvdz ;;
  vdi-param-get) echo 0 ;;
  *) ;;
esac
exit 0
XE
# Open vSwitch stand-ins for host/vif-drop-count.sh: port vif7.0 on bridge xapi9, OpenFlow port 3; the drop flow's
# packet count is read from $XE_STATE/ovs.n (no file: no drop flow, as for an unlocked VIF).
print -r -- '#!/bin/bash
case "$1 $2" in "port-to-br vif7.0") echo xapi9 ;; "get Interface") echo 3 ;; *) exit 1 ;; esac' > $T/bin/ovs-vsctl
print -r -- '#!/bin/bash
[ "$1 $2 $3" = "dump-flows xapi9 in_port=3" ] || exit 1
echo " cookie=0x0, duration=5.1s, table=0, n_packets=12, n_bytes=900, priority=7000,arp,in_port=3 actions=NORMAL"
[ -f "$XE_STATE/ovs.n" ] && echo " cookie=0x0, duration=5.1s, table=0, n_packets=$(cat $XE_STATE/ovs.n), n_bytes=0, priority=4000,in_port=3 actions=drop"
exit 0' > $T/bin/ovs-ofctl
print -r -- '#!/bin/bash
exit 0' > $T/bin/qemu-img
print -r -- '#!/bin/bash
exit 0' > $T/bin/sync
chmod 755 $T/bin/*

# --- 2. new-vm-dom0.sh: the VIF is locked as it is made, and a lock that does not hold fails the build -------------
dom0run() {   # dom0run <state-dir> <lock-ip> [env...]: run new-vm-dom0.sh with the fake xe; prints its output
  local st=$1 lip=$2; shift 2
  mkdir -p $st; : > $st/log; touch $T/img.qcow2
  env "$@" PATH=$T/bin:$PATH XE_STATE=$st bash $here/../host/new-vm-dom0.sh sbx-t1 "Rocky Linux 10" uefi auto 1 2 10 \
    02:00:00:00:00:21 $T/img.qcow2 seed-sbx-t1.iso net-1 os:rocky10 "test" $lip 2>&1
}
o=$(dom0run $T/d1 10.99.3.150)
check "new-vm-dom0: a sandbox build with an address ends DOM0_OK" "$([[ ${o##*$'\n'} == DOM0_OK* ]]; echo $?)" "${o##*$'\n'}"
check "new-vm-dom0: its VIF is locked to that address and MAC" "$([[ $(cat $T/d1/vif-1.lock) == locked && $(cat $T/d1/vif-1.ipv4) == 10.99.3.150 && $(cat $T/d1/vif-1.mac) == 02:00:00:00:00:21 ]]; echo $?)"
check "new-vm-dom0: it never starts the VM" "$(grep -q '^vm-start' $T/d1/log; echo $(( $? == 0 )))"
o=$(dom0run $T/d2 -)
check "new-vm-dom0: '-' (not a sandbox) builds with no lock" "$([[ ${o##*$'\n'} == DOM0_OK* && $(cat $T/d2/vif-1.lock) == network_default ]]; echo $?)" "${o##*$'\n'}"
o=$(dom0run $T/d3 10.99.3.150 XE_LOCK_IGNORED=1)
check "new-vm-dom0: a lock that does not read back fails the build (DOM0_FAILED)" "$([[ ${o##*$'\n'} == DOM0_FAILED*'VIF lock not in place'* ]]; echo $?)" "${o##*$'\n'}"
o=$(dom0run $T/d4 '10.99.3.150;rm')
check "new-vm-dom0: a malformed lock address is refused before anything is made" "$([[ ${o##*$'\n'} == DOM0_FAILED*'not an IPv4 address'* && ! -e $T/d4/vm.exists ]]; echo $?)" "${o##*$'\n'}"
o=$(PATH=$T/bin:$PATH XE_STATE=$T/d5 bash $here/../host/new-vm-dom0.sh a b c d e f g h i j k l m 2>&1)
check "new-vm-dom0: the lock argument is required (no silent unlocked build)" "$([[ $o == *'lock-ipv4'*'required'* ]]; echo $?)" "$o"

# --- 3. sandbox-op.sh reset: refused when unlocked; after the revert, locked again (and the tag back) BEFORE start ---
# The dom0 half is the DOM0 heredoc inside sandbox-op.sh, run here with bash and the fake xe.
awk '/<<.DOM0.*$/{p=1;next} /^DOM0$/{p=0} p' $here/sandbox-op.sh > $T/sandbox-op-dom0.bash
resetrun() {   # resetrun <state-dir>: a running sandbox sbx-t1 (owner alice) with VIF vif-1, then `reset`
  local st=$1
  PATH=$T/bin:$PATH XE_STATE=$st bash $T/sandbox-op-dom0.bash reset sbx-t1 alice none 2>&1
}
setup() {   # setup <state-dir> <vif lock> <vif ipv4> <snapshot lock> <snapshot ipv4> <snapshot tags>
  local st=$1
  mkdir -p $st; : > $st/log; touch $st/vm.exists
  print -n sbx-t1 > $st/vm.name; print -n running > $st/vm.power; print -n 1 > $st/vif.count; print -n vif-1 > $st/vm.vif
  print -n 02:00:00:00:00:21 > $st/vif-1.mac; print -n $2 > $st/vif-1.lock; print -n "$3" > $st/vif-1.ipv4; print -n net-1 > $st/vif-1.net
  print -n "sandbox, owner:alice, no-auto-patch, ${SBX_HOSTKEY_TAG}$blob" > $st/vm.tags
  print -n $4 > $st/snap.lock; print -n "$5" > $st/snap.ipv4; print -n "$6" > $st/snap.tags
}
setup $T/r1 locked 10.99.3.150 network_default "" "sandbox, owner:alice, no-auto-patch"
o=$(resetrun $T/r1)
check "reset: a locked sandbox whose snapshot VIF is unlocked ends OK, naming its address" "$([[ ${o##*$'\n'} == 'OK reset vm-1 to snap-1 locked 10.99.3.150' ]]; echo $?)" "${o##*$'\n'}"
check "reset: the VM was started only with its VIF locked to its address" "$([[ $(grep '^START' $T/r1/log) == 'START lock=locked ipv4=10.99.3.150' ]]; echo $?)" "$(grep '^START' $T/r1/log)"
check "reset: the host key tag is back after the revert" "$(grep -q "${SBX_HOSTKEY_TAG}$blob" $T/r1/vm.tags; echo $?)" "$(cat $T/r1/vm.tags)"
setup $T/r2 network_default "" network_default "" "sandbox, owner:alice"
o=$(resetrun $T/r2)
check "reset: an UNLOCKED sandbox is refused before the revert, saying what to run" "$([[ ${o##*$'\n'} == FAIL*'not locked'*'sbx-vif-lock.sh lock sbx-t1'* ]] && ! grep -q '^snapshot-revert' $T/r2/log; echo $?)" "${o##*$'\n'}"
setup $T/r3 locked 10.99.3.150 network_default "" "sandbox, owner:alice"
o=$(XE_LOCK_IGNORED=1 resetrun $T/r3)
check "reset: when the lock cannot be set again the VM is left halted, never started" "$([[ ${o##*$'\n'} == FAIL*'left halted'* ]] && ! grep -q '^START' $T/r3/log && [[ $(cat $T/r3/vm.power) == halted ]]; echo $?)" "${o##*$'\n'}"
setup $T/r4 locked "10.99.3.150;10.99.3.151" network_default "" "sandbox, owner:alice"
o=$(resetrun $T/r4)
check "reset: a VIF allowed two addresses counts as not locked to one" "$([[ ${o##*$'\n'} == FAIL*'not locked'* ]]; echo $?)" "${o##*$'\n'}"

# --- 3b. the spoof check (gate-phase7-isolation.sh, sbx-lock-verify.sh): host/vif-drop-count.sh and sbx_spoof_verdict --
setup $T/s1 locked 10.99.3.150 network_default "" ""
print -n 40 > $T/s1/ovs.n
dc() { PATH=$T/bin:$PATH XE_STATE=$1 bash $here/../host/vif-drop-count.sh sbx-t1 2>&1 | tail -1; }
d0=$(dc $T/s1)
check "vif-drop-count: lock state, address, MAC and the priority-4000 drop count" "$([[ $d0 == 'DROPCOUNT locked 10.99.3.150 02:00:00:00:00:21 40' ]]; echo $?)" "$d0"
rm $T/s1/ovs.n; d=$(dc $T/s1)
check "vif-drop-count: no drop flow (lock not applied in the switch) is a FAIL" "$([[ $d == FAIL*'priority-4000'* ]]; echo $?)" "$d"
print -n 47 > $T/s1/ovs.n; d1=$(dc $T/s1)
# The gate's own extraction: the last word of each DROPCOUNT line, "x" when missing.
v=$(sbx_spoof_verdict 0 "${${d0##* }:-x}" "${${d1##* }:-x}"); check "spoof verdict: 0 agent-gw lines and a growing drop count pass" $? "$v"
v=$(sbx_spoof_verdict 3 40 47); check "spoof verdict: lines at agent-gw fail (the lock let them through)" $(( $? == 0 )) "$v"
v=$(sbx_spoof_verdict 0 40 40); check "spoof verdict: no growth fails (nothing was sent: no proof)" $(( $? == 0 )) "$v"
v=$(sbx_spoof_verdict 0 40 "${${:-FAIL no single VM}##* }"); check "spoof verdict: an unreadable count fails" $(( $? == 0 )) "$v"
g=$here/../../management-agent/agent/tests/gate-phase7-isolation.sh
grep -q 'agent-gw logged the spoofed packets' $g; check "isolation gate: no longer expects agent-gw to log the spoofed packets" $(( $? == 0 ))
grep -q 'sbx_spoof_verdict "$n"' $g && grep -q 'vif-drop-count.sh' $g; check "isolation gate: judges the spoof by zero agent-gw lines and the dom0 drop count" $?

# --- 3c. sbx-vif-lock.sh lock: the guest-reported address must match agent-gw's lease for the VIF's MAC --------------
awk '/lock\|unlock\)/{f=1} f&&/<<.DOM0/{p=1;next} p&&/^DOM0$/{exit} p' $here/sbx-vif-lock.sh > $T/sbx-vif-lock-dom0.bash
lockrun() {   # lockrun <state-dir> <leases "mac,ip;...">: sbx-t1 (owner alice) reports 10.99.0.150; lock it
  local st=$1
  setup $st network_default "" network_default "" ""
  print -n "0/ip: 10.99.0.150; 0/ipv4/0: 10.99.0.150" > $st/vm.networks
  # As ssh does: the arguments joined into ONE command line, parsed again by a shell (sh -c), script on stdin.
  PATH=$T/bin:$PATH XE_STATE=$st sh -c "$(sbx_remote_cmd lock sbx-t1 10.99 "$2")" < $T/sbx-vif-lock-dom0.bash 2>&1
}
o=$(lockrun $T/l1 "02:00:00:00:00:99,10.99.0.151;02:00:00:00:00:21,10.99.0.150;")
check "vif-lock: an address matching agent-gw's lease is locked" "$([[ ${o##*$'\n'} == 'OK lock sbx-t1 alice 02:00:00:00:00:21 10.99.0.150' && $(cat $T/l1/vif-1.lock) == locked && $(cat $T/l1/vif-1.ipv4) == 10.99.0.150 ]]; echo $?)" "${o##*$'\n'}"
o=$(lockrun $T/l2 "02:00:00:00:00:21,10.99.0.160;")
check "vif-lock: a guest report that differs from the lease is refused, nothing locked" "$([[ ${o##*$'\n'} == FAIL*'leased'* && $(cat $T/l2/vif-1.lock) == network_default ]]; echo $?)" "${o##*$'\n'}"
o=$(lockrun $T/l3 "02:00:00:00:00:99,10.99.0.150;")
check "vif-lock: no lease for the MAC (another MAC holds the address) is refused" "$([[ ${o##*$'\n'} == FAIL*'no DHCP lease'* && $(cat $T/l3/vif-1.lock) == network_default ]]; echo $?)" "${o##*$'\n'}"
o=$(lockrun $T/l4 "-")
check "vif-lock: no leases at all is refused" "$([[ ${o##*$'\n'} == FAIL*'no DHCP lease'* ]]; echo $?)" "${o##*$'\n'}"
# Review of 2026-12-02: several leases joined by ';' cross ssh intact (the target first, last, or among others), and
# nothing in an argument runs as a command on dom0.
o=$(lockrun $T/l5 "02:00:00:00:00:21,10.99.0.150;02:00:00:00:00:31,10.99.1.120;02:00:00:00:00:32,10.99.1.121;")
check "ssh quoting: target lease FIRST of three: locked, and the last line is the OK (no stray command)" "$([[ ${o##*$'\n'} == 'OK lock sbx-t1 alice 02:00:00:00:00:21 10.99.0.150' && $o != *'not found'* ]]; echo $?)" "$o"
o=$(lockrun $T/l6 "02:00:00:00:00:31,10.99.1.120;02:00:00:00:00:32,10.99.1.121;02:00:00:00:00:21,10.99.0.150;")
check "ssh quoting: target lease LAST of three: found and locked" "$([[ ${o##*$'\n'} == 'OK lock sbx-t1 alice 02:00:00:00:00:21 10.99.0.150' ]]; echo $?)" "$o"
o=$(lockrun $T/l7 "02:00:00:00:00:21,10.99.0.150;touch $T/pwned1;'; touch $T/pwned2; ';\$(touch $T/pwned3)")
check "ssh quoting: hostile text in an argument runs nothing on the remote side" "$([[ ! -e $T/pwned1 && ! -e $T/pwned2 && ! -e $T/pwned3 ]]; echo $?)" "$(ls $T | grep pwned)"
r=$(sh -c "printf '%s|' $(sbx_remote_cmd 'a b' "c;d" "e'f" '$(g)' '' | cut -d' ' -f4-)")
check "sbx_remote_cmd: each argument survives the remote shell unchanged (spaces, ;, quotes, \$(), empty)" "$([[ $r == "a b|c;d|e'f|\$(g)||" ]]; echo $?)" "$r"

# --- 4. agent-gw-setup.sh carries the reservations and the shared rules to the gateway ---------------------------
grep -q 'cat $here/agw-rules.bash' $here/agent-gw-setup.sh; check "agent-gw-setup.sh sends agw-rules.bash ahead of its root script" $?
grep -q 'sed -E -i .*limit rate 20' $here/agent-gw-setup.sh; check "agent-gw-setup.sh no longer splits logged rules with one shared limit (sed)" $(( $? == 0 ))
grep -q 'dhcp-range=$sbx.${subs\[$i\]}.0,static,' $here/agent-gw-setup.sh; check "agent-gw's DHCP serves reserved MACs only (static mode)" $?

if (( fails )); then echo "sbx-lock-test: $fails FAILED"; exit 1; fi
echo "sbx-lock-test: all passed"
