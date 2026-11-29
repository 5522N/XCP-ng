#!/bin/zsh
# ilo-askpass.sh: SSH_ASKPASS helper. Prints the iLO Administrator password from the Mac
# Keychain to ssh (never to the terminal or the conversation). Used as:
#   SSH_ASKPASS=.../ilo-askpass.sh SSH_ASKPASS_REQUIRE=force ssh Administrator@192.0.2.3 ...
security find-generic-password -s 'HPE iLO 4 vmh000 (192.0.2.3)' -a Administrator -w
