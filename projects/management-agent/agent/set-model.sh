#!/bin/zsh
# set-model.sh: change the LLM the management agent uses, without touching code (owner's request, 2026-11-30).
#
# Usage:
#   zsh set-model.sh                     show the current setting and the models installed in the agent's Ollama
#   zsh set-model.sh <model> [context]   switch to <model> (and optionally a context window in tokens)
#
# What a switch does, in order (it stops at the first failure; a failure in steps 1-3 leaves model.conf as it was):
#   1. checks that the agent's Ollama (through its token proxy since F23) has <model> installed and that the model can call
#      tools (the agent works only through tools), and that the context the agent will use (the one asked for,
#      or else the one model.conf already sets) fits the model's maximum;
#   2. loads the model in Ollama with a one-word request, so the first duty does not wait for a cold load
#      (the instance keeps one model loaded, forever: the previous one is unloaded);
#   3. writes model.conf (keeping its comments and other keys; a fresh one starts from model.conf.example);
#   4. restarts the agent container through up.sh (every conversation is re-pointed at the new model at start);
#   5. confirms the agent reports the new model. A failure in steps 4-5 leaves model.conf on the new model (the
#      message says so).
# Since 2026-12-01 (E051) the load comes BEFORE model.conf is replaced: a model that did not load used to stay
# in model.conf, and the next up.sh for any other reason switched the agent to it.
# Installing a model is not done here: `zsh ../llm/ollama-agent.sh pull <model>` first.
# F23 (2026-12-02): the agent's Ollama is reachable only through its token proxy (llm/llm-proxy.ts, 127.0.0.1:11435);
# this script uses the ADMIN token (Keychain AGENT_LLM_ADMIN_TOKEN), which the proxy lets through to /api/tags,
# /api/show and the load. The token is loaded by secret_load and handed to curl as a config file through process
# substitution (print is a zsh builtin: the value is on no command line and never printed), and unset before up.sh.
set -eu
here=${0:A:h}
LLM=http://127.0.0.1:11435
# SITE_* for the eval gate's prompt version (agent/eval/prompt-version.ts loads INSTRUCTIONS, which embeds them; site.ts
# refuses to load without them). site.sh sets them unexported and reads unset keys safely (${(P)k-}), so it is fine
# under set -eu; export the six site.ts reads, as up.sh and eval/run.sh do. Outside the marked gate block on purpose:
# the stub test sources that block alone.
source $here/../../xcpng-migration/scripts/site.sh || exit 1
export SITE_HOST_NAME SITE_DOM0 SITE_XO SITE_AGW SITE_LAN_PREFIX SITE_SBX_PREFIX
source $here/../../xcpng-migration/scripts/secrets.sh
secret_load AGENT_LLM_ADMIN_TOKEN || { print -u2 "set-model: no AGENT_LLM_ADMIN_TOKEN in the Keychain (broker/make-token.sh AGENT_LLM_ADMIN_TOKEN)"; exit 1; }
# secret_load exports what it loads; no child process needs the admin token in its environment (cli.ts, the python
# helpers, log-append.py, model.sh's subshells, node), so keep it a plain shell variable. llm() still reads it: the
# process substitution below is a subshell, which sees unexported variables, and curl gets it only through -K.
# The eval gate's `env -u` stays as defence in depth.
typeset +x AGENT_LLM_ADMIN_TOKEN
llm() { curl -K <(print -r -- "header = \"Authorization: Bearer $AGENT_LLM_ADMIN_TOKEN\"") "$@"; }
conf=$here/model.conf
# The model the RUNNING agent reports (its status route needs the API token, so ask through cli.ts, which
# holds it; nothing is printed but the model name).
running_model() {
  node $here/cli.ts status 2>/dev/null | /usr/bin/python3 -I -c 'import json,sys; print(json.load(sys.stdin)["model"])' 2>/dev/null
}

# The agent's Ollama must answer before anything else.
tags=$(llm -fsS --max-time 10 $LLM/api/tags) || { print -u2 "set-model: the agent's Ollama ($LLM) does not answer"; exit 1; }
installed=(${(f)"$(print -r -- $tags | /usr/bin/python3 -I -c 'import json,sys; [print(m["name"]) for m in json.load(sys.stdin)["models"]]')"})

if (( $# == 0 )); then
  source $here/model.sh || exit 1
  print "current: $AGENT_MODEL (context $AGENT_MODEL_CONTEXT, max reply $AGENT_MODEL_MAX_TOKENS) from ${AGENT_MODEL_CONF_FILE:t}"
  print "running agent reports: $(running_model || print '?')"
  print "installed in the agent's Ollama:"; print -l -- "  "${^installed}
  exit 0
fi

model=$1 ctx=${2-}
(( ${installed[(Ie)$model]} )) || { print -u2 "set-model: $model is not installed in the agent's Ollama (pull it with: zsh ${here:h}/llm/ollama-agent.sh pull $model)"; exit 1; }

# Capabilities and maximum context, from Ollama's own description of the model (JSON built by python, so the
# model name is never pasted into JSON by hand).
info=$(/usr/bin/python3 -I -c 'import json,sys; print(json.dumps({"model": sys.argv[1]}))' $model | llm -fsS --max-time 30 $LLM/api/show -d @-) \
  || { print -u2 "set-model: Ollama could not describe $model"; exit 1; }
# Two lines: the capabilities joined by "," (a name containing a space stays on line 1), then the maximum context
# as a whole number (0 when Ollama gives none). Before 2026-12-01 (E050) both shared one space-separated line, so
# a space in a capability name spilled into the context, and a failed parse looked like "cannot call tools".
parsed=$(print -r -- $info | /usr/bin/python3 -I -c '
import json, sys
d = json.load(sys.stdin)
mi = d.get("model_info", {})
ctx = next((v for k, v in mi.items() if k.endswith(".context_length")), 0)
print(",".join(str(c).replace("\n", " ") for c in d.get("capabilities") or []) or "-")
print(int(ctx))') || { print -u2 "set-model: could not read the capabilities and context of $model from Ollama's reply"; exit 1; }
caps=${parsed%%$'\n'*} maxctx=${parsed#*$'\n'}
[[ $maxctx =~ '^[0-9]+$' ]] || { print -u2 "set-model: Ollama gave no usable maximum context for $model"; exit 1; }
[[ ,$caps, == *,tools,* ]] || { print -u2 "set-model: $model cannot call tools (capabilities: $caps): the agent needs tools"; exit 1; }
if [[ -n $ctx ]]; then
  [[ $ctx =~ '^[0-9]+$' ]] || { print -u2 "set-model: context must be a number of tokens"; exit 1; }
  (( maxctx == 0 || ctx <= maxctx )) || { print -u2 "set-model: $model allows at most $maxctx tokens of context"; exit 1; }
fi

# Write model.conf: replace the keys in place (comments kept), add them when missing. Validated by model.sh
# against a temporary copy BEFORE it replaces the real file.
[[ -e $conf ]] || \cp -f $here/model.conf.example $conf
tmp=$conf.new.$$
# The new setting waits in $tmp through the model load (up to 600 s): an interruption must not leave it in agent/
# (review finding 7). A signal ends the script; model.conf itself is replaced only after the load.
trap '\rm -f -- $tmp; exit 130' INT; trap '\rm -f -- $tmp; exit 143' TERM; trap '\rm -f -- $tmp; exit 129' HUP
/usr/bin/python3 -I - $conf $tmp $model "$ctx" <<'PYEOF'
import re, sys
src, dst, model, ctx = sys.argv[1:5]
lines = open(src, encoding="utf-8").read().splitlines()
want = {"AGENT_MODEL": model}
if ctx:
    want["AGENT_MODEL_CONTEXT"] = ctx
seen = set()
for i, line in enumerate(lines):
    m = re.match(r"^(AGENT_MODEL[A-Z0-9_]*)=", line)
    if m and m.group(1) in want:
        lines[i] = f"{m.group(1)}={want[m.group(1)]}"; seen.add(m.group(1))
lines += [f"{k}={v}" for k, v in want.items() if k not in seen]
open(dst, "w", encoding="utf-8").write("\n".join(lines) + "\n")
PYEOF
# The new setting is validated by model.sh in a subshell, which also gives the context the agent WILL use (the one
# asked for, or the one model.conf already sets, or model.sh's default); that must fit the model's maximum too
# (E051: without a context argument the existing one was never compared).
if ! eff=$(unset AGENT_MODEL AGENT_MODEL_CONTEXT AGENT_MODEL_MAX_TOKENS AGENT_LOGSWEEP_ALERTS AGENT_LOGSWEEP_WIN_ALERTS AGENT_INVENTORY_ALERTS; MODEL_CONF=$tmp source $here/model.sh && print -r -- $AGENT_MODEL_CONTEXT); then
  \rm -f -- $tmp; print -u2 "set-model: the new setting is not valid; model.conf unchanged"; exit 1
fi
if ! (( maxctx == 0 || eff <= maxctx )); then
  \rm -f -- $tmp
  print -u2 "set-model: the context window would be $eff tokens, but $model allows at most $maxctx; give a smaller context as the second argument; model.conf unchanged"
  exit 1
fi

# Eval gate (Wave 1.4, Task 5): the candidate must not score below the current model on the agent's own recorded
# investigations (reviewed cases only, at the CURRENT prompt version) nor make more ungrounded claims; see
# agent/eval/gate.ts. It runs BEFORE the model is loaded, so a refused model is never loaded or pinned, and
# model.conf stays as it was. No eval data means no switch, unless the owner overrides with SETMODEL_SKIP_EVAL=1
# (exactly 1), which is printed and appended to the project LOG.md. SETMODEL_RESULTS_DIR and SETMODEL_LOG exist
# for the stub test (tests/eval-gate-test.ts), which cuts this block out between its markers and sources it alone.
# Both node children run with AGENT_LLM_ADMIN_TOKEN removed from their environment (secret_load above exported it; it
# is unset for good only before up.sh): the eval code never needs the proxy's admin token. A context-only change of
# the current model also passes through here: the gate then compares the model's eval with itself, so it needs a
# complete eval of that model at the current prompt version (conservative, accepted 2026-12-11).
# BEGIN eval gate
eval_gate() {
  local cur=$1 cand=$2 resdir=${SETMODEL_RESULTS_DIR:-$HOME/.local/share/vmh000-xcpng/eval/results} pv gout gcode
  if [[ ${SETMODEL_SKIP_EVAL-} == 1 ]]; then
    print -u2 "set-model: eval gate skipped by SETMODEL_SKIP_EVAL=1"
    print -r -- "**$(date +%H:%M) Eval gate skipped** (set-model.sh): eval gate skipped by SETMODEL_SKIP_EVAL=1 (switching ${cur:-?} to ${cand//[^[:print:]]/ })" \
      | /usr/bin/python3 -I $here/../../xcpng-migration/scripts/log-append.py ${SETMODEL_LOG:-$here/../../xcpng-migration/LOG.md} $(date +%F) \
      || print -u2 "set-model: could not append the skip to LOG.md (carrying on: the override was explicit)"
    return 0
  fi
  # The prompt version comes from the eval harness itself; a missing helper means the harness is not installed.
  if [[ ! -f $here/eval/prompt-version.ts ]] || ! pv=$(env -u AGENT_LLM_ADMIN_TOKEN node $here/eval/prompt-version.ts 2>/dev/null) || [[ -z $pv ]]; then
    print -u2 "set-model: no eval available (agent/eval/prompt-version.ts missing or failing): run agent/eval/run.sh first, or set SETMODEL_SKIP_EVAL=1 to override (logged)"
    return 4
  fi
  gcode=0; gout=$(env -u AGENT_LLM_ADMIN_TOKEN node $here/eval/gate.ts $resdir "$cur" "$cand" $pv 2>&1) || gcode=$?
  if (( gcode != 0 )); then
    print -u2 "set-model: refused by the eval gate: $gout (override with SETMODEL_SKIP_EVAL=1, logged)"
    return $gcode
  fi
  print "set-model: $gout"
}
# END eval gate
cur_model=$(unset AGENT_MODEL AGENT_MODEL_CONTEXT AGENT_MODEL_MAX_TOKENS AGENT_LOGSWEEP_ALERTS AGENT_LOGSWEEP_WIN_ALERTS AGENT_INVENTORY_ALERTS; source $here/model.sh >/dev/null 2>&1 && print -r -- $AGENT_MODEL) || cur_model=
eval_gate "$cur_model" $model || { \rm -f -- $tmp; exit 1; }

# Load the model BEFORE model.conf changes (a short request; the first load of a large model can take minutes).
print "set-model: loading $model in the agent's Ollama…"
if ! /usr/bin/python3 -I -c 'import json,sys; print(json.dumps({"model": sys.argv[1], "prompt": "ok", "stream": False, "options": {"num_predict": 1}}))' $model \
  | llm -fsS --max-time 600 $LLM/api/generate -d @- >/dev/null; then
  \rm -f -- $tmp; print -u2 "set-model: $model did not load; model.conf unchanged"; exit 1
fi
# F23 (rv-agent's answer, 2026-12-02): pin the model's files (the sha256 of its manifest in the agent's own store), so
# that after a fail-closed stop ollama-guarded.sh serves again only if this model is still byte-for-byte the same.
# Which store: OLLAMA_AGENT_MODELS when set; otherwise the OLLAMA_MODELS of the RUNNING job local.vmh000.agent-llm (so
# it is right both before F23's install, when today's plist sets none, and after it, when it sets ~/.ollama-agent/models);
# otherwise Ollama's default ~/.ollama/models: the job sets none, or launchctl could not be read (team lead, 2026-12-03:
# F23 is deployed last). Never an empty path: the result must be an existing folder, or set-model stops here.
pin_models=${OLLAMA_AGENT_MODELS-}
if [[ -z $pin_models ]]; then
  pin_models=$(launchctl print gui/$(id -u)/local.vmh000.agent-llm 2>/dev/null \
    | /usr/bin/awk -F'=> ' '/^[[:space:]]*OLLAMA_MODELS =>/ { sub(/[[:space:]]+$/, "", $2); print $2; exit }')
  [[ -n $pin_models ]] || pin_models=$HOME/.ollama/models
fi
[[ -n $pin_models && -d $pin_models/manifests ]] || {
  \rm -f -- $tmp; print -u2 "set-model: the agent's model store '${pin_models}' has no manifests folder (set OLLAMA_AGENT_MODELS); model.conf unchanged"; exit 1; }
if ! /usr/bin/python3 -I ${here:h}/llm/model-digest.py record $pin_models $model $HOME/.local/share/vmh000-xcpng/agent-llm-model.json; then
  \rm -f -- $tmp; print -u2 "set-model: could not pin the digest of $model in $pin_models; model.conf unchanged"; exit 1
fi
\mv -f -- $tmp $conf
print "set-model: model.conf now sets $model"

# Restart the agent with the new setting (unset so model.conf, not this shell, decides).
unset AGENT_MODEL AGENT_MODEL_CONTEXT AGENT_MODEL_MAX_TOKENS AGENT_LOGSWEEP_ALERTS AGENT_LOGSWEEP_WIN_ALERTS AGENT_INVENTORY_ALERTS AGENT_LLM_ADMIN_TOKEN
zsh $here/up.sh --force-recreate
now=$(running_model || true)
[[ $now == $model ]] || { print -u2 "set-model: the agent reports '$now', not $model (model.conf already names $model)"; exit 1; }
print "set-model: the agent now uses $model"
