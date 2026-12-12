#!/bin/zsh
# model.sh: load the agent's LLM settings from model.conf (beside this file) into AGENT_MODEL* shell variables.
#
# Use (in a zsh script, before the first use of any AGENT_MODEL* variable):
#     source ${0:A:h}/model.sh || exit 1
#
# Why: since 2026-11-30 the model the agent talks to is configuration, not code (owner's request): change it
# with `zsh set-model.sh <model>` (checks the model, writes model.conf, restarts the agent), or edit model.conf
# and run `zsh up.sh`. model.conf is local (git-ignored); model.conf.example (tracked) documents every key and
# is used when model.conf does not exist (a fresh clone).
#
# Behaviour (the same rules as scripts/site.sh):
#   - The file is found from THIS file's location, never from the current directory. MODEL_CONF overrides it.
#   - A variable already set and non-empty in the environment wins over the file (one-off tests:
#     `AGENT_MODEL=other:tag zsh up.sh`).
#   - It fails LOUDLY (stderr, status 1) on a malformed line or a missing or malformed value, so the container is
#     never started with an empty model name.
#   - The file is parsed line by line, never `source`d: nothing in it is executed.
#   - Sets AGENT_MODEL_CONF_FILE to the file it read, so callers can say which one was used.

() {
  emulate -L zsh
  local f=${MODEL_CONF:-$1/model.conf} line k v
  [[ -z ${MODEL_CONF-} && ! -e $f ]] && f=$1/model.conf.example     # fresh clone: the tracked defaults
  if [[ ! -r $f ]]; then
    print -u2 "model.sh: $f not found or unreadable"
    return 1
  fi
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ '^[[:space:]]*(#|$)' ]] && continue          # comment or blank line
    # Keys: AGENT_MODEL*, AGENT_COMPACT*, AGENT_LOGSWEEP*, (phase 9) AGENT_INVENTORY* and (Wave 1 speed task 2)
    # AGENT_IDLE_COMPACT* and (Wave 1 speed task 4b) AGENT_INCIDENTS and (roadmap 2.3) AGENT_REPORTS and (roadmap 2.4)
    # AGENT_DIGEST; any other line is refused.
    if [[ ! $line =~ '^(AGENT_(MODEL|COMPACT|LOGSWEEP|INVENTORY|IDLE_COMPACT)[A-Z0-9_]*|AGENT_INCIDENTS|AGENT_REPORTS|AGENT_DIGEST)=(.*)$' ]]; then
      print -u2 "model.sh: malformed line in $f (want AGENT_MODEL...=value, AGENT_COMPACT...=value, AGENT_LOGSWEEP...=value, AGENT_INVENTORY...=value, AGENT_IDLE_COMPACT=value, AGENT_INCIDENTS=value, AGENT_REPORTS=value or AGENT_DIGEST=value): ${line[1,60]}"
      return 1
    fi
    k=$match[1] v=$match[3]
    [[ $v == \"*\" && ${#v} -ge 2 ]] && v=${v[2,-2]}          # optional surrounding double quotes
    [[ -n ${(P)k-} ]] || typeset -g "$k=$v"                   # the environment wins
  done < $f
  typeset -g AGENT_MODEL_CONF_FILE=$f

  # Defaults for the optional keys (they match the Ollama LaunchAgent's OLLAMA_CONTEXT_LENGTH and the
  # agent's previous built-in values).
  [[ -n ${AGENT_MODEL_CONTEXT-} ]] || typeset -g AGENT_MODEL_CONTEXT=65536
  [[ -n ${AGENT_MODEL_MAX_TOKENS-} ]] || typeset -g AGENT_MODEL_MAX_TOKENS=8192
  [[ -n ${AGENT_COMPACT_RESERVE-} ]] || typeset -g AGENT_COMPACT_RESERVE=12288
  [[ -n ${AGENT_COMPACT_BACKGROUND-} ]] || typeset -g AGENT_COMPACT_BACKGROUND=12288
  [[ -n ${AGENT_COMPACT_KEEP_RECENT-} ]] || typeset -g AGENT_COMPACT_KEEP_RECENT=20000
  [[ -n ${AGENT_LOGSWEEP_ALERTS-} ]] || typeset -g AGENT_LOGSWEEP_ALERTS=0
  [[ -n ${AGENT_LOGSWEEP_WIN_ALERTS-} ]] || typeset -g AGENT_LOGSWEEP_WIN_ALERTS=0
  [[ -n ${AGENT_INVENTORY_ALERTS-} ]] || typeset -g AGENT_INVENTORY_ALERTS=0
  [[ -n ${AGENT_IDLE_COMPACT-} ]] || typeset -g AGENT_IDLE_COMPACT=1
  [[ -n ${AGENT_IDLE_COMPACT_THRESHOLD-} ]] || typeset -g AGENT_IDLE_COMPACT_THRESHOLD=32768
  [[ -n ${AGENT_IDLE_COMPACT_IDLE_S-} ]] || typeset -g AGENT_IDLE_COMPACT_IDLE_S=300
  [[ -n ${AGENT_INCIDENTS-} ]] || typeset -g AGENT_INCIDENTS=observe
  [[ -n ${AGENT_REPORTS-} ]] || typeset -g AGENT_REPORTS=observe
  [[ -n ${AGENT_DIGEST-} ]] || typeset -g AGENT_DIGEST=on

  # An Ollama model name: name[:tag], optionally namespace/name; letters, digits, . _ - only.
  if [[ ! ${AGENT_MODEL-} =~ '^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9._-]+)?(:[A-Za-z0-9._-]+)?$' ]]; then
    print -u2 "model.sh: AGENT_MODEL in $f is missing or not an Ollama model name: '${AGENT_MODEL-}'"
    return 1
  fi
  # Context window: what the agent lets a conversation grow to before pi-durable compacts it. The MLX runner
  # does not enforce OLLAMA_CONTEXT_LENGTH, so this is the real bound (main.ts). 4 Ki to 1 Mi tokens.
  if [[ ! $AGENT_MODEL_CONTEXT =~ '^[0-9]{4,7}$' ]] || (( AGENT_MODEL_CONTEXT < 4096 || AGENT_MODEL_CONTEXT > 1048576 )); then
    print -u2 "model.sh: AGENT_MODEL_CONTEXT in $f must be a number from 4096 to 1048576: '$AGENT_MODEL_CONTEXT'"
    return 1
  fi
  # Longest single reply. 256 to 65536 tokens, and below the context window.
  if [[ ! $AGENT_MODEL_MAX_TOKENS =~ '^[0-9]{3,5}$' ]] || (( AGENT_MODEL_MAX_TOKENS < 256 || AGENT_MODEL_MAX_TOKENS > 65536 || AGENT_MODEL_MAX_TOKENS >= AGENT_MODEL_CONTEXT )); then
    print -u2 "model.sh: AGENT_MODEL_MAX_TOKENS in $f must be 256 to 65536 and below the context window: '$AGENT_MODEL_MAX_TOKENS'"
    return 1
  fi
  # Compaction thresholds (src/compaction.ts holds the same rules): whole numbers; reserve >= the longest reply so an
  # answer always fits; background >= 0 (0 = off); reserve + background below the context; keep-recent below the
  # blocking line (context - reserve). 10# forces base ten, so a leading zero is never read as octal.
  if [[ ! $AGENT_COMPACT_RESERVE =~ '^[0-9]{1,9}$' ]]; then
    print -u2 "model.sh: AGENT_COMPACT_RESERVE in $f must be a whole number of tokens: '$AGENT_COMPACT_RESERVE'"
    return 1
  fi
  if [[ ! $AGENT_COMPACT_BACKGROUND =~ '^[0-9]{1,9}$' ]]; then
    print -u2 "model.sh: AGENT_COMPACT_BACKGROUND in $f must be a whole number of tokens: '$AGENT_COMPACT_BACKGROUND'"
    return 1
  fi
  if [[ ! $AGENT_COMPACT_KEEP_RECENT =~ '^[0-9]{1,9}$' ]]; then
    print -u2 "model.sh: AGENT_COMPACT_KEEP_RECENT in $f must be a whole number of tokens: '$AGENT_COMPACT_KEEP_RECENT'"
    return 1
  fi
  if (( 10#$AGENT_COMPACT_RESERVE < AGENT_MODEL_MAX_TOKENS )); then
    print -u2 "model.sh: AGENT_COMPACT_RESERVE in $f ($AGENT_COMPACT_RESERVE) must be at least AGENT_MODEL_MAX_TOKENS ($AGENT_MODEL_MAX_TOKENS) so an answer always fits"
    return 1
  fi
  if (( 10#$AGENT_COMPACT_RESERVE + 10#$AGENT_COMPACT_BACKGROUND >= AGENT_MODEL_CONTEXT )); then
    print -u2 "model.sh: AGENT_COMPACT_RESERVE + AGENT_COMPACT_BACKGROUND in $f must be below AGENT_MODEL_CONTEXT ($AGENT_MODEL_CONTEXT)"
    return 1
  fi
  if (( 10#$AGENT_COMPACT_KEEP_RECENT >= AGENT_MODEL_CONTEXT - 10#$AGENT_COMPACT_RESERVE )); then
    print -u2 "model.sh: AGENT_COMPACT_KEEP_RECENT in $f must be below the blocking line (context - reserve)"
    return 1
  fi
  # Log sweep findings as alerts (1) or Watch-feed info only (0, observe mode: the default).
  if [[ $AGENT_LOGSWEEP_ALERTS != [01] ]]; then
    print -u2 "model.sh: AGENT_LOGSWEEP_ALERTS in $f must be 0 or 1: '$AGENT_LOGSWEEP_ALERTS'"
    return 1
  fi
  # Windows guests' event-log findings as alerts too (1), or Watch-feed info only (0: the default, their own observe mode).
  if [[ $AGENT_LOGSWEEP_WIN_ALERTS != [01] ]]; then
    print -u2 "model.sh: AGENT_LOGSWEEP_WIN_ALERTS in $f must be 0 or 1: '$AGENT_LOGSWEEP_WIN_ALERTS'"
    return 1
  fi
  # Inventory duty findings (phase 9) as alerts (1) or Watch-feed info only (0, observe mode: the default).
  if [[ $AGENT_INVENTORY_ALERTS != [01] ]]; then
    print -u2 "model.sh: AGENT_INVENTORY_ALERTS in $f must be 0 or 1: '$AGENT_INVENTORY_ALERTS'"
    return 1
  fi
  # Idle compaction (Wave 1 speed task 2; agent/src/compactor.ts): 1 = on (the default), 0 = off.
  if [[ $AGENT_IDLE_COMPACT != [01] ]]; then
    print -u2 "model.sh: AGENT_IDLE_COMPACT in $f must be 0 or 1: '$AGENT_IDLE_COMPACT'"
    return 1
  fi
  # Its threshold in tokens (the agent raises it to keep-recent + 4096 when lower, and says so) and its idle period in
  # seconds, 30 to 86400 (agent/src/compactor.ts resolveIdleCompact holds the same rules).
  if [[ ! $AGENT_IDLE_COMPACT_THRESHOLD =~ '^[0-9]{1,9}$' ]]; then
    print -u2 "model.sh: AGENT_IDLE_COMPACT_THRESHOLD in $f must be a whole number of tokens: '$AGENT_IDLE_COMPACT_THRESHOLD'"
    return 1
  fi
  if [[ ! $AGENT_IDLE_COMPACT_IDLE_S =~ '^[0-9]{1,9}$' ]] || (( 10#$AGENT_IDLE_COMPACT_IDLE_S < 30 || 10#$AGENT_IDLE_COMPACT_IDLE_S > 86400 )); then
    print -u2 "model.sh: AGENT_IDLE_COMPACT_IDLE_S in $f must be a whole number of seconds from 30 to 86400: '$AGENT_IDLE_COMPACT_IDLE_S'"
    return 1
  fi
  # Maintenance-aware incidents (Wave 1 speed task 4b; agent/src/incidents-wire.ts incidentMode holds the same rule):
  # observe (the default), on or off; anything else stops here, so a typo never quietly picks a mode.
  if [[ $AGENT_INCIDENTS != (observe|on|off) ]]; then
    print -u2 "model.sh: AGENT_INCIDENTS in $f must be observe, on or off: '$AGENT_INCIDENTS'"
    return 1
  fi
  # Incident reports (roadmap 2.3; agent/src/reports-wire.ts reportsMode): observe (the default), on or off. The container
  # would run an unknown value as observe; refusing it here means a typo is seen at up.sh instead.
  if [[ $AGENT_REPORTS != (observe|on|off) ]]; then
    print -u2 "model.sh: AGENT_REPORTS in $f must be observe, on or off: '$AGENT_REPORTS'"
    return 1
  fi
  # Daily and weekly digest (roadmap 2.4; agent/src/digest-wire.ts digestMode): on (the default) or off. The container
  # would run an unknown value as on; refusing it here means a typo is seen at up.sh instead.
  if [[ $AGENT_DIGEST != (on|off) ]]; then
    print -u2 "model.sh: AGENT_DIGEST in $f must be on or off: '$AGENT_DIGEST'"
    return 1
  fi
  return 0
} ${${(%):-%x}:A:h}
