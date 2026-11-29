#!/bin/zsh
# secrets.sh: the ONE place vmh000 scripts get credentials from: the macOS Keychain.
# Source it, then call the functions; never print what they return.
#
#   source ${0:A:h}/secrets.sh
#   secret_load XO_AGENT_TOKEN            # export each named secret into this script's environment
#   v=$(secret_get XCPNG_ROOT_PASSWORD)   # value for a pipe/variable inside a script
#   print -rn -- "$new" | secret_put NAME # store or replace a value read from stdin
#   secret_new                            # print a fresh 40-character alphanumeric password
#
# Storage: generic-password items, service "vmh000-xcpng", account = the variable name
# (e.g. XCPNG_ROOT_PASSWORD), label "vmh000 <NAME>", in the keychain named by VMH_KEYCHAIN
# (default: the login keychain). To move to a dedicated agent keychain later, create it,
# copy the items across, and set VMH_KEYCHAIN in this file only.
#
# Why `security -i` for writes: the value is passed on security's standard input as part of an
# interactive command, so it never appears in a process argument list (`ps`), unlike `-w <value>`.
# Reads use `find-generic-password -w`, whose output goes only into the calling script's variables.
VMH_KEYCHAIN=${VMH_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}
VMH_SERVICE=vmh000-xcpng

# secret_get NAME: print the stored value (no newline); non-zero exit if missing.
secret_get() {
  local v
  v=$(security find-generic-password -s "$VMH_SERVICE" -a "$1" -w "$VMH_KEYCHAIN" 2>/dev/null) || return 1
  print -rn -- "$v"
}

# secret_load NAME...: export each named secret; fails (and names the missing ones) if any is absent.
secret_load() {
  local n v missing=()
  for n in "$@"; do
    if v=$(secret_get "$n"); then export "$n=$v"; else missing+=$n; fi
  done
  (( ${#missing} == 0 )) || { print -u2 "secrets.sh: not in keychain: ${missing[*]}"; return 1; }
}

# secret_put NAME: read the value from stdin and store it (replacing any existing item).
# Values are quoted for security's command parser: backslash and double quote are escaped.
secret_put() {
  local name=$1 orig q
  orig=$(cat)
  [[ -n $orig ]] || { print -u2 "secrets.sh: empty value for $name, not stored"; return 1; }
  q=${orig//\\/\\\\}; q=${q//\"/\\\"}
  print -r -- "add-generic-password -U -s \"$VMH_SERVICE\" -a \"$name\" -l \"vmh000 $name\" -T /usr/bin/security -w \"$q\" \"$VMH_KEYCHAIN\"" \
    | security -i >/dev/null 2>&1
  # Prove the round trip without revealing anything: the stored value must equal the input exactly.
  [[ "$(secret_get "$name")" == "$orig" ]] || { print -u2 "secrets.sh: $name did not read back identically"; return 1; }
}

# secret_new: a fresh 40-character password of letters and digits (owner's rule, 2026-11-29).
secret_new() { LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 40; }
