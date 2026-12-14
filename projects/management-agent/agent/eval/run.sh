#!/bin/zsh
# run.sh: run the behaviour-regression harness (eval/run.ts, Wave 1.4) with this site's SITE_* values and the two
# tokens it needs, loaded from the Keychain into THIS process's environment only (and so into the node child's); they
# are never printed, written to a file or passed as arguments.
#
# Usage: zsh projects/management-agent/agent/eval/run.sh --cases <dir> --labels <file> --model <id> [--out <dir>] [--only id,id] [--resume] [--max N] [--runs N] [--sealed] [--fresh] [--until HH:MM] [--epoch YYYY-MM-DD] [--memory <copy of entries.jsonl>]
#   RSI R0 (see run.ts's header): --runs N makes a block of N runs per case (default 1; the nightly job uses 5) and lines
#   accumulate across invocations (night 1 runs 1-5, night 2 runs 6-10); --sealed adds ~/.local/share/vmh000-xcpng/eval/cases/sealed
#   (their results stay in <out>/sealed/); --until HH:MM (24-hour, local) stops cleanly before the next case (exit 6, no summary:
#   the next run fills the block); --epoch defaults to the active epoch; --fresh drops the lines of the cases about to run and
#   runs them again (the quick `--only x` rerun). --resume finishes a started block, else starts the next. Exit codes: 0 summary written, 2 cases left
#   unscored, 3 or 5 agent busy or unreadable, 6 --until reached, 64 and 65 bad arguments or inputs.
#   --out defaults to ~/.local/share/vmh000-xcpng/eval/results. --cases and --labels may be repeated.
#   --memory: a COPY of the broker's memory/entries.jsonl (never the live file; `cp ~/.local/share/vmh000-xcpng/memory/entries.jsonl <scratch>`):
#   every case then runs twice, memory section "none matching" vs. the entries current at its recorded time (summary
#   `<base>.memory-summary.json` with with_memory / without_memory). It does not replace the ordinary baseline run.
#   The tracked seed cases (agent/eval/seed) and their labels (seed/labels/labels.json) are ALWAYS added, so every
#   run covers the same case set and the gate can compare it (run.ts refuses a case id found twice). The seed labels
#   come first: a labels file of the caller's wins for an id.
#   The model settings (context, longest reply, compaction) come from model.conf through model.sh, exactly as up.sh
#   passes them to the live agent (compose.yaml maps AGENT_MODEL_CONTEXT to MODEL_CONTEXT and so on), so a case
#   compacts in the eval when it would compact live.
#
# Refuses (exit 1) when the eval folder ~/.local/share/vmh000-xcpng/eval exists with a mode other than 700: cases,
# answers and results hold site data. A missing folder is created with mode 700.
# Needs the agent running (the runner waits while it is busy) and the agent LLM's token proxy up.
emulate -L zsh

here=${0:A:h}
agent_dir=${here:h}

# SITE_* for INSTRUCTIONS (site.ts refuses to load without them). site.sh sets them unexported: export the six site.ts reads.
source $agent_dir/../../xcpng-migration/scripts/site.sh || exit 1
export SITE_HOST_NAME SITE_DOM0 SITE_XO SITE_AGW SITE_LAN_PREFIX SITE_SBX_PREFIX

# The live agent's model settings: model.sh validates model.conf (and exits on a bad value) like up.sh does.
source $agent_dir/model.sh || exit 1
export MODEL_CONTEXT=$AGENT_MODEL_CONTEXT MODEL_MAX_TOKENS=$AGENT_MODEL_MAX_TOKENS
export COMPACT_RESERVE=$AGENT_COMPACT_RESERVE COMPACT_BACKGROUND=$AGENT_COMPACT_BACKGROUND COMPACT_KEEP_RECENT=$AGENT_COMPACT_KEEP_RECENT

eval_dir=$HOME/.local/share/vmh000-xcpng/eval
if [[ -e $eval_dir ]]; then
  # stat -f %Lp: the permission bits in octal (macOS stat).
  mode=$(/usr/bin/stat -f %Lp $eval_dir)
  if [[ $mode != 700 ]]; then
    print -u2 "run.sh: $eval_dir has mode $mode, not 700: refusing (chmod 700 it after checking who can read it)"
    exit 1
  fi
else
  mkdir -p -m 700 $eval_dir
fi

# Default results folder unless the caller gave --out; the seed cases and labels always (seed labels before the caller's).
args=(--labels $here/seed/labels/labels.json "$@" --cases $here/seed)
(( ${args[(I)--out]} )) || args+=(--out $eval_dir/results)

# The tokens: through secrets.sh's loader only (never a value-printing Keychain read here).
source $agent_dir/../../xcpng-migration/scripts/secrets.sh
secret_load AGENT_LLM_TOKEN AGENT_API_TOKEN || exit 1

# Defence in depth: the model proxy's ADMIN token must never reach the runner, should a caller's shell have it
# exported (secrets.sh's secret_load exports what it loads; set-model.sh loads it but does not call this script).
unset AGENT_LLM_ADMIN_TOKEN
umask 077
exec node $here/run.ts "${args[@]}"
