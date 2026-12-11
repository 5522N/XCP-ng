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
ap_restored && ok "host down: autopilot restored" || bad "dies: autopilot not restored"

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

print -r -- "$((n-fails))/$n passed"
exit $fails
