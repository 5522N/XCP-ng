#!/bin/zsh
# ilo-bios-account-test.sh: stub tests for ilo-bios-account.sh (roadmap 2.2). Nothing live: a scratch Keychain
# (VMH_KEYCHAIN), a scratch site.conf built from the tracked example (SITE_CONF), a stub iLO for every Redfish read,
# probe and delete (ILO_REDFISH_CMD) and a stub `curl` first in PATH for create's POST. The real Keychain and the real
# iLO are never touched; the run refuses to start unless the scratch Keychain is in force.
# Run: zsh projects/xcpng-migration/scripts/ilo-bios-account-test.sh      (BIOS_SCRIPT overrides the script under test)
set -u
here=${0:A:h}
script=${BIOS_SCRIPT:-$here/ilo-bios-account.sh}
work=$(mktemp -d /tmp/ilo-bios-test.XXXXXX) || exit 1
kc=$work/scratch.keychain-db
trap 'security delete-keychain $kc >/dev/null 2>&1; /bin/rm -rf $work' EXIT
security create-keychain -p "" $kc >/dev/null 2>&1 && security unlock-keychain -p "" $kc >/dev/null 2>&1 || { echo "cannot make the scratch Keychain"; exit 1; }
export VMH_KEYCHAIN=$kc SITE_CONF=$work/site.conf
[[ $VMH_KEYCHAIN == $work/* ]] || { echo "REFUSED: scratch Keychain not in force"; exit 1; }
command cp $here/../site.conf.example $SITE_CONF
source $here/secrets.sh            # same functions the script uses; honours VMH_KEYCHAIN

# ---- stub iLO (ILO_REDFISH_CMD): answers from environment knobs, logs "who METHOD rel body" to $STUB_LOG ----
cat > $work/stub-redfish.sh <<'SEOF'
#!/bin/zsh
rel=$1; shift
who=admin; [[ -n ${ILO_USER_ITEM:-} ]] && who=bios
method=GET data="" wflag=0
while (( $# )); do case $1 in -X) method=$2; shift 2;; -d) data=$2; shift 2;; -w) wflag=1; shift 2;; *) shift;; esac; done
print -r -- "$who $method $rel $data" >> $STUB_LOG
priv=${STUB_PRIVS:-'{"LoginPriv":true,"RemoteConsolePriv":false,"UserConfigPriv":false,"VirtualMediaPriv":false,"VirtualPowerAndResetPriv":false,"iLOConfigPriv":true}'}
out="" code=200
case "$who $method $rel" in
  "admin GET AccountService/Accounts/") out='{"Members":[{"@odata.id":"/redfish/v1/AccountService/Accounts/1/"},{"@odata.id":"/redfish/v1/AccountService/Accounts/2/"}]}';;
  "admin GET AccountService/Accounts/1/") out='{"UserName":"Administrator","Oem":{"Hp":{"Privileges":{"LoginPriv":true}}}}';;
  "admin GET AccountService/Accounts/2/") out="{\"UserName\":\"${STUB_NAME:-vmh-bios}\",\"Oem\":{\"Hp\":{\"Privileges\":$priv}}}";;
  "admin DELETE AccountService/Accounts/2/") code=${STUB_DELETE_CODE:-200};;
  "bios GET Systems/1/Bios/") code=${STUB_BIOS_GET_CODE:-200}; out=${STUB_BIOS_BODY:-'{"ThermalConfig":"OptimalCooling"}'};;
  "bios GET Systems/1/bios/Settings/") code=200; out=${STUB_PENDING_BODY:-'{"ThermalConfig":"OptimalCooling"}'};;
  "bios PATCH Systems/1/bios/Settings/") code=${STUB_PATCH_CODE:-200};;
  *) code=404;;
esac
(( wflag )) && print -rn -- $code || print -r -- "$out"
SEOF
export ILO_REDFISH_CMD="zsh $work/stub-redfish.sh" STUB_LOG=$work/redfish.log

# ---- stub curl: logs its arguments and the stdin config, answers STUB_CURL_CODE for the -w write-out ----
mkdir $work/bin
cat > $work/bin/curl <<'CEOF'
#!/bin/zsh
print -r -- "$*" >> $STUB_DIR/curl-args
cat >> $STUB_DIR/curl-stdin
print -rn -- ${STUB_CURL_CODE:-201}
CEOF
chmod +x $work/bin/curl
export STUB_DIR=$work

pass=0 fail=0
ok()  { pass=$((pass+1)); print "PASS  $1"; return 0; }
bad() { fail=$((fail+1)); print "FAIL  $1"; [[ -n ${2:-} ]] && print -r -- "      $2"; return 0; }
# t NAME EXPECTED_RC OUTPUT_PATTERN -- command...   runs the script, checks status and one output pattern
out=""
run() { out=$("$@" 2>&1); rc=$?; }
reset_state() {
  for n in ILO_BIOS_USER ILO_BIOS_PASSWORD ILO_ADMIN_PASSWORD; do security delete-generic-password -s $VMH_SERVICE -a $n $VMH_KEYCHAIN >/dev/null 2>&1; done
  : > $work/redfish.log; : > $work/curl-args; : > $work/curl-stdin
  print -rn -- "admin-dummy-pw" | secret_put ILO_ADMIN_PASSWORD
  unset STUB_PRIVS STUB_NAME STUB_DELETE_CODE STUB_BIOS_GET_CODE STUB_BIOS_BODY STUB_PATCH_CODE STUB_CURL_CODE STUB_PENDING_BODY
}
have() { secret_get $1 >/dev/null 2>&1; }
runscript() { PATH=$work/bin:$PATH zsh $script "$@"; }

# ===== create: happy path =====
reset_state
run runscript create
[[ $rc == 0 && $out == CREATED* ]] && ok "create happy path: exit 0 and CREATED" || bad "create happy path" "rc=$rc out=${out[1,200]}"
have ILO_BIOS_PASSWORD && have ILO_BIOS_USER && ok "create stores both Keychain items" || bad "create stores both Keychain items"
pw=$(secret_get ILO_BIOS_PASSWORD); user=$(secret_get ILO_BIOS_USER)
[[ ${#pw} == 39 && $pw =~ '^[A-Za-z0-9]+$' ]] && ok "password is 39 alphanumeric characters" || bad "password is 39 alphanumeric characters" "length ${#pw}"
[[ $user == vmh-bios ]] && ok "ILO_BIOS_USER is vmh-bios" || bad "ILO_BIOS_USER is vmh-bios"
[[ $out != *$pw* ]] && ok "create never prints the password" || bad "create printed the password"
# decode the POSTed body from the curl config (data line), compare the privileges and the password
chk=$(PW=$pw /usr/bin/python3 -I -c '
import json, os, sys
line = [l for l in open(sys.argv[1]).read().splitlines() if l.startswith("data = ")][0]
s = line[len("data = \""):-1].replace("\\\"", "\"").replace("\\\\", "\\")
b = json.loads(s); p = b["Oem"]["Hp"]["Privileges"]
want = {"LoginPriv": True, "iLOConfigPriv": True, "RemoteConsolePriv": False, "UserConfigPriv": False, "VirtualMediaPriv": False, "VirtualPowerAndResetPriv": False}
print("ok" if p == want and b["UserName"] == "vmh-bios" and b["Password"] == os.environ["PW"] else "differs")' $work/curl-stdin)
[[ $chk == ok ]] && ok "POST body: vmh-bios, exactly LoginPriv + iLOConfigPriv true, the stored password" || bad "POST body" "$chk"
[[ $(<$work/curl-args) == *"/redfish/v1/AccountService/Accounts/"* && $(<$work/curl-args) == *"--pinnedpubkey"* ]] && ok "POST goes to the accounts URL with the pin" || bad "POST URL or pin"
grep -q "Administrator:admin-dummy-pw" $work/curl-stdin && ok "POST carries the Administrator credentials in the stdin config only" || bad "Administrator credentials missing from stdin config"
[[ $(<$work/curl-args) != *$pw* && $(<$work/curl-args) != *admin-dummy-pw* ]] && ok "no secret on curl's command line" || bad "secret on curl's command line"

# ===== create: an existing password is refused, nothing changes =====
reset_state
print -rn -- "existing-live-password" | secret_put ILO_BIOS_PASSWORD
run runscript create
[[ $rc == 1 && $out == REFUSED* ]] && ok "existing password: REFUSED, exit 1" || bad "existing password refused" "rc=$rc out=${out[1,200]}"
[[ $(secret_get ILO_BIOS_PASSWORD) == existing-live-password && ! -s $work/curl-args ]] && ok "existing password untouched, iLO not called" || bad "existing password changed or iLO called"

# ===== create: the iLO refuses -> both Keychain items rolled back =====
reset_state
STUB_CURL_CODE=400 run runscript create
[[ $rc == 1 && $out == *FAILED* ]] && ok "iLO refusal: FAILED, exit 1" || bad "iLO refusal" "rc=$rc out=${out[1,200]}"
! have ILO_BIOS_PASSWORD && ! have ILO_BIOS_USER && ok "iLO refusal rolls back both Keychain items" || bad "Keychain items left behind after refusal"

# ===== check: the exact set passes =====
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
run runscript check
[[ $rc == 0 && $out == *"CHECK PASSED"* ]] && ok "check passes on the exact privilege set" || bad "check on the exact set" "rc=$rc out=${out[1,300]}"
grep -q '^bios PATCH Systems/1/bios/Settings/ {"ThermalConfig": "OptimalCooling"}$' $work/redfish.log && ok "check wrote the CURRENT ThermalConfig back (no-op)" || bad "no-op PATCH body" "$(grep PATCH $work/redfish.log)"
[[ $(grep -c -E '^[a-z]+ (PATCH|POST|PUT|DELETE) ' $work/redfish.log) == 1 ]] && ok "the no-op PATCH is check's only write (no reset, no user change)" || bad "check made other writes" "$(grep -E ' (PATCH|POST|PUT|DELETE) ' $work/redfish.log)"
[[ $out != *bios-dummy-pw* ]] && ok "check never prints the password" || bad "check printed the password"

# ===== check: any extra privilege fails =====
for extra in VirtualPowerAndResetPriv UserConfigPriv RemoteConsolePriv VirtualMediaPriv; do
  reset_state
  print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
  base='{"LoginPriv":true,"RemoteConsolePriv":false,"UserConfigPriv":false,"VirtualMediaPriv":false,"VirtualPowerAndResetPriv":false,"iLOConfigPriv":true}'
  export STUB_PRIVS=${base/\"$extra\":false/\"$extra\":true}
  run runscript check
  [[ $rc == 1 && $out == *"FAILED (a)"* && $out == *$extra* ]] && ok "check fails when $extra is true" || bad "check with extra $extra" "rc=$rc out=${out[1,300]}"
  [[ ! -s $work/redfish.log || $(grep -c ' PATCH ' $work/redfish.log) == 0 ]] && ok "  ... and no write was attempted" || bad "  ... a write was attempted despite the extra privilege"
done
# a missing intended privilege also fails
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_PRIVS='{"LoginPriv":true,"RemoteConsolePriv":false,"UserConfigPriv":false,"VirtualMediaPriv":false,"VirtualPowerAndResetPriv":false,"iLOConfigPriv":false}'
run runscript check
[[ $rc == 1 && $out == *"FAILED (a)"* ]] && ok "check fails when iLOConfigPriv is not true" || bad "check with iLOConfigPriv false" "rc=$rc out=${out[1,300]}"
# an unknown extra privilege key that is true also fails
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_PRIVS='{"LoginPriv":true,"RemoteConsolePriv":false,"UserConfigPriv":false,"VirtualMediaPriv":false,"VirtualPowerAndResetPriv":false,"iLOConfigPriv":true,"SomethingNewPriv":true}'
run runscript check
[[ $rc == 1 && $out == *SomethingNewPriv* ]] && ok "check fails on an unknown privilege that is true" || bad "check with unknown privilege" "rc=$rc out=${out[1,300]}"

# ===== check: the no-op BIOS PATCH refused fails =====
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_PATCH_CODE=403
run runscript check
[[ $rc == 1 && $out == *"FAILED (c)"* ]] && ok "check fails when the no-op BIOS write is refused" || bad "check with refused PATCH" "rc=$rc out=${out[1,300]}"
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_BIOS_GET_CODE=403
run runscript check
[[ $rc == 1 && $out == *"FAILED (b)"* ]] && ok "check fails when the account cannot read Systems/1/Bios/" || bad "check with refused read" "rc=$rc out=${out[1,300]}"
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_BIOS_BODY='{"Other":"x"}'
run runscript check
[[ $rc == 1 && $out == *"FAILED (c)"* && $(grep -c ' PATCH ' $work/redfish.log) == 0 ]] && ok "check fails without a ThermalConfig to write back, and writes nothing" || bad "check without ThermalConfig" "rc=$rc out=${out[1,300]}"

# ===== check: pending differs from active, or is unreadable: refused, nothing written =====
for pb in '{"ThermalConfig":"MaxCooling"}' '{"Other":"x"}'; do
  reset_state
  print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
  export STUB_PENDING_BODY=$pb
  run runscript check
  [[ $rc == 1 && $out == *"FAILED (c)"* && $(grep -c ' PATCH ' $work/redfish.log) == 0 ]] && ok "check refuses with pending $pb and sends no PATCH" || bad "check with pending $pb" "rc=$rc out=${out[1,300]}"
done
unset STUB_PENDING_BODY

# ===== create: secret_load failing after the items are stored rolls both back =====
reset_state
cat > $work/bin/security <<'XEOF'
#!/bin/zsh
# counts find-generic-password -w reads of the BIOS password; the 3rd (the reload inside create) fails
if [[ "$*" == *find-generic-password* && "$*" == *ILO_BIOS_PASSWORD* && "$*" == *" -w "* ]]; then
  n=$(( $(cat $STUB_DIR/secn 2>/dev/null || echo 0) + 1 )); print -rn -- $n > $STUB_DIR/secn
  (( n >= 3 )) && exit 44
fi
exec /usr/bin/security "$@"
XEOF
chmod +x $work/bin/security; : > $work/secn
run runscript create
\rm -f $work/bin/security
[[ $rc == 1 && ! -s $work/curl-args ]] && ! have ILO_BIOS_PASSWORD && ! have ILO_BIOS_USER && ok "create rolls back both items when the reload fails" || bad "create reload failure" "rc=$rc out=${out[1,200]}"

# ===== oneline keeps no trailing marker =====
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_PRIVS='{"LoginPriv":true,"iLOConfigPriv":true,"VirtualMediaPriv":true}'
run runscript check
[[ $out != *"?" && $out == *"VirtualMediaPriv"* ]] && ok "one-line messages carry no stray trailing character" || bad "oneline trailing" "out=$out"

# ===== remove =====
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
run runscript remove
[[ $rc == 0 && $out == REMOVED* ]] && grep -q '^admin DELETE AccountService/Accounts/2/' $work/redfish.log && ok "remove deletes the vmh-bios record as Administrator" || bad "remove happy path" "rc=$rc out=${out[1,200]}"
! have ILO_BIOS_PASSWORD && ! have ILO_BIOS_USER && ok "remove deletes both Keychain items" || bad "Keychain items left after remove"
# Keychain item names another account: refused, no delete
reset_state
print -rn -- Administrator | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
run runscript remove
[[ $rc == 1 && $out == REFUSED* && $(grep -c ' DELETE ' $work/redfish.log) == 0 ]] && have ILO_BIOS_PASSWORD && ok "remove refuses when the Keychain names another account (no delete, items kept)" || bad "remove with another name in the Keychain" "rc=$rc out=${out[1,200]}"
# the iLO has no account named exactly vmh-bios (a look-alike): refused, no delete
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_NAME=vmh-bios2
run runscript remove
[[ $rc == 1 && $out == REFUSED* && $(grep -c ' DELETE ' $work/redfish.log) == 0 ]] && have ILO_BIOS_PASSWORD && ok "remove refuses a look-alike iLO account name (no delete, items kept)" || bad "remove with look-alike name" "rc=$rc out=${out[1,200]}"
# the iLO refuses the delete: Keychain kept
reset_state
print -rn -- vmh-bios | secret_put ILO_BIOS_USER; print -rn -- "bios-dummy-pw" | secret_put ILO_BIOS_PASSWORD
export STUB_DELETE_CODE=500
run runscript remove
[[ $rc == 1 && $out == FAILED* ]] && have ILO_BIOS_PASSWORD && ok "remove keeps the Keychain items when the iLO refuses the delete" || bad "remove with refused delete" "rc=$rc out=${out[1,200]}"

print -- "---- $pass passed, $fail failed"
(( fail == 0 )) || exit 1
print "ILO-BIOS-ACCOUNT TEST PASS"
