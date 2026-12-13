#!/bin/zsh
# audit-key-test.sh: stub tests for audit-key.sh (roadmap 3.2, Task 2). Nothing live: a scratch Keychain (VMH_KEYCHAIN) and a
# scratch audit folder (AUDIT_DIR); the real Keychain and ~/.local/share/vmh000-xcpng/audit are never touched, and the run
# refuses to start unless both scratch locations are in force. Values read back are compared in memory, never printed.
# Run: zsh projects/xcpng-migration/scripts/audit-key-test.sh      (AUDIT_KEY_SCRIPT overrides the script under test)
set -u
here=${0:A:h}
script=${AUDIT_KEY_SCRIPT:-$here/audit-key.sh}
work=$(mktemp -d /tmp/audit-key-test.XXXXXX) || exit 1
kc=$work/scratch.keychain-db
trap 'security delete-keychain $kc >/dev/null 2>&1; /bin/rm -rf $work' EXIT
security create-keychain -p "" $kc >/dev/null 2>&1 && security unlock-keychain -p "" $kc >/dev/null 2>&1 || { echo "cannot make the scratch Keychain"; exit 1; }
export VMH_KEYCHAIN=$kc AUDIT_DIR=$work/audit
[[ $VMH_KEYCHAIN == $work/* && $AUDIT_DIR == $work/* ]] || { echo "REFUSED: scratch Keychain or audit folder not in force"; exit 1; }
source $here/secrets.sh            # same functions the script uses; honours VMH_KEYCHAIN
audit_ts=$here/../../management-agent/broker/audit.ts

pass=0 fail=0
ok()  { pass=$((pass+1)); print "PASS  $1"; return 0; }
bad() { fail=$((fail+1)); print "FAIL  $1"; [[ -n ${2:-} ]] && print -r -- "      $2"; return 0; }
out="" rc=0
run() { out=$("$@" 2>&1); rc=$?; }
have() { security find-generic-password -s $VMH_SERVICE -a BROKER_AUDIT_KEY $VMH_KEYCHAIN >/dev/null 2>&1; }
# The stored value's fingerprint (SHA-256 of it), for "unchanged" checks without holding or printing the value.
fp() { secret_get BROKER_AUDIT_KEY | shasum -a 256 | cut -c1-64; }

zsh -n $script && ok "audit-key.sh parses (zsh -n)" || bad "audit-key.sh does not parse"

# ===== usage =====
run zsh $script
[[ $rc == 2 && $out == usage:* ]] && ok "no argument: usage, exit 2" || bad "usage" "rc=$rc out=${out[1,200]}"

# ===== check before create: fails =====
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: BROKER_AUDIT_KEY is not in the Keychain" ]] && ok "check with no key: CHECK FAILED" || bad "check with no key" "rc=$rc out=${out[1,200]}"

# ===== create: happy path =====
run zsh $script create
[[ $rc == 0 && $out == CREATED:* ]] && ok "create: exit 0 and CREATED" || bad "create happy path" "rc=$rc out=${out[1,300]}"
have && ok "create stores BROKER_AUDIT_KEY in the Keychain" || bad "create did not store the item"
[[ -f $AUDIT_DIR/key.pub && $(stat -f %Lp $AUDIT_DIR/key.pub) == 644 && $(stat -f %Lp $AUDIT_DIR) == 700 ]] && ok "key.pub written (644) in a 700 folder" || bad "key.pub or folder mode" "$(ls -la $AUDIT_DIR 2>&1)"
[[ -z $(command ls -A $AUDIT_DIR | grep -v '^key.pub$') ]] && ok "no temporary file is left in the audit folder" || bad "leftover files" "$(command ls -A $AUDIT_DIR)"
# The stored value: one line of base64 (no PEM, no line end), loadable by the broker's loader, and the pair of key.pub. All in
# Node, fed by a pipe; Node prints only a verdict.
verdict=$(secret_get BROKER_AUDIT_KEY | node --input-type=module -e '
const fs = await import("node:fs"); const a = await import(process.argv[1]);
const t = fs.readFileSync(0, "utf8");
const oneLine = /^[A-Za-z0-9+/]+={0,2}$/.test(t);
let k; try { k = a.loadAuditKey(t); } catch { console.log("unloadable"); process.exit(0); }
console.log(oneLine && a.keysMatch(k, a.loadPublicKey(fs.readFileSync(process.argv[2], "utf8"))) ? "ok" : "differs");
' $audit_ts $AUDIT_DIR/key.pub)
[[ $verdict == ok ]] && ok "the stored key is one line of base64 PKCS#8 Ed25519 that the broker's loader reads, and key.pub is its pair" || bad "stored key shape" "$verdict"
# Never printed: the output holds no long base64 run (the DER key is 64 base64 characters).
[[ ! $out =~ '[A-Za-z0-9+/]{40,}' ]] && ok "create never prints the key" || bad "create printed something key-like"
run zsh $script check
[[ $rc == 0 && $out == "CHECK PASSED:"* ]] && ok "check passes on the pair" || bad "check on the pair" "rc=$rc out=${out[1,300]}"
[[ ! $out =~ '[A-Za-z0-9+/]{40,}' ]] && ok "check never prints the key" || bad "check printed something key-like"

# ===== create again: refused, nothing changes =====
before=$(fp) pubbefore=$(shasum -a 256 < $AUDIT_DIR/key.pub)
run zsh $script create
[[ $rc == 1 && $out == REFUSED:*"already exists in the Keychain"* ]] && ok "create with an existing item: REFUSED, exit 1" || bad "create again" "rc=$rc out=${out[1,300]}"
[[ $(fp) == $before && $(shasum -a 256 < $AUDIT_DIR/key.pub) == $pubbefore ]] && ok "the existing key and key.pub are untouched" || bad "existing key or key.pub changed"

# ===== key.pub of another pair: check fails =====
command cp $AUDIT_DIR/key.pub $work/key.pub.saved
node --input-type=module -e 'const c = await import("node:crypto"); process.stdout.write(c.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));' > $AUDIT_DIR/key.pub
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: the Keychain key and key.pub are not one pair" ]] && ok "check fails when key.pub is another key's" || bad "check with a foreign key.pub" "rc=$rc out=${out[1,300]}"
print -rn -- "garbage" > $AUDIT_DIR/key.pub
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: key.pub is not usable"* ]] && ok "check fails on an unreadable key.pub" || bad "check with garbage key.pub" "rc=$rc out=${out[1,300]}"
command cp $work/key.pub.saved $AUDIT_DIR/key.pub

# ===== a Keychain item that is not a key: check fails =====
security delete-generic-password -s $VMH_SERVICE -a BROKER_AUDIT_KEY $VMH_KEYCHAIN >/dev/null 2>&1
print -rn -- "not-a-key-at-all" | secret_put BROKER_AUDIT_KEY
run zsh $script check
[[ $rc == 1 && $out == "CHECK FAILED: the Keychain item is not a usable key"* && $out != *not-a-key-at-all* ]] && ok "check fails on an item that is not a key (and never echoes it)" || bad "check with a junk item" "rc=$rc out=${out[1,300]}"

# ===== no item but key.pub left over: create refuses =====
security delete-generic-password -s $VMH_SERVICE -a BROKER_AUDIT_KEY $VMH_KEYCHAIN >/dev/null 2>&1
run zsh $script create
[[ $rc == 1 && $out == REFUSED:*"key.pub already exists"* ]] && ! have && ok "create with a leftover key.pub: REFUSED, nothing stored" || bad "create with leftover key.pub" "rc=$rc out=${out[1,300]}"

# ===== node fails: nothing kept =====
command rm -f $AUDIT_DIR/key.pub
AUDIT_NODE=/usr/bin/false run zsh $script create
[[ $rc == 1 && $out == FAILED:* ]] && ! have && [[ ! -e $AUDIT_DIR/key.pub && -z $(command ls -A $AUDIT_DIR) ]] && ok "a failed generation keeps nothing (no item, no key.pub, no temporary file)" || bad "failed generation" "rc=$rc out=${out[1,300]} $(command ls -A $AUDIT_DIR)"

# ===== static: the script never reads a value with -w itself, and never passes it as an argument =====
grep -v '^[[:space:]]*#' $script | grep -q -- 'find-generic-password.*-w' && bad "the script runs a value-printing Keychain read" || ok "no value-printing Keychain read in the script (secrets.sh only)"
grep -Eq 'secret_get [$]?[A-Za-z_]+ [|]' $script && ! grep -Eq '\$\(secret_get' $script && ok "the key is read only into a pipe (never into a variable or an argument)" || bad "the key is read into a variable or argument"

print "audit-key-test: $pass passed, $fail failed"
(( fail == 0 ))
