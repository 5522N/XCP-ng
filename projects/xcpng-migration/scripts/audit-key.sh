#!/bin/zsh
# audit-key.sh: the broker's audit key (roadmap 3.2, Ruling E). An Ed25519 key pair: the private half signs every record of the
# audit chain (STATE_DIR/audit/chain.jsonl), the public half (audit/key.pub) lets anyone on the Mac verify it.
#
#   zsh projects/xcpng-migration/scripts/audit-key.sh create   # ONCE, with the owner's OK: make the pair, store it
#   zsh projects/xcpng-migration/scripts/audit-key.sh check    # prove the Keychain key and key.pub are one pair
#
# create: refuses when the Keychain item BROKER_AUDIT_KEY or audit/key.pub already exists (nothing is ever replaced: a new key
#   would orphan the chain signed so far). Node makes the pair; the private key (PKCS#8 DER, base64 on ONE line) goes from
#   Node's stdout straight into secrets.sh's secret_put through a pipe: never printed, never on a command line, never in a
#   file. The public key (SPKI PEM) is written to audit/key.pub (mode 644; the folder 700). Then `check` runs.
# check: reads the key through secrets.sh (piped into Node's stdin), loads it with the broker's own loader (audit.ts
#   loadAuditKey), and proves it is key.pub's pair by signing a fixed text and verifying it with key.pub.
# The broker reads the key at start (restart it after create). Overrides for the stub test only: AUDIT_DIR (default
# ~/.local/share/vmh000-xcpng/audit), VMH_KEYCHAIN (secrets.sh), AUDIT_NODE (the node binary).
# Every message is one line: CREATED / REFUSED / FAILED / CHECK PASSED / CHECK FAILED.
set -u
setopt pipefail
here=${0:A:h}
source $here/secrets.sh
audit_ts=$here/../../management-agent/broker/audit.ts
audit_dir=${AUDIT_DIR:-$HOME/.local/share/vmh000-xcpng/audit}
pub=$audit_dir/key.pub
item=BROKER_AUDIT_KEY
node_bin=${AUDIT_NODE:-$(command -v node)}
[[ -n $node_bin && -x $node_bin ]] || { print -r -- "FAILED: node not found (AUDIT_NODE or PATH)"; exit 1; }

# Does the Keychain hold the item? (find-generic-password WITHOUT -w prints only attributes; they go to /dev/null.)
have_item() { security find-generic-password -s $VMH_SERVICE -a $item $VMH_KEYCHAIN >/dev/null 2>&1; }

# Node program for create: make the pair, write the public half (SPKI PEM) to argv[1], print the private half (PKCS#8 DER,
# base64, no line end) on stdout, which is a pipe into secret_put.
gen_js='
const { generateKeyPairSync } = await import("node:crypto");
const fs = await import("node:fs");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
fs.writeFileSync(process.argv[1], publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
process.stdout.write(privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"));
'
# Node program for check: the key on stdin, audit.ts at argv[1], key.pub at argv[2]. Prints one line, exit 0 only on a match.
check_js='
const fs = await import("node:fs");
const { sign, verify } = await import("node:crypto");
const a = await import(process.argv[1]);
let key, pubKey;
try { key = a.loadAuditKey(fs.readFileSync(0, "utf8")); } catch (e) { console.log(`CHECK FAILED: the Keychain item is not a usable key (${e.message})`); process.exit(1); }
try { pubKey = a.loadPublicKey(fs.readFileSync(process.argv[2], "utf8")); } catch (e) { console.log(`CHECK FAILED: key.pub is not usable (${e.message})`); process.exit(1); }
const text = Buffer.from("vmh000 audit key check");
const ok = a.keysMatch(key, pubKey) && verify(null, text, pubKey, sign(null, text, key));
if (!ok) { console.log("CHECK FAILED: the Keychain key and key.pub are not one pair"); process.exit(1); }
const fp = (await import("node:crypto")).createHash("sha256").update(pubKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
console.log(`CHECK PASSED: the Keychain key signs and key.pub verifies (public key sha256 ${fp})`);
'

do_check() {
  have_item || { print -r -- "CHECK FAILED: $item is not in the Keychain"; return 1; }
  [[ -f $pub ]] || { print -r -- "CHECK FAILED: $pub does not exist"; return 1; }
  # The value travels only through the pipe into Node's stdin.
  secret_get $item | $node_bin --input-type=module -e $check_js $audit_ts $pub
}

case ${1:-} in
  create)
    if have_item; then print -r -- "REFUSED: $item already exists in the Keychain; nothing was changed (a new key would orphan the chain)"; exit 1; fi
    if [[ -e $pub ]]; then print -r -- "REFUSED: $pub already exists; nothing was changed (move it aside only with the owner's OK)"; exit 1; fi
    mkdir -p -m 700 $audit_dir || { print -r -- "FAILED: cannot make $audit_dir"; exit 1; }
    chmod 700 $audit_dir
    tmp=$audit_dir/.key.pub.new.$$
    if ! $node_bin --input-type=module -e $gen_js $tmp | secret_put $item 2>/dev/null; then
      # Roll back whatever got stored: no half-made key is left behind.
      security delete-generic-password -s $VMH_SERVICE -a $item $VMH_KEYCHAIN >/dev/null 2>&1
      command rm -f -- $tmp
      print -r -- "FAILED: the key could not be made or stored; nothing was kept"
      exit 1
    fi
    chmod 644 $tmp && command mv -f -- $tmp $pub || { print -r -- "FAILED: the key is in the Keychain but $pub could not be written; run check after fixing"; exit 1; }
    if do_check >/dev/null; then print -r -- "CREATED: $item stored in the Keychain; public key in $pub; restart the broker to load it"; exit 0; fi
    print -r -- "FAILED: the stored key does not check out against $pub; investigate before restarting the broker"
    exit 1
    ;;
  check)
    do_check; exit $?
    ;;
  *)
    print -r -- "usage: audit-key.sh create|check"
    exit 2
    ;;
esac
