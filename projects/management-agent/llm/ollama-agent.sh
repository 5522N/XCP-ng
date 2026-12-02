#!/bin/zsh
# ollama-agent.sh: model management on the agent's Ollama, through its token proxy with the ADMIN token (finding F23).
# Since F23 the agent's Ollama (127.0.0.1:11436) accepts connections only from the proxy's own account (pf), and the plain
# `ollama` command cannot send a token, so use this instead:
#   zsh projects/management-agent/llm/ollama-agent.sh list               installed models
#   zsh projects/management-agent/llm/ollama-agent.sh pull <model>       download a model into the agent's own store
#   zsh projects/management-agent/llm/ollama-agent.sh rm <model>         delete a model from the agent's own store
# The admin token (Keychain AGENT_LLM_ADMIN_TOKEN) is loaded by secret_load and handed to curl as a config file through
# process substitution (print is a zsh builtin: the value is on no command line and never printed).
set -eu
here=${0:A:h}
LLM=http://127.0.0.1:11435
source $here/../../xcpng-migration/scripts/secrets.sh
secret_load AGENT_LLM_ADMIN_TOKEN || { print -u2 "ollama-agent: no AGENT_LLM_ADMIN_TOKEN in the Keychain (broker/make-token.sh AGENT_LLM_ADMIN_TOKEN)"; exit 1; }
llm() { curl -K <(print -r -- "header = \"Authorization: Bearer $AGENT_LLM_ADMIN_TOKEN\"") "$@"; }
# The model name is put into JSON by python, never pasted by hand.
body() { /usr/bin/python3 -I -c 'import json,sys; print(json.dumps({"model": sys.argv[1]}))' "$1"; }
case ${1-} in
  list) llm -fsS --max-time 10 $LLM/api/tags | /usr/bin/python3 -I -c 'import json,sys; [print(m["name"]) for m in json.load(sys.stdin)["models"]]' ;;
  pull) [[ -n ${2-} ]] || { print -u2 "usage: ollama-agent.sh pull <model>"; exit 2; }
        body $2 | llm -fsS -N --max-time 7200 $LLM/api/pull -d @- | /usr/bin/python3 -I -c '
import json, sys
last = ""
for line in sys.stdin:
    s = json.loads(line).get("status", "")
    if s != last: print(s); last = s' ;;
  rm)   [[ -n ${2-} ]] || { print -u2 "usage: ollama-agent.sh rm <model>"; exit 2; }
        body $2 | llm -fsS --max-time 60 -X DELETE $LLM/api/delete -d @- && print "removed $2" ;;
  *)    print -u2 "usage: ollama-agent.sh list | pull <model> | rm <model>"; exit 2 ;;
esac
