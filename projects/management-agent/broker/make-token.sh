#!/bin/zsh
# make-token.sh: create (or with --rotate, replace) a 48-character bearer token in the macOS Keychain
# (service vmh000-xcpng), through the vmh000 scripts/secrets.sh helpers. The value is generated and
# stored without ever being printed.
#   BROKER_TOKEN     the broker's token (default): read by the broker at start and given to the agent
#                    container as a Docker secret
#   AGENT_API_TOKEN  the agent API's token: given to the container, and read by agent/cli.ts on the Mac
#   AGENT_LLM_TOKEN  the LLM proxy's token (F23, 2026-12-02): read by llm/llm-proxy.ts at start and given to the agent
#                    container as a Docker secret (llm_token)
# After a rotation restart what uses it:
#   launchctl kickstart -k gui/$(id -u)/local.vmh000.agent-broker      (BROKER_TOKEN)
#   launchctl kickstart -k gui/$(id -u)/local.vmh000.agent-llm-proxy  (AGENT_LLM_TOKEN)
#   zsh projects/management-agent/agent/up.sh --force-recreate             (all three: Compose does not notice a changed
#                                       secret, so a plain up.sh leaves the old container and token running: 401s)
# Usage: make-token.sh [NAME] [--rotate]
set -u
source ${0:A:h}/../../xcpng-migration/scripts/secrets.sh
name=BROKER_TOKEN rotate=0
for a in "$@"; do case $a in --rotate) rotate=1 ;; BROKER_TOKEN|AGENT_API_TOKEN|AGENT_LLM_TOKEN) name=$a ;; *) echo "unknown argument $a"; exit 2 ;; esac; done
if secret_get $name >/dev/null && (( ! rotate )); then
  echo "$name already exists; use --rotate to replace it"; exit 0
fi
# 48 characters of letters and digits (secret_new gives 40; two calls joined and cut).
print -rn -- "$(secret_new)$(secret_new)" | cut -c1-48 | tr -d '\n' | secret_put $name && echo "$name stored (48 characters, not shown)"
