#!/bin/zsh
# remove-llm-isolation.sh: undo install-llm-isolation.sh (finding F23). Run by the owner, with sudo:
#   sudo zsh projects/management-agent/llm/remove-llm-isolation.sh
# It stops and removes the LaunchDaemon local.vmh000.llm-net, flushes the pf anchor com.apple/250.vmh000-llm, releases
# its own pf reference (pf stays enabled only if something else enabled it), removes the anchor file and the boot
# script, and takes the loopback alias 127.0.0.2 off lo0.
# BEFORE running it, put the agent's Ollama back on 127.0.0.1:11435 (the previous local.vmh000.agent-llm.plist from git)
# and stop the token proxy (launchctl bootout gui/<uid>/local.vmh000.agent-llm-proxy): without the alias the moved
# Ollama cannot bind, and the proxy would hold the port the old Ollama needs.
set -u
(( EUID == 0 )) || { print -u2 "remove-llm-isolation: run with sudo"; exit 1; }
/bin/launchctl bootout system/local.vmh000.llm-net 2>/dev/null && print "LaunchDaemon local.vmh000.llm-net stopped" || print "LaunchDaemon local.vmh000.llm-net was not loaded"
/bin/rm -f /Library/LaunchDaemons/local.vmh000.llm-net.plist
/sbin/pfctl -a com.apple/250.vmh000-llm -F all 2>/dev/null && print "pf anchor com.apple/250.vmh000-llm flushed"
if [[ -s /var/run/vmh000-llm-pf.token ]]; then
  /sbin/pfctl -X "$(/bin/cat /var/run/vmh000-llm-pf.token)" 2>/dev/null && print "pf reference released"
fi
/bin/rm -f /var/run/vmh000-llm-pf.token /etc/pf.anchors/vmh000-llm /usr/local/libexec/vmh000-llm-net.sh
/sbin/ifconfig lo0 -alias 127.0.0.2 2>/dev/null && print "alias 127.0.0.2 removed from lo0" || print "alias 127.0.0.2 was not on lo0"
print "pf: $(/sbin/pfctl -si 2>/dev/null | /usr/bin/awk '/^Status:/ { print $2 }')"
