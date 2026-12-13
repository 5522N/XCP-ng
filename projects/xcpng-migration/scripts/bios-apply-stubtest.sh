#!/bin/zsh
# bios-apply-stubtest.sh: runs bios-apply.sh's LIVE paths (not the dry run, except the last case) against stubs: the whole
# experiment, each back-out reason, the lock hand-over, Stop in each phase, TERM and resume in each phase, A1 during the
# watch, refused PATCHes and the gates (plan Task 3; Review Focus 1, 2, 3 and 5).
#
# Nothing real is reached: the job runs from a COPY of the scripts in a temporary tree with the fixture site.conf (RFC 5737
# addresses), its own LOG.md, CHANGES.md and catalogue (watch_min 10 instead of 30, to keep the runs short; the rule's
# limits as pinned); HOME is a temporary folder (ops lock, autopilot switch, hardware-state.json, the state files).
# xo-api.sh, ilo-redfish.sh, autopilot-ctl.sh and host-health.sh are stubs in the copy; ssh and sleep are shims first on
# PATH. The fake host lives in a state folder: power state per VM, the boot count (dom0's boot id), the BIOS active and
# pending values (a reboot makes pending active unless "no-apply"), the controller and slot readings (one line of
# ctrl-seq / slot-seq per read, the last repeated; "-" = no answer, "x" = ssacli without a temperature, "401" = an iLO
# error body), and every call is logged. Time: the copy's bios_now reads a clock file that the sleep shim advances by
# its argument, so a 10-minute watch, the 60 s lock waits and the 21:30 test run in seconds and do not depend on the hour
# the suite runs. A broker-like wrapper holds the maintenance lock for broker-plan:<plan> (pid = the wrapper, the job's
# parent) and, like the broker (Task 4), rewrites the lock record's kind in place on "STEP watch-begin" (job) and "STEP
# backout-begin" (maintenance) unless the flag no-flip-job / no-flip-maintenance is set. Signals (USR1 = the owner's
# Stop, TERM = the Mac shutting down) are sent by a stub at the n-th call whose log line contains a text (usr1-at, term-at).
# Usage: zsh bios-apply-stubtest.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
chk() { local label=$1; shift; if "$@"; then ok "$label"; else bad "$label"; fi; }
t=$(mktemp -d "${TMPDIR:-/tmp}/biosapply-stub.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

X=$t/proj/xcpng-migration S=$t/state B=$t/bin H=$t/home
ST=$H/.local/share/vmh000-xcpng
mkdir -p $X/scripts/lib $X/host $S $B $ST
command cp -f $here/bios-apply.sh $here/log-append.py $here/site.sh $X/scripts/
command cp -f $here/lib/host-cycle.zsh $here/lib/cycle-state.py $here/lib/bios-lib.zsh $X/scripts/lib/
command cp -f $here/../host/fw-dom0.sh $here/../host/hw-read.sh $X/host/
sed -e 's/"watch_min": 30/"watch_min": 10/' $here/../bios-catalogue.json > $X/bios-catalogue.json
grep -q '"watch_min": 10' $X/bios-catalogue.json || { print -r -- "FAIL  the test catalogue could not be made"; exit 1; }
# Short cycle limits (real seconds: the library's loops count SECONDS) and the fake clock; the job's own waits run on it.
J=$X/scripts/bios-apply.sh
sed -i '' -e 's/^T_HALT=[0-9]*/T_HALT=2/' -e 's/^T_SHUT=[0-9]*/T_SHUT=20/' -e 's/^T_DOM0_BACK=[0-9]*/T_DOM0_BACK=3/' \
  -e 's/^T_XO=[0-9]*/T_XO=3/' -e 's/^T_HEALTH=[0-9]*/T_HEALTH=2/' -e 's/^T_ADDR=[0-9]*/T_ADDR=2/' -e 's/^T_ARC=[0-9]*/T_ARC=2/' \
  -e 's/^T_CALL=[0-9]*/T_CALL=20/' -e 's/^T_READ=[0-9]*/T_READ=20/' -e 's/^T_A1WAIT=[0-9]*/T_A1WAIT=600/' \
  -e 's/^bios_now() { print -r -- \$EPOCHSECONDS; }/bios_now() { print -r -- $(<$FWT_STATE\/clock); }/' $J
# An unexpected exit (an error, not a signal) in the watch, injected into the COPY only behind a flag file (review item 3).
sed -i '' -e '/^    print -r -- "READING \$at \$c \$s"$/a\
    [[ -e $FWT_STATE/abort-watch ]] \&\& exit 3   # stubtest injection
' $J
(( $(grep -c 'FWT_STATE/abort-watch ]]' $J) == 1 )) || { print -r -- "FAIL  injection abort-watch"; exit 1; }
grep -q '^bios_now() { print -r -- \$(<\$FWT_STATE/clock); }' $J && grep -q '^T_A1WAIT=600' $J && grep -q '^T_DOM0_BACK=3' $J ||
  { print -r -- "FAIL  the copy could not be prepared (clock or limits)"; exit 1; }

XO=00000000-0000-4000-8000-000000000008 AGW=00000000-0000-4000-8000-000000000001
GA=00000000-0000-4000-8000-000000000002 GW=00000000-0000-4000-8000-000000000003 GB=00000000-0000-4000-8000-000000000004
PLAN=p-stubbios00001
JSF=$ST/bios/$PLAN.state.json
CLOCK0=$(TZ=UTC date -j -f '%Y-%m-%d %H:%M' '2026-12-14 10:00' +%s)
CLOCK_LATE=$(TZ=UTC date -j -f '%Y-%m-%d %H:%M' '2026-12-14 21:40' +%s)
CLOCK_2045=$(TZ=UTC date -j -f '%Y-%m-%d %H:%M' '2026-12-14 20:45' +%s)
bootid() { printf '%08d-1111-1111-1111-111111111111' $1; }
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

# ---------------- helpers shared by the stubs ----------------
cat > $S.lib.zsh <<'BSEOF'
# sig_at <logged call line>: the usr1-at / term-at flags: at the n-th call (flag-n, default 1) whose line contains the
# flag's text, signal the job once (USR1 = the broker's Stop, TERM = the Mac shutting down).
sig_at() {
  local k sg f c want p
  for k sg in usr1-at USR1 term-at TERM; do
    f=$FWT_STATE/$k
    [[ -e $f && ! -e $f.done ]] || continue
    [[ $1 == *"$(<$f)"* ]] || continue
    c=$(( $(cat $f.count 2>/dev/null || print 0) + 1 )); print $c > $f.count
    want=1; [[ -e $f-n ]] && want=$(<$f-n)
    (( c == want )) || continue
    touch $f.done
    p=$(<$FWT_STATE/jobpid) 2>/dev/null
    [[ -n $p ]] && { print -r -- "SIGNAL $sg $p" >> $FWT_STATE/calls; kill -$sg $p; }
  done
}
# next_val <seq> <counter>: the next line of a reading sequence (the last line repeats); prints the line, sets nv_count
next_val() {
  local -a l=("${(@f)$(<$FWT_STATE/$1)}")
  nv_count=$(( $(cat $FWT_STATE/$2 2>/dev/null || print 0) + 1 )); print $nv_count > $FWT_STATE/$2
  print -r -- ${l[$(( nv_count > ${#l} ? ${#l} : nv_count ))]}
}
a1_write() {  # a1_write open|closed: the hardware monitor's state file with an A1 record
  local c=false; [[ $1 == closed ]] && c=true
  print -r -- "{\"v\":1,\"st\":{\"a1\":{\"at\":\"2026-12-14T10:05:00.000Z\",\"stopped\":[],\"phase\":\"down\"},\"a2\":null},\"a1Closed\":$c}" > $HOME/.local/share/vmh000-xcpng/hardware-state.json
}
BSEOF

# ---------------- stubs (in the copy) ----------------
cat > $X/scripts/xo-api.sh <<'BSEOF'
#!/bin/zsh
S=$FWT_STATE r=$1
source $S.lib.zsh
print -r -- "xo $r" >> $S/calls
sig_at "xo $r"
[[ $(<$S/pw/$FWT_XO) == running ]] || exit 7
case $r in
  vms\?fields=*)
    print -n "["; sep="" i=20
    while read -r u nm; do
      st=$(<$S/pw/$u); i=$((i+1))
      if [[ $st == running ]]; then ps=Running ip=192.0.2.$i; else ps=Halted ip=""; fi
      print -n "$sep{\"uuid\":\"$u\",\"name_label\":\"$nm\",\"power_state\":\"$ps\",\"mainIpAddress\":\"$ip\",\"tags\":[]}"; sep=,
    done < $S/vms
    print "]" ;;
  vms/*/actions/clean_shutdown*)
    u=${${r#vms/}%%/*}
    print halted > $S/pw/$u
    print "{}" ;;
esac
BSEOF
# ilo-redfish.sh: logs the account items and EVERY argument (a POST, an Actions/ path or the Administrator account would
# show). Systems/1/Bios/ = the active value, Systems/1/bios/Settings/ = the pending one (PATCH writes it, answering the
# -w http_code; patch-refuse-<value> answers 403), Chassis/1/Thermal/ = the slot sensor from slot-seq (the "PCI 4 Zone"
# sensor, always 99, must never be taken for it).
cat > $X/scripts/ilo-redfish.sh <<'BSEOF'
#!/bin/zsh
S=$FWT_STATE
source $S.lib.zsh
print -r -- "ilo ${ILO_USER_ITEM:-admin} ${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD} $*" >> $S/calls
sig_at "ilo $*"
rel=$1; shift
patch=0 body=""
while (( $# )); do
  case $1 in
    -X) [[ $2 == PATCH ]] && patch=1; shift 2 ;;
    -d) body=$2; shift 2 ;;
    *)  shift ;;
  esac
done
case $rel in
  Systems/1/Bios/)
    [[ -e $S/bios-unreadable ]] && { print '{"error":{"code":"iLO.0.10.InsufficientPrivilege"}}'; exit 0; }
    print -r -- "{\"ThermalConfig\":\"$(<$S/bios-active)\"}" ;;
  Systems/1/bios/Settings/)
    if (( patch )); then
      v=$(print -r -- $body | /usr/bin/python3 -I -c 'import json, sys; print(json.load(sys.stdin)["ThermalConfig"])')
      print -r -- "PATCH $v" >> $S/calls
      [[ -e $S/patch-refuse-$v ]] && { print -n 403; exit 0; }
      print -r -- $v > $S/bios-pending
      print -n 200
    else
      [[ -e $S/bios-unreadable ]] && { print '{"error":{"code":"iLO.0.10.InsufficientPrivilege"}}'; exit 0; }
      [[ -e $S/pending-unreadable-once ]] && { command rm -f $S/pending-unreadable-once; print '{"error":{"code":"iLO.0.10.InsufficientPrivilege"}}'; exit 0; }
      print -r -- "{\"ThermalConfig\":\"$(<$S/bios-pending)\"}"
    fi ;;
  Chassis/1/Thermal/)
    v=$(next_val slot-seq slotcount)
    case $v in
      -)   exit 0 ;;
      401) print '{"error":{"code":"iLO.0.10.InsufficientPrivilege"}}' ;;
      *)   print -r -- "{\"Temperatures\":[{\"Name\":\"28-PCI 4 Zone\",\"CurrentReading\":99,\"Status\":{\"State\":\"Enabled\"}},{\"Name\":\"27-PCI 4\",\"CurrentReading\":$v,\"UpperThresholdCritical\":100,\"Status\":{\"State\":\"Enabled\"}}]}" ;;
    esac ;;
esac
BSEOF
cat > $X/scripts/autopilot-ctl.sh <<'BSEOF'
#!/bin/zsh
source $FWT_STATE.lib.zsh
print -r -- "autopilot $1 actor=${VMH000_ACTOR-}" >> $FWT_STATE/calls
sig_at "autopilot $1"
print -r -- "{\"enabled\": $([[ $1 == on ]] && print true || print false)}" > ~/.local/share/vmh000-xcpng/autopilot.json
BSEOF
cat > $X/scripts/host-health.sh <<'BSEOF'
#!/bin/zsh
source $FWT_STATE.lib.zsh
print -r -- "host-health" >> $FWT_STATE/calls
sig_at "host-health"
[[ -e $FWT_STATE/unhealthy ]] && { print "FAIL  fixture"; exit 1; }
print "PASS  all"; exit 0
BSEOF

# ---------------- PATH shims ----------------
# ssh: the fake dom0 (fw-dom0.sh's bootid, hw-read.sh, xe) and the Arc guests. The boot id is bootid(<boots>); host-reboot
# adds one boot, makes the pending BIOS value active (unless no-apply) and starts the XO VM (auto_poweron).
# hw-read (bash -s with hw-read.sh on stdin): the controller from ctrl-seq; a1-at=N opens an A1 episode at the N-th read;
# guest-down-at=N halts guest-b at the N-th read (a guest going down without the job).
cat > $B/ssh <<'BSEOF'
#!/bin/zsh
S=$FWT_STATE cmd=${@[-1]}
source $S.lib.zsh
print -r -- "ssh $cmd" >> $S/calls
sig_at "ssh $cmd"
boots=$(cat $S/boots 2>/dev/null || print 0)
case $cmd in
  "bash -s")
    cat > /dev/null
    v=$(next_val ctrl-seq ctrlcount); c=$(<$S/ctrlcount)
    [[ -e $S/a1-at && $(<$S/a1-at) == $c ]] && { a1_write open; touch $S/a1-opened; print A1OPENED >> $S/calls; }
    [[ -e $S/guest-down-at && $(<$S/guest-down-at) == $c ]] && { print halted > $S/pw/$FWT_GB; print GUESTDOWN >> $S/calls; }
    [[ $v == - ]] && exit 255
    print "### ssacli-status"
    print "Smart Array H240 in Slot 4 (RAID Mode)"
    print "   Controller Status: OK"
    print ""
    print "### ssacli-detail"
    print "Smart Array H240 in Slot 4 (RAID Mode)"
    print "   Slot: 4"
    print "   Controller Status: OK"
    [[ $v == x ]] || print "   Controller Temperature (C): $v"
    print ""
    print "### ssacli-config"
    print ""
    print "### xl-dmesg"
    exit 0 ;;
  "bash -s -- "*)
    cat > /dev/null
    a=(${(Q)${(z)${cmd#bash -s -- }}})
    case $a[1] in
      bootid) [[ -e $S/dom0-dead ]] && exit 255; print "BOOTID $(printf '%08d-1111-1111-1111-111111111111' $boots)" ;;
    esac ;;
  "xe vm-param-get uuid="*) u=${${cmd#xe vm-param-get uuid=}%% *}; cat $S/pw/$u ;;
  "xe vm-shutdown uuid="*) u=${cmd#xe vm-shutdown uuid=}; print halted > $S/pw/$u ;;
  "xe vm-start uuid="*) u=${cmd#xe vm-start uuid=}; print running > $S/pw/$u ;;
  "xe vm-list power-state=running"*)
    l=""; for f in $S/pw/*(N); do [[ $(<$f) == running ]] && l+="${f:t},"; done; print -r -- "${l%,}" ;;
  *host-param-get*enabled*) print true ;;
  *host-reboot*)
    print $(( boots + 1 )) > $S/boots
    [[ -e $S/no-apply ]] || command cp -f $S/bios-pending $S/bios-active
    print running > $S/pw/$FWT_XO
    [[ -e $S/dies-on-reboot ]] && touch $S/dom0-dead ;;
  *host-enable*) : ;;
  "azcmagent show"*) print "Agent Status   : Connected" ;;
  powershell*) cat > /dev/null; print "Connected" ;;
esac
exit 0
BSEOF
# sleep: advances the fake clock by its argument (whole seconds), closes an open A1 episode a1-close-after=N sleeps after
# it opened, and sleeps 10 ms for real (the wrapper's lock flips run in real time).
cat > $B/sleep <<'BSEOF'
#!/bin/zsh
S=$FWT_STATE
source $S.lib.zsh
s=${1%%.*}; [[ $s == <-> ]] || s=0
[[ -e $S/clock ]] && print $(( $(<$S/clock) + s )) > $S/clock
if [[ -e $S/a1-opened && -e $S/a1-close-after && ! -e $S/a1-closed ]]; then
  c=$(( $(cat $S/a1sleeps 2>/dev/null || print 0) + 1 )); print $c > $S/a1sleeps
  (( c >= $(<$S/a1-close-after) )) && { a1_write closed; touch $S/a1-closed; print A1CLOSED >> $S/calls; }
fi
exec /bin/sleep 0.01
BSEOF
chmod +x $B/* $X/scripts/*.sh

# ---------------- fixtures for the resume cases ----------------
BD=$ST/bios
# mkjs <phase> <patched> <bo_patched> <bo_attempt> <bo_reason|-> <watch_started|-> [final code]: this plan's job state file
mkjs() {
  mkdir -p -m 700 $BD
  /usr/bin/python3 -I -c 'import json, os, sys
a = sys.argv
r = {"v": 1, "plan": a[2], "setting": "ThermalConfig", "value": "OptimalCooling", "previous": "IncreasedCooling", "phase": a[3],
     "patched": a[4] == "1", "watch_started": None if a[8] == "-" else int(a[8]), "backout_reason": None if a[7] == "-" else a[7],
     "backout_patched": a[5] == "1", "backout_attempt": int(a[6]), "ctrl_slot": 4,
     "final": a[9] if len(a) > 9 else None, "code": int(a[10]) if len(a) > 10 else None}
fd = os.open(a[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, (json.dumps(r) + "\n").encode()); os.close(fd)' $JSF $PLAN "$@"
}
# mkcyc <tag> <boot count at the start> <step…>: a cycle state file written by lib/cycle-state.py itself; a step may carry
# its fields after a space ("failed rc=3"), split into words for cycle-state.py
mkcyc() {
  local tag=$1 b0=$2; shift 2
  local f=$BD/$PLAN.$tag.json js s
  mkdir -p -m 700 $BD
  js=$(jq -cn --arg b "$(bootid $b0)" --arg p $PLAN --arg xo $XO --arg agw $AGW --arg ga $GA --arg gb $GB --arg gw $GW \
    '{job:"maintenance",mode:"reboot",plan:$p,boot0:$b,xo_uuid:$xo,agw_uuid:$agw,ap_prior:"on",
      guests:[{uuid:$ga,name:"guest-a"},{uuid:$agw,name:"agent-gw"},{uuid:$gb,name:"guest-b"},{uuid:$gw,name:"guest-w"},{uuid:$xo,name:"xo"}]}')
  /usr/bin/python3 -I $X/scripts/lib/cycle-state.py init $f "$js" >/dev/null || print -r -- "FIXTURE init failed $tag"
  for s in "$@"; do /usr/bin/python3 -I $X/scripts/lib/cycle-state.py step $f ${=s} >/dev/null || print -r -- "FIXTURE step failed $s"; done
}

# run_scn <case> [flags…]: a fresh fake host (all VMs running, BIOS active = pending = IncreasedCooling, controller 60 C,
# slot 50 C, clock 2026-12-14 10:00 UTC, autopilot on, no state file) unless KEEP=1 (the previous case's host and state
# files, for a resume after a TERM); then PREP (a function writing fixtures), then the live job under the broker-like
# wrapper. A flag k=v writes v into the flag file k (a *-seq flag: one value per line); a bare flag creates it.
# Sets out rc last calls (and keeps the job's lines in $t/out-<case>).
run_scn() {
  local name=$1; shift
  local -a jargs=(ThermalConfig ${VAL:-OptimalCooling} $PLAN)
  local lp=${LOCKPLAN:-$PLAN} f u
  if [[ ${KEEP:-0} != 1 ]]; then
    command rm -rf -- $S $ST; mkdir -p $S/pw $ST
    print -r -- "$GA guest-a
$AGW agent-gw
$GB guest-b
$GW guest-w
$XO xo" > $S/vms
    for u in $GA $AGW $GB $GW $XO; do print running > $S/pw/$u; done
    print IncreasedCooling > $S/bios-active; print IncreasedCooling > $S/bios-pending
    print 60 > $S/ctrl-seq; print 50 > $S/slot-seq; print 0 > $S/boots
    print $CLOCK0 > $S/clock
    print '{"enabled": true}' > $ST/autopilot.json
    touch -t $(date -v-1H +%Y%m%d%H%M.%S) $ST/autopilot.json
  else
    command rm -f -- $S/*.done(N) $S/*.count(N) $S/usr1-at*(N) $S/term-at*(N)
  fi
  : > $S/calls
  for f in "$@"; do
    if [[ $f == *-seq=* ]]; then print -rl -- ${=f#*=} > $S/${f%%=*}
    elif [[ $f == *=* ]]; then print -r -- ${f#*=} > $S/${f%%=*}
    else touch $S/$f; fi
  done
  print -r -- "# LOG" > $X/LOG.md
  print -r -- "| When | Where | What | Undo |" > $X/CHANGES.md
  [[ -n ${PREP-} ]] && $PREP
  env -u HOSTBIOS_DRYRUN TZ=UTC HOME=$H PATH=$B:$PATH FWT_STATE=$S FWT_XO=$XO FWT_GB=$GB HMT_PLAN=$lp \
    zsh -c '
      L=~/.local/share/vmh000-xcpng/ops.lock; command rm -rf $L; mkdir -p $L
      own() { print -r -- "{\"holder\":\"broker-plan:$HMT_PLAN\",\"op\":\"x\",\"pid\":$$,\"since\":\"2026-12-14T00:00:00Z\",\"kind\":\"$1\"}" > $L/owner.json.tmp && command mv -f $L/owner.json.tmp $L/owner.json; }
      own maintenance
      zsh "$@" > $FWT_STATE/out 2>&1 &
      jp=$!; print $jp > $FWT_STATE/jobpid
      cur=maintenance
      # the broker (Task 4): STEP watch-begin -> kind job, STEP backout-begin -> kind maintenance, in place
      while kill -0 $jp 2>/dev/null; do
        w=$(grep -E "^STEP (watch-begin|backout-begin)" $FWT_STATE/out | tail -1)
        k=""; case $w in "STEP watch-begin"*) k=job ;; "STEP backout-begin"*) k=maintenance ;; esac
        if [[ -n $k && $k != $cur ]]; then
          if [[ ! -e $FWT_STATE/no-flip-$k ]]; then own $k; print -r -- "FLIP $k" >> $FWT_STATE/calls; fi
          cur=$k
        fi
        /bin/sleep 0.03
      done
      wait $jp' job $X/scripts/bios-apply.sh $jargs
  rc=$?
  out=$(<$S/out)
  command cp -f $S/out $t/out-$name
  local -a lines=("${(@f)out}"); last=$lines[-1]
  calls=$(<$S/calls)
}
has()   { print -r -- "$calls" | grep -qF -- "$1"; }
count() { print -r -- "$calls" | grep -cF -- "$1"; }
ocount() { print -r -- "$out" | grep -c -- "$1"; }
first_line_no() { local x=$(print -r -- "$calls" | grep -nF -- "$1" | head -1); print ${x:-0} | cut -d: -f1; }
last_line_no()  { local x=$(print -r -- "$calls" | grep -nF -- "$1" | tail -1); print ${x:-0} | cut -d: -f1; }
pushes() { print -r -- "$out" | grep -E '^PUSH!? '; }
push_clean() { ! pushes | grep -qE '192\.0\.2|198\.51\.100|127\.0\.0|guest-[a-z]|agent-gw|(^|[^a-z])xo([^a-z]|$)|00000000-'; }
only_bios_account() { ! print -r -- "$calls" | grep '^ilo ' | grep -qv '^ilo ILO_BIOS_USER ILO_BIOS_PASSWORD '; }
no_ilo_power() { ! print -r -- "$calls" | grep '^ilo ' | grep -qE 'POST|Actions|Reset|Accounts'; }
jphase() { jq -r .phase $JSF 2>/dev/null; }
jfinal() { jq -r .final $JSF 2>/dev/null; }
# common_end <label> <final line> <rc>: the contract every ending shares
common_end() {
  [[ $rc == $3 && $last == "$2" ]] && ok "$1: exit $3, last line exactly '$2'" || bad "$1: rc $rc last '$last'"
  chk "$1: only the BIOS account reached the iLO, never a power or account call" eval 'only_bios_account && no_ilo_power'
  chk "$1: PUSH lines carry no address, guest name or uuid" push_clean
  [[ $(jphase) == done && $(jfinal) == "$2" ]] && ok "$1: state file phase done with the final line recorded" || bad "$1: state phase '$(jphase)' final '$(jfinal)'"
}

ACT() { cat $S/bios-active; }
PEND() { cat $S/bios-pending; }
OK_LINE="BIOS_OK ThermalConfig OptimalCooling"
BO() { print -r -- "BIOS_BACKED_OUT ThermalConfig OptimalCooling -> IncreasedCooling ($1)"; }

# ================= B1 the whole experiment: OK =================
run_scn b1
common_end "B1 ok" "$OK_LINE" 0
chk "B1: the experiment's value written once, the previous never" eval '(( $(count "PATCH OptimalCooling") == 1 && $(count "PATCH IncreasedCooling") == 0 ))'
chk "B1: one host reboot" eval '(( $(count "host-reboot") == 1 ))'
chk "B1: the lock became a job lock for the watch (FLIP job), never back" eval 'has "FLIP job" && ! has "FLIP maintenance"'
nr=$(ocount '^READING ')
chk "B1: a READING per 30 s over the 10-minute test window (20), each well formed" eval '(( nr == 20 )) && ! print -r -- "$out" | grep "^READING " | grep -qvE "^READING [0-9]+ (60|-) (50|-)$"'
steps=$(print -r -- "$out" | grep '^STEP ' | awk '{print $2}' | paste -sd, -)
chk "B1: STEP order previous, patched, cycle-begin, active, watch-begin, watch-end" eval '[[ $steps == "previous,patched,cycle-begin,active,watch-begin,watch-end" ]]'
chk "B1: STEP previous names the active value" eval 'print -r -- "$out" | grep -q "^STEP previous IncreasedCooling$"'
chk "B1: the experiment's cycle file ended done" eval '[[ $(tail -1 $BD/$PLAN.experiment.json | jq -r .step) == done ]]'
chk "B1: OptimalCooling active at the end; no back-out file" eval '[[ $(ACT) == OptimalCooling && ! -e $BD/$PLAN.backout-1.json ]]'
chk "B1: the slot sensor taken from 27-PCI 4, never the PCI 4 Zone sensor (99)" eval '! print -r -- "$out" | grep -q "^READING .* 99$"'
chk "B1: pushes: started first, done last" eval '[[ $(pushes | head -1) == "PUSH BIOS experiment started"* && $(pushes | tail -1) == "PUSH BIOS experiment done: ThermalConfig OptimalCooling kept" ]]'
chk "B1: the autopilot switched off then on" eval 'has "autopilot off" && has "autopilot on" && (( $(first_line_no "autopilot off") < $(first_line_no "autopilot on") ))'
chk "B1: the state file is private (600) and its folder 700" eval '[[ $(stat -f %Lp $JSF) == 600 && $(stat -f %Lp $BD) == 700 ]]'
chk "B1: LOG.md has STARTED, WATCH and OK; CHANGES.md one row" eval 'grep -q "BIOS experiment STARTED" $X/LOG.md && grep -q "BIOS experiment WATCH" $X/LOG.md && grep -q "BIOS experiment OK" $X/LOG.md && (( $(grep -c "bios-apply.sh, approved plan" $X/CHANGES.md) == 1 ))'

# ================= B2 controller trip =================
run_scn b2 ctrl-seq="60 60 70 71"   # the first value is the start's read
common_end "B2 ctrl trip" "$(BO ctrl)" 1
chk "B2: back-out after the 3rd watch reading (70, 71 consecutive)" eval '(( $(ocount "^READING ") == 3 ))'
chk "B2: the previous value written after the experiment's, once" eval '(( $(count "PATCH IncreasedCooling") == 1 && $(first_line_no "PATCH IncreasedCooling") > $(first_line_no "PATCH OptimalCooling") ))'
chk "B2: two host reboots, the second after FLIP maintenance" eval '(( $(count "host-reboot") == 2 && $(last_line_no "host-reboot") > $(first_line_no "FLIP maintenance") ))'
chk "B2: STEP backout-begin ctrl; PUSH! backing out (ctrl)" eval 'print -r -- "$out" | grep -q "^STEP backout-begin ctrl$" && pushes | grep -qx "PUSH! BIOS experiment: backing out (ctrl)"'
chk "B2: IncreasedCooling active again; back-out cycle file done" eval '[[ $(ACT) == IncreasedCooling && $(tail -1 $BD/$PLAN.backout-1.json | jq -r .step) == done ]]'
chk "B2: the end push says backed out" eval '[[ $(pushes | tail -1) == "PUSH BIOS experiment backed out (ctrl): ThermalConfig IncreasedCooling active again" ]]'

# ================= B3 slot trip =================
run_scn b3 slot-seq="50 67 66 67 68"
common_end "B3 slot trip" "$(BO slot)" 1
chk "B3: 67 then 66 does not trip; 67, 68 does (5th reading)" eval '(( $(ocount "^READING ") == 5 ))'

# ================= B4 blind with mixed failures; B4b ssacli dead but the iLO fine =================
run_scn b4 ctrl-seq="60 - x -" slot-seq="0 255 401 - 130 4"
common_end "B4 blind" "$(BO blind)" 1
chk "B4: blind after 5 min of nothing usable (11 samples: 0 s to 300 s)" eval '(( $(ocount "^READING ") == 11 ))'
chk "B4: the READING lines show the raw values (255, 130, 4) and - for no answer, 0 and 401" eval 'print -r -- "$out" | grep -q "^READING [0-9]* - 255$" && print -r -- "$out" | grep -q "^READING [0-9]* - 130$" && print -r -- "$out" | grep -q "^READING [0-9]* - -$"'
run_scn b4b ctrl-seq="60 -" slot-seq="50"
common_end "B4b ssacli dead after the start, iLO fine" "$OK_LINE" 0
chk "B4b: the slot read kept working with the slot learnt at the start" eval '(( $(print -r -- "$out" | grep -c "^READING [0-9]* - 50$") == 20 ))'

# ================= B5 not active after the boot =================
run_scn b5 no-apply
common_end "B5 not active" "$(BO not-active)" 1
chk "B5: one reboot only (the previous value was still active: no second reboot), no watch" eval '(( $(count "host-reboot") == 1 && $(ocount "^READING ") == 0 )) && ! print -r -- "$out" | grep -q "^STEP watch-begin"'
chk "B5: previous pending again" eval '[[ $(PEND) == IncreasedCooling && $(ACT) == IncreasedCooling ]]'

# ================= B6 lock hand-over timeout; B6b the back-out's hand-over not confirmed =================
run_scn b6 no-flip-job
common_end "B6 lock timeout" "$(BO lock)" 1
chk "B6: no reading taken without the job lock; the back-out cycle ran" eval '(( $(ocount "^READING ") == 0 && $(count "host-reboot") == 2 ))'
run_scn b6b ctrl-seq="70 70" no-flip-maintenance
common_end "B6b back-out without the maintenance flip" "$(BO ctrl)" 1
chk "B6b: a WARNING says the back-out goes on" eval 'print -r -- "$out" | grep -q "WARNING the lock did not change back to a maintenance lock"'

# ================= B7 Stop in the watch =================
run_scn b7 usr1-at="Chassis/1/Thermal" usr1-at-n=3
common_end "B7 Stop in the watch" "$(BO stop)" 1
chk "B7: back-out right after the 3rd sample" eval '(( $(ocount "^READING ") == 3 && $(count "host-reboot") == 2 ))'

# ================= B8 Stop in the experiment's cycle before the reboot; B8b after it =================
run_scn b8 usr1-at="clean_shutdown"
[[ $rc == 1 && $last == "BIOS_FAILED stopped "* ]] && ok "B8 Stop before the reboot: BIOS_FAILED stopped" || bad "B8: rc $rc last '$last'"
chk "B8: no reboot, no watch; the previous value pending again; the guests running" eval '(( $(count "host-reboot") == 0 && $(ocount "^READING ") == 0 )) && [[ $(PEND) == IncreasedCooling && $(cat $S/pw/$GA) == running && $(cat $S/pw/$XO) == running ]]'
chk "B8: state done; cycle file stopped" eval '[[ $(jphase) == done && $(tail -1 $BD/$PLAN.experiment.json | jq -r .step) == stopped ]]'
chk "B8: PUSH! FAILED: stopped, saying the previous value is pending again" eval 'pushes | grep -qx "PUSH! BIOS experiment FAILED: stopped; the previous value is pending again"'
run_scn b8b usr1-at="host-health"
common_end "B8b Stop after the reboot" "$(BO stop)" 1
chk "B8b: the cycle finished, then the back-out (no watch)" eval '(( $(count "host-reboot") == 2 && $(ocount "^READING ") == 0 ))'

# ================= B9 Stop during the back-out is refused =================
run_scn b9 ctrl-seq="70 70" usr1-at="clean_shutdown" usr1-at-n=5
common_end "B9 Stop in the back-out" "$(BO ctrl)" 1
chk "B9: STEP stop-refused printed; the back-out cycle completed" eval 'print -r -- "$out" | grep -q "^STEP stop-refused " && (( $(count "host-reboot") == 2 ))'

# ================= B10 resume in the experiment phase =================
prep_b10() {   # the job died while the host rebooted for the experiment (it came back on its own with the new value)
  mkjs experiment 1 0 0 - -
  mkcyc experiment 0 guests_down host_rebooting
}
PREP=prep_b10 run_scn b10 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling pw/$GA=halted pw/$AGW=halted pw/$GB=halted pw/$GW=halted
common_end "B10 resume from host_rebooting" "$OK_LINE" 0
chk "B10: never a PATCH, never a reboot sent; the guests started; the watch ran" eval '! has "PATCH " && ! has "host-reboot" && has "xe vm-start" && (( $(ocount "^READING ") == 20 ))'
chk "B10: LOG.md says RESUMED" eval 'grep -q "BIOS experiment RESUMED" $X/LOG.md'
prep_b10b() { mkjs experiment 1 0 0 - -; mkcyc experiment 0 guests_down; }
PREP=prep_b10b run_scn b10b bios-pending=OptimalCooling
[[ $rc == 1 && $last == "BIOS_FAILED resumed "* ]] && ok "B10b resume from guests_down, old boot id: BIOS_FAILED resumed" || bad "B10b: rc $rc last '$last'"
chk "B10b: no reboot; previous pending again (one PATCH, the previous); never the experiment's" eval '! has "host-reboot" && (( $(count "PATCH IncreasedCooling") == 1 && $(count "PATCH OptimalCooling") == 0 )) && [[ $(PEND) == IncreasedCooling ]]'
prep_b10c() { mkjs experiment 0 0 0 - -; }
PREP=prep_b10c run_scn b10c bios-pending=OptimalCooling
[[ $rc == 1 && $last == "BIOS_FAILED resumed "* ]] && ok "B10c resume before the write was recorded: BIOS_FAILED resumed" || bad "B10c: rc $rc last '$last'"
chk "B10c: the landed write undone, never written again; no guest touched" eval '(( $(count "PATCH IncreasedCooling") == 1 && $(count "PATCH OptimalCooling") == 0 )) && ! has clean_shutdown && ! has "host-reboot"'
PREP=prep_b10c run_scn b10d bios-pending=IncreasedCooling pending-unreadable-once
[[ $rc == 1 && $last == "BIOS_FAILED resumed "* ]] && ok "B10d resume before the write was recorded, pending unreadable: BIOS_FAILED resumed" || bad "B10d: rc $rc last '$last'"
chk "B10d: the previous value written anyway (idempotent), never the experiment's; the detail says so" eval '(( $(count "PATCH IncreasedCooling") == 1 && $(count "PATCH OptimalCooling") == 0 )) && [[ $last == *"was set pending again"* && $last != *"not touched"* ]]'

# ================= B11 resume in the watch: starts from zero; B12 too late for a full window =================
prep_watch() { mkjs watch 1 0 0 - $(( CLOCK0 - 600 )); mkcyc experiment 0 guests_down host_rebooting host_back guests_up checks_ok done; }
PREP=prep_watch run_scn b11 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling
common_end "B11 resume in the watch" "$OK_LINE" 0
chk "B11: a full watch again (20 samples), no PATCH, no reboot" eval '(( $(ocount "^READING ") == 20 )) && ! has "PATCH " && ! has "host-reboot"'
PREP=prep_watch run_scn b12 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling clock=$CLOCK_LATE
common_end "B12 resume too late for a full window" "$(BO late)" 1
chk "B12: backed out at once (no reading), one reboot (the back-out), previous written once" eval '(( $(ocount "^READING ") == 0 && $(count "host-reboot") == 1 && $(count "PATCH IncreasedCooling") == 1 && $(count "PATCH OptimalCooling") == 0 ))'
chk "B12: the back-out ran inside quiet hours and says so" eval 'grep -q "inside quiet hours" $X/LOG.md && pushes | tail -1 | grep -q "inside quiet hours"'

# B12b (final review item 3): the resume's late test is the watch + ONE cycle. At 20:45 with the test's 10 min watch and the
# 20 min budget: 21:15 < 21:30, so the watch runs (the broker's start rule, two cycles: 21:35, would have called it late).
PREP=prep_watch run_scn b12b boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling clock=$CLOCK_2045
common_end "B12b resume of the watch at 20:45: in time for the watch plus one back-out cycle" "$OK_LINE" 0
chk "B12b: a full watch (20 samples), no PATCH, no reboot" eval '(( $(ocount "^READING ") == 20 )) && ! has "PATCH " && ! has "host-reboot"'

# ================= B13 resume in the back-out =================
prep_bo() { mkjs backout 1 0 0 ctrl -; mkcyc experiment 0 guests_down host_rebooting host_back guests_up checks_ok done; }
PREP=prep_bo run_scn b13 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling
common_end "B13 resume in the back-out (previous not yet written)" "$(BO ctrl)" 1
chk "B13: the previous written once, never the experiment; one reboot" eval '(( $(count "PATCH IncreasedCooling") == 1 && $(count "PATCH OptimalCooling") == 0 && $(count "host-reboot") == 1 ))'
prep_bo2() { mkjs backout 1 1 1 slot -; mkcyc experiment 0 guests_down host_rebooting host_back guests_up checks_ok done; mkcyc backout-1 1 guests_down host_rebooting; }
PREP=prep_bo2 run_scn b13b boots=2 bios-active=IncreasedCooling bios-pending=IncreasedCooling
common_end "B13b resume in the back-out's reboot" "$(BO slot)" 1
chk "B13b: no PATCH and no reboot sent: the interrupted cycle went on" eval '! has "PATCH " && ! has "host-reboot" && [[ $(tail -1 $BD/$PLAN.backout-1.json | jq -r .step) == done ]]'

# ================= B14 resume when done: the recorded line again =================
prep_done() { mkjs done 1 1 1 ctrl - "$(BO ctrl)" 1; }
PREP=prep_done run_scn b14
[[ $rc == 1 && $last == "$(BO ctrl)" ]] && ok "B14 resume when done: the recorded final line and its status" || bad "B14: rc $rc last '$last'"
chk "B14: nothing called" eval '[[ -z $(print -r -- "$calls" | grep -vE "^(FLIP|SIGNAL)") ]]'

# ================= B15 A1 during the watch =================
run_scn b15 a1-at=3 a1-close-after=40
common_end "B15 A1 during the watch" "$(BO a1)" 1
chk "B15: STEP a1-wait; the back-out cycle only after the episode closed" eval 'print -r -- "$out" | grep -q "^STEP a1-wait " && (( $(first_line_no A1CLOSED) > 0 && $(last_line_no "host-reboot") > $(first_line_no A1CLOSED) ))'
chk "B15: the lock went back to maintenance only after the episode closed (the monitor could act meanwhile)" eval '(( $(first_line_no "FLIP maintenance") > $(first_line_no A1CLOSED) ))'
chk "B15: the previous value was written before the wait" eval '(( $(first_line_no "PATCH IncreasedCooling") < $(first_line_no A1CLOSED) ))'
run_scn b15b a1-at=2
[[ $rc == 1 && $last == "BIOS_FAILED backout-a1 "* ]] && ok "B15b A1 never closes: BIOS_FAILED backout-a1 after the bounded wait" || bad "B15b: rc $rc last '$last'"
chk "B15b: no second reboot; previous pending; PUSH! FAILED" eval '(( $(count "host-reboot") == 1 )) && [[ $(PEND) == IncreasedCooling ]] && pushes | grep -qx "PUSH! BIOS experiment FAILED: backout-a1"'
run_scn b15c guest-down-at=3
common_end "B15c a guest went down without the job (no A1 record): reason guests" "$(BO guests)" 1
chk "B15c: no wait (no A1 record); two reboots" eval '! print -r -- "$out" | grep -q "^STEP a1-wait" && (( $(count "host-reboot") == 2 ))'

# ================= B16 PATCH refused =================
run_scn b16 patch-refuse-OptimalCooling
[[ $rc == 1 && $last == "BIOS_FAILED patch "* ]] && ok "B16 the experiment's PATCH refused: BIOS_FAILED patch" || bad "B16: rc $rc last '$last'"
chk "B16: nothing shut down, no reboot; pending unchanged" eval '! has clean_shutdown && ! has "host-reboot" && [[ $(PEND) == IncreasedCooling ]]'
run_scn b16b ctrl-seq="70 70" patch-refuse-IncreasedCooling
[[ $rc == 1 && $last == "BIOS_FAILED backout-patch "* ]] && ok "B16b the back-out's PATCH refused: BIOS_FAILED backout-patch" || bad "B16b: rc $rc last '$last'"
chk "B16b: PUSH! FAILED backout-patch; no second reboot; never the Administrator account" eval 'pushes | grep -qx "PUSH! BIOS experiment FAILED: backout-patch" && (( $(count "host-reboot") == 1 )) && only_bios_account'

# ================= B17-B19 the gates (nothing changes, no state file) =================
gate_case() {  # gate_case <label> <final prefix>
  [[ $rc == 1 && $last == "$2"* ]] && ok "$1: $2…" || bad "$1: rc $rc last '$last'"
  chk "$1: no PATCH, nothing shut down, no state file, no push" eval '! has "PATCH " && ! has clean_shutdown && [[ ! -e $JSF ]] && [[ -z $(pushes) ]]'
}
run_scn b17 bios-pending=MaxCooling
gate_case "B17 pending differs from active" "BIOS_FAILED gate a BIOS change is already pending"
VAL=IncreasedCooling run_scn b18
gate_case "B18 value already active" "BIOS_FAILED gate IncreasedCooling is already the active value"
prep_a1() { mkdir -p $ST; print -r -- '{"v":1,"st":{"a1":{"at":"x","stopped":[],"phase":"down"}},"a1Closed":false}' > $ST/hardware-state.json; }
PREP=prep_a1 run_scn b19
gate_case "B19 A1 open at the start" "BIOS_FAILED a1 "
run_scn b19b bios-unreadable
gate_case "B19b BIOS unreadable (an error body)" "BIOS_FAILED gate cannot read the BIOS"
run_scn b19c ctrl-seq="-"
gate_case "B19c controller unreadable at the start" "BIOS_FAILED gate the controller could not be read"
LOCKPLAN=p-otherplan0001 run_scn b19d
[[ $rc == 1 && $last == "BIOS_FAILED lock "* ]] && ok "B19d another plan's lock: BIOS_FAILED lock" || bad "B19d: rc $rc last '$last'"
chk "B19d: nothing read from the iLO or dom0" eval '! has "ilo " && ! has "ssh "'

# ================= B20 TERM in the watch, then the same command resumes =================
run_scn b20 term-at="Chassis/1/Thermal" term-at-n=2
[[ $rc == 143 ]] && ! print -r -- "$out" | grep -q '^BIOS_' && ok "B20 TERM in the watch: exit 143, no final line" || bad "B20: rc $rc last '$last'"
chk "B20: the state file stays in phase watch" eval '[[ $(jphase) == watch ]]'
KEEP=1 run_scn b20r
common_end "B20r the same command resumes the watch" "$OK_LINE" 0
chk "B20r: a full watch from zero, no PATCH, no reboot" eval '(( $(ocount "^READING ") == 20 )) && ! has "PATCH " && ! has "host-reboot"'

# ================= B21 TERM in the back-out's cycle, then resume: never the experiment again =================
run_scn b21 ctrl-seq="70 70" term-at="host-health" term-at-n=2
[[ $rc == 143 ]] && ! print -r -- "$out" | grep -q '^BIOS_' && ok "B21 TERM in the back-out's cycle: exit 143, no final line" || bad "B21: rc $rc last '$last'"
chk "B21: the state file stays in phase backout" eval '[[ $(jphase) == backout ]]'
KEEP=1 run_scn b21r
common_end "B21r resume of the back-out" "$(BO ctrl)" 1
chk "B21r: no PATCH at all (the previous was already written), no reboot sent again" eval '! has "PATCH " && ! has "host-reboot"'

# ================= B23 Stop during the prove-active polls after the reboot (review item 1) =================
run_scn b23 usr1-at="Systems/1/Bios/" usr1-at-n=2
common_end "B23 Stop while the value is proven active" "$(BO stop)" 1
chk "B23: no watch; the back-out cycle ran" eval '(( $(ocount "^READING ") == 0 && $(count "host-reboot") == 2 ))'

# ================= B24 dom0 did not come back after the experiment's reboot (review item 3) =================
run_scn b24 dies-on-reboot
[[ $rc == 1 && $last == "BIOS_FAILED dom0-timeout "* && $last == *"IncreasedCooling was set pending again"* ]] && ok "B24 dom0 gone after the reboot: BIOS_FAILED dom0-timeout, previous set pending (said)" || bad "B24: rc $rc last '$last'"
chk "B24: PATCH previous after the reboot; PUSH! says it is pending for the next reboot" eval '(( $(first_line_no "PATCH IncreasedCooling") > $(first_line_no "host-reboot") )) && pushes | grep -qx "PUSH! BIOS experiment FAILED: dom0-timeout; the previous value is pending for the next reboot"'

# ================= B25 an unexpected exit in the watch (review item 3) =================
run_scn b25 abort-watch
[[ $rc == 1 && $last == "BIOS_FAILED aborted "* && $last == *"IncreasedCooling was set pending again"* ]] && ok "B25 unexpected exit in the watch: BIOS_FAILED aborted, previous set pending (said)" || bad "B25: rc $rc last '$last'"
chk "B25: PUSH! says the previous value is pending; state done" eval 'pushes | grep -qx "PUSH! BIOS experiment FAILED: aborted; the previous value is pending for the next reboot" && [[ $(jphase) == done ]]'

# ================= B26 guests down while an A1 record is open: reason a1 (review minor) =================
run_scn b26 guest-down-at=3 a1-at=3 a1-close-after=40
common_end "B26 guests down with A1 open" "$(BO a1)" 1

# ================= B27 resume of the watch with pending differing from active (review minor) =================
PREP=prep_watch run_scn b27 boots=1 bios-active=OptimalCooling bios-pending=MaxCooling
common_end "B27 resume of the watch, pending differs" "$(BO not-active)" 1
chk "B27: no reading; previous written" eval '(( $(ocount "^READING ") == 0 && $(count "PATCH IncreasedCooling") == 1 ))'

# ================= B28 a finalised experiment cycle after a reboot without host_back is not "before the host went down" =================
# (no rc on its final line: not a failed check; an address or Arc miss ends "failed" that way and the run goes on to watch)
prep_b28() { mkjs experiment 1 0 0 - -; mkcyc experiment 0 guests_down host_rebooting failed; }
PREP=prep_b28 run_scn b28 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling
common_end "B28 resume of a cycle that ended failed (no rc) after its reboot" "$OK_LINE" 0
prep_b28b() { mkjs experiment 1 0 0 - -; mkcyc experiment 0 guests_down failed; }
PREP=prep_b28b run_scn b28b boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling
common_end "B28b no reboot step but dom0 on a new boot id: the host rebooted" "$OK_LINE" 0

# ================= B29 a Stop during prove-active on a RESUME of a finished experiment cycle (review round 2) =================
PREP=prep_b28 run_scn b29 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling usr1-at="Systems/1/Bios/"
common_end "B29 Stop in prove-active after a resumed, finished cycle" "$(BO stop)" 1
chk "B29: no watch; the back-out cycle ran; the trap said it backs out" eval '(( $(ocount "^READING ") == 0 && $(count "host-reboot") == 1 )) && print -r -- "$out" | grep -q "then backing out"'

# ================= B30 (final review item 5) a finished cycle that ended with XO or host-health failed backs out (checks) =================
prep_b30() { mkjs experiment 1 0 0 - -; mkcyc experiment 0 guests_down host_rebooting "failed rc=3"; }
PREP=prep_b30 run_scn b30 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling
common_end "B30 resume of a cycle that ended XO-failed (rc=3, no host_back)" "$(BO checks)" 1
chk "B30: no watch, never the active value proven for the experiment; the back-out cycle ran (one reboot); the reason names xo" eval '(( $(ocount "^READING ") == 0 && $(count "host-reboot") == 1 )) && ! print -r -- "$out" | grep -q "^STEP active OptimalCooling" && grep -q "BACK-OUT.*xo after the experiment" $X/LOG.md'
prep_b30h() { mkjs experiment 1 0 0 - -; mkcyc experiment 0 guests_down host_rebooting host_back guests_up "failed rc=3"; }
PREP=prep_b30h run_scn b30h boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling
common_end "B30h resume of a cycle that ended health-failed (rc=3 after host_back)" "$(BO checks)" 1
chk "B30h: the reason names health; no watch" eval '(( $(ocount "^READING ") == 0 )) && grep -q "BACK-OUT.*health after the experiment" $X/LOG.md'
# ... and a finished cycle that ended well: its recorded guests are watched (a guest going down backs out, reason guests)
prep_b30g() { mkjs experiment 1 0 0 - -; mkcyc experiment 0 guests_down host_rebooting host_back guests_up checks_ok done; }
PREP=prep_b30g run_scn b30g boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling guest-down-at=3
common_end "B30g resume of a finished cycle: a recorded guest going down in the watch backs out" "$(BO guests)" 1
chk "B30g: backed out right after the 3rd watch reading (the guest went down at the 3rd controller read; a resume has no start read); one reboot (the back-out's)" eval '(( $(ocount "^READING ") == 3 && $(count "host-reboot") == 1 ))'

# ================= B31 (final review item 4) an experiment-phase resume that reaches the watch too late backs out at once =================
PREP=prep_b10 run_scn b31 boots=1 bios-active=OptimalCooling bios-pending=OptimalCooling pw/$GA=halted pw/$AGW=halted pw/$GB=halted pw/$GW=halted clock=$CLOCK_LATE
common_end "B31 experiment-phase resume reaching the watch inside quiet hours" "$(BO late)" 1
chk "B31: the experiment's cycle finished (guests started), the value proven active, then no reading; one reboot (the back-out's)" eval 'has "xe vm-start" && print -r -- "$out" | grep -q "^STEP active OptimalCooling" && (( $(ocount "^READING ") == 0 && $(count "host-reboot") == 1 ))'

# ================= B22 the dry run (stub tree only: the real one would read the Keychain and the iLO) =================
command rm -rf -- $ST; mkdir -p $ST $S/pw; : > $S/calls
print IncreasedCooling > $S/bios-active; print IncreasedCooling > $S/bios-pending
out=$(env HOSTBIOS_DRYRUN=1 TZ=UTC HOME=$H PATH=$B:$PATH FWT_STATE=$S FWT_XO=$XO zsh $J ThermalConfig OptimalCooling $PLAN 2>&1); rc=$?
lines=("${(@f)out}"); last=$lines[-1]; calls=$(<$S/calls)
[[ $rc == 0 && $last == "BIOS_DRYRUN ThermalConfig OptimalCooling nothing changed" ]] && ok "B22 dry run: BIOS_DRYRUN, exit 0" || bad "B22: rc $rc last '$last'"
chk "B22: reads only (no PATCH, no ssh), no state file, no push, the reads named" eval '! has "PATCH" && ! has "ssh " && [[ -z $(find $ST -type f) ]] && [[ -z $(pushes) ]] && [[ $out == *"active IncreasedCooling, pending IncreasedCooling"* ]]'
print -r -- "$out" > $t/out-b22

print -r -- "---- $n checks, $fails failed"
exit $fails
