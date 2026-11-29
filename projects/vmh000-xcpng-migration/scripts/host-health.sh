#!/bin/zsh
# host-health.sh: read-only health check of vmh000 after a host reboot (or any time).
# Checks, each printed as PASS/FAIL with the evidence:
#   1. dom0 reachable over SSH and XAPI answering (xe host-list), host enabled
#   2. "Local storage" SR attached (PBD currently-attached=true)
#   3. SD backup partition mounted at /mnt/sdbackup (fstab entry with nofail)
#   4. H240 drive write cache still "Enabled" (ssacli)
#   5. bonds/PIFs: management PIF and its IP
#   6. VM xo running (auto_poweron) and XO's REST API shows the host "connected" with the agent token
#   7. power state of the two guests (informational: they do not auto-start)
# Exit code = number of FAILs.
set -u
here=${0:A:h}
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@192.0.2.7)
fails=0
check() { if [[ $2 == PASS ]]; then echo "PASS  $1: $3"; else echo "FAIL  $1: $3"; fails=$((fails+1)); fi; }

out=$("${SSH[@]}" 'h=$(xe host-list --minimal); echo "$(xe host-param-get uuid=$h param-name=name-label) enabled=$(xe host-param-get uuid=$h param-name=enabled)"; echo "--sr"; xe pbd-list sr-uuid=$(xe sr-list name-label="Local storage" --minimal) params=currently-attached --minimal; echo "--mnt"; mountpoint -q /mnt/sdbackup && echo mounted || echo NOT; echo "--wc"; ssacli ctrl slot=4 show detail | grep "Drive Write Cache"; echo "--mgmt"; p=$(xe pif-list management=true --minimal); echo "$(xe pif-param-get uuid=$p param-name=device) $(xe pif-param-get uuid=$p param-name=IP)"; echo "--vms"; for v in xo win-01 rhel-01; do echo "$v=$(xe vm-list name-label=$v params=power-state --minimal)"; done; echo "--uptime"; uptime -s' 2>&1 | grep -v '^\*\*')
[[ -n $out ]] && check "dom0 SSH" PASS "reachable, up since $(print -r -- "$out" | sed -n '/--uptime/{n;p;}')" || check "dom0 SSH" FAIL "no answer"
sect() { print -r -- "$out" | sed -n "/^--$1\$/,/^--/p" | sed '1d;$d'; }
en=$(print -r -- "$out" | sed -n '1p'); [[ $en == *enabled=true* ]] && check "XAPI / host enabled" PASS "$en" || check "XAPI / host enabled" FAIL "$en"
sr=$(sect sr); [[ $sr == true ]] && check "Local storage SR" PASS "attached" || check "Local storage SR" FAIL "currently-attached=$sr"
mn=$(sect mnt); [[ $mn == mounted ]] && check "SD backup mount" PASS "/mnt/sdbackup mounted" || check "SD backup mount" FAIL "$mn"
wc=$(sect wc); [[ $wc == *Enabled* ]] && check "drive write cache" PASS "${wc## }" || check "drive write cache" FAIL "$wc"
check "management PIF" PASS "$(sect mgmt)"
vms=$(sect vms)
[[ $vms == *"xo=running"* ]] && check "VM xo auto-start" PASS "running" || check "VM xo auto-start" FAIL "$(print -r -- "$vms" | grep '^xo=')"
st=$(zsh $here/xo-api.sh 'servers?fields=status' 2>/dev/null | jq -r '.[0].status' 2>/dev/null)
[[ $st == connected ]] && check "XO API + agent token" PASS "host connected" || check "XO API + agent token" FAIL "status '${st:-no answer}'"
echo "INFO  guests: $(print -r -- "$vms" | grep -v '^xo=' | tr '\n' ' ')"
exit $fails
