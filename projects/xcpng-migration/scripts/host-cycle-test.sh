#!/bin/zsh
# host-cycle-test.sh: unit tests for the shared host-cycle library (lib/host-cycle.zsh) and its state-file writer
# (lib/cycle-state.py), in the stub style of firmware-apply-stubtest.sh.
#
# Nothing real is reached: a small driver script (written below into a temporary copy of the scripts) sources the
# library and calls one function per case. HOME is a temporary folder (autopilot switch, state files); xo-api.sh,
# ilo-redfish.sh, autopilot-ctl.sh and host-health.sh are stubs in the copy; ssh and sleep are shims first on PATH. The
# stubs keep a fake host in a state folder (power state per VM, boot id, iLO power, flags) and log every call; the
# checks read that log and the driver's report lines. The time limits are the driver's own short values.
# Usage: zsh host-cycle-test.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/hostcycle-test.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

# ---- parse checks ----
zsh -n $here/lib/host-cycle.zsh && ok "zsh -n lib/host-cycle.zsh" || bad "zsh -n lib/host-cycle.zsh"
/usr/bin/python3 -I -c 'import py_compile,sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)' $here/lib/cycle-state.py $t/cs.pyc &&
  ok "py_compile lib/cycle-state.py" || bad "py_compile lib/cycle-state.py"

X=$t/proj/xcpng-migration S=$t/state B=$t/bin
mkdir -p $X/scripts/lib $X/host $S $B $t/home/.local/share/vmh000-xcpng
command cp -f $here/site.sh $X/scripts/
command cp -f $here/lib/host-cycle.zsh $here/lib/cycle-state.py $X/scripts/lib/
command cp -f $here/../host/fw-dom0.sh $X/host/

XO=00000000-0000-4000-8000-000000000008 AGW=00000000-0000-4000-8000-000000000001
GA=00000000-0000-4000-8000-000000000002 GW=00000000-0000-4000-8000-000000000003 GB=00000000-0000-4000-8000-000000000004
CP=00000000-0000-4000-8000-00000000c0c0
# The fixture site.conf of firmware-apply-stubtest.sh, as it is.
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

# ---------------- stubs (in the copy) ----------------
# xo-api.sh: the VM list from the fake host (paused-<uuid> = Paused); clean_shutdown halts the VM unless stuck-<uuid>.
# XO answers only while the XO VM runs.
cat > $X/scripts/xo-api.sh <<'HCEOF'
#!/bin/zsh
S=$FWT_STATE r=$1
print -r -- "xo $r" >> $S/calls
[[ $(<$S/pw/$FWT_XO) == running ]] || exit 7
case $r in
  vms\?fields=*)
    print -n "["; sep="" i=20
    while read -r u nm; do
      st=$(<$S/pw/$u); i=$((i+1))
      if [[ -e $S/paused-$u || $st == paused ]]; then ps=Paused ip=""; elif [[ $st == running ]]; then ps=Running ip=192.0.2.$i; else ps=Halted ip=""; fi
      # tags-<uuid>: the VM's tags as a JSON list (restore-test copies, final review I5); none = no tags field
      tg=""; [[ -e $S/tags-$u ]] && tg=",\"tags\":$(<$S/tags-$u)"
      print -n "$sep{\"uuid\":\"$u\",\"name_label\":\"$nm\",\"power_state\":\"$ps\",\"mainIpAddress\":\"$ip\"$tg}"; sep=,
    done < $S/vms
    print "]" ;;
  vms/*/actions/clean_shutdown*)
    u=${${r#vms/}%%/*}
    [[ -e $S/stuck-$u ]] || print halted > $S/pw/$u
    print "{}" ;;
esac
HCEOF
# ilo-redfish.sh: logs the account items and EVERY argument (so a POST or PATCH would show); Systems/1/ gives the
# fake host's power (Off once host-shutdown took effect).
cat > $X/scripts/ilo-redfish.sh <<'HCEOF'
#!/bin/zsh
S=$FWT_STATE
print -r -- "ilo ${ILO_USER_ITEM:-admin} ${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD} $*" >> $S/calls
case $1 in
  Systems/1/) [[ -e $S/off ]] && print '{"PowerState":"Off"}' || print '{"PowerState":"On"}' ;;
esac
HCEOF
cat > $X/scripts/autopilot-ctl.sh <<'HCEOF'
#!/bin/zsh
print -r -- "autopilot $1 actor=${VMH000_ACTOR-}" >> $FWT_STATE/calls
print -r -- "{\"enabled\": $([[ $1 == on ]] && print true || print false)}" > ~/.local/share/vmh000-xcpng/autopilot.json
HCEOF
cat > $X/scripts/host-health.sh <<'HCEOF'
#!/bin/zsh
print -r -- "host-health off_s=${HOST_HEALTH_OFF_S-unset}" >> $FWT_STATE/calls
# flag healthterm: the job is terminated while host-health runs (the driver exports its pid; health-tmp case)
[[ -e $FWT_STATE/healthterm && -n ${HC_DRIVER_PID-} ]] && kill -TERM $HC_DRIVER_PID
[[ -e $FWT_STATE/healthfail ]] && { print "FAIL  9 fixture"; exit 1; }
print "PASS  all"; exit 0
HCEOF

# ---------------- PATH shims ----------------
# ssh: the fake dom0 (fw-dom0.sh's bootid, xe) and the Arc guests. Flags (files in the state folder):
#   nobootid      dom0 gives no boot id
#   noreboot      host-reboot is refused (dom0 keeps its old id)
#   dies          after host-reboot dom0 answers once more with the old id, then never again
#   ghost         a VM that is not a guest stays running (xe vm-list)
#   nooff         host-shutdown has no effect (the iLO keeps reading On); with offsilent dom0 goes silent anyway, with
#                 newid dom0 comes back with a new boot id (the host restarted instead of powering off)
#   arcbad        the Linux Arc guest reports Disconnected
cat > $B/ssh <<'HCEOF'
#!/bin/zsh
S=$FWT_STATE cmd=${@[-1]}
print -r -- "ssh $cmd" >> $S/calls
case $cmd in
  "bash -s -- "*)
    cat > /dev/null
    a=(${(Q)${(z)${cmd#bash -s -- }}})
    case $a[1] in
      bootid)
        [[ -e $S/nobootid || -e $S/off || -e $S/silent ]] && exit 255
        if [[ -e $S/dead ]]; then [[ -e $S/answered ]] && exit 255; touch $S/answered; print "BOOTID 11111111-1111-1111-1111-111111111111"
        elif [[ -e $S/rebooted ]]; then print "BOOTID 22222222-2222-2222-2222-222222222222"
        else print "BOOTID 11111111-1111-1111-1111-111111111111"; fi ;;
    esac ;;
  "xe vm-param-get uuid="*) u=${${cmd#xe vm-param-get uuid=}%% *}; cat $S/pw/$u ;;
  "xe vm-shutdown uuid="*) u=${cmd#xe vm-shutdown uuid=}; [[ -e $S/stuck-$u ]] || print halted > $S/pw/$u ;;
  "xe vm-start uuid="*) u=${cmd#xe vm-start uuid=}; print running > $S/pw/$u ;;
  "xe vm-pause uuid="*) u=${cmd#xe vm-pause uuid=}; [[ -e $S/nopause-$u ]] || print paused > $S/pw/$u ;;
  'v=$(xe vif-list vm-uuid='*)
    # re-review N1: the copy's VIF check and pause in one dom0 call (vif-<uuid>: the VM has a VIF -> exit 4)
    u=${${cmd#v=\$\(xe vif-list vm-uuid=}%% *}
    [[ -e $S/vif-$u ]] && exit 4
    [[ -e $S/nopause-$u ]] || print paused > $S/pw/$u ;;
  "xe vm-list power-state=running"*)
    l=""; [[ -e $S/ghost ]] && l="99999999-9999-4999-8999-999999999999,"
    for f in $S/pw/*(N); do [[ $(<$f) == running ]] && l+="${f:t},"; done; print -r -- "${l%,}" ;;
  *host-reboot*) [[ -e $S/noreboot ]] && exit 1; [[ -e $S/dies ]] && { touch $S/dead; exit 0; }; touch $S/rebooted; print running > $S/pw/$FWT_XO ;;
  *host-shutdown*) if [[ -e $S/nooff ]]; then [[ -e $S/offsilent ]] && touch $S/silent; [[ -e $S/newid ]] && touch $S/rebooted; else touch $S/off; fi ;;
  *host-enable*) : ;;
  "azcmagent show"*) [[ -e $S/arcbad ]] && print "Agent Status   : Disconnected" || print "Agent Status   : Connected" ;;
  powershell*) cat > /dev/null; print "Connected" ;;
esac
exit 0
HCEOF
cat > $B/sleep <<'HCEOF'
#!/bin/zsh
exec /bin/sleep 0.01
HCEOF
chmod +x $B/*

# ---------------- the driver ----------------
# hc-driver.sh <case>: sets exactly the globals the library's header asks of a caller (set -u on), sources site.sh and
# the library, calls the case's functions and prints report lines (RC, CODE, DETAIL, DOWN, …).
cat > $X/scripts/hc-driver.sh <<'HCEOF'
#!/bin/zsh
set -u
umask 077
here=${0:A:h}
P=${here:h}
T_HALT=2 T_SHUT=20 T_DOM0_BACK=3 T_XO=3 T_HEALTH=2 T_ADDR=2 T_ARC=2 T_CALL=20 T_OFF=2
DRY=${HC_DRY:-0} stop_req=0
CYCLE_ACTOR="host-cycle-test (driver)" CYCLE_WHAT=test
source $here/site.sh >/dev/null 2>&1 || { print "site.sh failed"; exit 99; }
gone_n=0 back_n=0
# The gone hook is defined BEFORE the library is sourced: sourcing must not replace it with the default no-op (the
# wait_boot and cycle_host_reboot cases count its calls). The back hook is defined after sourcing.
cycle_on_gone() { gone_n=$((gone_n+1)); return 0; }
source $here/lib/host-cycle.zsh
cycle_on_back() { back_n=$((back_n+1)); return 0; }
XO=$FWT_XO GA=$HC_GA GB=$HC_GB AGW=$HC_AGW
report() {
  print -r -- "RC $1"; print -r -- "CODE $CYCLE_CODE"; print -r -- "DETAIL $CYCLE_DETAIL"
  print -r -- "DOWN ${(j:,:)down_uuids}"; print -r -- "REBOOTING $rebooting"; print -r -- "GONE $gone_n"; print -r -- "BACK $back_n"
}
# fake_rec: the globals cycle_record_guests would set, without XO (state-file cases)
fake_rec() {
  run_uuids=($GA $GB $XO) vname=($GA "guest a" $GB guest-b $XO xo)
  xo_uuid=$XO agw_uuid="" boot0=11111111-1111-1111-1111-111111111111 ap_prior=on
}
case $1 in
  record)   cycle_record_guests; report $?; print -r -- "RUN ${(j:,:)run_uuids}"; print -r -- "AGW $agw_uuid" ;;
  record-noxo) unset SITE_XO_UUID; cycle_record_guests; report $? ;;
  down)     cycle_record_guests || exit 98; cycle_guests_down; report $? ;;
  down-stop)
    cycle_record_guests || exit 98
    functions[hc_orig_say]=$functions[say]
    say() { hc_orig_say "$@"; [[ $1 == halted* ]] && stop_req=1; return 0; }   # a stop arrives after the first halt
    cycle_guests_down; report $? ;;
  wait-boot)
    boot0=11111111-1111-1111-1111-111111111111
    cycle_host_reboot_send; cycle_wait_boot $boot0 $T_DOM0_BACK; report $?; print -r -- "BOOT1 $boot1" ;;
  reboot-full) cycle_record_guests || exit 98; cycle_host_reboot; report $? ;;
  poweroff) cycle_record_guests && cycle_guests_down || exit 98; : > $FWT_STATE/calls; rebooting=0; cycle_host_poweroff; report $? ;;
  poweroff-running) cycle_record_guests || exit 98; cycle_host_poweroff; report $? ;;
  up)
    run_uuids=($GA $AGW $GB $HC_GW $XO) vname=($GA guest-a $AGW agent-gw $GB guest-b $HC_GW guest-w $XO xo)
    down_uuids=($run_uuids) xo_uuid=$XO agw_uuid=$AGW
    cycle_guests_up; report $?; print -r -- "ARC $arc_bad"; print -r -- "MISSING $back_missing" ;;
  health-env)
    cycle_health_wait HOST_HEALTH_OFF_S=7200; print -r -- "H1 $?"
    cycle_health_wait 'BAD VALUE'; print -r -- "H2 $?" ;;
  health-tmp)
    # Task 1 review M7: the private output file must go on every way out. TMPDIR is a folder of the case's own, so
    # the check can count what is left in it. A pass, a failure after T_HEALTH, then (flag healthterm) a TERM whose
    # trap exits, as host-maintenance.sh's does: only the EXIT handler runs then, and it calls cycle_tmp_cleanup.
    export TMPDIR=$HOME/hc-tmp; mkdir -p $TMPDIR
    if [[ -e $FWT_STATE/healthterm ]]; then
      export HC_DRIVER_PID=$$
      # LEFT counts what is left when the EXIT handler runs, BEFORE it calls cycle_tmp_cleanup: the library alone
      # must have removed the file ("always" runs while the function unwinds from the trap's exit). Then the
      # handler's own call (the second line of defence the scripts use) must be harmless with nothing to remove.
      # The trap leaves a marker file: its own output would land in the health output file (lim's redirection).
      trap 'print -r -- "LEFT $(ls $TMPDIR | wc -l | tr -d " ")"; cycle_tmp_cleanup; print -r -- "CLEAN $? ${CYCLE_HEALTH_OUT:-none}"' EXIT
      TRAPTERM() { touch $FWT_STATE/termed; exit 143; }
      cycle_health_wait; print -r -- "NOT REACHED $?"
    else
      cycle_health_wait; print -r -- "P $? $(ls $TMPDIR | wc -l | tr -d ' ') ${CYCLE_HEALTH_OUT:-none}"
      touch $FWT_STATE/healthfail
      cycle_health_wait; print -r -- "F $? $(ls $TMPDIR | wc -l | tr -d ' ') ${CYCLE_HEALTH_OUT:-none}"
      # cycle_tmp_cleanup on its own: removes the named file and forgets the name
      CYCLE_HEALTH_OUT=$(mktemp "$TMPDIR/hostcycle-health.XXXXXX"); cycle_tmp_cleanup
      print -r -- "C $? $(ls $TMPDIR | wc -l | tr -d ' ') ${CYCLE_HEALTH_OUT:-none}"
    fi ;;
  autopilot) cycle_autopilot_off; print -r -- "A1 $? $ap_prior $ap_changed"; cycle_autopilot_restore; print -r -- "A2 $? $ap_changed" ;;
  state-init)
    fake_rec
    CYCLE_STATE=$(cycle_state_path p-testplan0001) || exit 97
    print -r -- "FILE $CYCLE_STATE"
    cycle_state_init maintenance reboot p-testplan0001; print -r -- "I1 $?"
    cycle_state_init maintenance reboot p-testplan0001; print -r -- "I2 $?" ;;
  state-load)
    fake_rec
    CYCLE_STATE=$(cycle_state_path p-testplan0002) || exit 97
    print -r -- "FILE $CYCLE_STATE"
    cycle_state_init maintenance poweroff p-testplan0002 && cycle_state_step guests_down && cycle_state_step host_off || exit 96
    run_uuids=() vname=() xo_uuid=x agw_uuid=x boot0=x ap_prior=x
    cycle_state_load $CYCLE_STATE; print -r -- "L $?"
    print -r -- "RUN ${(j:,:)run_uuids}"; typeset -a nm=(); for u in $run_uuids; do nm+=("${vname[$u]-?}"); done; print -r -- "NAMES ${(j:|:)nm}"
    print -r -- "AGW [$agw_uuid]"; print -r -- "XOU $xo_uuid"; print -r -- "B0 $boot0"; print -r -- "AP $ap_prior"
    print -r -- "LAST $cs_last"; print -r -- "MODE $cs_mode"; print -r -- "RD $cs_reached_down"; print -r -- "FINAL $cs_final"
    print -r -- "HOFF $cs_host_off_epoch"; print -r -- "NOW $(date +%s)" ;;
  state-fw)
    fake_rec
    CYCLE_STATE=$(cycle_state_path p-testplan0003) || exit 97
    cycle_state_init firmware firmware p-testplan0003 test-h240-9.99 h240 "9.99 beta 1" "" "" || exit 96
    cs_fw_version=""
    cycle_state_load; print -r -- "L $?"; print -r -- "FWV [$cs_fw_version]"; print -r -- "FWK $cs_fw_key $cs_fw_component [$cs_pkg_name] [$cs_up_dir]" ;;
  state-run)
    fake_rec
    CYCLE_STATE=$(cycle_state_path p-testplan0004) || exit 97
    print -r -- "FILE $CYCLE_STATE"
    cycle_state_init maintenance reboot p-testplan0004 || exit 96
    cycle_state_run; print -r -- "R $?"
    print -r -- "PID $$"; print -r -- "PS $(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p $$ | sed -e 's/^ *//' -e 's/ *$//')" ;;
  state-steps)
    # HC_STEPS: the steps after "recorded"; HC_AP: the recorded prior autopilot state. Prints what a load restores.
    fake_rec; ap_prior=${HC_AP:-on}
    CYCLE_STATE=$(cycle_state_path $HC_PLAN) || exit 97
    cycle_state_init maintenance reboot $HC_PLAN || exit 96
    for s in ${=HC_STEPS}; do cycle_state_step $s || exit 95; done
    down_uuids=() rebooting=7 ap_changed=7
    cycle_state_load; print -r -- "L $?"
    print -r -- "LD ${(j:,:)down_uuids}"; print -r -- "LR $rebooting"; print -r -- "LA $ap_changed"; print -r -- "LL $cs_last" ;;
  load-bringback)
    fake_rec
    CYCLE_STATE=$(cycle_state_path p-testbring001) || exit 97
    cycle_state_init maintenance reboot p-testbring001 || exit 96
    down_uuids=() run_uuids=() CYCLE_STATE=""
    cycle_state_load $HOME/.local/share/vmh000-xcpng/maintenance/p-testbring001.json; print -r -- "L $?"
    cycle_bring_back ;;
  load-exit)
    # A firmware-style EXIT handler after a load: guests come back only when the host-down guard is clear.
    fake_rec
    CYCLE_STATE=$(cycle_state_path $HC_PLAN) || exit 97
    cycle_state_init maintenance poweroff $HC_PLAN || exit 96
    for s in ${=HC_STEPS}; do cycle_state_step $s || exit 95; done
    cycle_state_load; print -r -- "L $? R $rebooting"
    hc_exit() { if (( ${#down_uuids} )) && (( ! rebooting )); then cycle_bring_back; print -r -- "BROUGHT"; else print -r -- "HELD"; fi; }
    trap hc_exit EXIT
    exit 3 ;;
  state-blank)
    run_uuids=($GA $XO) vname=($GA "" $XO $'\t') xo_uuid=$XO agw_uuid="" boot0=11111111-1111-1111-1111-111111111111 ap_prior=on
    CYCLE_STATE=$(cycle_state_path p-testblank001) || exit 97
    cycle_state_init maintenance reboot p-testblank001; print -r -- "I $?"
    run_uuids=() vname=()
    cycle_state_load; print -r -- "L $?"
    typeset -a nm=(); for u in $run_uuids; do nm+=("${vname[$u]-?}"); done
    print -r -- "RUN ${(j:,:)run_uuids}"; print -r -- "NAMES ${(j:|:)nm}"
    run_uuids=($GA) vname=($GA guest-a)
    CYCLE_STATE=$(cycle_state_path p-testblank002) || exit 97
    cycle_state_init maintenance reboot p-testblank002; print -r -- "N $?" ;;
  state-noop)
    fake_rec
    CYCLE_STATE=""
    cycle_state_init maintenance reboot p-testplan0005; a=$?; cycle_state_step guests_down; b=$?; cycle_state_run; c=$?
    print -r -- "E $a $b $c"
    DRY=1 CYCLE_STATE=$HOME/.local/share/vmh000-xcpng/maintenance/p-testplan0006.json
    cycle_state_init maintenance reboot p-testplan0006; a=$?; cycle_state_step guests_down; b=$?; cycle_state_run; c=$?
    print -r -- "D $a $b $c" ;;
esac
HCEOF

# run_d <case> [flag files…]: a fresh fake host (all VMs running unless the flag allhalted, autopilot on), then the
# driver; sets out, calls
run_d() {
  local c=$1; shift
  command rm -rf -- $S; mkdir -p $S/pw
  print -r -- "$GA guest-a
$AGW agent-gw
$GB guest-b
$GW guest-w
$XO xo" > $S/vms
  local u; for u in $GA $AGW $GB $GW $XO; do print running > $S/pw/$u; done
  local f; for f in "$@"; do touch $S/$f; done
  [[ -e $S/allhalted ]] && for u in $GA $AGW $GB $GW $XO; do print halted > $S/pw/$u; done   # flag: every VM halted
  # flags copy-run / copy-paused (final review I5): a restore-test copy, running or paused, listed by XO with its tag
  # realtag (re-review N1): a real guest (guest-a, no prefix) carries the restore-test tag
  [[ -e $S/realtag ]] && print -r -- '["restore-test"]' > $S/tags-$GA
  if [[ -e $S/copy-run || -e $S/copy-paused ]]; then
    print -r -- "$CP [restore test] guest-a (20261213T110000Z)" >> $S/vms
    print -r -- '["keep-me","restore-test","no-auto-patch","maintenance"]' > $S/tags-$CP
    [[ -e $S/copy-run ]] && print running > $S/pw/$CP || print paused > $S/pw/$CP
  fi
  for u in $GA $AGW $GB $GW $XO; do [[ -e $S/halted-$u ]] && print halted > $S/pw/$u; done     # flag: one VM halted
  : > $S/calls
  print '{"enabled": true}' > $t/home/.local/share/vmh000-xcpng/autopilot.json
  out=$(env HOME=$t/home PATH=$B:$PATH FWT_STATE=$S FWT_XO=$XO HC_GA=$GA HC_GB=$GB HC_AGW=$AGW HC_GW=$GW \
        zsh $X/scripts/hc-driver.sh $c 2>&1)
  calls=$(<$S/calls)
}
# v <KEY>: the value of the driver's first "KEY …" line
v() { local l=${${(M)${(f)out}:#$1 *}[1]-}; print -r -- "${l#$1 }"; }
has() { print -r -- "$calls" | grep -qF -- "$1"; }
first_line_no() { local x=$(print -r -- "$calls" | grep -nF -- "$1" | head -1); print ${x%%:*}; }
# out_line_no <text>: line number of the first output line containing <text> (0 when none)
out_line_no() { local x=$(print -r -- "$out" | grep -nF -- "$1" | head -1); print ${x:-0} | cut -d: -f1; }
CS=$X/scripts/lib/cycle-state.py
MD=$t/home/.local/share/vmh000-xcpng/maintenance

# ---------------- state file ----------------
run_d state-init
F=$(v FILE)
[[ $(v I1) == 0 && -f $F && $(stat -f %Lp $F) == 600 && $(stat -f %Lp $MD) == 700 && $(v I2) == 1 &&
   $out == *"state file: ERROR init: the state file already exists"* ]] &&
  ok "cycle-state: init writes mode 600 in a 700 folder; a second init refuses" ||
  bad "cycle-state: init: I1 $(v I1) I2 $(v I2) file $(stat -f %Lp $F 2>&1) folder $(stat -f %Lp $MD 2>&1)"

o1=$(/usr/bin/python3 -I $CS step $F bogus 2>&1); r1=$?
o2=$(/usr/bin/python3 -I $CS step $F guests_down foo=1 2>&1); r2=$?
o3=$(/usr/bin/python3 -I $CS step $F guests_down guests_held=1 rc=3 2>&1); r3=$?
[[ $r1 == 1 && $o1 == "ERROR "* && $r2 == 1 && $o2 == "ERROR "* && $r3 == 0 && $(tail -1 $F) == *'"guests_held":true,"rc":3}' ]] &&
  ok "cycle-state: step rejects an unknown step and an unknown key" || bad "cycle-state: step: '$o1' ($r1) '$o2' ($r2) '$o3' ($r3) $(tail -1 $F)"

run_d state-load
F2=$(v FILE)
hoff=$(v HOFF) now=$(v NOW)
[[ $(v L) == 0 && $(v RUN) == "$GA,$GB,$XO" && $(v NAMES) == "guest a|guest-b|xo" && $(v AGW) == "[]" && $(v XOU) == $XO &&
   $(v B0) == 11111111-1111-1111-1111-111111111111 && $(v AP) == on && $(v LAST) == host_off && $(v MODE) == poweroff &&
   $(v RD) == 1 && $(v FINAL) == 0 && $hoff == <-> ]] && (( now - hoff >= 0 && now - hoff < 120 )) &&
  ok "cycle-state: load round-trips guests in order, AGW -, HOSTOFF epoch after a host_off step" || bad "cycle-state: load: ${out//$'\n'/ | }"
/usr/bin/python3 -I $CS load $F2 | grep -qx 'AGW -' && ok "cycle-state: load prints AGW - for no gateway" || bad "cycle-state: load AGW line"

run_d state-fw
[[ $(v L) == 0 && $(v FWV) == "[9.99 beta 1]" && $(v FWK) == "test-h240-9.99 h240 [] []" ]] &&
  ok "cycle-state: a firmware record round-trips a version with spaces (FW line read on its last two fields)" || bad "cycle-state: fw: ${out//$'\n'/ | }"

# Hand edits: a bad uuid, and a newline (JSON \n) in a name. Each copy must be refused by load with one ERROR line.
sed -e "1s/\"uuid\":\"$GA\"/\"uuid\":\"not-a-uuid\"/" $F2 > $t/bad1.json
sed -e '1s/"name":"guest a"/"name":"guest\\na"/' $F2 > $t/bad2.json
chmod 600 $t/bad1.json $t/bad2.json   # private, so it is the content that is refused
o1=$(/usr/bin/python3 -I $CS load $t/bad1.json 2>&1); r1=$?
o2=$(/usr/bin/python3 -I $CS load $t/bad2.json 2>&1); r2=$?
! cmp -s $F2 $t/bad1.json && ! cmp -s $F2 $t/bad2.json && [[ $r1 == 1 && $o1 == "ERROR "* && $o1 != *$'\n'* && $r2 == 1 && $o2 == "ERROR "* && $o2 != *$'\n'* ]] &&
  ok "cycle-state: a hand-edited line with a bad uuid or a newline in a name → ERROR" || bad "cycle-state: hand edits: '$o1' ($r1) '$o2' ($r2)"

run_d state-run
F4=$(v FILE)
rl=$(tail -1 $F4)
st=$(print -r -- "$rl" | /usr/bin/python3 -I -c 'import json,sys; r=json.loads(sys.stdin.read())["run"]; print(r["pid"], r["start"])')
[[ $(v R) == 0 && -n $(v PS) && $st == "$(v PID) $(v PS)" ]] &&
  ok "cycle-state: run line start equals \`LC_ALL=C TZ=UTC ps -o lstart= -p <pid>\`" || bad "cycle-state: run: '$st' vs '$(v PID) $(v PS)'"

run_d state-noop
[[ $(v E) == "0 0 0" && $(v D) == "0 0 0" && ! -e $MD/p-testplan0005.json && ! -e $MD/p-testplan0006.json ]] &&
  ok "state helpers are no-ops when CYCLE_STATE is empty" || bad "state no-ops: E '$(v E)' D '$(v D)'"
[[ $(v D) == "0 0 0" && ! -e $MD/p-testplan0006.json ]] && ok "state helpers write nothing in a dry run (DRY=1)" || bad "state helpers wrote in a dry run"

# ---------------- what a load restores (fix round 1, I1) ----------------
# expected per last step: rebooting (host-down guard) and ap_changed with a prior state "on"; down_uuids is always
# every recorded guest.
lr_fail=""
i=0
for steps er ea in "-" 0 1  "guests_down" 0 1  "guests_down flashed" 1 1  "guests_down host_off" 1 1  "guests_down host_rebooting" 1 1 \
    "guests_down host_rebooting host_back" 0 1  "guests_down host_back guests_up" 0 1  "guests_down host_back guests_up checks_ok" 0 1 \
    "guests_down host_back guests_up checks_ok done" 0 0  "guests_down failed" 0 1  "guests_down host_off stopped" 0 1 \
    "guests_down host_back held_unhealthy" 0 1; do
  i=$((i+1))
  HC_STEPS=${steps#-} HC_PLAN=p-teststep$(printf %04d $i) HC_AP=on run_d state-steps
  [[ $(v L) == 0 && $(v LD) == "$GA,$GB,$XO" && $(v LR) == $er && $(v LA) == $ea ]] || lr_fail+="[$steps: L $(v L) D $(v LD) R $(v LR) A $(v LA)] "
done
HC_STEPS="guests_down host_off" HC_PLAN=p-teststepoff1 HC_AP=off run_d state-steps
[[ $(v LA) == 0 && $(v LR) == 1 ]] || lr_fail+="[prior off: A $(v LA) R $(v LR)]"
[[ -z $lr_fail ]] && ok "load at every step: down_uuids = all recorded guests; rebooting 1 only at host_off/host_rebooting/flashed; ap_changed 1 only for prior on and not done" ||
  bad "load at every step: $lr_fail"

run_d load-bringback halted-$GA
[[ $(v L) == 0 ]] && has "xe vm-start uuid=$GA" && ! has "xe vm-start uuid=$GB" && ! has "xe vm-start uuid=$XO" &&
  ok "load at recorded (a guest halted mid-shutdown), then cycle_bring_back: the halted guest is started, the running ones are not" || bad "load bring-back: ${out//$'\n'/ | } ${calls//$'\n'/ | }"

HC_STEPS="guests_down host_off" HC_PLAN=p-testexit0001 run_d load-exit allhalted
[[ $(v L) == "0 R 1" && $out == *HELD* ]] && ! has "xe vm-start" && ! has "xe vm-param-get" &&
  ok "an EXIT after a load at host_off starts nothing (host-down guard restored)" || bad "load exit host_off: ${out//$'\n'/ | } ${calls//$'\n'/ | }"
HC_STEPS="guests_down" HC_PLAN=p-testexit0002 run_d load-exit allhalted
[[ $(v L) == "0 R 0" && $out == *BROUGHT* ]] && has "xe vm-start uuid=$XO" && has "xe vm-start uuid=$GA" &&
  ok "control: an EXIT after a load at guests_down does start the guests" || bad "load exit guests_down: ${out//$'\n'/ | }"

# ---------------- blank names and the XO VM (fix round 1, I2) ----------------
run_d state-blank
[[ $(v I) == 0 && $(v L) == 0 && $(v RUN) == "$GA,$XO" && $(v NAMES) == "(unnamed)|(unnamed)" && $(v N) == 1 ]] &&
  [[ $out == *"state file: ERROR line 1: the XO VM is not among the recorded guests"* ]] &&
  ok "init: two blank-named guests (one the XO VM) are both kept as (unnamed); a record without the XO VM is refused" || bad "blank names: ${out//$'\n'/ | }"

# ---------------- the reader trusts only a private file of its own plan (M3) ----------------
command cp -f $F2 $MD/p-otherplan0001.json && chmod 600 $MD/p-otherplan0001.json
o1=$(/usr/bin/python3 -I $CS load $MD/p-otherplan0001.json 2>&1); r1=$?
command cp -f $F2 $t/open.json && chmod 644 $t/open.json
o2=$(/usr/bin/python3 -I $CS load $t/open.json 2>&1); r2=$?
[[ $r1 == 1 && $o1 == *"names another plan"* && $r2 == 1 && $o2 == *"not private"* ]] &&
  ok "cycle-state: load refuses a file named for another plan, and one readable by others" || bad "reader trust: '$o1' ($r1) '$o2' ($r2)"

# ---------------- record ----------------
run_d record
[[ $(v RC) == 0 && $(v RUN) == "$GA,$AGW,$GB,$GW,$XO" && $(v AGW) == $AGW && $out == *"running guests recorded: 5 (XO VM included)"* ]] &&
  ok "record: guests in XO's order, the gateway found, the count said" || bad "record: ${out//$'\n'/ | }"
run_d record paused-$GB
[[ $(v RC) == 1 && $(v CODE) == guests-state && $(v DETAIL) == "a VM is Paused (guest-b): a host reboot with it is not a clean path" ]] &&
  ! has clean_shutdown && ! has "xe vm-shutdown" && ok "record: a Paused VM → 1, CODE guests-state, nothing shut" || bad "record paused: ${out//$'\n'/ | }"
run_d record-noxo
[[ $(v RC) == 1 && $(v CODE) == xo && $(v DETAIL) == "SITE_XO_UUID is not set in site.conf: the XO VM cannot be told apart" ]] &&
  ok "record: SITE_XO_UUID unset → 1, CODE xo" || bad "record noxo: ${out//$'\n'/ | }"

# ---------------- restore-test copies are never guests (roadmap 2.7 final review I5, Ruling O) ----------------
run_d record copy-run
[[ $(v RC) == 0 && $(v RUN) == "$GA,$AGW,$GB,$GW,$XO" && $out == *"restore-test copies left out of the cycle: 1"*"1 running, paused by the cycle"* ]] &&
  ok "record: a running restore-test copy is not recorded as a guest, and the cycle says so" || bad "record copy-run: ${out//$'\n'/ | }"
run_d record copy-paused
[[ $(v RC) == 0 && $(v RUN) == "$GA,$AGW,$GB,$GW,$XO" ]] && ok "record: a PAUSED restore-test copy does not refuse the cycle (guests-state is for guests)" || bad "record copy-paused: ${out//$'\n'/ | }"
run_d down copy-run
p=$(first_line_no "xe vm-pause uuid=$CP") a=$(first_line_no "vms/$GA/actions/clean_shutdown")
[[ $(v RC) == 0 && $(v DOWN) != *$CP* ]] && (( p > 0 && p < a )) && ! has "vms/$CP/actions/clean_shutdown" && ! has "xe vm-shutdown uuid=$CP" &&
  [[ $out == *"restore-test copy $CP paused by the cycle"* ]] &&
  ok "guests_down: the running copy is paused first (never shut down, not in DOWN)" || bad "down copy-run: rc $(v RC) p=$p a=$a ${out//$'\n'/ | }"
run_d down copy-run nopause-$CP
[[ $(v RC) == 1 && $(v CODE) == guest-halt && $(v DETAIL) == *"restore-test copy"*"could not be paused"* ]] && ! has "actions/clean_shutdown" && ! has "xe vm-shutdown" &&
  ok "guests_down: a copy that will not pause backs out before any guest goes down" || bad "down nopause: ${out//$'\n'/ | }"
# re-review N1: the tag alone never makes a copy; a copy with a VIF is never paused
run_d record realtag
[[ $(v RC) == 1 && $(v CODE) == guests-state && $(v DETAIL) == *"tagged restore-test is not a restore copy (guest-a: no '[restore test] ' name prefix)"* ]] && ! has "vm-pause" && ! has "actions/clean_shutdown" &&
  ok "N1 record: a real guest tagged restore-test (no prefix) refuses the cycle, named; nothing paused or shut down" || bad "N1 realtag: ${out//$'\n'/ | }"
run_d down realtag
[[ $(v RC) == "" && $out != *"halted guest-a"* ]] && ! has "vm-pause" && ! has "actions/clean_shutdown" &&
  ok "N1 down: with the tagged real guest, guests_down is never reached (refused at record)" || bad "N1 down realtag: ${out//$'\n'/ | }"
run_d down copy-run vif-$CP
[[ $(v RC) == 1 && $(v CODE) == guest-halt && $(v DETAIL) == *"has a network interface"* && $(cat $S/pw/$CP) == running ]] && ! has "actions/clean_shutdown" && ! has "xe vm-shutdown" &&
  ok "N1 down: a copy with a VIF is not paused and the cycle backs out before any guest goes down" || bad "N1 vif: rc $(v RC) pw $(cat $S/pw/$CP) ${out//$'\n'/ | }"
run_d down copy-paused
[[ $(v RC) == 0 ]] && ! has "xe vm-pause" && ! has "vms/$CP/" && ok "guests_down: an already paused copy is left alone" || bad "down copy-paused: ${out//$'\n'/ | }"

# ---------------- guests down ----------------
run_d down
a=$(first_line_no "vms/$GA/actions/clean_shutdown") b=$(first_line_no "vms/$GB/actions/clean_shutdown") w=$(first_line_no "vms/$GW/actions/clean_shutdown")
g=$(first_line_no "vms/$AGW/actions/clean_shutdown") x=$(first_line_no "xe vm-shutdown uuid=$XO") l=$(first_line_no "xe vm-list power-state=running")
[[ $(v RC) == 0 ]] && (( a > 0 && a < b && b < w && w < g && g < x && x < l )) && ! has "vms/$XO/actions/clean_shutdown" &&
  ok "guests_down: order is others, gateway, XO from dom0 (xe vm-shutdown)" || bad "guests_down order: rc $(v RC) a=$a b=$b w=$w g=$g x=$x l=$l"

run_d down stuck-$AGW
[[ $(v RC) == 1 && $(v CODE) == guest-halt && $(v DETAIL) == "agent-gw did not halt cleanly (state 'running')" ]] &&
  has "xe vm-start uuid=$GA" && has "xe vm-start uuid=$GB" && has "xe vm-start uuid=$GW" && ! has "xe vm-shutdown uuid=$XO" && ! has "xe vm-start uuid=$XO" &&
  (( $(out_line_no "already running: agent-gw") > 0 && $(out_line_no "already running: agent-gw") < $(out_line_no "started guest-a") )) &&
  ok "guests_down: a stuck guest → 1, CODE guest-halt, halted ones started again (XO first, then the gateway), XO never shut" ||
  bad "guests_down stuck: ${out//$'\n'/ | }"

run_d down-stop
[[ $(v RC) == 2 && $(v CODE) == stopped && $(v DETAIL) == "stop requested while shutting the guests down" && $(v DOWN) == $GA ]] &&
  has "xe vm-start uuid=$GA" && ! has "vms/$GB/actions/clean_shutdown" &&
  ok "guests_down: stop_req=1 before the second guest → 2, CODE stopped, first guest started again" || bad "guests_down stop: ${out//$'\n'/ | }"

run_d down ghost
x=$(first_line_no "xe vm-start uuid=$XO") g=$(first_line_no "xe vm-start uuid=$AGW") a=$(first_line_no "xe vm-start uuid=$GA")
[[ $(v RC) == 3 && $(v CODE) == running-vm && $(v DETAIL) == "a VM is still running on the host" ]] && (( x > 0 && x < g && g < a )) &&
  ok "guests_down: a VM still running after the halts → 3, CODE running-vm, halted guests started again" || bad "guests_down ghost: rc $(v RC) x=$x g=$g a=$a ${out//$'\n'/ | }"

# ---------------- reboot ----------------
run_d wait-boot
r0=$(v RC) g0=$(v GONE) b0=$(v BOOT1) rb0=$(v REBOOTING)
run_d wait-boot noreboot
r1=$(v RC) g1=$(v GONE) e1=0; has host-enable && e1=1
run_d wait-boot dies
r2=$(v RC) g2=$(v GONE) e2=0; has host-enable && e2=1
[[ $r0 == 0 && $b0 == 22222222-2222-2222-2222-222222222222 && $rb0 == 0 && $g0 == 1 && $r1 == 10 && $e1 == 1 && $g1 == 0 && $r2 == 11 && $e2 == 0 && $g2 == 1 ]] &&
  ok "wait_boot: new id → 0; old id throughout → 10 and host-enable sent; old id then silence → 11 and no host-enable" ||
  bad "wait_boot: new $r0/$b0/gone $g0; same $r1/enable $e1/gone $g1; dies $r2/enable $e2/gone $g2"

run_d reboot-full healthfail
[[ $(v RC) == 4 && $(v CODE) == health && $(v GONE) == 1 && $(v BACK) == 1 ]] && has host-reboot && has "xo vms?fields=uuid,power_state" &&
  (( $(first_line_no host-reboot) < $(first_line_no "xo vms?fields=uuid,power_state") && $(first_line_no "xo vms?fields=uuid,power_state") < $(first_line_no host-health) )) &&
  ok "cycle_host_reboot: send, new id, XO, hooks called once each, health failure → 4" || bad "cycle_host_reboot: ${out//$'\n'/ | }"

# ---------------- power-off ----------------
run_d poweroff
l=$(first_line_no "xe vm-list power-state=running") s=$(first_line_no host-shutdown)
ilo=$(print -r -- "$calls" | grep '^ilo ')
[[ $(v RC) == 0 ]] && (( l > 0 && l < s )) && [[ -n $ilo ]] &&
  ! print -r -- "$ilo" | grep -qv '^ilo ILO_MONITOR_USER ILO_MONITOR_PASSWORD Systems/1/$' &&
  ok "poweroff: host-shutdown sent after the running-VM check; iLO Off → 0; the iLO is read with ILO_MONITOR_USER only and no iLO POST/PATCH is ever made" ||
  bad "poweroff: rc $(v RC) l=$l s=$s ilo='${ilo//$'\n'/ | }'"
run_d poweroff-running
[[ $(v RC) == 1 && $(v CODE) == running-vm ]] && ! has host-shutdown && ok "poweroff: a running VM → 1, CODE running-vm, nothing sent" || bad "poweroff running: ${out//$'\n'/ | }"

run_d poweroff nooff
r1=$(v RC) c1=$(v CODE) e1=0; has host-enable && e1=1
g1=$(v REBOOTING)
run_d poweroff nooff offsilent
r2=$(v RC) c2=$(v CODE) e2=0; has host-enable && e2=1; g2=$(v REBOOTING)
[[ $r1 == 20 && $c1 == not-off && $e1 == 1 && $r2 == 21 && $c2 == not-off && $e2 == 0 ]] &&
  ok "poweroff: iLO stays On and dom0 answers boot0 → 20, host-enable sent; iLO stays On and dom0 silent → 21, no host-enable" ||
  bad "poweroff not-off: $r1/$c1/enable $e1; $r2/$c2/enable $e2"
run_d poweroff
g0=$(v REBOOTING)
[[ $g0 == 1 && $g1 == 0 && $g2 == 1 ]] && ok "poweroff: sets the host-down guard (rebooting=1); clears it only when the host was enabled again (20)" ||
  bad "poweroff guard: off $g0, not-off/old id $g1, not-off/silent $g2"
run_d poweroff nooff newid
[[ $(v RC) == 21 && $(v DETAIL) == *"answers with a NEW boot id"* ]] && ! has host-enable &&
  ok "poweroff: iLO stays On and dom0 has a new boot id → 21 with its own detail, no host-enable" || bad "poweroff newid: ${out//$'\n'/ | }"

# ---------------- guests up ----------------
run_d up allhalted arcbad
x=$(first_line_no "xe vm-start uuid=$XO") g=$(first_line_no "xe vm-start uuid=$AGW") a=$(first_line_no "xe vm-start uuid=$GA") b=$(first_line_no "xe vm-start uuid=$GB")
[[ $(v RC) == 2 && $(v ARC) == guest-a && -z $(v MISSING) ]] && (( x > 0 && x < g && g < a && a < b )) &&
  ok "guests_up: XO started first when halted, then the gateway; Arc names reported in arc_bad" || bad "guests_up: x=$x g=$g a=$a b=$b ${out//$'\n'/ | }"

# ---------------- health and autopilot ----------------
run_d health-env
[[ $(v H1) == 0 && $(v H2) == 1 ]] && has "host-health off_s=7200" && [[ $(print -r -- "$calls" | grep -c '^host-health') == 1 ]] &&
  ok "health_wait: NAME=value reaches host-health.sh through env; a malformed setting is refused before any run" || bad "health env: ${out//$'\n'/ | } ${calls//$'\n'/ | }"
run_d health-tmp
[[ $(v P) == "0 0 none" && $(v F) == "1 0 none" && $(v C) == "0 0 none" ]] &&
  ok "health_wait: its output file is removed after a pass and after a failure; cycle_tmp_cleanup removes a named one" || bad "health tmp: ${out//$'\n'/ | }"
run_d health-tmp healthterm
[[ -e $S/termed && $(v LEFT) == 0 && $(v CLEAN) == "0 none" && $out != *"NOT REACHED"* ]] &&
  ok "health_wait: a trap's exit inside it leaves no output file (the always block; the EXIT handler's cleanup is then a no-op)" || bad "health tmp term: ${out//$'\n'/ | }"
run_d autopilot
[[ $(v A1) == "0 on 1" && $(v A2) == "0 0" ]] && has "autopilot off actor=host-cycle-test (driver)" && has "autopilot on actor=host-cycle-test (driver)" &&
  [[ $out == *"autopilot switched off for the test"* ]] &&
  ok "autopilot: off and restore name CYCLE_ACTOR and say CYCLE_WHAT" || bad "autopilot: ${out//$'\n'/ | }"

print -r -- "$((n-fails))/$n passed"
exit $fails
