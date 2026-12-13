#!/bin/zsh
# host-maintenance-test.sh: local tests for host-maintenance.sh that need no fake host (parse, pinned time limits, the
# dry run, argument and lock refusals) and for host-health.sh's HOST_HEALTH_OFF_S (plan ruling 16), run against canned
# dom0 output. Touches nothing on the iLO, dom0, XO or any guest, and nothing under the real ~/.local/share/vmh000-xcpng:
# HOME is a temporary folder for every run, live runs use a COPY of the scripts with the fixture site.conf (RFC 5737
# addresses) and an ssh shim that refuses everything, and host-health.sh runs from a copy with stubs.
# Usage: zsh host-maintenance-test.sh          (prints PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
P=${here:h}
S=$here/host-maintenance.sh
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/hostmaint-test.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

# ---- parse checks ----
zsh -n $S && ok "zsh -n host-maintenance.sh" || bad "zsh -n host-maintenance.sh"
zsh -n $here/host-health.sh && ok "zsh -n host-health.sh" || bad "zsh -n host-health.sh"
zsh -n $0 && ok "zsh -n host-maintenance-test.sh" || bad "zsh -n host-maintenance-test.sh"

# ---- pinned time limits (Review Focus 3: the stub tests shorten every wait; the real values must stay in the source) ----
pinned=1
for v in T_DOM0_BACK=1200 T_XO=900 T_HEALTH=900 T_ADDR=600 T_ARC=600 T_REMIND_FIRST=7200 T_REMIND_EVERY=21600 T_REMIND_MAX=20 T_OFF=600; do
  grep -qE "^$v( |\$)" $S || { pinned=0; print -r -- "  missing in host-maintenance.sh: $v"; }
done
for v in T_DOM0_BACK=1200 T_XO=900 T_HEALTH=900 T_ADDR=600 T_ARC=600; do
  grep -qE "^$v( |\$)" $here/firmware-apply.sh || { pinned=0; print -r -- "  missing in firmware-apply.sh: $v"; }
done
(( pinned )) && ok "pinned time limits are the spec's (host-maintenance.sh and the five shared ones in firmware-apply.sh)" || bad "pinned time limits differ from the spec"

# ---- dry runs (HOME temporary: a dry run must write nothing there) ----
mkdir -p $t/home
dry() {  # dry <mode>: a dry run with plan p-drytest00001; sets out rc last
  out=$(env -u HOSTMAINT_DRYRUN HOSTMAINT_DRYRUN=1 HOME=$t/home zsh $S $1 p-drytest00001 2>&1); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]
}
dry reboot
[[ $rc == 0 && $last == "MAINT_DRYRUN reboot nothing changed" ]] && ok "dry run reboot: exit 0, last line MAINT_DRYRUN reboot nothing changed" || bad "dry run reboot: rc $rc last '$last'"
[[ $out == *host-disable* && $out == *host-reboot* ]] && ok "dry run reboot: mentions host-disable and host-reboot" || bad "dry run reboot: host-disable/host-reboot not mentioned"
[[ $out == *"1200 s"* && $out == *"900 s"* && $out == *"600 s"* ]] && (( $(print -r -- "$out" | grep -o '900 s' | wc -l) >= 2 && $(print -r -- "$out" | grep -o '600 s' | wc -l) >= 2 )) &&
  ok "dry run reboot: mentions 1200/900/900/600/600 s" || bad "dry run reboot: time limits not all mentioned"
print -r -- "$out" | grep -q '^PUSH' && bad "dry run reboot: a PUSH line was printed" || ok "dry run reboot: no PUSH line"
[[ -z $(find $t/home -type f 2>/dev/null) ]] && ok "dry run reboot: no file written under HOME (no state file)" || bad "dry run reboot: files under HOME: $(find $t/home -type f)"
dry poweroff
[[ $rc == 0 && $last == "MAINT_DRYRUN poweroff nothing changed" ]] && ok "dry run poweroff: exit 0, last line MAINT_DRYRUN poweroff nothing changed" || bad "dry run poweroff: rc $rc last '$last'"
[[ $out == *host-shutdown* && $out == *PowerState* && $out == *"2 h"* && $out == *"6 h"* && $out == *"you press the power button"* ]] &&
  ok "dry run poweroff: mentions host-shutdown, the iLO PowerState read, the 2 h / 6 h reminders and 'you press the power button'" || bad "dry run poweroff: text incomplete"
[[ $out != *PushPowerButton* && $out != *ForceRestart* && $out != *ComputerSystem.Reset* && $out != *"-X POST"* && $out != *"Actions/"* ]] &&
  ok "dry run poweroff: never an iLO power action" || bad "dry run poweroff: names an iLO power action"
print -r -- "$out" | grep -q '^PUSH' && bad "dry run poweroff: a PUSH line was printed" || ok "dry run poweroff: no PUSH line"
[[ -z $(find $t/home -type f 2>/dev/null) ]] && ok "dry run poweroff: no file written under HOME" || bad "dry run poweroff: files under HOME"

# resume and guests-up dry runs (Task 3): their own last line, nothing read or written, no PUSH
for dm in "resume p-drytest00001" "guests-up p-drytest00001 p-drytest00002" "guests-up p-drytest00001 p-drytest00002 backout-1"; do
  w=(${=dm})
  out=$(env -u HOSTMAINT_DRYRUN HOSTMAINT_DRYRUN=1 HOME=$t/home zsh $S $w 2>&1); rc=$?
  lines=("${(@f)out}")
  [[ $rc == 0 && $lines[-1] == "MAINT_DRYRUN $w[1] nothing changed" ]] && ok "dry run $w[1]: exit 0, last line MAINT_DRYRUN $w[1] nothing changed" || bad "dry run $w[1]: rc $rc last '$lines[-1]'"
  print -r -- "$out" | grep -q '^PUSH' && bad "dry run $w[1]: a PUSH line" || ok "dry run $w[1]: no PUSH line"
  [[ -z $(find $t/home -type f 2>/dev/null) ]] && ok "dry run $w[1]: no file written under HOME" || bad "dry run $w[1]: files under HOME"
done

# ---- HOSTMAINT_DRYRUN takes only "1" ----
for v in true yes 0 2 " 1"; do
  for m in reboot poweroff; do
    out=$(env HOSTMAINT_DRYRUN=$v HOME=$t/home zsh $S $m p-drytest00001 2>&1); rc=$?
    lines=("${(@f)out}")
    [[ $rc == 1 && $out == "MAINT_FAILED $m args: HOSTMAINT_DRYRUN"* && ${#lines} == 1 ]] && ok "HOSTMAINT_DRYRUN='$v' $m: refused in one line" || bad "HOSTMAINT_DRYRUN='$v' $m: rc $rc out: $out"
  done
done

# ---- argument shapes ----
argcase() {  # argcase <label> <expected prefix> <args…>
  local label=$1 want=$2; shift 2
  out=$(env -u HOSTMAINT_DRYRUN HOME=$t/home zsh $S "$@" 2>&1); rc=$?
  local -a lines=("${(@f)out}")
  [[ $rc == 1 && $out == "$want"* && ${#lines} == 1 ]] && ok "$label: one line $want…" || bad "$label: rc $rc out: $out"
}
argcase "no arguments" "MAINT_FAILED ? args: "
argcase "bad mode" "MAINT_FAILED restart args: " restart p-drytest00001
argcase "mode with control characters" "MAINT_FAILED re?boot args: " $'re\nboot' p-drytest00001
argcase "reboot without a plan id" "MAINT_FAILED reboot args: " reboot
argcase "poweroff with a malformed plan id" "MAINT_FAILED poweroff args: " poweroff P-UPPER00001
argcase "plan id too short" "MAINT_FAILED reboot args: " reboot p-short
argcase "an extra argument" "MAINT_FAILED reboot args: " reboot p-drytest00001 extra
# Task 3: resume and guests-up are implemented; run live with no ops lock they stop at the lock check, in one line
argcase "resume with no lock" "MAINT_FAILED resume lock: " resume p-drytest00001
argcase "guests-up with no lock" "MAINT_FAILED guests-up lock: " guests-up p-drytest00001 p-drytest00002
argcase "guests-up with the same id twice" "MAINT_FAILED guests-up args: " guests-up p-drytest00001 p-drytest00001
argcase "resume with a malformed plan id" "MAINT_FAILED resume args: " resume nope
argcase "guests-up with one plan id" "MAINT_FAILED guests-up args: " guests-up p-drytest00001
# Roadmap 2.2: the optional 4th argument names a BIOS experiment's cycle file; only its fixed shapes are accepted.
argcase "guests-up with a BIOS cycle and no lock" "MAINT_FAILED guests-up lock: " guests-up p-drytest00001 p-drytest00002 experiment
argcase "guests-up with a malformed BIOS cycle" "MAINT_FAILED guests-up args: " guests-up p-drytest00001 p-drytest00002 backout-0
argcase "guests-up with a BIOS cycle that is a path" "MAINT_FAILED guests-up args: " guests-up p-drytest00001 p-drytest00002 ../x
argcase "guests-up with five arguments" "MAINT_FAILED guests-up args: " guests-up p-drytest00001 p-drytest00002 experiment extra

# ---- a live run refuses unless the broker started it for THIS plan ----
# A copy of the scripts with the fixture site.conf (the firmware stub test's, RFC 5737), so a run that passes the lock
# check reads no real site value; the copy has NO xo-api.sh, so it stops at the first XO call ("xo"), and an ssh shim
# first on PATH logs and refuses every call (nothing can reach a host whatever the script tries).
LT=$t/tree/xcpng-migration B=$t/bin
mkdir -p $LT/scripts/lib $B $t/home/.local/share/vmh000-xcpng
command cp -f $S $here/site.sh $here/log-append.py $LT/scripts/
command cp -f $here/lib/host-cycle.zsh $here/lib/cycle-state.py $LT/scripts/lib/
print -r -- "SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_XO_UUID=00000000-0000-4000-8000-000000000008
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
SITE_MAC_LAN=127.0.0.1" > $LT/site.conf
print -r -- "# test LOG" > $LT/LOG.md
print -r -- '#!/bin/zsh
print -r -- "ssh $*" >> '"$t"'/ssh-calls
exit 255' > $B/ssh
chmod +x $B/ssh
# live <lock json or ""> : run the copy live from a wrapper like the broker's (zsh -c, the script NOT its last command,
# so the script is a child of the wrapper); @PID@ = the wrapper's pid. Plan id of the run: p-locktest0001.
live() {
  local L=$t/home/.local/share/vmh000-xcpng/ops.lock
  command rm -rf -- $L
  out=$(env -u HOSTMAINT_DRYRUN HOME=$t/home PATH=$B:$PATH HMT_LOCK=$1 HMT_LOCKDIR=$L zsh -c '
    if [[ -n $HMT_LOCK ]]; then mkdir -p $HMT_LOCKDIR; print -r -- ${HMT_LOCK//@PID@/$$} > $HMT_LOCKDIR/owner.json; fi
    zsh "$@" 2>&1; r=$?; exit $r' job $LT/scripts/host-maintenance.sh reboot p-locktest0001); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]
}
live ""
[[ $rc == 1 && $last == "MAINT_FAILED reboot lock: "* ]] && ok "live run without the ops lock: refused" || bad "no lock: rc $rc last $last"
live '{"holder":"broker-plan:p-locktest0001","op":"x","pid":@PID@,"since":"2026-12-11T00:00:00Z"}'
[[ $rc == 1 && $last == "MAINT_FAILED reboot lock: "* ]] && ok "live run under a lock that is not kind maintenance: refused" || bad "wrong kind: rc $rc last $last"
live '{"holder":"broker-plan:p-locktest0001","op":"x","pid":1,"since":"2026-12-11T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "MAINT_FAILED reboot lock: "* ]] && ok "live run under a maintenance lock held by another pid: refused" || bad "wrong pid: rc $rc last $last"
live '{"holder":"owner-hand-work","op":"x","pid":@PID@,"since":"2026-12-11T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "MAINT_FAILED reboot lock: "* ]] && ok "live run under a maintenance lock not held by a broker plan: refused" || bad "wrong holder: rc $rc last $last"
live '{"holder":"broker-plan:p-otherplan0001","op":"x","pid":@PID@,"since":"2026-12-11T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "MAINT_FAILED reboot lock: "* ]] && ok "live run under the lock of ANOTHER broker plan: refused" || bad "other plan: rc $rc last $last"
live '{"holder":"broker-plan:p-locktest0001x","op":"x","pid":@PID@,"since":"2026-12-11T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "MAINT_FAILED reboot lock: "* ]] && ok "live run under a holder that only starts with this plan id: refused" || bad "prefix holder: rc $rc last $last"
[[ ! -e $t/ssh-calls ]] && ok "refused live runs made no ssh call" || bad "a refused live run called ssh"
live '{"holder":"broker-plan:p-locktest0001","op":"x","pid":@PID@,"since":"2026-12-11T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "MAINT_FAILED reboot xo: "* ]] && ok "live run under the broker's own maintenance lock for this plan: passes the lock check (stops at XO in the copy)" || bad "right lock: rc $rc last $last"
[[ ! -e $t/home/.local/share/vmh000-xcpng/maintenance/p-locktest0001.json ]] && ok "the stopped live run wrote no state file" || bad "the stopped live run wrote a state file"

# ---- host-health.sh: HOST_HEALTH_OFF_S extends only the pool-db age limit (plan ruling 16) ----
# A copy of host-health.sh with site.sh and the fixture site.conf; xo-api.sh is a stub (XO connected, verifying); ssh is a
# shim that prints canned dom0 sections (every check healthy except a pool-db dump 200000 s old, over the 129600 s
# limit) and, for the second ssh (the XO VM's backup disk), "10" (per cent used).
HT=$t/hh/scripts HB=$t/hhbin
mkdir -p $HT $HB
command cp -f $here/host-health.sh $here/site.sh $HT/
command cp -f $LT/site.conf $t/hh/site.conf
print -r -- '#!/bin/zsh
print "[{\"status\":\"connected\",\"allowUnauthorized\":false}]"' > $HT/xo-api.sh
print -r -- '#!/bin/zsh
case "$*" in
  *xoadmin@*) print 10 ;;
  *) print -r -- "host-01 enabled=true
--sr
true
--mnt
mounted
--wc
Drive Write Cache: Enabled
--mgmt
bond0 192.0.2.7
--vms
xo=running
guest-a=running
guest-w=halted
--srpct
40
--pooldb
200000 4096 gzip-ok
--uptime
2026-12-11 10:00:00" ;;
esac
exit 0' > $HB/ssh
chmod +x $HB/ssh
hh() {  # hh [value]: run the copy with HOST_HEALTH_OFF_S unset (no argument) or set to the value
  if (( $# )); then out=$(env HOST_HEALTH_OFF_S="$1" HOME=$t/home PATH=$HB:$PATH zsh $HT/host-health.sh 2>&1); rc=$?
  else out=$(env -u HOST_HEALTH_OFF_S HOME=$t/home PATH=$HB:$PATH zsh $HT/host-health.sh 2>&1); rc=$?; fi
}
hh
[[ $rc == 1 ]] && print -r -- "$out" | grep -q '^FAIL  SD config backup' && ok "host-health without HOST_HEALTH_OFF_S: check 9 FAIL on a 200000 s old dump (the only FAIL)" || bad "host-health without the variable: rc $rc: $(print -r -- "$out" | grep '^FAIL' | tr '\n' ';')"
hh 100000
[[ $rc == 0 ]] && print -r -- "$out" | grep -q '^PASS  SD config backup' && ok "host-health with HOST_HEALTH_OFF_S=100000: check 9 PASS (limit 229600 s), all PASS" || bad "host-health with 100000: rc $rc: $(print -r -- "$out" | grep -E '^(FAIL|INFO)' | tr '\n' ';')"
print -r -- "$out" | grep -q '^INFO  HOST_HEALTH_OFF_S' && bad "host-health with a valid value: printed an INFO about it" || ok "host-health with a valid value: no INFO about the variable"
for v in abc 99999999 2592001 "1 2" -5 ""; do
  hh "$v"
  ni=$(print -r -- "$out" | grep -c '^INFO  HOST_HEALTH_OFF_S')
  if [[ -z $v ]]; then
    # An empty value is treated as unset: nothing to ignore, no INFO line.
    [[ $rc == 1 && $ni == 0 ]] && ok "host-health with HOST_HEALTH_OFF_S empty: as unset (check 9 FAIL, no INFO)" || bad "host-health empty: rc $rc INFO $ni"
  else
    [[ $rc == 1 && $ni == 1 ]] && print -r -- "$out" | grep -q '^FAIL  SD config backup' && ok "host-health with HOST_HEALTH_OFF_S='$v': ignored (check 9 FAIL) with one INFO line" || bad "host-health '$v': rc $rc INFO $ni"
  fi
done
hh 2592000
[[ $rc == 0 ]] && ok "host-health with HOST_HEALTH_OFF_S=2592000 (the maximum): accepted" || bad "host-health with the maximum: rc $rc"

print -r -- "$((n-fails))/$n passed"
exit $fails
