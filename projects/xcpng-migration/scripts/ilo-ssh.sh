#!/bin/zsh
# ilo-ssh.sh: open an SSH session to the iLO 4 ($SITE_ILO from site.conf) with the password from the Mac Keychain
# (via ilo-askpass.sh, never shown). iLO 4 2.70's mpSSH only speaks old algorithms, so they are
# named explicitly; a long modern algorithm list makes it drop the connection.
# Usage: ilo-ssh.sh [ssh options]   (interactive CLI; feed commands on stdin with -tt)
source ${0:A:h}/site.sh || exit 1
exec env SSH_ASKPASS=${0:A:h}/ilo-askpass.sh SSH_ASKPASS_REQUIRE=force ssh \
  -o StrictHostKeyChecking=accept-new -o PubkeyAuthentication=no \
  -o PreferredAuthentications=password,keyboard-interactive \
  -o KexAlgorithms=diffie-hellman-group14-sha1 -o HostKeyAlgorithms=ssh-rsa \
  -o Ciphers=aes128-ctr,aes256-ctr -o MACs=hmac-sha1 -o ConnectTimeout=10 "$@" Administrator@$SITE_ILO
