#!/bin/zsh
# up.sh: build and (re)start the vmh000 agent container with its three secrets from the Keychain: the broker
# token (BROKER_TOKEN), the agent's API token (AGENT_API_TOKEN) and the sandbox SSH key (SANDBOX_SSH_KEY).
# The secrets are in this script's environment only while `docker compose up` runs; Compose copies the
# `environment:` secrets in compose.yaml into files under /run/secrets in the container (its writable
# layer, inside Docker Desktop's disk image; never a file in the home folder).
# Usage: up.sh [extra docker compose up arguments]   e.g. up.sh --force-recreate
set -eu
cd ${0:A:h}
source ../../xcpng-migration/scripts/site.sh || exit 1   # this site's addresses (site.conf), for compose.yaml
export SITE_HOST_NAME SITE_DOM0 SITE_XO SITE_AGW SITE_LAN_PREFIX SITE_SBX_PREFIX
source ./model.sh || exit 1   # the LLM to use (model.conf, or model.conf.example on a fresh clone; set-model.sh)
export AGENT_MODEL AGENT_MODEL_CONTEXT AGENT_MODEL_MAX_TOKENS AGENT_LOGSWEEP_ALERTS AGENT_INVENTORY_ALERTS
print "up.sh: model $AGENT_MODEL (context $AGENT_MODEL_CONTEXT) from ${AGENT_MODEL_CONF_FILE:t}"
source ../../xcpng-migration/scripts/secrets.sh
secret_load BROKER_TOKEN AGENT_API_TOKEN SANDBOX_SSH_KEY
# agent-gw's host key, as the Mac accepted it when new-vm.sh built the gateway (public, not a secret).
# The agent (sandbox.ts) keeps only lines that START with "$SITE_AGW ". In a HASHED known_hosts (HashKnownHosts)
# ssh-keygen -F prints field 1 as "|1|salt|hash", so nothing was kept and every sandbox_exec failed at the jump hop
# (E078): field 1 of each key line is therefore set to the address; comment ("#") and marker ("@") lines dropped.
export AGW_HOST_KEY="$(ssh-keygen -F $SITE_AGW -f ~/.ssh/known_hosts_vmh000 2>/dev/null | awk -v h=$SITE_AGW '/^[#@]/ { next } NF >= 3 { $1 = h; print }')"
docker compose up -d --build "$@"
unset BROKER_TOKEN AGENT_API_TOKEN SANDBOX_SSH_KEY
# Wait for the healthcheck rather than assuming it started.
for i in {1..30}; do
  st=$(docker inspect -f '{{.State.Health.Status}}' vmh000-agent 2>/dev/null || echo missing)
  [[ $st == healthy ]] && { echo "vmh000-agent healthy"; exit 0; }
  sleep 2
done
echo "vmh000-agent not healthy after 60 s (status: $st)"; docker logs --tail 20 vmh000-agent; exit 1
