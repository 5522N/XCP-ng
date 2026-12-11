#!/bin/zsh
# host-health.sh: read-only health check of vmh000 after a host reboot (or any time).
# Checks, each printed as PASS/FAIL with the evidence:
#   1. dom0 reachable over SSH and XAPI answering (xe host-list), host enabled
#   2. "Local storage" SR attached (PBD currently-attached=true)
#   3. SD backup partition mounted at /mnt/sdbackup (fstab entry with nofail)
#   4. H240 drive write cache still "Enabled" (ssacli)
#   5. bonds/PIFs: management PIF and its IP
#   6. VM xo running (auto_poweron) and XO's REST API shows the host "connected" with the agent token, and XO's
#      server entry verifies dom0's TLS certificate (allowUnauthorized false; security finding F2, 2026-12-02).
#      That last check is a FAIL everywhere (the agent's health duty raises it as an alert) EXCEPT in the monthly
#      patch preflight, which runs this script with HOST_HEALTH_PREFLIGHT=1: there it is printed as INFO and not
#      counted, because it is not a reason to leave guests unpatched.
#   7. power state of the guests named in SITE_GUESTS (informational: they do not auto-start)
#   8. Local storage SR below 85% used, and the XO backup disk (/mnt/xo-backups on the xo VM, on the same
#      array since 2026-11-29) mounted and below 85% used
#   9. the nightly dom0 configuration backup (host/vmh000-config-backup.sh) is fresh: the newest pool-db dump on
#      /mnt/sdbackup is younger than 36 h, at least 1 KiB and passes gzip -t (E108, 2026-12-01; that script reports
#      failures only to dom0's syslog). Like every check here, a FAIL stops the monthly patch preflight.
#      HOST_HEALTH_OFF_S=<seconds> (host_maintenance, plan ruling 16): dom0 makes no backup while the host is powered
#      off, so host-maintenance.sh passes the time between the host going off and coming back, and this check's age
#      limit becomes 129600 + that many seconds. Digits only (1 to 7), at most 2592000 (30 days); any other non-empty
#      value is ignored (the plain 129600 s limit applies) and said in one INFO line. Every other check is unchanged.
# Exit code = number of FAILs.
set -u
here=${0:A:h}
# Addresses and guest names from site.conf (SITE_GUESTS is spliced into the dom0 command below).
source $here/site.sh || exit 1
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0)
fails=0
check() { if [[ $2 == PASS ]]; then echo "PASS  $1: $3"; else echo "FAIL  $1: $3"; fails=$((fails+1)); fi; }

out=$("${SSH[@]}" 'h=$(xe host-list --minimal); echo "$(xe host-param-get uuid=$h param-name=name-label) enabled=$(xe host-param-get uuid=$h param-name=enabled)"; echo "--sr"; xe pbd-list sr-uuid=$(xe sr-list name-label="Local storage" --minimal) params=currently-attached --minimal; echo "--mnt"; mountpoint -q /mnt/sdbackup && echo mounted || echo NOT; echo "--wc"; ssacli ctrl slot=4 show detail | grep "Drive Write Cache"; echo "--mgmt"; p=$(xe pif-list management=true --minimal); echo "$(xe pif-param-get uuid=$p param-name=device) $(xe pif-param-get uuid=$p param-name=IP)"; echo "--vms"; for v in xo '"$SITE_GUESTS"'; do echo "$v=$(xe vm-list name-label=$v params=power-state --minimal)"; done; echo "--srpct"; S=$(xe sr-list name-label="Local storage" --minimal); echo $(( $(xe sr-param-get uuid=$S param-name=physical-utilisation) * 100 / $(xe sr-param-get uuid=$S param-name=physical-size) )); echo "--pooldb"; f=$(ls -1t /mnt/sdbackup/pool-db/pool-db-*.xml.gz 2>/dev/null | head -1); [ -n "$f" ] && echo "$(( $(date +%s) - $(stat -c %Y "$f") )) $(stat -c %s "$f") $(gzip -t "$f" 2>/dev/null && echo gzip-ok || echo gzip-damaged)"; echo "--uptime"; uptime -s' 2>&1)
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
srv=$(zsh $here/xo-api.sh 'servers?fields=status,allowUnauthorized' 2>/dev/null)
st=$(print -r -- "$srv" | jq -r '.[0].status' 2>/dev/null)
[[ $st == connected ]] && check "XO API + agent token" PASS "host connected" || check "XO API + agent token" FAIL "status '${st:-no answer}'"
# F2 (2026-12-02; review O1(b) and O2): XO must log in to dom0 only after verifying its certificate. The entry can turn
# unverifying again without anyone running a script here (an XO config restore from a backup taken before the fix),
# so this is a real check: FAIL, which the agent's health duty raises as an alert (and triage looks at), except in
# the patch preflight (HOST_HEALTH_PREFLIGHT=1, set by patch-monthly.sh), where it is INFO and not counted.
# Fails CLOSED: only an explicit `false` passes. XO's server model always gives the field as a boolean (read on the
# XO VM, models/server.mjs _unserialize; the REST answer carried it on 2026-12-02), so an answer without it is
# treated as unknown, not as verifying. When XO did not answer at all, the check above already fails; this one then
# says it was not checked instead of failing a second time.
au=$(print -r -- "$srv" | jq -r 'if type == "array" and length > 0 and (.[0] | has("allowUnauthorized"))
                                  then (.[0].allowUnauthorized | tostring) else "absent" end' 2>/dev/null)
if [[ $st != connected && -z $srv ]]; then
  echo "INFO  XO verifies dom0 certificate: not checked (XO did not answer)"
elif [[ $au == false ]]; then
  check "XO verifies dom0 certificate" PASS "server entry has allowUnauthorized false"
else
  why="server entry: allowUnauthorized ${au:-unreadable}; XO would send root's password without checking dom0's certificate (scripts/xo-dom0-trust.sh check, then ensure)"
  if [[ ${HOST_HEALTH_PREFLIGHT-} == 1 ]]; then echo "INFO  XO verifies dom0 certificate: NOT VERIFYING ($why); not counted in the patch preflight"
  else check "XO verifies dom0 certificate" FAIL "$why"; fi
fi
srp=$(sect srpct); [[ $srp == <-> ]] && (( srp < 85 )) && check "Local storage space" PASS "${srp}% used" || check "Local storage space" FAIL "${srp:-?}% used"
# The pool-db section sits before --uptime on purpose: sect() drops the last line of its range.
pdb=$(sect pooldb); read -r pdb_age pdb_size pdb_gz <<< "$pdb"
# The age limit: 36 h, plus the time the host was powered off when host-maintenance.sh says so (see the header). The
# value is never printed (it comes from the environment): only whether it was used.
pdb_lim=129600
if [[ -n ${HOST_HEALTH_OFF_S-} ]]; then
  if [[ $HOST_HEALTH_OFF_S =~ '^[0-9]{1,7}$' ]] && (( 10#$HOST_HEALTH_OFF_S <= 2592000 )); then
    pdb_lim=$(( 129600 + 10#$HOST_HEALTH_OFF_S ))
  else
    echo "INFO  HOST_HEALTH_OFF_S ignored: not 1 to 7 digits or above 2592000; the SD config backup limit stays 129600 s"
  fi
fi
[[ $pdb_age == <-> && $pdb_size == <-> && $pdb_gz == gzip-ok ]] && (( pdb_age < pdb_lim && pdb_size >= 1024 )) &&
  check "SD config backup" PASS "newest pool-db dump $(( pdb_age / 3600 )) h old, $pdb_size bytes" ||
  check "SD config backup" FAIL "${pdb:-no pool-db dump on /mnt/sdbackup} (want age in s under $pdb_lim, size at least 1024, gzip-ok)"
bk=$(ssh -o BatchMode=yes -o ConnectTimeout=10 -o LogLevel=ERROR -i ~/.ssh/vmh000_xcpng_ed25519 xoadmin@$SITE_XO 'findmnt -n /mnt/xo-backups >/dev/null && df --output=pcent /mnt/xo-backups | tail -1 | tr -dc 0-9' 2>/dev/null)
[[ $bk == <-> ]] && (( bk < 85 )) && check "XO backup disk" PASS "/mnt/xo-backups ${bk}% used" || check "XO backup disk" FAIL "${bk:-not mounted} (want mounted, below 85%)"
echo "INFO  guests: $(print -r -- "$vms" | grep -v '^xo=' | tr '\n' ' ')"
exit $fails
