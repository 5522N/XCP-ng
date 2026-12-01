#!/bin/bash
# xo-build.sh: build Xen Orchestra from source on the Debian 12 VM "xo" (SITE_XO in site.conf), following the
# official doc docs/docs/getting-started/installation/install-from-sources.md (vatesfr/xen-orchestra,
# master, read 2026-11-29). Run as root (via sudo). Phase 1 only: dependencies, Node.js, Yarn, code,
# build. Configuration and the systemd service are a separate step (xo-configure.sh).
#
# Choices beyond the doc (documented here so the guide can explain them):
#  - Node.js: the doc requires "always the latest LTS". Installed from the official nodejs.org binary
#    tarball (newest release with an LTS codename in https://nodejs.org/dist/index.json), verified
#    against that release's SHASUMS256.txt, unpacked to /opt/node; no third-party apt repository.
#  - Yarn classic (1.x), as the doc links to classic.yarnpkg.com, installed with npm into /opt/node.
#  - Dedicated unprivileged user `xo` (home /opt/xo) owns the checkout and runs the service; the doc
#    recommends a non-root user. Ports 80/443 come from a systemd capability, not from root.
# Progress goes to /var/log/xo-build.log; the last line is BUILD_OK or BUILD_FAILED.
# Running it again UPDATES Xen Orchestra (E141, 2026-12-01): an existing checkout is fetched and moved to
# XO_REF (default origin/master; a commit hash or tag pins a version) instead of cloned again, then rebuilt.
# The running xo-server keeps the old code until it is restarted (systemctl restart xo-server).
set -euo pipefail
exec > >(tee -a /var/log/xo-build.log) 2>&1
trap 'echo "BUILD_FAILED at line $LINENO"' ERR
export DEBIAN_FRONTEND=noninteractive

echo "== $(date -Is) packages (from the doc)"
apt-get -qq update
apt-get -qq install -y build-essential redis-server libpng-dev git python3-minimal libvhdi-utils lvm2 \
  cifs-utils nfs-common ntfs-3g openssl libfuse2 sudo jq xz-utils
systemctl enable --now redis-server
redis-cli ping

echo "== $(date -Is) Node.js latest LTS"
ver=$(curl -fsSL https://nodejs.org/dist/index.json | jq -r '[.[] | select(.lts != false)][0].version')
echo "latest LTS: $ver"
cd /tmp
curl -fsSLO "https://nodejs.org/dist/$ver/node-$ver-linux-x64.tar.xz"
curl -fsSLO "https://nodejs.org/dist/$ver/SHASUMS256.txt"
grep " node-$ver-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c -
rm -rf /opt/node && mkdir -p /opt/node && tar -xJf "node-$ver-linux-x64.tar.xz" -C /opt/node --strip-components=1
for b in node npm npx; do ln -sf /opt/node/bin/$b /usr/local/bin/$b; done
node -v

echo "== $(date -Is) Yarn classic"
npm install -g --silent yarn@1
ln -sf /opt/node/bin/yarn /usr/local/bin/yarn
yarn -v

echo "== $(date -Is) service user and code"
id xo >/dev/null 2>&1 || useradd --system --create-home --home-dir /opt/xo --shell /usr/sbin/nologin xo
if [ -d /opt/xo/xen-orchestra/.git ]; then
  # A second run used to fail here ("destination path already exists"): update the checkout instead.
  sudo -u xo -H git -C /opt/xo/xen-orchestra fetch -q origin master
  sudo -u xo -H git -C /opt/xo/xen-orchestra checkout -q --detach "${XO_REF:-origin/master}"
else
  sudo -u xo -H git -C /opt/xo clone -q -b master https://github.com/vatesfr/xen-orchestra
fi
sudo -u xo -H git -C /opt/xo/xen-orchestra log -1 --format='commit %H %cd'

echo "== $(date -Is) yarn && yarn build (as xo)"
cd /opt/xo/xen-orchestra
sudo -u xo -H env NODE_OPTIONS=--max-old-space-size=3072 yarn --network-timeout 600000 --non-interactive
sudo -u xo -H env NODE_OPTIONS=--max-old-space-size=3072 yarn build
ls -la packages/xo-server/dist/cli.mjs
echo "== $(date -Is) BUILD_OK"
