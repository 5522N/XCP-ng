#!/bin/bash
# xo-configure.sh: phase 2 of the Xen Orchestra from-source install on the VM "xo" (run as root).
# Creates /etc/xo-server/config.toml from the shipped sample and installs a hardened systemd service.
#
# Config changes from sample.config.toml (everything else stays at the documented defaults):
#   - [http] redirectToHttps = true            : plain HTTP on 80 only redirects to HTTPS
#   - second [[http.listen]] on 443 with autoCert = true and cert/key under /etc/xo-server/certs
#     (XO generates a self-signed certificate on first start; replace with a real one later)
#   - [remoteOptions] useSudo = true           : the doc's requirement for a non-root service user
# Service (doc's unit, adapted):
#   - runs as the unprivileged user `xo`, not root; CAP_NET_BIND_SERVICE lets it bind 80/443
#   - RuntimeDirectory=xo-server gives it /run/xo-server (default mountsDir /run/xo-server/mounts)
#   - StateDirectory=xo-server gives it /var/lib/xo-server (XO's data directory)
#   - sudoers allows only mount, umount and findmnt without a password (from the doc)
# Prints the service state and the listening sockets at the end, and fails (exit 1) if nothing listens on 443.
# Each text replacement in the sample is checked (E142, 2026-12-01): if upstream rewords the sample, the script
# stops before writing a config without the HTTPS listener or the redirect.
set -euo pipefail
SRC=/opt/xo/xen-orchestra/packages/xo-server
install -d -m 750 -o root -g xo /etc/xo-server
install -d -m 750 -o xo -g xo /etc/xo-server/certs
cp "$SRC/sample.config.toml" /etc/xo-server/config.toml.sample
python3 - <<'PY'
import re
s = open("/etc/xo-server/config.toml.sample").read()
# Every edit must find its anchor (the first one is changed, as before): an unchecked str.replace silently did
# nothing when the wording changed (E142).
assert "# redirectToHttps = true" in s, "redirectToHttps line not found in the sample"
s = s.replace("# redirectToHttps = true", "redirectToHttps = true", 1)
https = """
# Added for vmh000 (2026-11-29): HTTPS on 443 with an auto-generated self-signed certificate.
[[http.listen]]
port = 443
autoCert = true
cert = '/etc/xo-server/certs/cert.pem'
key = '/etc/xo-server/certs/key.pem'

"""
assert "[http.mounts]" in s, "[http.mounts] section not found in the sample"
s = s.replace("[http.mounts]", https + "[http.mounts]", 1)
s, n = re.subn(r"^#useSudo = false", "useSudo = true", s, count=1, flags=re.M)
assert n == 1, "useSudo line not found"
open("/etc/xo-server/config.toml", "w").write(s)
PY
chown root:xo /etc/xo-server/config.toml; chmod 640 /etc/xo-server/config.toml

cat > /etc/sudoers.d/xo-server <<'EOF'
# Xen Orchestra (user xo) may mount/unmount backup remotes without a password (XO source-install doc).
xo ALL=(root) NOPASSWD: /bin/mount, /bin/umount, /bin/findmnt, /usr/bin/mount, /usr/bin/umount, /usr/bin/findmnt
EOF
chmod 440 /etc/sudoers.d/xo-server; visudo -cf /etc/sudoers.d/xo-server

cat > /etc/systemd/system/xo-server.service <<'EOF'
# Xen Orchestra server, built from source in /opt/xo/xen-orchestra (see /usr/local/sbin/xo-build.sh).
[Unit]
Description=XO Server (Xen Orchestra, from source)
After=network-online.target redis-server.service
Wants=network-online.target
Requires=redis-server.service

[Service]
User=xo
Group=xo
WorkingDirectory=/opt/xo/xen-orchestra/packages/xo-server
Environment="DEBUG=xo:main"
ExecStart=/usr/local/bin/node /opt/xo/xen-orchestra/packages/xo-server/dist/cli.mjs
AmbientCapabilities=CAP_NET_BIND_SERVICE
RuntimeDirectory=xo-server
RuntimeDirectoryPreserve=yes
StateDirectory=xo-server
Restart=always
RestartSec=5
SyslogIdentifier=xo-server

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now xo-server
for i in $(seq 1 60); do ss -ltn | grep -q ':443 ' && break; sleep 2; done
systemctl is-active xo-server
ss -ltnp | grep -E ':(80|443) '
journalctl -u xo-server --no-pager -n 15 | grep -viE 'password' || true
# The wait above gives up quietly after 120 s; the setup is only done when HTTPS really listens (E142).
# grep reads all of ss's output (no -q): under pipefail an early grep exit could SIGPIPE ss and fail the check.
ss -ltn | grep ':443 ' >/dev/null || { echo "FAILED: xo-server is not listening on 443 (see the journal lines above)"; exit 1; }
