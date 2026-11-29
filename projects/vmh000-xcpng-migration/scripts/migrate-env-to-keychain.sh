#!/bin/zsh
# migrate-env-to-keychain.sh: one-off move of the project's temporary .env values into the macOS
# Keychain (service "vmh000-xcpng", one item per variable; see secrets.sh). Values are unchanged;
# rotation is a separate step. Prints only names and OK/SKIPPED/FAILED, never a value.
# The ESXi variables are not copied: ESXi no longer exists on vmh000.
set -u
here=${0:A:h}
source $here/secrets.sh
( set -a; source $here/../.env; set +a
  for n in XCPNG_ROOT_PASSWORD WIN_GUEST_USER WIN_GUEST_PASSWORD LINUX_GUEST_USER LINUX_GUEST_PASSWORD \
           LINUX_GUEST_SUDO_PASSWORD XO_ADMIN_EMAIL XO_ADMIN_PASSWORD XO_AGENT_EMAIL XO_AGENT_PASSWORD XO_AGENT_TOKEN; do
    v=${(P)n:-}
    if [[ -z $v ]]; then echo "$n: SKIPPED (empty in .env)"; continue; fi
    if print -rn -- "$v" | secret_put $n; then echo "$n: OK"; else echo "$n: FAILED"; fi
  done )
