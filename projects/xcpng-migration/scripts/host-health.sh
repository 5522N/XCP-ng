#!/bin/zsh
# host-health.sh: read-only health check of vmh000 after a host reboot (or any time).
# Checks, each printed as PASS/FAIL with the evidence:
#   1. dom0 reachable over SSH and XAPI answering (xe host-list), host enabled
#   2. "Local storage" SR attached (PBD currently-attached=true)
#   3. SD backup partition mounted at /mnt/sdbackup (fstab entry with nofail)
#   4. H240 drive write cache still "Enabled" (ssacli)
#   5. bonds/PIFs: management PIF and its IP
#   6. VM xo running (auto_poweron) and XO's REST API shows the host "connected" with the agent token
#   7. power state of the guests named in SITE_GUESTS (informational: they do not auto-start)
#   8. Local storage SR below 85% used, and the XO backup disk (/mnt/xo-backups on the xo VM, on the same
#      array since 2026-11-29) mounted and below 85% used
# Exit code = number of FAILs.
set -u
here=${0:A:h}
# Addresses and guest names from site.conf (SITE_GUESTS is spliced into the dom0 command below).
source $here/site.sh || exit 1
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0)
fails=0
check() { if [[ $2 == PASS ]]; then echo "PASS  $1: $3"; else echo "FAIL  $1: $3"; fails=$((fails+1)); fi; }

out=$("${SSH[@]}" 'h=$(xe host-list --minimal); echo "$(xe host-param-get uuid=$h param-name=name-label) enabled=$(xe host-param-get uuid=$h param-name=enabled)"; echo "--sr"; xe pbd-list sr-uuid=$(xe sr-list name-label="Local storage" --minimal) params=currently-attached --minimal; echo "--mnt"; mountpoint -q /mnt/sdbackup && echo mounted || echo NOT; echo "--wc"; ssacli ctrl slot=4 show detail | grep "Drive Write Cache"; echo "--mgmt"; p=$(xe pif-list management=true --minimal); echo "$(xe pif-param-get uuid=$p param-name=device) $(xe pif-param-get uuid=$p param-name=IP)"; echo "--vms"; for v in xo '"$SITE_GUESTS"'; do echo "$v=$(xe vm-list name-label=$v params=power-state --minimal)"; done; echo "--srpct"; S=$(xe sr-list name-label="Local storage" --minimal); echo $(( $(xe sr-param-get uuid=$S param-name=physical-utilisation) * 100 / $(xe sr-param-get uuid=$S param-name=physical-size) )); echo "--uptime"; uptime -s' 2>&1)
# E035: ssh's own exit status is taken BEFORE the banner filter (a pipeline's status is grep's), and "reachable" needs
# status 0 AND the uptime section: an ssh error message is output too, so non-empty output proved nothing.
rc=$?
out=$(print -r -- "$out" | grep -v '^\*\*')
upt=$(print -r -- "$out" | sed -n '/^--uptime$/{n;p;}')
(( rc == 0 )) && [[ -n $upt ]] && check "dom0 SSH" PASS "reachable, up since $upt" || check "dom0 SSH" FAIL "no answer (ssh exit $rc): $(print -r -- "$out" | head -1)"
sect() { print -r -- "$out" | sed -n "/^--$1\$/,/^--/p" | sed '1d;$d'; }
en=$(print -r -- "$out" | sed -n '1p'); [[ $en == *enabled=true* ]] && check "XAPI / host enabled" PASS "$en" || check "XAPI / host enabled" FAIL "$en"
sr=$(sect sr); [[ $sr == true ]] && check "Local storage SR" PASS "attached" || check "Local storage SR" FAIL "currently-attached=$sr"
mn=$(sect mnt); [[ $mn == mounted ]] && check "SD backup mount" PASS "/mnt/sdbackup mounted" || check "SD backup mount" FAIL "$mn"
wc=$(sect wc); [[ $wc == *Enabled* ]] && check "drive write cache" PASS "${wc## }" || check "drive write cache" FAIL "$wc"
# E035: the management PIF must report a device AND an IPv4 address (it was printed as PASS whatever came back).
mg=$(sect mgmt); [[ $mg =~ '^[^ ]+ [0-9]{1,3}(\.[0-9]{1,3}){3}$' ]] && check "management PIF" PASS "$mg" || check "management PIF" FAIL "device and address expected, got '${mg:-nothing}'"
vms=$(sect vms)
[[ $vms == *"xo=running"* ]] && check "VM xo auto-start" PASS "running" || check "VM xo auto-start" FAIL "$(print -r -- "$vms" | grep '^xo=')"
st=$(zsh $here/xo-api.sh 'servers?fields=status' 2>/dev/null | jq -r '.[0].status' 2>/dev/null)
[[ $st == connected ]] && check "XO API + agent token" PASS "host connected" || check "XO API + agent token" FAIL "status '${st:-no answer}'"
srp=$(sect srpct); [[ $srp == <-> ]] && (( srp < 85 )) && check "Local storage space" PASS "${srp}% used" || check "Local storage space" FAIL "${srp:-?}% used"
bk=$(ssh -o BatchMode=yes -o ConnectTimeout=10 -o LogLevel=ERROR -i ~/.ssh/vmh000_xcpng_ed25519 xoadmin@$SITE_XO 'findmnt -n /mnt/xo-backups >/dev/null && df --output=pcent /mnt/xo-backups | tail -1 | tr -dc 0-9' 2>/dev/null)
[[ $bk == <-> ]] && (( bk < 85 )) && check "XO backup disk" PASS "/mnt/xo-backups ${bk}% used" || check "XO backup disk" FAIL "${bk:-not mounted} (want mounted, below 85%)"
echo "INFO  guests: $(print -r -- "$vms" | grep -v '^xo=' | tr '\n' ' ')"
exit $fails
