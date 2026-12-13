#!/bin/zsh
# memory-admin-token.sh: the broker's Mac-only admin token for the incident memory (roadmap 3.3, Task 2; design
# docs/superpowers/specs/2026-12-13-incident-memory-design.md, "Claude Code writes").
#
#   zsh projects/xcpng-migration/scripts/memory-admin-token.sh create   # ONCE, with the owner's OK: make and store the token
#   zsh projects/xcpng-migration/scripts/memory-admin-token.sh check    # prove the stored token is usable and distinct
#
# Why a token of its own: the broker's ordinary BROKER_TOKEN is also given to the agent container (up.sh), so anything holding
# it could write memory. BROKER_ADMIN_TOKEN stays on the Mac: the broker loads it at start, and only scripts/memory-ctl.sh
# reads it (secret_load, then sent to curl with -K - on its standard input). up.sh and the container never load it; the
# broker's self-test proves its name appears in no file under the agent folder.
#
# create: refuses when the Keychain item BROKER_ADMIN_TOKEN already exists (nothing is ever replaced here: rotating it is a
#   deliberate delete by the owner, then create). The value is secrets.sh secret_new (40 letters and digits), piped straight
#   into secret_put: never printed, never on a command line, never in a file or a variable. Then `check` runs.
# check: the item exists, its value is exactly 40 letters and digits, and it differs from BROKER_TOKEN. Every test reads the
#   value only into a pipe (its length, its character set, its SHA-256 compared with BROKER_TOKEN's); nothing is printed.
# The broker reads the token at start (restart it after create). Override for the stub test only: VMH_KEYCHAIN (secrets.sh).
# Every message is one line: CREATED / REFUSED / FAILED / CHECK PASSED / CHECK FAILED.
set -u
setopt pipefail
here=${0:A:h}
source $here/secrets.sh
item=BROKER_ADMIN_TOKEN

# item_state [NAME]: "present", "absent" or "unknown" (find-generic-password WITHOUT -w prints only attributes; they go to
# /dev/null). Fix round 1: only exit 44 (errSecItemNotFound) means absent; any other failure (a locked keychain, a securityd
# timeout) is "unknown", so `create` refuses instead of falling through to an update of, or a rollback delete of, an item
# that may exist.
item_state() {
  security find-generic-password -s $VMH_SERVICE -a ${1:-$item} $VMH_KEYCHAIN >/dev/null 2>&1
  case $? in 0) print present ;; 44) print absent ;; *) print unknown ;; esac
}
have_item() { [[ $(item_state ${1:-}) == present ]]; }

do_check() {
  case $(item_state) in
    present) ;;
    absent) print -r -- "CHECK FAILED: $item is not in the Keychain"; return 1 ;;
    *) print -r -- "CHECK FAILED: the Keychain could not be read"; return 1 ;;
  esac
  local n bad
  # Length and character set, each through a pipe (the value never lands in a variable of this script).
  n=$(secret_get $item | wc -c | tr -d ' ')
  bad=$(secret_get $item | LC_ALL=C tr -d 'A-Za-z0-9' | wc -c | tr -d ' ')
  [[ $n == 40 && $bad == 0 ]] || { print -r -- "CHECK FAILED: $item is not 40 letters and digits (make a new one: delete the item with the owner's OK, then create)"; return 1; }
  local bt=$(item_state BROKER_TOKEN)
  [[ $bt != unknown ]] || { print -r -- "CHECK FAILED: the Keychain could not be read to compare with BROKER_TOKEN"; return 1; }
  if [[ $bt == present ]]; then
    # The two values compared by their SHA-256 (fingerprints only, in memory).
    [[ $(secret_get $item | shasum -a 256) != $(secret_get BROKER_TOKEN | shasum -a 256) ]] || { print -r -- "CHECK FAILED: $item equals BROKER_TOKEN, which the container also holds"; return 1; }
  fi
  print -r -- "CHECK PASSED: $item is in the Keychain (40 letters and digits, distinct from BROKER_TOKEN); restart the broker to load it"
}

case ${1:-} in
  create)
    case $(item_state) in
      present) print -r -- "REFUSED: $item already exists in the Keychain; nothing was changed"; exit 1 ;;
      absent) ;;
      *) print -r -- "FAILED: the Keychain could not be read to see whether $item exists; nothing was changed"; exit 1 ;;
    esac
    # secret_new is `tr < /dev/urandom | head -c 40`: tr always dies of SIGPIPE, so it runs with pipefail off (its status is
    # head's); this script's pipefail still covers secret_put.
    if ! ( setopt no_pipefail; secret_new ) | secret_put $item 2>/dev/null; then
      # Roll back whatever got stored: no half-made token is left behind.
      security delete-generic-password -s $VMH_SERVICE -a $item $VMH_KEYCHAIN >/dev/null 2>&1
      print -r -- "FAILED: the token could not be made or stored; nothing was kept"
      exit 1
    fi
    if do_check >/dev/null; then print -r -- "CREATED: $item stored in the Keychain; restart the broker to load it"; exit 0; fi
    print -r -- "FAILED: the stored token does not check out; run check and investigate before restarting the broker"
    exit 1
    ;;
  check)
    do_check; exit $?
    ;;
  *)
    print -r -- "usage: memory-admin-token.sh create|check"
    exit 2
    ;;
esac
