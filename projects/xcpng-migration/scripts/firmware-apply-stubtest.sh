#!/bin/zsh
# firmware-apply-stubtest.sh: runs firmware-apply.sh's LIVE paths (not the dry run) against stubs, to prove the
# control flow of Review Focus 3-5 and the final-line contract: a guest that will not halt, every smart component exit
# code, a reboot that never happens, the iLO happy path and an iLO that never comes back.
#
# Nothing real is reached: the script runs from a COPY of the scripts in a temporary tree with its own site.conf,
# catalogue, key list, LOG.md and CHANGES.md; HOME is a temporary folder (autopilot switch, package cache); xo-api.sh,
# ilo-redfish.sh, ilo-pin.sh, autopilot-ctl.sh and host-health.sh are replaced by stubs in the copy; ssh, scp, curl
# (for the iLO's service root only) and sleep are shims first on PATH. The stubs keep a fake host in a state folder
# (power state per VM, boot id, flags) and log every call; the checks read that log. The time limits are shortened
# in the copy with sed. The one-shot server is the real one, on the loopback address, fetched by the iLO stub.
# Usage: zsh firmware-apply-stubtest.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/fwapply-stub.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

X=$t/proj/xcpng-migration S=$t/state B=$t/bin
mkdir -p $X/scripts $X/scripts/lib $X/host $X/firmware-keys $S $B $t/home
for f in firmware-apply.sh fw-serve-once.py log-append.py site.sh; do command cp -f $here/$f $X/scripts/; done
command cp -f $here/lib/host-cycle.zsh $here/lib/cycle-state.py $X/scripts/lib/
command cp -f $here/../host/fw-dom0.sh $X/host/
# Short limits (seconds) so every wait runs out quickly; the logic is unchanged.
sed -i '' -e 's/^T_ILO_BACK=[0-9]*/T_ILO_BACK=4/' -e 's/^T_HALT=[0-9]*/T_HALT=2/' -e 's/^T_INSTALL=[0-9]*/T_INSTALL=5/' \
  -e 's/^T_DOM0_BACK=[0-9]*/T_DOM0_BACK=3/' -e 's/^T_XO=[0-9]*/T_XO=3/' -e 's/^T_HEALTH=[0-9]*/T_HEALTH=2/' \
  -e 's/^T_ADDR=[0-9]*/T_ADDR=2/' -e 's/^T_ARC=[0-9]*/T_ARC=2/' -e 's/^T_CALL=[0-9]*/T_CALL=20/' -e 's/^T_SHUT=[0-9]*/T_SHUT=20/' \
  $X/scripts/firmware-apply.sh

XO=00000000-0000-4000-8000-000000000008 AGW=00000000-0000-4000-8000-000000000001
GA=00000000-0000-4000-8000-000000000002 GW=00000000-0000-4000-8000-000000000003 GB=00000000-0000-4000-8000-000000000004
print -r -- "SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_XO_UUID=$XO
SITE_XO_PINNEDPUBKEY=sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
SITE_ILO=127.0.0.1
SITE_ILO_PIN=sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
SITE_AGW=192.0.2.9
SITE_LAN_PREFIX=192.0.2
SITE_LAN_GW=192.0.2.1
SITE_DNS1=192.0.2.1
SITE_DNS2=198.51.100.254
SITE_DOMAIN=lab.example
SITE_SBX_PREFIX=10.99
SITE_GUESTS=\"guest-a guest-w\"
SITE_LINUX_GUEST=guest-a
SITE_LINUX_GUEST_ADDR=192.0.2.17
SITE_WINDOWS_GUEST=guest-w
SITE_MAC_LAN=127.0.0.1" > $X/site.conf
FPR=0123456789ABCDEF0123456789ABCDEF01234567
print -r -- $FPR > $X/firmware-keys/fingerprints.txt
print -r -- "# LOG" > $X/LOG.md
print -r -- "| When | Where | What | Undo |" > $X/CHANGES.md

# Fixture packages (tar archives named .rpm; bsdtar reads them like RPM payloads), in the temporary HOME's cache.
C=$t/home/.local/share/vmh000-xcpng/firmware
mkdir -p $C $t/pk/usr/lib/i386-linux-gnu/firmware-testilo-9.99-1.1
print -r -- "fake iLO image $(date +%s)" > $t/pk/usr/lib/i386-linux-gnu/firmware-testilo-9.99-1.1/ilo4_999.bin
( cd $t/pk && bsdtar -cf $C/firmware-testilo-9.99-1.1.i386.rpm ./usr )
print -r -- "fake H240 package" > $C/firmware-testctl-9.99-1.1.x86_64.rpm
sha() { shasum -a 256 $1 | awk '{print $1}'; }
size() { stat -f %z $1; }
IS=$(sha $C/firmware-testilo-9.99-1.1.i386.rpm) IZ=$(size $C/firmware-testilo-9.99-1.1.i386.rpm)
HS=$(sha $C/firmware-testctl-9.99-1.1.x86_64.rpm) HZ=$(size $C/firmware-testctl-9.99-1.1.x86_64.rpm)
print -r -- "{\"entries\":{
 \"test-ilo-9.99\":{\"component\":\"ilo4\",\"match\":{\"redfish_id\":\"SystemBMC\"},\"version\":\"9.99\",\"package\":{\"file\":\"firmware-testilo-9.99-1.1.i386.rpm\",\"folder\":\"owner-supplied\",\"sha256\":\"$IS\",\"size\":$IZ},\"signer\":\"$FPR\",\"signature_checked\":\"2026-12-10\",\"method\":\"ilo-uri\",\"reboot\":\"none\",\"image\":\"ilo4_999.bin\",\"description\":\"fixture\"},
 \"test-h240-9.99\":{\"component\":\"h240\",\"match\":{\"ssacli\":true},\"version\":\"9.99\",\"package\":{\"file\":\"firmware-testctl-9.99-1.1.x86_64.rpm\",\"folder\":\"owner-supplied\",\"sha256\":\"$HS\",\"size\":$HZ},\"signer\":\"$FPR\",\"signature_checked\":\"2026-12-10\",\"method\":\"dom0-rpm\",\"reboot\":\"host\",\"description\":\"fixture\"}}}" > $X/firmware-catalogue.json

# ---------------- stubs (in the copy) ----------------
print -r -- '#!/bin/zsh
# xo-api.sh stub: the VM list from the fake host; clean_shutdown halts the VM unless it is marked stuck. XO answers only
# while the XO VM runs.
S=$FWT_STATE r=$1
print -r -- "xo $r" >> $S/calls
[[ $(<$S/pw/$FWT_XO) == running ]] || exit 7
case $r in
  vms\?fields=*)
    print -n "["; sep="" i=20
    while read -r u nm; do
      st=$(<$S/pw/$u); i=$((i+1))
      if [[ $st == running ]]; then ps=Running ip=192.0.2.$i; else ps=Halted ip=""; fi
      print -n "$sep{\"uuid\":\"$u\",\"name_label\":\"$nm\",\"power_state\":\"$ps\",\"mainIpAddress\":\"$ip\"}"; sep=,
    done < $S/vms
    print "]" ;;
  vms/*/actions/clean_shutdown*)
    u=${${r#vms/}%%/*}
    [[ -e $S/stuck-$u ]] || print halted > $S/pw/$u
    print "{}" ;;
esac' > $X/scripts/xo-api.sh
print -r -- '#!/bin/zsh
# ilo-redfish.sh stub: logs which account (ILO_USER_ITEM) read what; the InstallFromURI POST makes the "iLO" fetch the
# URI from the real one-shot server (in the background, like the iLO).
S=$FWT_STATE r=$1; shift
print -r -- "ilo ${ILO_USER_ITEM:-admin} ${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD} $r" >> $S/calls
case $r in
  Managers/1/UpdateService/Actions/*)
    body="" out=/dev/null
    while (( $# )); do case $1 in -d) body=$2; shift ;; -o) out=$2; shift ;; esac; shift; done
    uri=${${body#*\"FirmwareURI\":\"}%%\"*}
    print "{}" > $out
    ( /usr/bin/curl -s --max-time 20 -o $S/fetched.bin $uri && touch $S/ilo-fetched ) >/dev/null 2>&1 &
    print -n 200 ;;
  Managers/1/)
    if [[ -e $S/ilo-fetched && ! -e $S/ilo-never ]]; then print "{\"FirmwareVersion\":\"iLO 4 v9.99\"}"; else print "{\"FirmwareVersion\":\"iLO 4 v2.70\"}"; fi ;;
  Systems/1/) print "{\"BiosVersion\":\"P95 v2.52 (10/25/2017)\"}" ;;
esac' > $X/scripts/ilo-redfish.sh
print -r -- 'typeset -g ILO_PIN="sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
ilo_pin_explain() { :; }' > $X/scripts/ilo-pin.sh
print -r -- '#!/bin/zsh
print -r -- "autopilot $1" >> $FWT_STATE/calls
print -r -- "{\"enabled\": $([[ $1 == on ]] && print true || print false)}" > ~/.local/share/vmh000-xcpng/autopilot.json' > $X/scripts/autopilot-ctl.sh
print -r -- '#!/bin/zsh
print -r -- "host-health" >> $FWT_STATE/calls
print "PASS  all"; exit 0' > $X/scripts/host-health.sh

# ---------------- PATH shims ----------------
print -r -- '#!/bin/zsh
# ssh shim: the fake dom0 (fw-dom0.sh commands and xe) and the Arc guests.
S=$FWT_STATE cmd=${@[-1]}
print -r -- "ssh $cmd" >> $S/calls
case $cmd in
  "bash -s -- "*)
    cat > /dev/null
    a=(${(Q)${(z)${cmd#bash -s -- }}})
    case $a[1] in
      mkdir) print "DIR /tmp/fwapply.Ab12Cd" ;;
      prepare) print "PREPARED firmware-testctl /usr/lib/x86_64-linux-gnu/firmware-testctl-9.99-1.1" ;;
      install)
        r=$(<$S/rc)
        case $r in
          timeout) print "RC timeout" ;;
          garbage) print "something unexpected" ;;
          *) print "LOG Smart Array flash confirmed"; print "RC $r"; [[ $r == 0 ]] && touch $S/active ;;
        esac ;;
      cleanup) print CLEANED ;;
      ctrl-version) [[ -e $S/active ]] && print "VERSION 9.99" || print "VERSION 7.00" ;;
      bootid)
        # "dies": after host-reboot dom0 answers ONCE more with the old id, then never again (ssh fails).
        if [[ -e $S/dead ]]; then [[ -e $S/answered ]] && exit 255; touch $S/answered; print "BOOTID 11111111-1111-1111-1111-111111111111"
        elif [[ -e $S/rebooted ]]; then print "BOOTID 22222222-2222-2222-2222-222222222222"
        else print "BOOTID 11111111-1111-1111-1111-111111111111"; fi ;;
    esac ;;
  "xe vm-param-get uuid="*) u=${${cmd#xe vm-param-get uuid=}%% *}; cat $S/pw/$u ;;
  "xe vm-shutdown uuid="*) u=${cmd#xe vm-shutdown uuid=}; print halted > $S/pw/$u ;;
  "xe vm-start uuid="*) u=${cmd#xe vm-start uuid=}; print running > $S/pw/$u ;;
  "xe vm-list power-state=running"*) l=""; for f in $S/pw/*(N); do [[ $(<$f) == running ]] && l+="${f:t},"; done; print -r -- "${l%,}" ;;
  *host-reboot*) [[ -e $S/noreboot ]] && exit 1; [[ -e $S/dies ]] && { touch $S/dead; exit 0; }; touch $S/rebooted; [[ $(<$S/rc) == 1 ]] && touch $S/active; print running > $S/pw/$FWT_XO ;;
  *host-enable*) : ;;
  "azcmagent show"*) print "Agent Status   : Connected" ;;
  powershell*) cat > /dev/null; print "Connected" ;;
esac
exit 0' > $B/ssh
print -r -- '#!/bin/zsh
print -r -- "scp $*" >> $FWT_STATE/calls' > $B/scp
print -r -- '#!/bin/zsh
# curl shim: the iLO service root answers 200 (unless the iLO is marked never-back, it still answers: the version is what
# never changes); everything else is the real curl.
if [[ "$*" == *"/redfish/v1/"* ]]; then print -n 200; exit 0; fi
exec /usr/bin/curl "$@"' > $B/curl
print -r -- '#!/bin/zsh
exec /bin/sleep 0.01' > $B/sleep
chmod +x $B/*

# run_scn <key> [flag files…]: a fresh fake host (all VMs running, autopilot on), then the live script
run_scn() {
  local k=$1; shift
  command rm -rf -- $S; mkdir -p $S/pw
  print -r -- "$GA guest-a
$AGW agent-gw
$GB guest-b
$GW guest-w
$XO xo" > $S/vms
  local u; for u in $GA $AGW $GB $GW $XO; do print running > $S/pw/$u; done
  print 1 > $S/rc
  local f; for f in "$@"; do [[ $f == rc=* ]] && print -r -- ${f#rc=} > $S/rc || touch $S/$f; done
  print '{"enabled": true}' > $t/home/.local/share/vmh000-xcpng/autopilot.json
  out=$(env -u FWAPPLY_DRYRUN -u FW_CATALOGUE -u FW_FINGERPRINTS -u FW_CACHE HOME=$t/home PATH=$B:$PATH FWT_STATE=$S FWT_XO=$XO \
        zsh -c '
          # as the broker: the lock (kind maintenance, holder broker-plan:…) records THIS wrapper pid, and the job is a
          # child of the wrapper (not its last command, so not exec'"'"'d)
          L=~/.local/share/vmh000-xcpng/ops.lock; rm -rf $L; mkdir -p $L
          print -r -- "{\"holder\":\"broker-plan:p-stubtest0001\",\"op\":\"x\",\"pid\":$$,\"since\":\"2026-12-10T00:00:00Z\",\"kind\":\"maintenance\"}" > $L/owner.json
          zsh "$@" 2>&1; r=$?; exit $r' job $X/scripts/firmware-apply.sh $k ${${k:#test-ilo*}:+$HS}${${(M)k:#test-ilo*}:+$IS} 2>&1); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]
  calls=$(<$S/calls)
}
has()  { print -r -- "$calls" | grep -qF -- "$1"; }
# first_line_no <text>: line number of the first call containing <text> (0 when none)
first_line_no() { local x=$(print -r -- "$calls" | grep -nF -- "$1" | head -1); print ${x%%:*}; }
ap_restored() { has "autopilot off" && has "autopilot on" && (( $(first_line_no "autopilot off") < $(first_line_no "autopilot on") )); }

# A. exit 1: reboot, everything back, FIRMWARE_OK exactly, gateway started before the others
run_scn test-h240-9.99 rc=1
[[ $rc == 0 && $last == "FIRMWARE_OK test-h240-9.99 9.99" ]] && ok "rc 1: exit 0 and last line exactly FIRMWARE_OK test-h240-9.99 9.99" || bad "rc 1: rc $rc last '$last'"
has "host-reboot" && has "host-health" && ok "rc 1: host rebooted, host-health run" || bad "rc 1: no reboot or no host-health"
(( $(first_line_no "xe vm-start uuid=$AGW") > 0 && $(first_line_no "xe vm-start uuid=$AGW") < $(first_line_no "xe vm-start uuid=$GA") )) &&
  ok "rc 1: agent gateway started before the other guests" || bad "rc 1: start order wrong"
(( $(first_line_no "xe vm-shutdown uuid=$XO") > $(first_line_no "vms/$AGW/actions/clean_shutdown") && $(first_line_no "vms/$AGW/actions/clean_shutdown") > $(first_line_no "vms/$GW/actions/clean_shutdown") )) &&
  ok "rc 1: shutdown order: guests, then the gateway, XO last from dom0" || bad "rc 1: shutdown order wrong"
(( $(first_line_no "xe vm-list power-state=running") < $(first_line_no "'install'") )) && ok "rc 1: running-VM check before the flash" || bad "rc 1: no running-VM check before the flash"
[[ $(print -r -- "$calls" | grep -c "xe vm-list power-state=running") -ge 2 ]] && ok "rc 1: running-VM check again before host-disable" || bad "rc 1: no second running-VM check"
ap_restored && ok "rc 1: autopilot off, then on" || bad "rc 1: autopilot not restored"
grep -q "Firmware h240 -> 9.99" $X/CHANGES.md && ok "rc 1: CHANGES.md row written" || bad "rc 1: no CHANGES.md row"
[[ $out == *"PUSH Firmware update started: h240"* && $out == *"PUSH Firmware h240 now 9.99"* ]] && ok "rc 1: start and end PUSH lines" || bad "rc 1: PUSH lines missing"
print -r -- "$out" | grep '^PUSH' | grep -qE '192\.0\.2|127\.0\.0|guest-|agent-gw' && bad "a PUSH line carries a site value" || ok "PUSH lines carry no addresses or guest names"

# B. a guest that never halts: no flash, no reboot, the halted ones back, autopilot back
run_scn test-h240-9.99 rc=1 stuck-$GB
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 guest-halt: guest-b did not halt"* ]] && ok "stuck guest: FIRMWARE_FAILED guest-halt" || bad "stuck guest: rc $rc last '$last'"
# R8: a failure is pushed at emergency priority ("PUSH! "), and the normal start push stays "PUSH ".
[[ $out == *$'\n'"PUSH! Firmware h240 FAILED (guest-halt): see the plan"* && $out == *$'\n'"PUSH Firmware update started: h240"* ]] && ok "stuck guest: the failure push is an emergency line (PUSH!), the start push a normal one" || bad "stuck guest: PUSH!/PUSH lines wrong"
! has "'install'" && ! has "host-reboot" && ok "stuck guest: no flash, no reboot" || bad "stuck guest: flashed or rebooted"
has "xe vm-start uuid=$GA" && ! has "xe vm-shutdown uuid=$XO" && ok "stuck guest: the halted guest started again; XO never shut down" || bad "stuck guest: restart wrong"
has "'cleanup'" && ok "stuck guest: package removed from dom0" || bad "stuck guest: no cleanup"
ap_restored && ok "stuck guest: autopilot restored" || bad "stuck guest: autopilot not restored"

# C-F. exit 2, 3, timeout, garbage: no reboot, XO started first, then the gateway
for r code in 2 nothing-applied 3 install timeout install garbage install; do
  run_scn test-h240-9.99 rc=$r
  [[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 $code: "* ]] && ok "rc $r: FIRMWARE_FAILED $code" || bad "rc $r: rc $rc last '$last'"
  ! has "host-reboot" && ok "rc $r: no reboot" || bad "rc $r: host rebooted"
  x=$(first_line_no "xe vm-start uuid=$XO") g=$(first_line_no "xe vm-start uuid=$AGW") a=$(first_line_no "xe vm-start uuid=$GA")
  (( x > 0 && x < g && g < a )) && ok "rc $r: XO started first, then the gateway, then the rest" || bad "rc $r: start order xo=$x gw=$g a=$a"
  ap_restored && ok "rc $r: autopilot restored" || bad "rc $r: autopilot not restored"
done
[[ $out == *"left running, the host was NOT rebooted"* ]] || true

# G. exit 0: no reboot, version read back, OK
run_scn test-h240-9.99 rc=0
[[ $rc == 0 && $last == "FIRMWARE_OK test-h240-9.99 9.99" ]] && ! has "host-reboot" && ok "rc 0: OK without a reboot" || bad "rc 0: rc $rc last '$last'"

# H. host-reboot refused: same boot id -> host enabled again, guests back, FAILED reboot
run_scn test-h240-9.99 rc=1 noreboot
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 reboot: "* ]] && has "host-enable" && has "xe vm-start uuid=$GA" &&
  ok "reboot never happened: host enabled again, guests back, FAILED reboot" || bad "no reboot: rc $rc last '$last'"

# H2. dom0 answers once more with its OLD boot id after host-reboot, then never again: the host went down and did not
# come back. dom0-timeout with the emergency push; NOT read as "never rebooted": no host-enable, no guest started.
run_scn test-h240-9.99 rc=1 dies
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 dom0-timeout: "* ]] && ok "host down after the reboot: FIRMWARE_FAILED dom0-timeout" || bad "dies: rc $rc last '$last'"
[[ $out == *$'\n'"PUSH! Firmware h240: host did not come back after the reboot; check the iLO"* ]] && ok "host down: emergency push 'check the iLO'" || bad "dies: no PUSH! check the iLO"
! has "host-enable" && ! has "xe vm-start" && ok "host down: no host-enable and no guest start against a dead host" || bad "dies: touched the dead host"
# Final review I4 (controller's ruling, changed deliberately from phase 13's "autopilot restored"): guests are held
# down, so the autopilot stays off and the final line says so.
has "autopilot off" && ! has "autopilot on" && [[ $last == *"; autopilot left off" ]] && ok "host down: autopilot left off (guests held), said in the last line" || bad "dies: autopilot switched back on or not said: '$last'"

# I. iLO: happy path; account per read; the fetched bytes are the image
run_scn test-ilo-9.99
[[ $rc == 0 && $last == "FIRMWARE_OK test-ilo-9.99 9.99" ]] && ok "iLO: exit 0 and FIRMWARE_OK test-ilo-9.99 9.99" || bad "iLO: rc $rc last '$last'"
cmp -s $S/fetched.bin $t/pk/usr/lib/i386-linux-gnu/firmware-testilo-9.99-1.1/ilo4_999.bin && ok "iLO: the image served is the extracted one" || bad "iLO: fetched bytes differ"
has "ilo admin ILO_ADMIN_PASSWORD Managers/1/UpdateService/Actions/HpiLOFirmwareUpdate.InstallFromURI/" && ok "iLO: POST with the admin account" || bad "iLO: POST account wrong"
has "ilo ILO_MONITOR_USER ILO_MONITOR_PASSWORD Managers/1/" && ok "iLO: monitor read-back with the monitor account (prefix survives lim)" || bad "iLO: monitor account not used"
print -r -- "$calls" | grep '^ilo ' | grep -v 'Managers/1/' | grep -q . && bad "iLO: admin used beyond the POST and Managers/1/" || ok "iLO: admin used only for the POST and Managers/1/"
ap_restored && ok "iLO: autopilot restored" || bad "iLO: autopilot not restored"

# J. iLO never reports the target: ilo-timeout, server gone, autopilot back
run_scn test-ilo-9.99 ilo-never
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-ilo-9.99 ilo-timeout: "* ]] && ok "iLO never back: FIRMWARE_FAILED ilo-timeout" || bad "iLO never: rc $rc last '$last'"
pgrep -f "$X/scripts/fw-serve-once.py" >/dev/null && bad "iLO never: one-shot server still running" || ok "iLO never: one-shot server gone"
ap_restored && ok "iLO never: autopilot restored" || bad "iLO never: autopilot not restored"

# =====================================================================================================================
# Roadmap 2.1, Task 4: the cycle state file (FWAPPLY_PLAN_ID) and the resume after a Mac restart (FWAPPLY_RESUME=1).
# Appended after the phase 13 cases, which stay as they were. The plan id is the one the wrapper's lock record names.
# =====================================================================================================================
PID_T=p-stubtest0001
SD=$t/home/.local/share/vmh000-xcpng/maintenance
SF=$SD/$PID_T.json
CSW=$X/scripts/lib/cycle-state.py
# steps_of: the step names of the state file, comma-joined (run lines skipped)
steps_of() { jq -r 'select(.step) | .step' $SF 2>/dev/null | paste -sd, -; }
# l1 <field>: a field of the state file's line 1 (the recorded record)
l1() { head -1 $SF | jq -r --arg k $1 '.[$k] | tostring' 2>/dev/null; }
# stepf <step> <field>: a field of the LAST line with that step
stepf() { jq -r --arg s $1 --arg k $2 'select(.step == $s) | .[$k] | tostring' $SF 2>/dev/null | tail -1; }
# run_plan <key> [flags…]: run_scn with FWAPPLY_PLAN_ID set (exported for the one call), from an empty state folder
run_plan() { command rm -rf -- $SD; export FWAPPLY_PLAN_ID=$PID_T; run_scn "$@"; unset FWAPPLY_PLAN_ID; }
# seed_state <step[ k=v…]>…: the state file a first run would have left, written by the real writer (init, a run line
# for a live pid, then the steps in order)
seed_state() {
  command rm -rf -- $SD; mkdir -p -m 700 $SD
  local js s
  js=$(jq -cn --arg plan $PID_T --arg xo $XO --arg agw $AGW --arg ga $GA --arg gb $GB --arg gw $GW '
    {job: "firmware", mode: "firmware", plan: $plan, boot0: "11111111-1111-1111-1111-111111111111", xo_uuid: $xo,
     agw_uuid: $agw, ap_prior: "on",
     guests: [{uuid: $ga, name: "guest-a"}, {uuid: $agw, name: "agent-gw"}, {uuid: $gb, name: "guest-b"},
              {uuid: $gw, name: "guest-w"}, {uuid: $xo, name: "xo"}],
     key: "test-h240-9.99", component: "h240", version: "9.99", pkg_name: "firmware-testctl", up_dir: "/tmp/fwapply.Ab12Cd"}')
  /usr/bin/python3 -I $CSW init $SF "$js" >/dev/null && /usr/bin/python3 -I $CSW run $SF $$ >/dev/null || return 1
  for s in "$@"; do /usr/bin/python3 -I $CSW step $SF ${=s} >/dev/null || return 1; done
}
# run_res <halted uuids> [flags…]: the fake host as run_scn makes it, but the listed guests halted and the autopilot
# off (the first run switched it off), then the LIVE script with FWAPPLY_RESUME=1 and the plan id, under the same lock
# wrapper as run_scn. Sets out, rc, last, calls.
run_res() {
  local h=$1; shift
  command rm -rf -- $S; mkdir -p $S/pw; : > $S/calls
  print -r -- "$GA guest-a
$AGW agent-gw
$GB guest-b
$GW guest-w
$XO xo" > $S/vms
  local u; for u in $GA $AGW $GB $GW $XO; do print running > $S/pw/$u; done
  for u in ${=h}; do print halted > $S/pw/$u; done
  print 1 > $S/rc
  local f; for f in "$@"; do touch $S/$f; done
  print '{"enabled": false}' > $t/home/.local/share/vmh000-xcpng/autopilot.json
  out=$(env -u FWAPPLY_DRYRUN -u FW_CATALOGUE -u FW_FINGERPRINTS -u FW_CACHE HOME=$t/home PATH=$B:$PATH FWT_STATE=$S FWT_XO=$XO \
        FWAPPLY_RESUME=1 FWAPPLY_PLAN_ID=$PID_T \
        zsh -c '
          L=~/.local/share/vmh000-xcpng/ops.lock; rm -rf $L; mkdir -p $L
          print -r -- "{\"holder\":\"broker-plan:p-stubtest0001\",\"op\":\"x\",\"pid\":$$,\"since\":\"2026-12-10T00:00:00Z\",\"kind\":\"maintenance\"}" > $L/owner.json
          zsh "$@" 2>&1; r=$?; exit $r' job $X/scripts/firmware-apply.sh test-h240-9.99 $HS 2>&1); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]
  calls=$(<$S/calls)
}
NOTXO="$GA $AGW $GB $GW"

# F7. without FWAPPLY_PLAN_ID nothing new: no maintenance folder under HOME
command rm -rf -- $SD
run_scn test-h240-9.99 rc=1
[[ $rc == 0 && ! -e $SD ]] && ok "F7 without FWAPPLY_PLAN_ID: FIRMWARE_OK and no maintenance folder under HOME" || bad "F7: rc $rc, folder exists: $( [[ -e $SD ]] && print yes || print no)"

# F2. FWAPPLY_PLAN_ID set, rc 1: every step in order, the firmware fields on line 1, the file and folder private
run_plan test-h240-9.99 rc=1
[[ $rc == 0 && $last == "FIRMWARE_OK test-h240-9.99 9.99" ]] && ok "F2 rc 1 with a plan id: FIRMWARE_OK as before" || bad "F2: rc $rc last '$last'"
[[ $(steps_of) == recorded,guests_down,flashed,host_rebooting,host_back,guests_up,checks_ok,done ]] &&
  ok "F2 state steps recorded,guests_down,flashed,host_rebooting,host_back,guests_up,checks_ok,done" || bad "F2 steps: $(steps_of)"
[[ $(l1 job) == firmware && $(l1 mode) == firmware && $(l1 plan) == $PID_T && $(l1 key) == test-h240-9.99 && $(l1 component) == h240 &&
   $(l1 version) == 9.99 && $(l1 pkg_name) == firmware-testctl && $(l1 up_dir) == /tmp/fwapply.Ab12Cd && $(l1 ap_prior) == on ]] &&
  ok "F2 line 1: job firmware; key, component, version, pkg_name, up_dir set" || bad "F2 line 1: $(head -1 $SF)"
[[ $(stepf flashed rc) == 1 && $(stepf done guests_held) == false ]] && ok "F2 flashed rc=1; done guests_held=false" || bad "F2 flashed rc '$(stepf flashed rc)' done held '$(stepf done guests_held)'"
[[ $(jq -r 'select(.run) | .run.pid' $SF | wc -l | tr -d ' ') == 1 ]] && ok "F2 one run line" || bad "F2 run lines: $(jq -c 'select(.run)' $SF)"
[[ $(stat -f %Lp $SF) == 600 && $(stat -f %Lp $SD) == 700 ]] && ok "F2 state file mode 600, folder 700" || bad "F2 modes $(stat -f %Lp $SF) $(stat -f %Lp $SD)"
/usr/bin/python3 -I $CSW load $SF | grep -qx 'LAST done' && ok "F2 the writer's own reader accepts the file (LAST done)" || bad "F2 load: $(/usr/bin/python3 -I $CSW load $SF | head -1)"

# F3. rc 0: no reboot, so no host_rebooting; host_back written right after flashed
run_plan test-h240-9.99 rc=0
[[ $rc == 0 && $(steps_of) == recorded,guests_down,flashed,host_back,guests_up,checks_ok,done && $(stepf flashed rc) == 0 ]] &&
  ok "F3 rc 0: steps …,flashed,host_back,guests_up,…; no host_rebooting; flashed rc=0" || bad "F3: rc $rc steps $(steps_of) rc $(stepf flashed rc)"

# F2b. a guest that never halts (with a plan id): nothing past recorded, then failed, guests not held
run_plan test-h240-9.99 rc=1 stuck-$GB
[[ $rc == 1 && $(steps_of) == recorded,failed && $(stepf failed guests_held) == false ]] && ok "F2b stuck guest: steps recorded,failed (guests_held false)" || bad "F2b: rc $rc steps $(steps_of) held $(stepf failed guests_held)"
# F2c. the host went down after the reboot and never came back: failed with guests_held true, nothing after it
run_plan test-h240-9.99 rc=1 dies
[[ $rc == 1 && $(steps_of) == recorded,guests_down,flashed,host_rebooting,failed && $(stepf failed guests_held) == true ]] &&
  ok "F2c dom0 never back: steps …,host_rebooting,failed with guests_held true" || bad "F2c: rc $rc steps $(steps_of) held $(stepf failed guests_held)"
[[ $(tail -1 $SF | jq -r .step) == failed ]] && ok "F2c the final step is the file's last line" || bad "F2c last line: $(tail -1 $SF)"

# F4. resume from host_back: nothing prepared, flashed or rebooted; version read; package removed; guests started; OK
seed_state guests_down "flashed rc=1" host_rebooting host_back || bad "F4 seed failed"
run_res $NOTXO rebooted active
[[ $rc == 0 && $last == "FIRMWARE_OK test-h240-9.99 9.99" ]] && ok "F4 resume from host_back: FIRMWARE_OK test-h240-9.99 9.99" || bad "F4: rc $rc last '$last'"
has "'prepare'" || has "'install'" || has "host-reboot" || has "'mkdir'" || has "scp " && bad "F4: a prepare, install, upload or host-reboot call" || ok "F4 no prepare, upload, install or host-reboot call"
has "'ctrl-version'" && has "'cleanup' 'firmware-testctl' '/tmp/fwapply.Ab12Cd'" && ok "F4 version read back; the recorded package removed" || bad "F4: no version read or cleanup: ${calls//$'\n'/ | }"
has "xe vm-start uuid=$AGW" && has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$GB" && has "xe vm-start uuid=$GW" && ok "F4 the halted guests started" || bad "F4: guests not started"
has "host-health" && has "autopilot on" && ok "F4 host-health run again; autopilot back on" || bad "F4: no host-health or no autopilot on"
[[ $(steps_of) == recorded,guests_down,flashed,host_rebooting,host_back,guests_up,checks_ok,done ]] && ok "F4 steps continue guests_up,checks_ok,done" || bad "F4 steps $(steps_of)"
[[ $(jq -r 'select(.run) | .run.pid' $SF | wc -l | tr -d ' ') == 2 ]] && ok "F4 the resumed job wrote its own run line" || bad "F4 run lines: $(jq -c 'select(.run)' $SF)"
[[ $out != *"PUSH Firmware update started"* ]] && ok "F4 no second 'update started' push" || bad "F4: start push repeated"

# F5. resume from guests_down, flashed, host_rebooting: refused, no host or guest call, no autopilot change, file unchanged
for st in guests_down "flashed rc=1" host_rebooting; do
  case $st in guests_down) sl=(guests_down) ;; flashed*) sl=(guests_down "flashed rc=1") ;; *) sl=(guests_down "flashed rc=1" host_rebooting) ;; esac
  seed_state $sl || bad "F5 seed failed"
  c0=$(cksum < $SF)
  run_res $NOTXO
  [[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resume: the flash state is unknown (${st%% *}); not resumed" ]] &&
    ok "F5 resume from ${st%% *}: FIRMWARE_FAILED test-h240-9.99 resume: the flash state is unknown" || bad "F5 ${st%% *}: rc $rc last '$last'"
  has "ssh " || has "xo " || has "autopilot" && bad "F5 ${st%% *}: a host, guest, XO or autopilot call: ${calls//$'\n'/ | }" || ok "F5 ${st%% *}: no ssh, xe, XO or autopilot call"
  [[ $(cksum < $SF) == $c0 ]] && ok "F5 ${st%% *}: state file unchanged (nothing appended)" || bad "F5 ${st%% *}: state file changed: $(tail -1 $SF)"
done

# F5b. resume of a cycle that already ended, of one that ended once and went on, of a torn file, of another entry:
# refused (resume:), no call, nothing appended (never a step after a final line)
seed_state guests_down "flashed rc=1" host_rebooting host_back guests_up checks_ok "done guests_held=0" || bad "F5b seed failed"
c0=$(cksum < $SF); run_res ""
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resume: "* && -z $calls && $(cksum < $SF) == $c0 ]] && ok "F5b a cycle already done: resume refused, no call, nothing appended" || bad "F5b done: rc $rc last '$last' calls '$calls'"
seed_state guests_down "failed guests_held=1" guests_up || bad "F5b seed failed"
c0=$(cksum < $SF); run_res $NOTXO
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resume: "* && -z $calls && $(cksum < $SF) == $c0 ]] && ok "F5b a cycle with a final line before its last step: resume refused" || bad "F5b ended: rc $rc last '$last' calls '$calls'"
seed_state guests_down "flashed rc=1" host_rebooting host_back || bad "F5b seed failed"
print -n '{"step":"guests_up","at":"2026-12-11T10:0' >> $SF
c0=$(cksum < $SF); run_res $NOTXO
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resume: "* && -z $calls && $(cksum < $SF) == $c0 ]] && ok "F5b a torn state file: resume refused, no call, nothing appended" || bad "F5b torn: rc $rc last '$last' calls '$calls'"
command rm -rf -- $SD
run_res $NOTXO
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resume: "* && -z $calls && ! -e $SF ]] && ok "F5b no state file: resume refused, no call, no file made" || bad "F5b none: rc $rc last '$last' calls '$calls'"
seed_state guests_down "flashed rc=1" host_rebooting host_back || bad "F5b seed failed"
sed -i '' -e '1s/"version":"9.99"/"version":"9.98"/' $SF
c0=$(cksum < $SF); run_res $NOTXO
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resume: "* && -z $calls && $(cksum < $SF) == $c0 ]] && ok "F5b a state file for another version: resume refused" || bad "F5b version: rc $rc last '$last' calls '$calls'"

# F6. resume from recorded (guests going down, nothing flashed): back out
seed_state || bad "F6 seed failed"
run_res "$GA $AGW"
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 resumed: "* ]] && ok "F6 resume from recorded: FIRMWARE_FAILED … resumed:" || bad "F6: rc $rc last '$last'"
has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$AGW" && ok "F6 the halted guests started" || bad "F6: halted guests not started"
has "xe vm-start uuid=$GB" && bad "F6: a running guest was started again" || ok "F6 a running guest left alone"
has "'cleanup' 'firmware-testctl' '/tmp/fwapply.Ab12Cd'" && ok "F6 the package removed from dom0" || bad "F6: no cleanup"
has "'install'" || has "host-reboot" || has "'prepare'" && bad "F6: prepare, install or reboot called" || ok "F6 no prepare, install or reboot"
has "autopilot on" && ok "F6 autopilot back on" || bad "F6: autopilot not restored"
[[ $(steps_of) == recorded,failed && $(stepf failed guests_held) == false ]] && ok "F6 steps recorded,failed (guests_held false)" || bad "F6 steps $(steps_of)"


# F8 (controller ruling, Task 7 review). FWAPPLY_PLAN_ID set, TERM while the job waits for the host to be back (after
# host-reboot, at the XO VM's power-state read): no final line in the state file, so the broker can still decide on
# restart (a clean Mac shutdown TERMs every process). The job still ends with its own final printed line. An ssh wrapper
# sends the TERM once, to the pid of the state file's last run line (the job itself, not a command-substitution
# subshell); then it runs the fixture's own shim.
command mv -f $B/ssh $B/ssh-fixture-t4
print -r -- '#!/bin/zsh
sf=$HOME/.local/share/vmh000-xcpng/maintenance/p-stubtest0001.json
if [[ -e $FWT_STATE/termback && -e $FWT_STATE/rebooted && ! -e $FWT_STATE/termsent && ${@[-1]} == "xe vm-param-get uuid="* ]]; then
  j=$(jq -r "select(.run) | .run.pid" $sf 2>/dev/null | tail -1)
  [[ $j == <-> ]] && kill -TERM $j && touch $FWT_STATE/termsent && print -r -- "TERM sent to the job" >> $FWT_STATE/calls
fi
exec ${0:h}/ssh-fixture-t4 "$@"' > $B/ssh
chmod +x $B/ssh
run_plan test-h240-9.99 rc=1 termback
has "TERM sent to the job" && ok "F8 the job received TERM while waiting for the host to be back" || bad "F8: no TERM sent: ${calls//$'\n'/ | }"
[[ $last == FIRMWARE_OK\ * || $last == FIRMWARE_FAILED\ * ]] && ok "F8 a final line is still the last printed line ($last)" || bad "F8: last '$last'"
nf=$(jq -r 'select(.step) | .step' $SF 2>/dev/null | grep -cxE 'done|failed|stopped|held_unhealthy')
[[ -s $SF && $nf == 0 ]] && ok "F8 TERM at the host_back wait: no final line in the state file (steps $(steps_of))" || bad "F8: final lines $nf, steps $(steps_of)"
command mv -f $B/ssh-fixture-t4 $B/ssh

print -r -- "$((n-fails))/$n passed"
exit $fails
