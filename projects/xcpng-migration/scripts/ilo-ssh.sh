#!/bin/zsh
# ilo-ssh.sh: open an SSH session to the iLO 4 ($SITE_ILO from site.conf) with the password from the Mac Keychain
# (via ilo-askpass.sh, never shown). iLO 4 2.70's mpSSH only speaks old algorithms, so they are
# named explicitly; a long modern algorithm list makes it drop the connection.
# Host key: checked STRICTLY (F10). The password goes to whoever holds the host key, so an unknown key is refused
# instead of being accepted on first use (accept-new would hand the password to any peer answering for the iLO's
# address whose key was not yet recorded). The iLO's ssh-rsa key must already be in ~/.ssh/known_hosts (where
# this script, which accepted a new key before this change, recorded it on first use); for a new or reset iLO,
# record it once from a network you trust by running the ssh command below by hand with
# StrictHostKeyChecking=accept-new and quitting at the password prompt. ssh keeps the FIRST value of an option,
# so a caller cannot weaken this through "$@".
# Usage: ilo-ssh.sh [ssh options]   (interactive CLI; feed commands on stdin with -tt)
source ${0:A:h}/site.sh || exit 1
exec env SSH_ASKPASS=${0:A:h}/ilo-askpass.sh SSH_ASKPASS_REQUIRE=force ssh \
  -o StrictHostKeyChecking=yes -o PubkeyAuthentication=no \
  -o PreferredAuthentications=password,keyboard-interactive \
  -o KexAlgorithms=diffie-hellman-group14-sha1 -o HostKeyAlgorithms=ssh-rsa \
  -o Ciphers=aes128-ctr,aes256-ctr -o MACs=hmac-sha1 -o ConnectTimeout=10 "$@" Administrator@$SITE_ILO
