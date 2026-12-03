#!/bin/zsh
# remove-llm-isolation.sh: undo install-llm-isolation.sh (finding F23). Run by the owner, with sudo:
#   sudo zsh projects/management-agent/llm/remove-llm-isolation.sh
# It stops and removes the LaunchDaemons local.vmh000.agent-llm-proxy and local.vmh000.llm-pf, flushes the pf anchor
# com.apple/250.vmh000-llm, releases its own pf reference (pf stays enabled only if something else enabled it), removes
# the files it installed and the hidden account _vmh000llm.
# Afterwards the guarded agent's Ollama stops within 5 s and will not start again (ollama-guarded.sh: fail closed), and
# nothing listens on 127.0.0.1:11435, so the agent's LLM is down: to go back to the setup before F23, put the previous
# local.vmh000.agent-llm.plist (plain `ollama serve` on 127.0.0.1:11435, from git 993e7fb) back in place (bootout, copy,
# bootstrap). The owner's everyday Ollama (port 11434) is never touched.
set -u
(( EUID == 0 )) || { print -u2 "remove-llm-isolation: run with sudo"; exit 1; }
for l in local.vmh000.agent-llm-proxy local.vmh000.llm-pf; do
  /bin/launchctl bootout system/$l 2>/dev/null && print "LaunchDaemon $l stopped" || print "LaunchDaemon $l was not loaded"
done
/bin/rm -f /Library/LaunchDaemons/local.vmh000.agent-llm-proxy.plist /Library/LaunchDaemons/local.vmh000.llm-pf.plist
/sbin/pfctl -a com.apple/250.vmh000-llm -F all 2>/dev/null && print "pf anchor com.apple/250.vmh000-llm flushed"
if [[ -s /var/run/vmh000-llm-pf.token ]]; then
  /sbin/pfctl -X "$(/bin/cat /var/run/vmh000-llm-pf.token)" 2>/dev/null && print "pf reference released"
fi
/bin/rm -f /var/run/vmh000-llm-pf.token /var/run/vmh000-llm-pf.rules /var/run/vmh000-llm-pf.rules.now /etc/pf.anchors/vmh000-llm /Library/Logs/vmh000-llm-proxy.log /var/log/vmh000-llm-pf.log
/bin/rm -f /usr/local/libexec/vmh000-llm/llm-proxy.ts /usr/local/libexec/vmh000-llm/package.json /usr/local/libexec/vmh000-llm/pf-load.sh /usr/local/libexec/vmh000-llm/tokens.sha256 /usr/local/etc/vmh000-llm/tokens.sha256
/bin/rmdir /usr/local/libexec/vmh000-llm /usr/local/etc/vmh000-llm 2>/dev/null
if /usr/bin/dscl . -read /Users/_vmh000llm >/dev/null 2>&1; then /usr/bin/dscl . -delete /Users/_vmh000llm && print "hidden account _vmh000llm deleted"; fi
print "pf: $(/sbin/pfctl -si 2>/dev/null | /usr/bin/awk '/^Status:/ { print $2 }')"
