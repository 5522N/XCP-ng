#!/bin/zsh
# make-token.sh: create (or with --rotate, replace) a 48-character bearer token in the macOS Keychain
# (service vmh000-xcpng), through the vmh000 scripts/secrets.sh helpers. The value is generated and
# stored without ever being printed.
#   BROKER_TOKEN     the broker's token (default): read by the broker at start and given to the agent
#                    container as a Docker secret
#   AGENT_API_TOKEN  the agent API's token: given to the container, and read by agent/cli.ts on the Mac
#   AGENT_LLM_TOKEN  the LLM proxy's AGENT token (F23, 2026-12-02): given to the agent container as a Docker secret
#                    (llm_token); the proxy holds only its SHA-256 (llm/llm-token-hashes.sh)
#   AGENT_LLM_ADMIN_TOKEN  the LLM proxy's ADMIN token (F23): model management on the Mac (agent/set-model.sh,
#                    llm/ollama-agent.sh); never given to the container
# After a rotation restart what uses it:
#   launchctl kickstart -k gui/$(id -u)/local.vmh000.agent-broker      (BROKER_TOKEN)
#   zsh projects/management-agent/llm/llm-token-hashes.sh, then sudo zsh projects/management-agent/llm/install-llm-isolation.sh
#                                       (AGENT_LLM_TOKEN or AGENT_LLM_ADMIN_TOKEN: the proxy's digests, then its restart)
#   zsh projects/management-agent/agent/up.sh --force-recreate             (all three: Compose does not notice a changed
#                                       secret, so a plain up.sh leaves the old container and token running: 401s)
# Usage: make-token.sh [NAME] [--rotate]
set -u
source ${0:A:h}/../../xcpng-migration/scripts/secrets.sh
name=BROKER_TOKEN rotate=0
for a in "$@"; do case $a in --rotate) rotate=1 ;; BROKER_TOKEN|AGENT_API_TOKEN|AGENT_LLM_TOKEN|AGENT_LLM_ADMIN_TOKEN) name=$a ;; *) echo "unknown argument $a"; exit 2 ;; esac; done
if secret_get $name >/dev/null && (( ! rotate )); then
  echo "$name already exists; use --rotate to replace it"; exit 0
fi
# 48 characters of letters and digits (secret_new gives 40; two calls joined and cut).
print -rn -- "$(secret_new)$(secret_new)" | cut -c1-48 | tr -d '\n' | secret_put $name && echo "$name stored (48 characters, not shown)"
