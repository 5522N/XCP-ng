#!/bin/zsh
# runbook.sh: the routine fixes the broker's autopilot runs WITHOUT the owner (projects/management-agent/PHASE8.md 8b).
# The autopilot has already checked the preconditions (keep-running list, maintenance/contained tags, rate limits,
# circuit breaker); this script does the work AND verifies it, so "done" means it worked.
#
# Usage: runbook.sh start    <vm> <probe-port>   xe vm-start, then wait (10 min) until <ip>:<port> answers
#        runbook.sh reboot   <vm> <probe-port>   clean reboot (forced if the clean one fails), then the same wait
#        runbook.sh service  <vm> <unit>         systemctl restart <unit> in a Linux guest; active 2 min later
#        runbook.sh backup   <schedule-id> <job-name>   run an XO backup schedule now; wait (up to 4 h) for the result
#        runbook.sh snapshot <snapshot-uuid> <expected-name>   delete ONE snapshot after checking it is that snapshot
# Output: last line RUNBOOK_OK <what> or RUNBOOK_FAILED <what>: <why>. Every argument reaches dom0 or a guest
# quoted for its shell (${(qq)...}); names never become code.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
rb=${1:?usage: runbook.sh start|reboot|service|backup|snapshot ...}
K=~/.ssh/vmh000_xcpng_ed25519
DOM0=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i $K root@$SITE_DOM0)
log() { echo "$(date +%T) $rb: $*"; }
die() { echo "RUNBOOK_FAILED $rb ${2:-}: $1"; exit 1; }
# One xe command line on dom0 (arguments already quoted by the caller). Returns ssh's exit status, NOT grep's: a silent
# success (xe vm-start prints nothing) would otherwise look like a failure.
xe1() { local o rc; o=$("${DOM0[@]}" "$@" 2>&1); rc=$?; print -r -- "$o" | grep -v '^\*\*'; return $rc; }
vmuuid() { local u; u=$(xe1 "xe vm-list name-label=${(qq)1} is-a-snapshot=false is-control-domain=false --minimal"); [[ -n $u && $u != *,* ]] || return 1; print -r -- $u; }
# vmip <uuid>: the VM's IPv4 address as its guest agent reports it in "networks" ("0/ip: a; 0/ipv4/0: a; 1/ipv4/0: b;
# 0/ipv6/0: …"): device 0's first address when it has one, otherwise the first IPv4 address on any device. Only
# "0/ipv4/0" used to be read (and "10/ipv4/0" matched it too), so a VM reporting its address on another device was never
# found and the wait ran out with "no answer" although the VM was up (review item E128).
vmip() { xe1 "xe vm-param-get uuid=$1 param-name=networks" | tr ';' '\n' | awk -F': ' '
  { k = $1; gsub(/^ +| +$/, "", k); v = $2; gsub(/^ +| +$/, "", v) }
  k ~ /^[0-9]+\/ipv4\/[0-9]+$/ && v ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { if (k == "0/ipv4/0") { print v; found = 1; exit } if (first == "") first = v }
  END { if (!found && first != "") print first }'; }
# Wait until the VM reports an address and <port> answers there (LAN clients can be slow: 3 s, retried).
wait_probe() { local u=$1 port=$2 ip
  for i in {1..60}; do
    sleep 10
    ip=$(vmip $u); [[ -n $ip ]] || continue
    nc -z -G 3 $ip $port 2>/dev/null && { log "$ip:$port answers after ~$((i*10)) s"; return 0; }
  done; return 1; }

case $rb in
  start|reboot)
    vm=${2:?vm} port=${3:?probe port}; [[ $port =~ '^[0-9]{1,5}$' ]] || die "bad port" $vm
    u=$(vmuuid $vm) || die "no single VM called $vm" $vm
    tags=",$(xe1 "xe vm-param-get uuid=$u param-name=tags" | tr -d ' '),"
    [[ $tags == *,contained,* || $tags == *,maintenance,* ]] && die "tagged contained or maintenance: not touching it" $vm
    st=$(xe1 "xe vm-param-get uuid=$u param-name=power-state")
    if [[ $rb == start ]]; then
      [[ $st == halted ]] || die "power state is $st, not halted" $vm
      xe1 "xe vm-start uuid=$u" || die "vm-start failed" $vm
      log "$vm started"
    else
      [[ $st == running ]] || die "power state is $st, not running" $vm
      # Clean first (the guest agent shuts down properly); forced only when the clean reboot really failed. Review item
      # E129: the 5-minute limit only kills the xe client, not XAPI's task, so a guest that was simply slow to shut down
      # (a Windows guest finishing updates) used to get a forced reboot over a clean one still running, and an ssh
      # failure counted as a failed clean reboot. Now:
      #   exit 0         -> done;
      #   exit 255 (ssh) -> dom0 did not answer: nothing is forced, the runbook fails;
      #   exit 124 (time-out) -> wait up to 15 min more while the VM still has an operation in progress; if it still
      #                     has one, fail without forcing; if its state cannot be read, fail without forcing;
      #   then (any non-zero exit) -> a new start-time means the clean reboot did happen: not forced; the same
      #                     start-time means it failed: forced, as before.
      t0=$(xe1 "xe vm-param-get uuid=$u param-name=start-time"); t0rc=$?
      "${DOM0[@]}" "timeout 300 xe vm-clean-reboot uuid=$u" >/dev/null 2>&1; crc=$?
      if (( crc == 255 )); then
        die "dom0 did not answer over ssh during the clean reboot: not forcing" $vm
      elif (( crc != 0 )); then
        if (( crc == 124 )); then
          log "clean reboot not finished after 5 min: waiting up to 15 min more while it is in progress"
          for i in {1..90}; do
            ops=$(xe1 "xe vm-param-get uuid=$u param-name=current-operations") || die "could not read the VM's current operations after the time-out: not forcing" $vm
            [[ -n ${ops//[[:space:]]/} ]] || break
            sleep 10
          done
          [[ -n ${ops//[[:space:]]/} ]] && die "the clean reboot is still in progress after 20 min: not forcing a reboot over it" $vm
        fi
        t1=$(xe1 "xe vm-param-get uuid=$u param-name=start-time"); t1rc=$?
        # After a time-out the clean reboot may well have happened: without both start times there is no telling,
        # so nothing is forced (review 2). A clean reboot refused at once (other exits) still falls through to force.
        if (( crc == 124 )) && { (( t0rc || t1rc )) || [[ -z $t0 || -z $t1 ]]; }; then
          die "could not read the VM's start time after the time-out: not forcing" $vm
        fi
        if [[ -n $t0 && -n $t1 && $t1 != $t0 ]]; then
          log "the clean reboot completed (exit $crc, new start time $t1)"
        else
          log "clean reboot failed (exit $crc): forcing"
          xe1 "xe vm-reboot uuid=$u force=true" || die "forced reboot failed" $vm
        fi
      fi
      log "$vm rebooted"
    fi
    wait_probe $u $port || die "no answer on port $port within 10 min" $vm
    echo "RUNBOOK_OK $rb $vm" ;;
  service)
    vm=${2:?vm} unit=${3:?unit}
    [[ $unit =~ '^[A-Za-z0-9@._-]{1,80}$' ]] || die "bad unit name" $vm
    u=$(vmuuid $vm) || die "no single VM called $vm" $vm
    ip=$(vmip $u); [[ -n $ip ]] || die "no address" $vm
    tags=",$(xe1 "xe vm-param-get uuid=$u param-name=tags" | tr -d ' '),"
    [[ $tags == *,contained,* || $tags == *,maintenance,* ]] && die "tagged contained or maintenance" $vm
    user=root; [[ $tags == *,agent-built,* ]] && user=ops
    G=(ssh -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=5 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K $user@$ip)
    [[ $user == root ]] && G=(ssh -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=5 -i $K $user@$ip)
    before=$("${G[@]}" "systemctl is-failed ${(qq)unit}" 2>&1)
    [[ $before == failed ]] || die "$unit is '$before', not failed: nothing to do" $vm
    "${G[@]}" "sudo -n systemctl restart ${(qq)unit}" || die "restart command failed" $vm
    for i in {1..12}; do sleep 10; [[ $("${G[@]}" "systemctl is-active ${(qq)unit}" 2>&1) == active ]] && ok=1 || ok=0; done
    # Active at the END of the 2 minutes (a unit that crash-loops can look active at moments).
    (( ok )) || die "$unit is not active 2 min after the restart" $vm
    echo "RUNBOOK_OK service $vm $unit" ;;
  backup)
    sid=${2:?schedule id} job=${3:?job name}
    [[ $sid =~ '^[0-9a-f-]{36}$' ]] || die "bad schedule id" "$job"
    t0=$(date -u +%s)
    out=$(zsh $here/xo-api.sh "schedules/$sid/actions/run" -X POST 2>&1) || die "XO refused: ${out[1,200]}" "$job"
    log "schedule $sid run requested ($job); waiting for its result"
    for i in {1..240}; do
      sleep 60
      r=$(zsh $here/xo-api.sh 'backup/logs?fields=jobName,status,start,end' 2>/dev/null | jq -r --arg j "$job" --argjson t $((t0*1000 - 60000)) \
        '[.[] | select(.jobName == $j and .start >= $t)] | sort_by(.start) | last | .status // empty')
      [[ $r == success ]] && { echo "RUNBOOK_OK backup $job"; exit 0; }
      [[ -n $r && $r != pending && $r != running ]] && die "the re-run ended '$r'" "$job"
    done
    die "no result after 4 h" "$job" ;;
  snapshot)
    su=${2:?snapshot uuid} name=${3:?expected name}
    [[ $su =~ '^[0-9a-f-]{36}$' ]] || die "bad uuid"
    is=$(xe1 "xe snapshot-param-get uuid=$su param-name=is-a-snapshot") || die "no such snapshot $su"
    [[ $is == true ]] || die "$su is not a snapshot"
    n=$(xe1 "xe snapshot-param-get uuid=$su param-name=name-label")
    [[ $n == $name ]] || die "$su is called '$n', not '$name': not deleting"
    xe1 "xe snapshot-uninstall snapshot-uuid=$su force=true" >/dev/null || die "snapshot-uninstall failed"
    echo "RUNBOOK_OK snapshot $su $name" ;;
  *) die "unknown runbook $rb" ;;
esac
