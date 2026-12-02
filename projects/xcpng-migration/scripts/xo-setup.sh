#!/bin/zsh
# xo-setup.sh: run xo-vm/xo-setup.mjs on the XO VM with the credentials from the macOS Keychain
# (scripts/secrets.sh), then store the agent's new API token in the Keychain as XO_AGENT_TOKEN.
# Idempotent: re-running it creates nothing twice and simply issues a fresh token (use it to renew
# the token before it expires; delete the old one in XO afterwards). Nothing secret is printed.
#
# How secrets travel: secret_load exports them into this script only; jq builds the JSON input from
# the environment (env.NAME, so values never appear as command-line arguments) and pipes it over SSH
# into node's stdin. The token comes back on stdout, is captured into a variable and piped into
# secret_put; only its length is reported.
#
# Setup hold (F19, 2026-12-02): a fresh install from xo-configure.sh answers on the XO VM's loopback only. Once
# xo-setup.mjs has succeeded and the token is stored, xo-vm/xo-open-lan.sh runs on the VM (as root) and opens
# xo-server to the LAN; where no hold is set (a token renewal) it changes nothing.
#
# dom0's certificate (security finding F2, 2026-12-02): before xo-setup.mjs can register dom0 (or touch an existing
# entry), xo-dom0-trust.sh ensure-setup makes xo-server trust dom0's own certificate (pinned by SITE_DOM0_PIN in
# site.conf) and sets the entry, if one exists, to verify it. xo-setup.mjs then registers dom0 with
# allowUnauthorized: false and waits until it is connected. On a token renewal where both already hold, this reads
# the XO VM's state only: no dom0 access and no xo-server restart. The first run after 2026-12-02 restarts
# xo-server once (and takes the entry offline for that moment). A failure stops the run before any token is made.
# Token renewal fails CLOSED on a disconnected host (review note n4): when the entry already verifies but is enabled
# and NOT connected (dom0 down, a network fault, or dom0 showing a certificate XO does not trust), ensure-setup tries
# to reconnect it, and if that fails the run stops here and NO new token is made. Find the cause with
# xo-dom0-trust.sh check (and host-health.sh), fix it, re-run. Renew well before the old token expires for that
# reason. An entry the owner disabled on purpose is left disabled and does not stop the renewal.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
K=~/.ssh/vmh000_xcpng_ed25519; XO=xoadmin@$SITE_XO
source $here/secrets.sh
secret_load XO_ADMIN_EMAIL XO_ADMIN_PASSWORD XO_AGENT_EMAIL XO_AGENT_PASSWORD XCPNG_ROOT_PASSWORD || exit 1
# F2: XO must verify dom0 before xo-setup.mjs hands it root's password (see the header).
zsh $here/xo-dom0-trust.sh ensure-setup || { echo "XO_SETUP_FAILED: Xen Orchestra cannot verify dom0's certificate yet (see above); nothing registered, no token made"; exit 1; }
# xo-setup.mjs runs from a private mktemp folder on the XO VM (xo-node.sh; review note n3 on F2, 2026-12-02).
source $here/xo-node.sh
out=$(jq -n --arg host "$SITE_DOM0" --arg label "$SITE_HOST_NAME" '{host: $host, label: $label, adminEmail: env.XO_ADMIN_EMAIL, adminPassword: env.XO_ADMIN_PASSWORD,
              agentEmail: env.XO_AGENT_EMAIL, agentPassword: env.XO_AGENT_PASSWORD,
              xcpPassword: env.XCPNG_ROOT_PASSWORD}' |
      xo_node $here/../xo-vm/xo-setup.mjs)
rc=$?
# The token is the rest of the FIRST line that starts with "TOKEN " (E131, H18, 2026-12-01). The pattern used to be
# applied to the whole output as one string, where "TOKEN *" matches across line breaks, so any output after the
# token line (or a second TOKEN line) was stored as part of the token. The two-step form is deliberate: the shorter
# ${${(M)${(f)out}:#TOKEN *}[1]#TOKEN } gives only the first CHARACTER when exactly one line matches.
toks=(${(M)${(f)out}:#TOKEN *}); tok=${${toks[1]:-}#TOKEN }   # first line that starts with TOKEN, never more
if (( rc != 0 )) || [[ -z $tok ]]; then echo "XO_SETUP_FAILED (rc=$rc)"; exit 1; fi
print -rn -- "$tok" | secret_put XO_AGENT_TOKEN || { echo "XO_SETUP_FAILED: token not stored"; exit 1; }
# Lift the setup hold only now (F19): the default admin is gone and the token is stored. It prints one LAN_OPEN or
# LAN_OPEN_FAILED line; a failure leaves XO on localhost (safe) and is fixed by re-running this script.
ssh -o BatchMode=yes -i $K $XO 'sudo -n bash -s' < $here/../xo-vm/xo-open-lan.sh ||
  { echo "XO_SETUP_FAILED: agent token stored in the Keychain, but xo-open-lan.sh failed; if a setup hold was set, XO is still on localhost"; exit 1; }
echo "XO_SETUP_OK: agent token stored in the Keychain (${#tok} characters)"
