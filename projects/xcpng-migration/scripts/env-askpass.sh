#!/bin/zsh
# env-askpass.sh: SSH_ASKPASS helper that hands ssh ONE password from the Keychain (secrets.sh).
# The variable to use is named by ASKPASS_VAR (e.g. LINUX_GUEST_PASSWORD). ssh calls this program
# and reads the password from its stdout over a pipe; it never reaches the terminal or the conversation.
# Usage: ASKPASS_VAR=LINUX_GUEST_PASSWORD SSH_ASKPASS=<this> SSH_ASKPASS_REQUIRE=force ssh user@host ...
set -u
source ${0:A:h}/secrets.sh; 
secret_get "$ASKPASS_VAR"; print
