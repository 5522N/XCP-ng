#!/bin/zsh
# check-win-cred-shape.sh: answer two yes/no questions about the Windows guest credentials in the Keychain
# without printing them, to explain a refused console login:
#   1. is WIN_GUEST_USER the local Administrator (ignoring case and a ".\" or "HOST\" prefix)?
#   2. does WIN_GUEST_PASSWORD contain any character whose key differs between the UK and US
#      keyboard layouts (@ " # ~ \ | £ ` ¬)? The VNC console maps keys as a US keyboard, so such
#      characters arrive wrong if Windows uses the UK layout.
# Prints only "yes"/"no" answers (one bit each), never the values.
set -u
source ${0:A:h}/secrets.sh; secret_load WIN_GUEST_USER WIN_GUEST_PASSWORD || exit 1
u=${WIN_GUEST_USER##*\\}
[[ ${u:l} == administrator ]] && echo "user is Administrator: yes" || echo "user is Administrator: no (prefix/domain present: $([[ $WIN_GUEST_USER == *\\* || $WIN_GUEST_USER == *@* ]] && echo yes || echo no))"
[[ $WIN_GUEST_PASSWORD == *[@\"\#~\\\|£\`¬]* ]] && echo "layout-sensitive characters in password: yes" || echo "layout-sensitive characters in password: no"
