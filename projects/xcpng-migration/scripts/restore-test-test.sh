#!/bin/zsh
# restore-test-test.sh: local tests for the pure parts of restore-test.sh (roadmap 2.7, Task 2) and the parse of its
# files. Sourcing restore-test.sh defines its functions and returns before anything runs (it checks ZSH_EVAL_CONTEXT),
# so nothing here reads site.conf, the Keychain, the lock, dom0 or XO. The live paths are in restore-test-stubtest.sh.
# Usage: zsh restore-test-test.sh          (prints PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
P=${here:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/rst-test.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

# ---- parse checks ----
zsh -n $here/restore-test.sh && ok "zsh -n restore-test.sh" || bad "zsh -n restore-test.sh"
zsh -n $here/restore-test-stubtest.sh && ok "zsh -n restore-test-stubtest.sh" || bad "zsh -n restore-test-stubtest.sh"
zsh -n $0 && ok "zsh -n restore-test-test.sh" || bad "zsh -n restore-test-test.sh"
bash -n $P/host/restore-dom0.sh && ok "bash -n host/restore-dom0.sh" || bad "bash -n host/restore-dom0.sh"

source $here/restore-test.sh 2>/dev/null
(( $+functions[chain_health] && $+functions[judge_isolation] && $+functions[storage_check] && $+functions[metrics_ok] && $+functions[valid_args] )) &&
  ok "sourcing defines the pure functions and runs nothing" || { bad "pure functions missing"; print -r -- "$n checks, $fails failed"; exit $fails; }

SRC=00000000-0000-4000-8000-0000000000a1
# ---- valid_args ----
valid_args guest-a $SRC p-abcdefghij01 >/dev/null && ok "args: a normal call passes" || bad "args: normal call refused"
valid_args "vm alpha 01" $SRC p-abcdefghij01 >/dev/null && ok "args: a name with spaces passes" || bad "args: name with spaces refused"
for a in "'' $SRC p-abcdefghij01" "guest-a not-a-uuid p-abcdefghij01" "guest-a $SRC p-short" "guest-a $SRC P-ABCDEFGHIJ01" "guest;rm $SRC p-abcdefghij01" "guest-a ${SRC:u} p-abcdefghij01"; do
  local -a v=(${(Q)${(z)a}})
  valid_args "${v[@]}" >/dev/null && bad "args: accepted $a" || ok "args: refused $a"
done

# ---- chain_health ----
now=1765623600   # a fixed clock
iso() { date -u -r $1 +%Y-%m-%dT%H:%M:%S.000Z; }
mk() { local pts="" k; for k in "$@"; do pts+="${pts:+,}{\"id\":\"bk-$k\",\"mode\":\"delta\",\"size\":$(( (k + 1) * 1000 )),\"timestamp\":\"$(iso $(( now - k * 86400 - 3600 )))\"}"; done
  print -r -- "{\"$SRC\":[$pts],\"other\":[]}" > $t/list.json; }
mk 0 1 2 3 4 5 6
[[ $(chain_health $t/list.json $SRC $now) == "7 3600 0 1000 bk-0 $(( now - 3600 ))" ]] && ok "chain: 7 nightly points, newest 1 h, no gap" || bad "chain: '$(chain_health $t/list.json $SRC $now)'"
mk 0 1 2 4 5 6
[[ $(chain_health $t/list.json $SRC $now) == "6 3600 1 1000 bk-0 "* ]] && ok "chain: one night missing = 1 gap" || bad "chain gap: '$(chain_health $t/list.json $SRC $now)'"
mk 2 3 4 5 6
[[ $(chain_health $t/list.json $SRC $now) == "5 176400 2 3000 bk-2 "* ]] && ok "chain: newest 2 days old, 2 gaps, newest point is bk-2" || bad "chain stale: '$(chain_health $t/list.json $SRC $now)'"
mk 3 0 6 1
[[ $(chain_health $t/list.json $SRC $now) == "4 3600 3 1000 bk-0 "* ]] && ok "chain: unsorted list read correctly" || bad "chain unsorted: '$(chain_health $t/list.json $SRC $now)'"
print -r -- "{\"other\":[]}" > $t/list.json
[[ $(chain_health $t/list.json $SRC $now) == NONE ]] && ok "chain: no backup for the VM = NONE" || bad "chain none"
print -r -- "{\"$SRC\":[]}" > $t/list.json
[[ $(chain_health $t/list.json $SRC $now) == NONE ]] && ok "chain: empty list = NONE" || bad "chain empty"
print -r -- "not json" > $t/list.json
[[ $(chain_health $t/list.json $SRC $now) == BAD* ]] && ok "chain: unreadable list = BAD" || bad "chain bad"

# ---- storage_check <size> <used> <need> ----
G=1073741824
[[ $(storage_check $(( 1000 * G )) $(( 300 * G )) $(( 8 * G ))) == ok ]] && ok "storage: plenty of space" || bad "storage plenty"
[[ $(storage_check $(( 1000 * G )) $(( 980 * G )) $(( 8 * G ))) == *"3x"* ]] && ok "storage: free under 3x the need refused" || bad "storage 3x"
[[ $(storage_check $(( 1000 * G )) $(( 795 * G )) $(( 8 * G ))) == *"80 %"* ]] && ok "storage: the import would pass 80 % used: refused" || bad "storage 80"
[[ $(storage_check 0 0 $G) != ok ]] && ok "storage: a zero-size SR refused" || bad "storage zero"

# ---- judge_isolation <readback text> <source uuid> ----
good="POWER halted
NAME_OK yes
VIFS 0
TAG keep-me
TAG restore-test
TAG no-auto-patch
TAG maintenance
RTO $SRC
PLAN p-abcdefghij01
AUTOPOWER no
DISKBYTES 100"
judge_isolation "$good" $SRC p-abcdefghij01 >/dev/null && ok "isolation: a clean read-back passes" || bad "isolation: clean refused: $(judge_isolation "$good" $SRC p-abcdefghij01)"
judge_isolation "${good/PLAN p-abcdefghij01/PLAN p-otherplan0001}" $SRC p-abcdefghij01 >/dev/null && bad "isolation: accepted another plan's marker" || ok "isolation: another plan's restore-test-plan refused"
judge_isolation "${good/PLAN p-abcdefghij01/PLAN -}" $SRC p-abcdefghij01 >/dev/null && bad "isolation: accepted a missing plan marker" || ok "isolation: a missing restore-test-plan refused"
for case_ in "VIFS 0/VIFS 1" "VIFS 0/VIFS ?" "POWER halted/POWER running" "NAME_OK yes/NAME_OK no" "RTO $SRC/RTO -" "AUTOPOWER no/AUTOPOWER yes" \
             "TAG maintenance/TAG other" "TAG no-auto-patch/TAG x" "TAG restore-test/TAG y" "TAG keep-me/TAG os:rhel" "TAG keep-me/TAG vmh-agent" \
             "TAG keep-me/TAG agent-built" "TAG keep-me/TAG sbx-ca" "TAG keep-me/TAG hostkey-ed25519-x"; do
  from=${case_%%/*} to=${case_#*/}
  judge_isolation "${good/$from/$to}" $SRC p-abcdefghij01 >/dev/null && bad "isolation: accepted '$to'" || ok "isolation: refused '$to'"
done
judge_isolation "${good/VIFS 0/VIFS ?}" $SRC p-abcdefghij01 >/dev/null && bad "isolation: accepted VIFS ? (xe failed)" || ok "isolation: VIFS ? (xe failed) refused"
judge_isolation "${good/VIFS 0/}" $SRC p-abcdefghij01 >/dev/null && bad "isolation: accepted a read-back without a VIFS line" || ok "isolation: no VIFS line refused"

# ---- metrics_ok <OSVER> <PVDRV> <WINDOWS> (R5; review focus 5) ----
metrics_ok yes no no && ok "metrics: Linux os-version present" || bad "metrics linux"
metrics_ok no yes no && bad "metrics: a Linux source passed on PV drivers alone" || ok "metrics: Linux needs os-version (PV drivers alone refused)"
metrics_ok no yes yes && ok "metrics: Windows PV drivers, no os-version" || bad "metrics windows"
metrics_ok yes no yes && ok "metrics: Windows with os-version" || bad "metrics windows osver"
metrics_ok no no yes && bad "metrics: nothing accepted" || ok "metrics: nothing = not yet"

# ---- vnc_port <plan id>: a fixed number per plan in 6100-6999 ----
(( $+functions[vnc_port] )) && [[ $(vnc_port p-abcdefghij01) == $(vnc_port p-abcdefghij01) ]] && (( $(vnc_port p-abcdefghij01) >= 6100 && $(vnc_port p-abcdefghij01) <= 6999 )) &&
  ok "vnc_port: stable and in 6100-6999" || bad "vnc_port"

print -r -- "$n checks, $fails failed"
exit $fails
