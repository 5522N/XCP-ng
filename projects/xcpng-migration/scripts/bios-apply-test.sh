#!/bin/zsh
# bios-apply-test.sh: local tests for the host_bios job (roadmap 2.2) that need no fake host: the back-out rule
# (lib/bios-lib.zsh bios_rule, THE function the job's watch calls) over every case of bios-rule-fixtures.json (the file the
# broker self-test runs bios.ts evalBackout over), the catalogue reader, the A1 reader, the quiet-hours test of a resume,
# the pinned limits, and bios-apply.sh's argument refusals (which come before any read). Touches nothing on the iLO, dom0,
# XO or the Keychain: HOME is a temporary folder and ssh, curl and security are shims that fail and log if ever called.
# The live paths (cycles, watch, back-out, resume, signals) are in bios-apply-stubtest.sh.
# Usage: zsh bios-apply-test.sh          (prints PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
P=${here:h}
S=$here/bios-apply.sh
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/biosapply-test.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

# ---- parse checks ----
for f in $S $here/lib/bios-lib.zsh $here/bios-apply-stubtest.sh $0; do
  if [[ -e $f ]] && zsh -n $f; then ok "zsh -n ${f:t}"; else bad "zsh -n ${f:t} (missing or does not parse)"; fi
done

source $here/lib/bios-lib.zsh

# ---- the back-out rule over the shared fixtures (Review Focus 2) ----
# Each case flattened by python into one line: name <TAB> startedAt <TAB> now <TAB> rule(5 numbers) <TAB> expect <TAB> readings
# (at,ctrl,slot;… with "-" for null and the raw value otherwise, so 255, 0 and 130 reach the zsh rule as the TS rule sees them).
FX=$P/bios-rule-fixtures.json
cases=$(/usr/bin/python3 -I -c 'import json, sys
d = json.load(open(sys.argv[1]))
top = d["rule"]
def v(x): return "-" if x is None else repr(x) if isinstance(x, float) else str(x)
for c in d["cases"]:
    r = c.get("rule") or top
    e = c["expect"]
    ex = (e["reason"] if e.get("trip") else "none")
    rs = ";".join("%s,%s,%s" % (v(x["at"]), v(x.get("ctrl")), v(x.get("slot"))) for x in c["readings"])
    print("\t".join([c["name"], str(c["startedAt"]), str(c["now"]), "%d %d %d %d %d" % (r["watch_min"], r["ctrl_c"], r["slot_c"], r["consecutive"], r["blind_min"]), ex, rs]))' $FX) ||
  bad "the fixture file could not be read"
nfx=0 fxbad=0
for line in ${(f)cases}; do
  parts=("${(@ps:\t:)line}")
  name=$parts[1] st=$parts[2] nw=$parts[3] rl=(${=parts[4]}) want=$parts[5] rs=${parts[6]-}
  BR_AT=() BR_CTRL=() BR_SLOT=()
  for r in ${(s:;:)rs}; do
    f3=("${(@s:,:)r}")
    BR_AT+=$f3[1] BR_CTRL+=$f3[2] BR_SLOT+=$f3[3]
  done
  got=$(bios_rule $nw $st $rl[2] $rl[3] $rl[4] $rl[5])
  nfx=$((nfx+1))
  if [[ ${got%% *} == $want ]]; then ok "rule fixture: $name ($want)"; else fxbad=1; bad "rule fixture: $name: want $want, got '$got'"; fi
done
(( nfx >= 20 )) && ok "rule fixtures: all $nfx cases of the shared file ran" || bad "rule fixtures: only $nfx cases ran"

# A few cases beyond the shared file: the peak is reported, readings out of time order are sorted, a float counts.
BR_AT=(1160 1100) BR_CTRL=(73 71) BR_SLOT=(- -)
[[ $(bios_rule 1200 1000 70 67 2 5) == "ctrl 73" ]] && ok "rule: readings out of order are sorted; the peak is reported" || bad "rule: out of order / peak: $(bios_rule 1200 1000 70 67 2 5)"
BR_AT=(1100 1160) BR_CTRL=(- -) BR_SLOT=(67.5 66.9)
[[ $(bios_rule 1200 1000 70 67 2 5) == none ]] && ok "rule: a float under the limit resets the run" || bad "rule: float reset"
BR_AT=(1100 1160) BR_CTRL=(- -) BR_SLOT=(67.5 67)
[[ $(bios_rule 1200 1000 70 67 2 5) == "slot 67.5" ]] && ok "rule: a float at or over the limit counts" || bad "rule: float count: $(bios_rule 1200 1000 70 67 2 5)"
BR_AT=(x 1100) BR_CTRL=(72 72) BR_SLOT=(- -)
[[ $(bios_rule 1200 1000 70 67 2 5) == none ]] && ok "rule: a reading with a malformed time is dropped" || bad "rule: malformed time"

# ---- bios_valid ----
vok=1
for x in 5 5.0 70 125 99.5; do bios_valid $x || { vok=0; print -r -- "  not valid: $x"; }; done
for x in 4 4.9 125.1 0 255 -3 '' abc 1e2 '70 ' nan; do bios_valid "$x" && { vok=0; print -r -- "  valid: '$x'"; }; done
(( vok )) && ok "bios_valid: 5-125 inclusive, plain decimals only" || bad "bios_valid edges"

# ---- the catalogue reader ----
o=$(bios_cat_read $P/bios-catalogue.json ThermalConfig); rc=$?
[[ $rc == 0 && $o == "VALUES OptimalCooling IncreasedCooling MaxCooling"$'\n'"RULE 30 70 67 2 5" ]] && ok "catalogue: the real entry reads as pinned (Global Constraints)" || bad "catalogue: rc $rc out '$o'"
catcase() {  # catcase <label> <json> [setting]
  print -r -- "$2" > $t/cat.json
  o=$(bios_cat_read $t/cat.json ${3:-ThermalConfig}); local r=$?
  [[ $r == 1 && $o == "ERROR "* && $o != *$'\n'* ]] && ok "catalogue refused: $1" || bad "catalogue not refused: $1 (rc $r, '$o')"
}
good='{"entries":{"ThermalConfig":{"setting":"ThermalConfig","values":["A","B"],"backout":{"watch_min":30,"ctrl_c":70,"slot_c":67,"consecutive":2,"blind_min":5}}}}'
print -r -- "$good" > $t/cat.json
[[ $(bios_cat_read $t/cat.json ThermalConfig) == "VALUES A B"$'\n'"RULE 30 70 67 2 5" ]] && ok "catalogue: a minimal good entry reads" || bad "catalogue: minimal good entry"
catcase "unknown setting" "$good" BootMode
catcase "not JSON" '{"entries":'
catcase "repeated value" "${good/\"A\",\"B\"/\"A\",\"A\"}"
catcase "odd value" "${good/\"B\"/\"B; rm\"}"
catcase "watch_min out of range" "${good/\"watch_min\":30/\"watch_min\":2}"
catcase "slot_c not whole" "${good/\"slot_c\":67/\"slot_c\":67.5}"
catcase "missing blind_min" "${good/,\"blind_min\":5/}"
catcase "unknown field" "${good/\"values\"/\"extra\":1,\"values\"}"
catcase "setting differs from key" "${good/\"setting\":\"ThermalConfig\"/\"setting\":\"Other\"}"

# ---- the A1 reader ----
a1f=$t/hw.json
command rm -f $a1f
[[ $(bios_a1_state $a1f) == none ]] && ok "A1: no file = none" || bad "A1: no file"
print -r -- '{"v":1,"st":{"a1":null,"a2":null},"a1Closed":false}' > $a1f
[[ $(bios_a1_state $a1f) == none ]] && ok "A1: a1 null = none" || bad "A1: a1 null"
print -r -- '{"v":1,"st":{"a1":{"at":"2026-12-13T10:00:00.000Z","stopped":[],"phase":"down"}},"a1Closed":false}' > $a1f
[[ $(bios_a1_state $a1f) == open ]] && ok "A1: a record with a1Closed false = open" || bad "A1: open"
print -r -- '{"v":1,"st":{"a1":{"at":"2026-12-13T10:00:00.000Z","stopped":[],"phase":"down"}}}' > $a1f
[[ $(bios_a1_state $a1f) == open ]] && ok "A1: a record without a1Closed = open" || bad "A1: open without a1Closed"
print -r -- '{"v":1,"st":{"a1":{"at":"2026-12-13T10:00:00.000Z","stopped":[],"phase":"down"}},"a1Closed":true}' > $a1f
[[ $(bios_a1_state $a1f) == closed ]] && ok "A1: a1Closed true = closed (the record stays as the owner's)" || bad "A1: closed"
print -r -- '{"v":1,"st":' > $a1f
[[ $(bios_a1_state $a1f) == unreadable ]] && ok "A1: a torn file = unreadable" || bad "A1: torn"

# ---- the quiet-hours test of a resume (Ruling F: the watch plus ONE back-out cycle; TZ fixed so the case does not depend on the machine) ----
ep() { TZ=UTC date -j -f '%Y-%m-%d %H:%M' "$1" +%s; }
late() { TZ=UTC bios_too_late $(ep "$1") $2 $3 && print late || print ok; }
[[ $(late '2026-12-14 10:00' 1200 30) == ok ]] && ok "too late: 10:00 with 20 min + 30 min is in time" || bad "too late: 10:00"
[[ $(late '2026-12-14 20:39' 1200 30) == ok ]] && ok "too late: 20:39 + one 20 min cycle + 30 min ends 21:29, in time" || bad "too late: 20:39"
[[ $(late '2026-12-14 20:40' 1200 30) == late ]] && ok "too late: 20:40 ends exactly 21:30, too late" || bad "too late: 20:40"
[[ $(late '2026-12-14 20:20' 1200 30) == ok ]] && ok "too late: 20:20 is in time on a resume (ONE cycle; the broker's start rule with two would refuse it)" || bad "too late: 20:20 (one cycle, final review item 3)"
[[ $(late '2026-12-14 21:00' 1200 30) == late ]] && ok "too late: 21:00" || bad "too late: 21:00"
[[ $(late '2026-12-14 23:00' 1200 30) == late ]] && ok "too late: 23:00 (quiet hours)" || bad "too late: 23:00"
[[ $(late '2026-12-14 08:59' 1200 30) == late ]] && ok "too late: 08:59 (quiet hours)" || bad "too late: 08:59"
[[ $(late '2026-12-14 09:00' 1200 30) == ok ]] && ok "too late: 09:00 is in time" || bad "too late: 09:00"

# ---- pinned values in the job (the stub test shortens waits in its copy; the real ones must stay in the source) ----
if [[ -e $S ]]; then
  pinned=1
  for v in T_SAMPLE=30 T_PIECE=5 T_KIND=60 T_A1WAIT=7200 T_A1POLL=60 BUDGET_S=1200 T_ACTIVE=300 T_ACTIVE_POLL=30 \
           T_DOM0_BACK=1200 T_XO=900 T_HEALTH=900 T_ADDR=600 T_ARC=600 T_HALT=300 T_SHUT=660 T_CALL=60; do
    grep -qE "^$v( |\$)" $S || { pinned=0; print -r -- "  missing in bios-apply.sh: $v"; }
  done
  grep -qF 'bios_now() { print -r -- $EPOCHSECONDS; }' $S || { pinned=0; print -r -- "  bios_now is not the plain clock"; }
  (( pinned )) && ok "pinned limits and the plain clock are in bios-apply.sh" || bad "pinned limits differ"
else
  bad "pinned limits: bios-apply.sh is missing"
fi

# ---- argument refusals (one line, exit 1, before anything is read: the shims below must never be called) ----
B=$t/bin; mkdir -p $B $t/home
for c in ssh curl security; do
  print -r -- "#!/bin/zsh
print -r -- \"$c \$*\" >> $t/called; exit 99" > $B/$c
  chmod +x $B/$c
done
argcase() {  # argcase <label> <expected prefix> <args…>
  local label=$1 want=$2; shift 2
  : > $t/called
  out=$(env -u HOSTBIOS_DRYRUN HOME=$t/home PATH=$B:$PATH zsh $S "$@" 2>&1); rc=$?
  local -a lines=("${(@f)out}")
  [[ $rc == 1 && $out == "$want"* && ${#lines} == 1 && ! -s $t/called ]] && ok "$label: one line $want…, nothing called" || bad "$label: rc $rc out: $out called: $(<$t/called)"
}
argcase "no arguments" "BIOS_FAILED args"
argcase "two arguments" "BIOS_FAILED args" ThermalConfig MaxCooling
argcase "four arguments" "BIOS_FAILED args" ThermalConfig MaxCooling p-argtest000001 extra
argcase "unknown setting" "BIOS_FAILED args" BootMode MaxCooling p-argtest000001
argcase "value not in the catalogue" "BIOS_FAILED args" ThermalConfig LoudCooling p-argtest000001
argcase "odd value" "BIOS_FAILED args" ThermalConfig 'Max;Cooling' p-argtest000001
argcase "bad plan id" "BIOS_FAILED args" ThermalConfig MaxCooling P-UPPER
argcase "plan id with a slash" "BIOS_FAILED args" ThermalConfig MaxCooling p-../../x00000
for v in true yes 0 2 " 1"; do
  : > $t/called
  out=$(env HOSTBIOS_DRYRUN=$v HOME=$t/home PATH=$B:$PATH zsh $S ThermalConfig MaxCooling p-argtest000001 2>&1); rc=$?
  lines=("${(@f)out}")
  [[ $rc == 1 && $out == "BIOS_FAILED args"*HOSTBIOS_DRYRUN* && ${#lines} == 1 && ! -s $t/called ]] && ok "HOSTBIOS_DRYRUN='$v': refused in one line" || bad "HOSTBIOS_DRYRUN='$v': rc $rc out: $out"
done
# A live run without the broker's lock: refused, nothing read (the lock is checked before site.conf, the iLO or dom0).
: > $t/called
out=$(env -u HOSTBIOS_DRYRUN HOME=$t/home PATH=$B:$PATH zsh $S ThermalConfig MaxCooling p-argtest000001 2>&1); rc=$?
lines=("${(@f)out}")
[[ $rc == 1 && $lines[-1] == "BIOS_FAILED lock "* && ! -s $t/called ]] && ok "live run without the broker's lock: BIOS_FAILED lock, nothing called" || bad "no lock: rc $rc out: $out"
[[ -z $(find $t/home -type f 2>/dev/null) ]] && ok "the refusals wrote nothing under HOME" || bad "files under HOME: $(find $t/home -type f)"

print -r -- "---- $n checks, $fails failed"
exit $fails
