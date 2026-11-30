#!/bin/zsh
# xo-backup.sh: run xo-vm/xo-backup.mjs on the XO VM with the agent token from the Keychain.
# Usage: xo-backup.sh setup | run vm | run metadata | list | restore <vm-uuid>
# The token goes in the JSON on stdin (built by jq from an environment variable), never on a command
# line; the script is copied to /tmp on the XO VM for the run and removed afterwards.
set -u
here=${0:A:h}
source $here/secrets.sh
secret_load XO_AGENT_TOKEN || exit 1
K=~/.ssh/vmh000_xcpng_ed25519
action=${1:?usage: xo-backup.sh setup|run <vm|metadata>|list|restore <vm-uuid>}
case $action in
  run)     json=$(jq -n --arg j "${2:?vm or metadata}" '{token: env.XO_AGENT_TOKEN, action: "run", job: $j}') ;;
  restore) json=$(jq -n --arg v "${2:?vm uuid}" '{token: env.XO_AGENT_TOKEN, action: "restore", vmUuid: $v}') ;;
  *)       json=$(jq -n --arg a $action '{token: env.XO_AGENT_TOKEN, action: $a}') ;;
esac
scp -q -o BatchMode=yes -i $K $here/../xo-vm/xo-backup.mjs xoadmin@192.0.2.8:/tmp/xo-backup.mjs || exit 1
print -r -- "$json" | ssh -o BatchMode=yes -o LogLevel=ERROR -i $K xoadmin@192.0.2.8 \
  'NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_NO_WARNINGS=1 node /tmp/xo-backup.mjs; rc=$?; rm -f /tmp/xo-backup.mjs; exit $rc'
