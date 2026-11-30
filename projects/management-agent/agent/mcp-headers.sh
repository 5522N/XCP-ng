#!/bin/zsh
# mcp-headers.sh: Claude Code's headersHelper for the vmh000 agent's MCP endpoint (PLAN.md phase 6).
# Claude Code runs it when it connects and sends the printed headers with each request to
# http://localhost:8470/mcp. The token is read from the macOS Keychain (service vmh000-xcpng, item
# AGENT_API_TOKEN) at that moment, so it is never stored in Claude Code's configuration. It goes only to
# the agent on localhost. The value is printed to Claude Code (its stdout), never to a terminal or a log.
set -u
t=$(/usr/bin/security find-generic-password -s vmh000-xcpng -a AGENT_API_TOKEN -w ~/Library/Keychains/login.keychain-db 2>/dev/null) || exit 1
[[ $t =~ '^[A-Za-z0-9_.~+/=-]{32,}$' ]] || exit 1   # refuse anything that would need JSON escaping (or is too short)
print -r -- "{\"Authorization\": \"Bearer $t\"}"
