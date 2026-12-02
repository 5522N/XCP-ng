#!/bin/zsh
# install-llm-isolation.sh: the host half of finding F23 (security scan 2026-12-02): keep containers and other macOS
# accounts away from the agent's Ollama. Run ONCE by the owner, with sudo (it changes the Mac):
#   sudo zsh projects/management-agent/llm/install-llm-isolation.sh
# Undo: sudo zsh projects/management-agent/llm/remove-llm-isolation.sh
# Check afterwards (as the owner, no sudo needed except one probe): zsh projects/management-agent/llm/verify-llm-isolation.sh
#
# What it installs (all root-owned, none of it in the home folder, so the owner's account cannot change what root runs):
#   /usr/local/libexec/vmh000-llm-net.sh            the boot script (below)
#   /etc/pf.anchors/vmh000-llm                      a pf anchor: only the owner's account may connect to 127.0.0.2:11436
#   /Library/LaunchDaemons/local.vmh000.llm-net.plist   runs the boot script at every boot (and now)
# The boot script
#   1. adds the loopback alias 127.0.0.2 (the agent's Ollama listens there: local.vmh000.agent-llm.plist). Docker Desktop
#      forwards a container's host.docker.internal:<port> to the Mac's 127.0.0.1:<port> only, so a service on the alias
#      is out of every container's reach (probably: verify-llm-isolation.sh tests it from inside the agent container);
#   2. loads the anchor as com.apple/250.vmh000-llm: /etc/pf.conf already declares anchor "com.apple/*", so pf.conf is
#      not edited (a macOS update rewrites it). It waits 10 s first so com.apple.pfctl has loaded /etc/pf.conf;
#   3. enables pf with a reference token (pfctl -E), kept in /var/run/vmh000-llm-pf.token so the undo releases only its
#      own reference (pf stays on if something else enabled it too).
# Why pf is only a second layer: on this Mac every container's connection to a host port arrives from Docker Desktop's
# own process, from 127.0.0.1, as the owner's user (seen 2026-12-02 with lsof on the broker's port), so pf cannot tell
# the agent container from any other container or from the owner's own programs. The real gate is the token proxy
# (llm/llm-proxy.ts) on 127.0.0.1:11435; pf only stops OTHER local accounts reaching Ollama on the alias directly.
# The anchor rule (`user != <owner uid>` on lo0) is set, not tested until verify-llm-isolation.sh runs its probe.
set -eu
(( EUID == 0 )) || { print -u2 "install-llm-isolation: run with sudo (it installs a LaunchDaemon and a pf anchor)"; exit 1; }
owner=${SUDO_UID:-}
[[ $owner == <-> ]] && (( owner > 0 )) || { print -u2 "install-llm-isolation: run it through sudo from the owner's account (SUDO_UID is not set)"; exit 1; }

ALIAS=127.0.0.2 PORT=11436 ANCHOR=com.apple/250.vmh000-llm
NET=/usr/local/libexec/vmh000-llm-net.sh PF=/etc/pf.anchors/vmh000-llm PLIST=/Library/LaunchDaemons/local.vmh000.llm-net.plist

/bin/mkdir -p /usr/local/libexec
# The boot script: written with fixed text only (no value from the environment reaches it).
/bin/cat > $NET.new <<'NETEOF'
#!/bin/sh
# vmh000-llm-net.sh: written by install-llm-isolation.sh (xcp-ng-manager, finding F23); removed by remove-llm-isolation.sh.
# Adds the loopback alias for the agent's Ollama and loads the pf anchor that keeps other accounts away from it.
/sbin/ifconfig lo0 alias 127.0.0.2 netmask 255.255.255.255 up
# com.apple.pfctl loads /etc/pf.conf (which declares anchor "com.apple/*") at boot; let it go first.
/bin/sleep 10
/sbin/pfctl -a com.apple/250.vmh000-llm -f /etc/pf.anchors/vmh000-llm
# Enable pf with a reference token, kept so the undo releases only this reference.
if [ ! -s /var/run/vmh000-llm-pf.token ]; then
  /sbin/pfctl -E 2>&1 | /usr/bin/sed -n 's/^Token : //p' > /var/run/vmh000-llm-pf.token
fi
NETEOF
/usr/sbin/chown root:wheel $NET.new && /bin/chmod 755 $NET.new && /bin/mv -f $NET.new $NET

# The anchor: only the owner's account may open a TCP connection to the alias port (other accounts get a reset).
print -r -- "# vmh000-llm: written by install-llm-isolation.sh (xcp-ng-manager, finding F23). Only uid $owner (the owner) may
# connect to the agent's Ollama on its loopback alias; every other local account is refused.
block return out quick on lo0 proto tcp from any to $ALIAS port $PORT user != $owner" > $PF.new
/usr/sbin/chown root:wheel $PF.new && /bin/chmod 644 $PF.new && /bin/mv -f $PF.new $PF

/bin/cat > $PLIST.new <<'PLISTEOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- local.vmh000.llm-net: written by install-llm-isolation.sh (xcp-ng-manager, finding F23). At boot: the loopback
     alias for the agent's Ollama and its pf anchor. Removed by remove-llm-isolation.sh. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>local.vmh000.llm-net</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>/usr/local/libexec/vmh000-llm-net.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/var/log/vmh000-llm-net.log</string>
  <key>StandardErrorPath</key><string>/var/log/vmh000-llm-net.log</string>
</dict>
</plist>
PLISTEOF
/usr/sbin/chown root:wheel $PLIST.new && /bin/chmod 644 $PLIST.new && /bin/mv -f $PLIST.new $PLIST
/usr/bin/plutil -lint $PLIST >/dev/null

# Load it now (a second run reloads it).
/bin/launchctl bootout system/local.vmh000.llm-net 2>/dev/null || true
/bin/launchctl bootstrap system $PLIST
print "install-llm-isolation: installed; waiting 15 s for the boot script to finish …"
/bin/sleep 15
/sbin/ifconfig lo0 | /usr/bin/grep -q "inet $ALIAS " && print "  alias $ALIAS on lo0: yes" || { print -u2 "  alias $ALIAS on lo0: NO (see /var/log/vmh000-llm-net.log)"; exit 1; }
print "  pf anchor $ANCHOR:"; /sbin/pfctl -a $ANCHOR -sr 2>/dev/null | /usr/bin/sed 's/^/    /'
print "  pf: $(/sbin/pfctl -si 2>/dev/null | /usr/bin/awk '/^Status:/ { print $2 }')"
print "Next: move the agent's Ollama to the alias (see the deploy steps), then run verify-llm-isolation.sh as the owner."
