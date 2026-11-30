#!/bin/zsh
# ilo-askpass.sh: SSH_ASKPASS helper. Prints the iLO Administrator password from the Mac
# Keychain (secrets.sh item ILO_ADMIN_PASSWORD, or the item named by ILO_PW_ITEM) to ssh, never
# to the terminal or the conversation. Used as:
#   SSH_ASKPASS=.../ilo-askpass.sh SSH_ASKPASS_REQUIRE=force ssh Administrator@<iLO address> ...
source ${0:A:h}/secrets.sh
secret_get "${ILO_PW_ITEM:-ILO_ADMIN_PASSWORD}"; print
