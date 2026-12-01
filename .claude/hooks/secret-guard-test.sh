#!/bin/bash
# secret-guard-test.sh: table-driven test of secret-guard.sh (added 2026-12-01, finding E044).
#
# Feeds each command below to the hook as PreToolUse JSON on stdin and checks the decision: "deny" cases must be
# refused, "allow" cases must pass. The commands are DATA only: nothing here runs them, and no variable named in
# them is set (no secret is involved). Run it from anywhere: bash .claude/hooks/secret-guard-test.sh [hook file]
# Exit status: 0 = every case as expected, 1 = at least one FAIL.
hook=${1:-"$(cd "$(dirname "$0")" && pwd)/secret-guard.sh"}
jq=$(command -v jq || echo /usr/bin/jq)
fails=0; n=0
while IFS=$'\t' read -r want cmd; do
  [ -z "$want" ] || [ "${want:0:1}" = "#" ] && continue
  n=$((n + 1))
  out=$("$jq" -n --arg c "$cmd" '{tool_input: {command: $c}}' | bash "$hook")
  if printf '%s' "$out" | grep -q '"permissionDecision": *"deny"'; then got=deny; else got=allow; fi
  if [ "$got" = "$want" ]; then echo "PASS $want: $cmd"; else echo "FAIL expected $want, got $got: $cmd"; fails=$((fails + 1)); fi
done <<'CASES'
# rules as they were (they must keep refusing)
deny	echo "$WIN_GUEST_PASSWORD"
deny	printf '%s\n' $XO_TOKEN
deny	echo "$(security find-generic-password -s svc -a acct -w)"
deny	set -x; source .env
# E044: names with a suffix or a digit, zsh print, the secret names of this repository, indirect expansion
deny	print -r -- $XO_AGENT_TOKEN
deny	print -rn -- "$BROKER_TOKEN" | pbcopy
deny	echo $XO_ADMIN_PASSWORD_PENDING
deny	printf '%s' "${XCPNG_ROOT_PASSWORD_PENDING}"
deny	echo $WIN2_PASSWORD
deny	echo $XO_TOKEN2
deny	echo "${XO_TOKEN:0:4}"
deny	print -r -- $SANDBOX_SSH_KEY
deny	print -r -- "$(security find-generic-password -s svc -a acct -w)"
deny	for item in A B; do print -r -- ${(P)item}; done
deny	echo ${!name}
# must stay allowed
allow	echo hello
allow	print -r -- "token count: $n"
allow	echo $AGENT_MODEL_MAX_TOKENS
allow	echo "$AGW_HOST_KEY" | wc -l
allow	echo ${!arr[@]}
allow	echo $PATH
allow	zsh scripts/rotate-credential.sh XO_ADMIN_PASSWORD
allow	printf '%s' "$(security find-generic-password -s svc -a acct -w)" | curl -s -K - https://example.invalid/
allow	git log --format=%B | grep -c TOKEN
CASES
echo "secret-guard-test: $((n - fails))/$n as expected"
[ "$fails" -eq 0 ]
