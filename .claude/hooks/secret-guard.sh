#!/bin/bash
# secret-guard.sh: Claude Code PreToolUse hook (Bash) for the xcp-ng-manager repo (moved from scratchpad 2026-11-30).
#
# Purpose: stop a Bash command from PRINTING a bare secret value, because anything a tool prints is
# sent to Anthropic as conversation context. Added 2026-11-29 for the vmh000 migration, whose
# passwords live only in the macOS login Keychain (service vmh000-xcpng; the old .env was deleted 2026-11-29).
#
# It complements the global claude-mods `secret-shield` mod, which already refuses .env reads,
# printenv/bare env, `security … -w` printed directly, and redacts `NAME_PASSWORD=value` shapes in
# every tool result. What that redactor cannot see is a value printed on its own with no telling
# name beside it, for example `echo "$WIN_GUEST_PASSWORD"` or `echo "$(security … -w)"`.
# This hook blocks exactly those patterns. It is a safety net for mistakes, not a sandbox: scripts
# on disk may still read secrets (that is how they are meant to be used).
#
# Input:  the PreToolUse JSON on stdin (.tool_input.command).
# Output: nothing (allow), or a JSON permissionDecision "deny" with the reason.

cmd=$(jq -r '.tool_input.command // empty')
[ -z "$cmd" ] && exit 0

deny() {
  jq -n --arg r "secret-guard: $1. A bare secret in tool output reaches Anthropic and the redactor cannot recognise it. Pass the value straight to the program that needs it (stdin, env var, askpass, curl -K -)." \
    '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
  exit 0
}

# 1. echo/printf of a captured Keychain secret, unless it is piped into curl's config reader (curl -K -).
if printf '%s' "$cmd" | grep -Eq '(echo|printf)[^|;&]*\$\([[:space:]]*security[[:space:]]+find-(generic|internet)-password'; then
  printf '%s' "$cmd" | grep -Eq '\|[[:space:]]*curl[^|;&]*[[:space:]]-K[[:space:]]+-' || deny "a Keychain password would be echoed"
fi

# 2. echo/printf of variables whose names look secret (WIN_GUEST_PASSWORD, XO_TOKEN, …).
if printf '%s' "$cmd" | grep -Eq '(echo|printf)[^|;&]*\$\{?[A-Za-z_]*(PASSWORD|PASSWD|SECRET|TOKEN|_PASS)([^A-Za-z0-9_]|$)'; then
  deny "a secret-looking variable would be echoed"
fi

# 3. Shell tracing while a .env file is loaded would echo every value.
if printf '%s' "$cmd" | grep -Eq '\.env([^[:alnum:]_]|$)' && printf '%s' "$cmd" | grep -Eq '(set[[:space:]]+-[a-z]*x|(bash|zsh|sh)[[:space:]]+-[a-z]*x)'; then
  deny "shell tracing (-x) would echo values loaded from a .env file"
fi

exit 0
