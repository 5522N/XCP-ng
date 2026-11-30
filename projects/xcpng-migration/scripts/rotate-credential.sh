#!/bin/zsh
# rotate-credential.sh: rotate one vmh000 credential to a fresh 40-character alphanumeric value,
# safely: generate → store as <NAME>_PENDING in the Keychain → apply on the target → prove it with a
# fresh login → promote to <NAME> (and delete the pending item). If applying fails, the pending item
# is discarded and the old value stays valid. If applying worked but the proof failed, the pending
# item is KEPT (it may now be the live value) and the script stops for a human look.
#
# Usage:
#   rotate-credential.sh LINUX_GUEST_PASSWORD   # root on the guest SITE_LINUX_GUEST (chpasswd over SSH, key auth)
#   rotate-credential.sh XCPNG_ROOT_PASSWORD    # root on dom0 (passwd --stdin) + XO's stored server password
#   rotate-credential.sh XO_ACCOUNTS            # XO_ADMIN_PASSWORD and XO_AGENT_PASSWORD (via the agent token)
#   rotate-credential.sh promote <NAME>         # manual promote, used after the Windows console step
#   rotate-credential.sh pending <NAME>         # create <NAME>_PENDING only (Windows console step)
#   rotate-credential.sh xo-server [ITEM]       # push a root password item into XO's server entry
# Nothing secret is printed; values travel by stdin only.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
K=~/.ssh/vmh000_xcpng_ed25519
SSHK=(ssh -o BatchMode=yes -i $K)

pend()    { secret_new | secret_put ${1}_PENDING || { echo "FAILED: could not store ${1}_PENDING"; exit 1; }; }
discard() { security delete-generic-password -s $VMH_SERVICE -a ${1}_PENDING $VMH_KEYCHAIN >/dev/null 2>&1; }
promote() {
  secret_get ${1}_PENDING | secret_put $1 || { echo "FAILED: promote $1 (pending kept)"; exit 1; }
  discard $1; echo "PROMOTED $1"
}
# Run xo-rotate.mjs on the XO VM with a JSON document read from stdin.
xo_rotate() {
  scp -q -o BatchMode=yes -i $K $here/../xo-vm/xo-rotate.mjs xoadmin@$SITE_XO:/tmp/xo-rotate.mjs || return 1
  "${SSHK[@]}" xoadmin@$SITE_XO 'NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_NO_WARNINGS=1 node /tmp/xo-rotate.mjs; rc=$?; rm -f /tmp/xo-rotate.mjs; exit $rc'
}

case ${1:?usage: rotate-credential.sh <NAME>|XO_ACCOUNTS|promote <NAME>|pending <NAME>} in
  LINUX_GUEST_PASSWORD)
    pend $1
    { print -rn -- "root:"; secret_get ${1}_PENDING; print } |
      "${SSHK[@]}" root@$SITE_LINUX_GUEST_ADDR 'chpasswd' || { discard $1; echo "FAILED: chpasswd (old password unchanged)"; exit 1; }
    echo "applied on $SITE_LINUX_GUEST"
    if ASKPASS_VAR=${1}_PENDING SSH_ASKPASS=$here/env-askpass.sh SSH_ASKPASS_REQUIRE=force \
         ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 \
         root@$SITE_LINUX_GUEST_ADDR true 2>/dev/null; then
      echo "proved: password SSH login with the new value"; promote $1
    else echo "FAILED: new password login (pending KEPT; check by hand)"; exit 1; fi ;;

  XCPNG_ROOT_PASSWORD)
    pend $1
    { secret_get ${1}_PENDING; print } | "${SSHK[@]}" root@$SITE_DOM0 'passwd --stdin root >/dev/null' \
      || { discard $1; echo "FAILED: passwd on dom0 (old password unchanged)"; exit 1; }
    echo "applied on dom0"
    zsh $here/xapi-login-test.sh ${1}_PENDING || { echo "FAILED: XAPI login with the new value (pending KEPT)"; exit 1; }
    secret_load XO_AGENT_TOKEN XCPNG_ROOT_PASSWORD_PENDING || exit 1
    jq -n --arg host "$SITE_DOM0" '{token: env.XO_AGENT_TOKEN, users: [], server: {host: $host, newPassword: env.XCPNG_ROOT_PASSWORD_PENDING}}' | xo_rotate \
      || { echo "FAILED: XO server entry not updated (pending KEPT; XO may lose the host on its next reconnect)"; exit 1; }
    promote $1 ;;

  XO_ACCOUNTS)
    pend XO_ADMIN_PASSWORD; pend XO_AGENT_PASSWORD
    secret_load XO_AGENT_TOKEN XO_ADMIN_EMAIL XO_AGENT_EMAIL XO_ADMIN_PASSWORD_PENDING XO_AGENT_PASSWORD_PENDING || exit 1
    out=$(jq -n '{token: env.XO_AGENT_TOKEN, server: null, users: [
             {email: env.XO_ADMIN_EMAIL, newPassword: env.XO_ADMIN_PASSWORD_PENDING},
             {email: env.XO_AGENT_EMAIL, newPassword: env.XO_AGENT_PASSWORD_PENDING}]}' | xo_rotate)
    rc=$?
    # Report per account by role, not by e-mail address.
    print -r -- "$out" | sed -e "s/$XO_ADMIN_EMAIL/owner account/" -e "s/$XO_AGENT_EMAIL/agent account/"
    [[ $out == *"OK user $XO_ADMIN_EMAIL"* ]] && promote XO_ADMIN_PASSWORD
    [[ $out == *"OK user $XO_AGENT_EMAIL"* ]] && promote XO_AGENT_PASSWORD
    (( rc == 0 )) || { echo "FAILED: see above (pending items KEPT for any account not promoted)"; exit 1; }
    zsh $here/xo-api.sh 'servers?fields=status' | grep -q connected && echo "agent token still works" ;;

  xo-server)   # re-push an XCP-ng root password item (default the _PENDING one) into XO's server entry
    item=${2:-XCPNG_ROOT_PASSWORD_PENDING}
    secret_load XO_AGENT_TOKEN $item || exit 1
    NEWPW=${(P)item} jq -n --arg host "$SITE_DOM0" '{token: env.XO_AGENT_TOKEN, users: [], server: {host: $host, newPassword: env.NEWPW}}' | xo_rotate ;;
  promote) promote ${2:?name} ;;
  pending) pend ${2:?name}; echo "stored ${2}_PENDING" ;;
  *) echo "unknown: $1"; exit 2 ;;
esac
