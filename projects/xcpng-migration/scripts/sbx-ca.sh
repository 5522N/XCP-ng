#!/bin/zsh
# sbx-ca.sh: the sandbox SSH certificate authority (phase 11, PHASE11.md). Run on the Mac.
#
#   sbx-ca.sh init     make the CA once: an ed25519 key pair. The PRIVATE half goes straight into the Keychain
#                      (service vmh000-xcpng, item SANDBOX_CA_KEY, base64 of the OpenSSH key file) and its temporary
#                      file is removed; it is never printed. The PUBLIC half is ~/.ssh/vmh000_sbx_ca.pub.
#                      Refuses if either already exists (a new CA would lock every harness out until each sandbox and
#                      agent-gw were updated: replace it deliberately, by hand).
#   sbx-ca.sh status   whether both halves exist, and the public key's fingerprint.
#
# Who uses it: the broker signs a harness's OWN public key with it (POST /v1/sandboxes/<name>/access: principal
# sbx-<owner>, at most 8 h); new-vm.sh writes the public half into every new sandbox (TrustedUserCAKeys, principal
# file for user ops = sbx-<owner>); agent-gw-setup.sh gives the jump user one cert-authority line per owner, limited to
# that owner's subnet. After `init`, re-run agent-gw-setup.sh (under the ops lock) and restart the broker.
set -u
here=${0:A:h}
source $here/secrets.sh
PUB=~/.ssh/vmh000_sbx_ca.pub
ITEM=SANDBOX_CA_KEY
case ${1:-} in
  init)
    [[ -e $PUB ]] && { echo "SBX_CA_FAILED $PUB already exists"; exit 1; }
    secret_get $ITEM >/dev/null 2>&1 && { echo "SBX_CA_FAILED Keychain item $ITEM already exists"; exit 1; }
    d=$(mktemp -d); chmod 700 $d
    # The comment stays a single word: it travels into sandboxes and the jump user's key file.
    ssh-keygen -q -t ed25519 -N '' -C vmh000-sbx-ca -f $d/ca || { \rm -rf $d; echo "SBX_CA_FAILED ssh-keygen"; exit 1; }
    base64 < $d/ca | tr -d '\n' | secret_put $ITEM || { \rm -rf $d; echo "SBX_CA_FAILED could not store $ITEM"; exit 1; }
    install -m 644 $d/ca.pub $PUB
    \rm -P $d/ca 2>/dev/null; \rm -rf $d
    echo "SBX_CA_OK $(ssh-keygen -lf $PUB)"
    ;;
  status)
    [[ -r $PUB ]] && echo "public half: $(ssh-keygen -lf $PUB)" || echo "public half: missing ($PUB)"
    secret_get $ITEM >/dev/null 2>&1 && echo "private half: in the Keychain ($ITEM)" || echo "private half: missing ($ITEM)"
    ;;
  *) echo "usage: sbx-ca.sh init|status"; exit 2 ;;
esac
