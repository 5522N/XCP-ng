#!/bin/zsh
# Run only by hand, one at a time, never in parallel with other Keychain users (securityd crash 2026-12-13).
# memory-admin-token-test.sh: stub tests for memory-admin-token.sh (roadmap 3.3, Task 2). Nothing live: a scratch Keychain
# (VMH_KEYCHAIN) in a temporary folder; the real Keychain is never touched, and the run refuses to start unless the scratch
# Keychain is in force. Values read back are compared in memory (fingerprints), never printed.
# Run: zsh projects/xcpng-migration/scripts/memory-admin-token-test.sh   (MEMORY_ADMIN_TOKEN_SCRIPT overrides the script)
set -u
here=${0:A:h}
script=${MEMORY_ADMIN_TOKEN_SCRIPT:-$here/memory-admin-token.sh}
work=$(mktemp -d /tmp/memory-admin-token-test.XXXXXX) || exit 1
kc=$work/scratch.keychain-db
kc_pass="vmh000-scratch-$$"   # known password of the SCRATCH keychain only (never a real secret)
# The user's Keychain search list before the scratch keychain exists: `security create-keychain` adds a new keychain to the
# search list, so the list is put back at once (the scratch keychain is only ever named by path, through VMH_KEYCHAIN).
saved_list=("${(@f)$(security list-keychains -d user 2>/dev/null | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')}")
# EXIT trap at the top level: delete the scratch keychain (security delete-keychain, never rm of the .keychain-db alone),
# put the search list back, then remove the scratch folder.
trap 'security delete-keychain $kc >/dev/null 2>&1; (( ${#saved_list} )) && security list-keychains -d user -s "${saved_list[@]}" >/dev/null 2>&1; /bin/rm -rf $work' EXIT
# Known password, unlocked, and NO automatic lock (no timeout, no lock on sleep): a locked scratch keychain is what makes
# macOS ask for its password. Nothing in this test ever locks it.
security create-keychain -p "$kc_pass" $kc >/dev/null 2>&1 \
  && { (( ${#saved_list} == 0 )) || security list-keychains -d user -s "${saved_list[@]}" >/dev/null 2>&1; } \
  && security unlock-keychain -p "$kc_pass" $kc >/dev/null 2>&1 \
  && security set-keychain-settings $kc >/dev/null 2>&1 \
  || { echo "cannot make the scratch Keychain"; exit 1; }
# Never on the search list, never the default.
security list-keychains -d user 2>/dev/null | grep -qF -- "${work:t}" && { echo "REFUSED: the scratch Keychain is on the search list"; exit 1; }
security default-keychain -d user 2>/dev/null | grep -qF -- "${work:t}" && { echo "REFUSED: the scratch Keychain is the default"; exit 1; }
export VMH_KEYCHAIN=$kc
[[ $VMH_KEYCHAIN == $work/* ]] || { echo "REFUSED: scratch Keychain not in force"; exit 1; }
source $here/secrets.sh            # same functions the script uses; honours VMH_KEYCHAIN
[[ $VMH_KEYCHAIN == $work/* ]] || { echo "REFUSED: secrets.sh did not keep the scratch Keychain"; exit 1; }

pass=0 fail=0
ok()  { pass=$((pass+1)); print "PASS  $1"; return 0; }
bad() { fail=$((fail+1)); print "FAIL  $1"; [[ -n ${2:-} ]] && print -r -- "      $2"; return 0; }
out="" rc=0
run() { out=$("$@" 2>&1); rc=$?; }
# put NAME: store stdin as NAME in the scratch keychain, deleting any existing item FIRST, so secrets.sh's
# `add-generic-password -U … -T /usr/bin/security` only ever CREATES an item (updating an existing one changes its access
# list, and macOS then asks for the keychain's password: the dialog seen on 2026-12-13).
put() { security delete-generic-password -s $VMH_SERVICE -a $1 $VMH_KEYCHAIN >/dev/null 2>&1; secret_put $1; }
have() { security find-generic-password -s $VMH_SERVICE -a ${1:-BROKER_ADMIN_TOKEN} $VMH_KEYCHAIN >/dev/null 2>&1; }
# The stored value's fingerprint, for "unchanged" checks without holding or printing the value.
fp() { secret_get ${1:-BROKER_ADMIN_TOKEN} | shasum -a 256 | cut -c1-64; }
# A printed token would be a run of 32+ letters and digits; no message of the script has one.
leaky() { [[ $1 =~ '[A-Za-z0-9]{32,}' ]]; }

zsh -n $script && ok "memory-admin-token.sh parses (zsh -n)" || bad "memory-admin-token.sh does not parse"

# ===== usage =====
run zsh $script
[[ $rc == 2 && $out == usage:* ]] && ok "no argument: usage, exit 2" || bad "usage" "rc=$rc out=${out[1,200]}"

# ===== check before create: fails =====
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: BROKER_ADMIN_TOKEN is not in the Keychain" ]] && ok "check with no token: CHECK FAILED" || bad "check with no token" "rc=$rc out=${out[1,200]}"

# ===== create: happy path (a BROKER_TOKEN exists too, as on the Mac) =====
print -rn -- "broker-token-for-the-stub-test-0123456789abcdef" | put BROKER_TOKEN
run zsh $script create
[[ $rc == 0 && $out == CREATED:* ]] && ok "create: exit 0 and CREATED" || bad "create happy path" "rc=$rc out=${out[1,300]}"
have && ok "create stores BROKER_ADMIN_TOKEN in the Keychain" || bad "create did not store the item"
verdict=$(secret_get BROKER_ADMIN_TOKEN | LC_ALL=C awk '{ print (length($0) == 40 && $0 ~ /^[A-Za-z0-9]+$/) ? "ok" : "bad" }')
[[ $verdict == ok ]] && ok "the stored token is 40 letters and digits (secret_new)" || bad "stored token shape" "$verdict"
! leaky "$out" && ok "create never prints the token" || bad "create printed something token-like"
run zsh $script check
[[ $rc == 0 && $out == "CHECK PASSED:"* ]] && ok "check passes on the stored token" || bad "check on the stored token" "rc=$rc out=${out[1,300]}"
! leaky "$out" && ok "check never prints the token" || bad "check printed something token-like"

# ===== create again: refused, nothing changes =====
before=$(fp)
run zsh $script create
[[ $rc == 1 && $out == REFUSED:*"already exists in the Keychain"* ]] && ok "create with an existing item: REFUSED, exit 1" || bad "create again" "rc=$rc out=${out[1,300]}"
[[ $(fp) == $before ]] && ok "the existing token is untouched" || bad "the existing token changed"

# ===== a token equal to BROKER_TOKEN: check fails (the container holds BROKER_TOKEN) =====
security delete-generic-password -s $VMH_SERVICE -a BROKER_ADMIN_TOKEN $VMH_KEYCHAIN >/dev/null 2>&1
print -rn -- "SameValueAsTheBrokerToken0123456789abcde" | put BROKER_ADMIN_TOKEN
print -rn -- "SameValueAsTheBrokerToken0123456789abcde" | put BROKER_TOKEN
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: BROKER_ADMIN_TOKEN equals BROKER_TOKEN"* ]] && ! leaky "$out" && ok "check fails when the admin token equals BROKER_TOKEN (and never echoes it)" || bad "check with an equal token" "rc=$rc out=${out[1,300]}"

# ===== a short or odd value: check fails =====
security delete-generic-password -s $VMH_SERVICE -a BROKER_ADMIN_TOKEN $VMH_KEYCHAIN >/dev/null 2>&1
print -rn -- "short-value" | put BROKER_ADMIN_TOKEN
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: BROKER_ADMIN_TOKEN is not 40 letters and digits"* && $out != *short-value* ]] && ok "check fails on a value that is not 40 letters and digits (and never echoes it)" || bad "check with a short value" "rc=$rc out=${out[1,300]}"

# ===== a failed store keeps nothing =====
# A stub `security` that always fails stands in for a store that fails, so this case touches no keychain at all (an earlier
# version pointed VMH_KEYCHAIN at a missing file). `have` afterwards uses the real one on the scratch keychain.
security delete-generic-password -s $VMH_SERVICE -a BROKER_ADMIN_TOKEN $VMH_KEYCHAIN >/dev/null 2>&1
# The stub answers "not found" (44) to the existence read, so `create` goes on to the store, which then fails (1).
mkdir -p $work/failbin && print -r -- $'#!/bin/sh\ncase "$1" in find-generic-password) exit 44 ;; esac\nexit 1' > $work/failbin/security && chmod 755 $work/failbin/security
PATH=$work/failbin:$PATH run zsh $script create
[[ $rc == 1 && $out == FAILED:* ]] && ! have && ok "a store that fails keeps nothing (no item)" || bad "failed store" "rc=$rc out=${out[1,300]}"

# ===== static: the script never prints a value, never reads one with -w itself, and never holds one in a variable =====
grep -v '^[[:space:]]*#' $script | grep -q -- 'find-generic-password.*-w' && bad "the script runs a value-printing Keychain read" || ok "no value-printing Keychain read in the script (secrets.sh only)"
grep -Eq '\$\(secret_get [$A-Za-z_{}]+\)' $script && bad "the script reads the token into a variable or argument" || ok "the token is read only into pipes (length, characters, fingerprint)"
grep -Eq 'secret_new \) \| secret_put' $script && ok "the new token goes from secret_new straight into secret_put through a pipe" || bad "secret_new is not piped into secret_put"
grep -v '^[[:space:]]*#' $script | grep -Eq '(print|echo).*secret_get' && bad "the script prints a value" || ok "no print or echo of a Keychain value"

print "memory-admin-token-test: $pass passed, $fail failed"
(( fail == 0 ))
