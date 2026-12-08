#!/bin/zsh
# install-llm-isolation.sh: the host half of finding F23 (security scan 2026-12-02): only the token proxy may reach the
# agent's Ollama. Run by the owner, with sudo (it changes the Mac), after llm-token-hashes.sh:
#   sudo zsh projects/management-agent/llm/install-llm-isolation.sh
# Run it again after editing llm-proxy.ts or rotating a token (it reinstalls and restarts). Undo:
#   sudo zsh projects/management-agent/llm/remove-llm-isolation.sh
# Check afterwards, as the owner: zsh projects/management-agent/llm/verify-llm-isolation.sh --other-account
#
# Why this shape. Docker Desktop lets every container reach any port on the Mac's loopback: host.docker.internal:<port>
# and its built-in HTTP proxy http.docker.internal:3128 (which reached 127.0.0.1 and [::1] listeners, measured
# 2026-12-02), both from Docker Desktop's own process running as the OWNER's user. So pf cannot tell the agent
# container from other containers or from the owner's programs, and another loopback address does not help. pf CAN
# tell one dedicated account from all others: the proxy runs as the hidden account _vmh000llm, and the pf anchor
# refuses every connection to the Ollama port (11436) that does not come from that account. Everything else reaches
# Ollama only through the proxy, which needs a token (llm-proxy.ts).
#
# ACCEPTED RESIDUAL (owner's decision, 2026-12-03; review finding B4): this does NOT cover Ollama's RUNNER processes.
# Observed: each loaded model runs in a child process of the agent's Ollama that listens on a random 127.0.0.1 port, as
# the owner's account, which the pf anchor does not cover; any Docker container (the agent's included) reaches it through
# Docker Desktop's HTTP proxy (http.docker.internal:3128, connecting as the owner's account). Accepted by the owner on
# 2026-12-03, with no follow-up, as what it is believed to allow: probably compute use / denial of service only (runner
# routes /health, /completion, /embedding, /load in Ollama as installed 2026-12; /load not tested; recheck after Ollama
# updates). verify-llm-isolation.sh lists those ports as ACCEPTED RESIDUAL (not PASS,
# not FAIL); Ollama's own port 11436 reachable is still a FAIL.
#
# pf stays on: local.vmh000.llm-pf re-asserts the anchor and pf every 30 s, so a manual `pfctl -d` (or a flushed anchor)
# is undone within 30 s. The way to turn this off is sudo zsh projects/management-agent/llm/remove-llm-isolation.sh.
#
# What it installs (root-owned, outside the home folder, so the hidden account needs nothing from the owner's home and
# the owner's account cannot change the files root runs at boot). n7 (review): the proxy itself runs on the Homebrew node
# (/opt/homebrew/bin/node), which the owner's account CAN replace; that changes only what runs as _vmh000llm (never root),
# and the owner's account is trusted with the agent's Ollama anyway (it runs as the owner):
#   user _vmh000llm (hidden, no shell, no home, uid in 450-499)      runs the proxy and nothing else
#   /usr/local/libexec/vmh000-llm/llm-proxy.ts, package.json         a copy of the proxy (rerun after editing it)
#   /usr/local/libexec/vmh000-llm/pf-load.sh                          loads the pf anchor at boot and re-asserts it every 30 s
#   /usr/local/libexec/vmh000-llm/tokens.sha256                       the token digests (not secret)
#   /etc/pf.anchors/vmh000-llm                                        the anchor: port 11436 for _vmh000llm only
#   /Library/LaunchDaemons/local.vmh000.llm-pf.plist                  runs pf-load.sh at boot, now, and every 30 s
#   /Library/LaunchDaemons/local.vmh000.agent-llm-proxy.plist         the proxy, as _vmh000llm, on 127.0.0.1:11435
#   /Library/Logs/vmh000-llm-proxy.log                                the proxy's log
# pf-load.sh loads the anchor as com.apple/250.vmh000-llm (/etc/pf.conf already declares anchor "com.apple/*", so it is
# not edited; a macOS update rewrites it), 10 s after boot so com.apple.pfctl has loaded /etc/pf.conf, and enables pf
# with a reference token kept in /var/run/vmh000-llm-pf.token (the undo releases only that reference).
# Set, not tested until verify-llm-isolation.sh runs: the pf rule's effect on loopback traffic (`user` matching on lo0).
# Idempotent: a rerun reuses the account and its uid, rewrites the same files and reloads the two daemons. It never
# touches the owner's everyday Ollama (port 11434), its app, its LaunchAgent or its model store, and it does not edit
# /etc/pf.conf. Every change it makes is printed on a line starting "CHANGE:".
# Fail closed (team lead): if pf is later disabled or the anchor flushed, the agent's Ollama stops by itself
# (ollama-guarded.sh proves the rule's effect every 5 s), so the agent gets errors, never open access.
set -eu
change() { print -r -- "CHANGE: $*"; }
(( EUID == 0 )) || { print -u2 "install-llm-isolation: run with sudo (it installs LaunchDaemons, a user and a pf anchor)"; exit 1; }
owner=${SUDO_UID:-}
[[ $owner == <-> ]] && (( owner > 0 )) || { print -u2 "install-llm-isolation: run it through sudo from the owner's account (SUDO_UID is not set)"; exit 1; }
here=${0:A:h}
ownerhome=$(/usr/bin/dscl . -read /Users/$(/usr/bin/id -un $owner) NFSHomeDirectory | /usr/bin/awk '{ print $2 }')
staged=$ownerhome/.local/share/vmh000-xcpng/llm-token-hashes
NODE=/opt/homebrew/bin/node
ACCT=_vmh000llm PORT=11436 ANCHOR=com.apple/250.vmh000-llm
# The digests live beside the proxy in its own root-owned folder (live deploy 2026-12-03): /usr/local/etc is often the
# owner's (a user-level installer made it), and root must not read the proxy's configuration from a folder the owner can write.
LIB=/usr/local/libexec/vmh000-llm ETC=/usr/local/libexec/vmh000-llm PF=/etc/pf.anchors/vmh000-llm
PFPLIST=/Library/LaunchDaemons/local.vmh000.llm-pf.plist PXPLIST=/Library/LaunchDaemons/local.vmh000.agent-llm-proxy.plist
LOGF=/Library/Logs/vmh000-llm-proxy.log

# Preconditions, before anything changes.
[[ -x $NODE ]] || { print -u2 "install-llm-isolation: $NODE not found"; exit 1; }
[[ -r $staged ]] || { print -u2 "install-llm-isolation: run llm-token-hashes.sh as the owner first ($staged is missing)"; exit 1; }
/usr/bin/grep -Eq '^agent [0-9a-f]{64}$' $staged && /usr/bin/grep -Eq '^admin [0-9a-f]{64}$' $staged \
  || { print -u2 "install-llm-isolation: $staged is not two digest lines (rerun llm-token-hashes.sh)"; exit 1; }
# Root runs files from these folders: each must be root's and writable by nobody else.
for d in /usr/local /usr/local/libexec; do
  [[ -e $d ]] || continue
  [[ $(/usr/bin/stat -L -f '%u' $d) == 0 && $(/usr/bin/stat -L -f '%Lp' $d) != *[2367]? && $(/usr/bin/stat -L -f '%Lp' $d) != *[2367] ]] \
    || { print -u2 "install-llm-isolation: $d is not root's or is writable by others ($(/usr/bin/stat -f '%Su %Sp' $d)); not installing"; exit 1; }
done

# 1. The hidden account (created once; its uid is reused on a rerun).
if ! uid=$(/usr/bin/dscl . -read /Users/$ACCT UniqueID 2>/dev/null | /usr/bin/awk '{ print $2 }') || [[ -z $uid ]]; then
  taken=(${(f)"$(/usr/bin/dscl . -list /Users UniqueID | /usr/bin/awk '{ print $2 }')"})
  uid=""; for u in {450..499}; do (( ${taken[(Ie)$u]} )) || { uid=$u; break; }; done
  [[ -n $uid ]] || { print -u2 "install-llm-isolation: no free uid in 450-499"; exit 1; }
  /usr/bin/dscl . -create /Users/$ACCT
  /usr/bin/dscl . -create /Users/$ACCT UniqueID $uid
  /usr/bin/dscl . -create /Users/$ACCT PrimaryGroupID -2
  /usr/bin/dscl . -create /Users/$ACCT UserShell /usr/bin/false
  /usr/bin/dscl . -create /Users/$ACCT NFSHomeDirectory /var/empty
  /usr/bin/dscl . -create /Users/$ACCT RealName "vmh000 agent LLM proxy"
  /usr/bin/dscl . -create /Users/$ACCT IsHidden 1
  /usr/bin/dscl . -create /Users/$ACCT Password '*'
  change "created the hidden account $ACCT (uid $uid, no shell, no home, no password)"
fi
[[ $uid == <-> && $uid != 0 && $uid != $owner ]] || { print -u2 "install-llm-isolation: unexpected uid '$uid' for $ACCT"; exit 1; }

# 2. The proxy's files and the digests (root's; readable by the hidden account).
/bin/mkdir -p $LIB $ETC
/usr/sbin/chown root:wheel $LIB $ETC && /bin/chmod 755 $LIB $ETC
for f in llm-proxy.ts package.json; do
  /usr/bin/install -o root -g wheel -m 644 $here/$f $LIB/$f
done
/usr/bin/install -o root -g wheel -m 644 $staged $ETC/tokens.sha256
change "wrote $LIB/llm-proxy.ts, $LIB/package.json (copies of the repo's) and $ETC/tokens.sha256 (token digests), root-owned"

# 3. The pf anchor and its boot loader.
print -r -- "# vmh000-llm: written by install-llm-isolation.sh (xcp-ng-manager, finding F23). Only the proxy's account
# $ACCT (uid $uid) may open a TCP connection to the agent's Ollama on port $PORT; every other process of every
# account (Docker Desktop's included, which carries all container traffic to the Mac) is refused at once.
block return out quick on lo0 proto tcp from any to any port $PORT user != $uid
# n6 (review): and only the owner's account (the agent's Ollama runs as the owner) may LISTEN there: an inbound connection
# to port $PORT whose listener is any other account (a squatter that bound the port first) is refused too.
block return in quick on lo0 proto tcp from any to any port $PORT user != $owner" > $PF.new
/usr/sbin/chown root:wheel $PF.new && /bin/chmod 644 $PF.new && /bin/mv -f $PF.new $PF
/bin/cat > $LIB/pf-load.sh.new <<'PFEOF'
#!/bin/sh
# pf-load.sh: written by install-llm-isolation.sh (xcp-ng-manager, finding F23); removed by remove-llm-isolation.sh.
# Run by local.vmh000.llm-pf at load and then every 30 s (StartInterval; rv-agent's answer, 2026-12-02). Each run
# RE-ASSERTS the guard: the anchor is reloaded when its rules are missing or differ from the last load (someone ran
# `pfctl -a … -F all`, or the anchor file changed), and pf is enabled again when it was disabled (`pfctl -d`). It is
# idempotent and QUIET: it writes a log line only when it changed something. /etc/pf.conf already declares
# anchor "com.apple/*", so no pf.conf edit is needed (and a macOS update that rewrites pf.conf keeps that line).
A=com.apple/250.vmh000-llm F=/etc/pf.anchors/vmh000-llm S=/var/run/vmh000-llm-pf.rules T=/var/run/vmh000-llm-pf.token
log() { echo "$(/bin/date '+%Y-%m-%dT%H:%M:%S') pf-load: $*"; }
# Just after boot com.apple.pfctl loads /etc/pf.conf (which would replace a ruleset loaded before it): let it go first.
boot=$(/usr/sbin/sysctl -n kern.boottime | /usr/bin/sed -n 's/.*sec = \([0-9]*\).*/\1/p')
[ -n "$boot" ] && [ $(( $(/bin/date +%s) - boot )) -lt 90 ] && /bin/sleep 10
# The anchor: reload when what pf holds now is empty, differs from the snapshot of the last load, or the file is newer.
/sbin/pfctl -a $A -sr 2>/dev/null > $S.now
if [ ! -s $S.now ] || [ ! -s $S ] || ! /usr/bin/cmp -s $S.now $S || [ $F -nt $S ]; then
  if /sbin/pfctl -a $A -f $F 2>/dev/null; then
    /sbin/pfctl -a $A -sr 2>/dev/null > $S
    log "anchor $A (re)loaded from $F ($(/usr/bin/wc -l < $S | /usr/bin/tr -d ' ') rules)"
  else
    log "ERROR: could not load anchor $A from $F"
  fi
fi
/bin/rm -f $S.now
# rv-agent (2026-12-02): the anchor only takes effect while the main ruleset references anchor "com.apple/*" (macOS's
# /etc/pf.conf does). If that line is gone (pf.conf edited, another tool loaded its own ruleset), say so on every run;
# this never edits pf.conf. ollama-guarded.sh then also sees the rule not in force and keeps Ollama stopped.
/sbin/pfctl -sr 2>/dev/null | /usr/bin/grep -qF 'anchor "com.apple/*"' \
  || log "ERROR: the main pf ruleset does not reference anchor \"com.apple/*\" (check /etc/pf.conf); the vmh000-llm anchor is not evaluated"
# pf itself: enable it with a reference token, kept so the undo releases only this reference. If pf is not enabled
# now, whatever the token file says, release the old token (it no longer counts) and enable it again.
if ! /sbin/pfctl -si 2>/dev/null | /usr/bin/grep -q '^Status: Enabled'; then
  [ -s $T ] && /sbin/pfctl -X "$(/bin/cat $T)" >/dev/null 2>&1
  /bin/rm -f $T
  log "pf was not enabled: enabling it"
fi
if [ ! -s $T ]; then
  /sbin/pfctl -E 2>&1 | /usr/bin/sed -n 's/^Token : //p' > $T
  [ -s $T ] && log "pf enabled (reference token kept in $T)" || log "ERROR: pfctl -E gave no token"
fi
PFEOF
/usr/sbin/chown root:wheel $LIB/pf-load.sh.new && /bin/chmod 755 $LIB/pf-load.sh.new && /bin/mv -f $LIB/pf-load.sh.new $LIB/pf-load.sh
change "wrote $PF (rules on lo0: TCP to port $PORT refused unless from uid $uid; refused unless the listener is uid $owner) and $LIB/pf-load.sh"

# 4. The two LaunchDaemons.
/bin/cat > $PFPLIST.new <<'PLISTEOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- local.vmh000.llm-pf: written by install-llm-isolation.sh (xcp-ng-manager, finding F23). Loads the pf anchor that
     lets only the LLM proxy's account reach the agent's Ollama. Removed by remove-llm-isolation.sh. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>local.vmh000.llm-pf</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>/usr/local/libexec/vmh000-llm/pf-load.sh</string></array>
  <key>RunAtLoad</key><true/>
  <!-- every 30 s: re-assert the anchor and pf (quiet unless something changed) -->
  <key>StartInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/var/log/vmh000-llm-pf.log</string>
  <key>StandardErrorPath</key><string>/var/log/vmh000-llm-pf.log</string>
</dict>
</plist>
PLISTEOF
/bin/cat > $PXPLIST.new <<'PLISTEOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- local.vmh000.agent-llm-proxy: written by install-llm-isolation.sh (xcp-ng-manager, finding F23). The token gate in
     front of the agent's Ollama, as the hidden account _vmh000llm, on 127.0.0.1:11435. Removed by remove-llm-isolation.sh. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>local.vmh000.agent-llm-proxy</string>
  <key>UserName</key><string>_vmh000llm</string>
  <key>ProgramArguments</key>
  <array><string>/opt/homebrew/bin/node</string><string>/usr/local/libexec/vmh000-llm/llm-proxy.ts</string></array>
  <key>WorkingDirectory</key><string>/usr/local/libexec/vmh000-llm</string>
  <key>EnvironmentVariables</key>
  <dict><key>LLM_TOKEN_HASHES</key><string>/usr/local/libexec/vmh000-llm/tokens.sha256</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/Library/Logs/vmh000-llm-proxy.log</string>
  <key>StandardErrorPath</key><string>/Library/Logs/vmh000-llm-proxy.log</string>
</dict>
</plist>
PLISTEOF
for p in $PFPLIST $PXPLIST; do
  /usr/sbin/chown root:wheel $p.new && /bin/chmod 644 $p.new && /usr/bin/plutil -lint $p.new >/dev/null && /bin/mv -f $p.new $p
done
/usr/bin/touch $LOGF && /usr/sbin/chown $uid $LOGF && /bin/chmod 644 $LOGF
change "wrote $PFPLIST and $PXPLIST (LaunchDaemons) and the log $LOGF"

# 5. Load (a rerun reloads both).
# bootout returns before launchd has finished removing the service; a bootstrap straight after it then fails with
# "Bootstrap failed: 5: Input/output error" and leaves the proxy NOT loaded (the agent loses its model: 2026-12-08). So
# wait (up to 20 s) until each service is really gone, and retry a failed bootstrap a few times before giving up loudly.
for l in local.vmh000.llm-pf local.vmh000.agent-llm-proxy; do
  /bin/launchctl bootout system/$l 2>/dev/null || true
  for i in {1..20}; do /bin/launchctl print system/$l >/dev/null 2>&1 || break; /bin/sleep 1; done
done
for pl in $PFPLIST $PXPLIST; do
  for i in 1 2 3 4 5; do /bin/launchctl bootstrap system $pl && break; /bin/sleep 2; done
  /bin/launchctl print system/${${pl:t}%.plist} >/dev/null 2>&1 \
    || { print -u2 "install-llm-isolation: ${pl:t} did not load; load it by hand: sudo launchctl bootstrap system $pl"; exit 1; }
done
change "loaded local.vmh000.llm-pf (loads anchor $ANCHOR and enables pf with its own reference) and local.vmh000.agent-llm-proxy (127.0.0.1:11435, as $ACCT)"
print "install-llm-isolation: installed; waiting 15 s for pf-load.sh …"
/bin/sleep 15
print "  pf anchor $ANCHOR:"; /sbin/pfctl -a $ANCHOR -sr 2>/dev/null | /usr/bin/sed 's/^/    /'
print "  pf: $(/sbin/pfctl -si 2>/dev/null | /usr/bin/awk '/^Status:/ { print $2 }')"
print "  proxy: $(/bin/launchctl print system/local.vmh000.agent-llm-proxy 2>/dev/null | /usr/bin/awk '/^\tstate =/ { print $3; exit }'); last log line: $(/usr/bin/tail -n 1 $LOGF 2>/dev/null)"
print "Next, as the owner: zsh $here/verify-llm-isolation.sh --other-account"
