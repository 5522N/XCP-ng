#!/bin/zsh
# xo-setup.sh: run xo-vm/xo-setup.mjs on the XO VM with the credentials from the project's .env,
# then store the agent's new API token in .env as XO_AGENT_TOKEN. Nothing secret is printed.
#
# How secrets travel: .env is sourced here; jq builds the JSON input from the environment
# (env.NAME, so values never appear as command-line arguments) and pipes it over SSH into node's
# stdin. The token comes back on stdout, is captured into a variable and written to .env with
# mode 600 kept; only its length is reported.
set -u
here=${0:A:h}; envf=$here/../.env
K=~/.ssh/vmh000_xcpng_ed25519; XO=xoadmin@192.0.2.8
set -a; source $envf; set +a
scp -q -o BatchMode=yes -i $K $here/../xo-vm/xo-setup.mjs $XO:/tmp/xo-setup.mjs || exit 1
out=$(jq -n '{adminEmail: env.XO_ADMIN_EMAIL, adminPassword: env.XO_ADMIN_PASSWORD,
              agentEmail: env.XO_AGENT_EMAIL, agentPassword: env.XO_AGENT_PASSWORD,
              xcpPassword: env.XCPNG_ROOT_PASSWORD}' |
      ssh -o BatchMode=yes -i $K $XO 'NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_NO_WARNINGS=1 node /tmp/xo-setup.mjs; rc=$?; rm -f /tmp/xo-setup.mjs; exit $rc')
rc=$?
tok=${${(M)out:#TOKEN *}#TOKEN }
if (( rc != 0 )) || [[ -z $tok ]]; then echo "XO_SETUP_FAILED (rc=$rc)"; exit 1; fi
# Replace any earlier XO_AGENT_TOKEN line, keep everything else; the temp file is created 600.
umask 077
grep -v '^XO_AGENT_TOKEN=' $envf > $envf.new
print -r -- "XO_AGENT_TOKEN=$tok" >> $envf.new
\cp -f $envf.new $envf && \rm -f $envf.new; chmod 600 $envf   # cp, not mv: the sandbox refuses renames here
echo "XO_SETUP_OK: agent token stored in .env (${#tok} characters)"
