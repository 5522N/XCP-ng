#!/bin/zsh
# xo-backup.sh: run xo-vm/xo-backup.mjs on the XO VM with the agent token from the Keychain.
# Usage: xo-backup.sh setup | run vm | run metadata | list | restore <vm-uuid>
# The token goes in the JSON on stdin (built by jq from an environment variable), never on a command
# line; the script is copied into a private mktemp folder on the XO VM for the run and removed afterwards
# (xo-node.sh; review note n3 on F2, 2026-12-02: a fixed /tmp path could be planted by another local account).
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
source $here/xo-node.sh
secret_load XO_AGENT_TOKEN || exit 1
K=~/.ssh/vmh000_xcpng_ed25519
action=${1:?usage: xo-backup.sh setup|run <vm|metadata>|list|restore <vm-uuid>}
case $action in
  run)     json=$(jq -n --arg j "${2:?vm or metadata}" '{token: env.XO_AGENT_TOKEN, action: "run", job: $j}') ;;
  restore) json=$(jq -n --arg v "${2:?vm uuid}" '{token: env.XO_AGENT_TOKEN, action: "restore", vmUuid: $v}') ;;
  # setup also passes the guests the nightly VM job covers (SITE_GUESTS in site.conf).
  *)       json=$(jq -n --arg a $action --arg g "$SITE_GUESTS" '{token: env.XO_AGENT_TOKEN, action: $a, guests: ($g | split(" ") | map(select(. != "")))}') ;;
esac
print -r -- "$json" | xo_node $here/../xo-vm/xo-backup.mjs
