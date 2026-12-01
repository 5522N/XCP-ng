#!/bin/bash
# secret-guard.sh: Claude Code PreToolUse hook (Bash) for the xcp-ng-manager repo (moved from scratchpad 2026-11-30).
#
# Purpose: stop a Bash command from PRINTING a bare secret value, because anything a tool prints is
# sent to Anthropic as conversation context. Added 2026-11-29 for the vmh000 migration, whose
# passwords live only in the macOS login Keychain (service vmh000-xcpng; the old .env was deleted 2026-11-29).
#
# It complements the global claude-mods `secret-shield` mod, which already refuses .env reads,
# printenv/bare env, `security … -w` printed directly, and redacts `NAME_PASSWORD=‹redacted:NAME_PASSWORD:…›` shapes in
# every tool result. What that redactor cannot see is a value printed on its own with no telling
# name beside it, for example `echo "$WIN_GUEST_PASSWORD"` or `echo "$(security … -w)"`.
# This hook blocks exactly those patterns. It is a safety net for mistakes, not a sandbox: scripts
# on disk may still read secrets (that is how they are meant to be used).
#
# Input:  the PreToolUse JSON on stdin (.tool_input.command).
# Output: nothing (allow), or a JSON permissionDecision "deny" with the reason.
# Test:   bash .claude/hooks/secret-guard-test.sh (table of must-deny and must-allow commands).

# jq reads the command. Without it the hook cannot judge anything, so since 2026-12-01 (finding E044) it fails
# CLOSED: exit 2 refuses the Bash call and shows the message (before, a missing jq let every command through).
# /usr/bin/jq ships with macOS, so it is the fallback when PATH has no jq.
JQ=$(command -v jq 2>/dev/null)
[ -z "$JQ" ] && [ -x /usr/bin/jq ] && JQ=/usr/bin/jq
if [ -z "$JQ" ]; then
  echo "secret-guard: jq not found, so this hook cannot read the command; refusing it (install jq or fix PATH)" >&2
  exit 2
fi

cmd=$("$JQ" -r '.tool_input.command // empty')
[ -z "$cmd" ] && exit 0

deny() {
  "$JQ" -n --arg r "secret-guard: $1. A bare secret in tool output reaches Anthropic and the redactor cannot recognise it. Pass the value straight to the program that needs it (stdin, env var, askpass, curl -K -)." \
    '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
  exit 0
}

# "print" (zsh's builtin, used throughout this repo) is matched as well as echo/printf since 2026-12-01 (E044);
# the bare word also covers printf.
# 1. echo/printf/print of a captured Keychain secret, unless it is piped into curl's config reader (curl -K -).
if printf '%s' "$cmd" | grep -Eq '(echo|print)[^|;&]*\$\([[:space:]]*security[[:space:]]+find-(generic|internet)-password'; then
  printf '%s' "$cmd" | grep -Eq '\|[[:space:]]*curl[^|;&]*[[:space:]]-K[[:space:]]+-' || deny "a Keychain password would be echoed"
fi

# 2. echo/printf/print of variables whose names look secret (WIN_GUEST_PASSWORD, XO_TOKEN, …). Since 2026-12-01
#    (E044) the name may also hold digits before the keyword (WIN2_PASSWORD) and an "_SUFFIX" after it
#    (XO_ADMIN_PASSWORD_PENDING, the names rotate-credential.sh creates) or a digit (XO_TOKEN2), and SSH_KEY / PRIVATE_KEY / API_KEY count
#    (SANDBOX_SSH_KEY). A plain letter after the keyword still does not (AGENT_MODEL_MAX_TOKENS is a number).
if printf '%s' "$cmd" | grep -Eq '(echo|print)[^|;&]*\$\{?[A-Za-z0-9_]*(PASSWORD|PASSWD|SECRET|TOKEN|_PASS|SSH_KEY|PRIVATE_KEY|API_KEY)([0-9_][A-Za-z0-9_]*)?([^A-Za-z0-9_]|$)'; then
  deny "a secret-looking variable would be echoed"
fi

# 2b. echo/printf/print of an INDIRECT expansion (zsh ${(P)name}, bash ${!name}): the name of the variable printed is
#     only known when the command runs, so it cannot be judged here (E044). Bash's ${!array[@]} (array keys) is
#     not matched.
if printf '%s' "$cmd" | grep -Eq '(echo|print)[^|;&]*\$\{(\([^)]*P[^)]*\)|![A-Za-z_][A-Za-z0-9_]*\})'; then
  deny "an indirectly named variable would be echoed (its name is only known at run time); do this in a script"
fi

# 3. Shell tracing while a .env file is loaded would echo every value.
if printf '%s' "$cmd" | grep -Eq '\.env([^[:alnum:]_]|$)' && printf '%s' "$cmd" | grep -Eq '(set[[:space:]]+-[a-z]*x|(bash|zsh|sh)[[:space:]]+-[a-z]*x)'; then
  deny "shell tracing (-x) would echo values loaded from a .env file"
fi

exit 0
