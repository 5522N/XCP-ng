#!/bin/zsh
# run.sh: run the behaviour-regression harness (eval/run.ts, Wave 1.4) with this site's SITE_* values and the two
# tokens it needs, loaded from the Keychain into THIS process's environment only (and so into the node child's); they
# are never printed, written to a file or passed as arguments.
#
# Usage: zsh projects/management-agent/agent/eval/run.sh --cases <dir> --labels <file> --model <id> [--out <dir>] [--only id,id] [--resume] [--max N]
#   --out defaults to ~/.local/share/vmh000-xcpng/eval/results.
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

# Default results folder unless the caller gave --out.
args=("$@")
(( ${args[(I)--out]} )) || args+=(--out $eval_dir/results)

# The tokens: through secrets.sh's loader only (never a value-printing Keychain read here).
source $agent_dir/../../xcpng-migration/scripts/secrets.sh
secret_load AGENT_LLM_TOKEN AGENT_API_TOKEN || exit 1

# The model proxy's ADMIN token (exported by set-model.sh, which calls this script) must not reach the runner.
unset AGENT_LLM_ADMIN_TOKEN
umask 077
exec node $here/run.ts "${args[@]}"
