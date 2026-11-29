#!/bin/bash
# vmh000-config-backup.sh: nightly configuration backup of the XCP-ng host vmh000 onto the internal
# SD card's ext4 partition (label VMH000-BACKUP, mounted at /mnt/sdbackup via /etc/fstab, nofail).
# Installed to /usr/local/sbin on dom0 and run by /etc/cron.d/vmh000-config-backup.
#
# What it saves (configuration only; the card is small and slow, so no VM disks):
#   - the XAPI pool database (`xe pool-dump-database`): VMs, networks, SRs, settings; restorable with
#     `xe pool-restore-database` after a reinstall
#   - key dom0 files: xensource-inventory, fstab, network and NTP config, cron, ssh authorized_keys
# Keeps the newest 14 of each. Logs to syslog (tag vmh000-backup). Exits non-zero on failure.
set -u
DEST=/mnt/sdbackup
KEEP=14
log() { logger -t vmh000-backup "$*"; }

# Only write to the card if it is really mounted (otherwise we would fill the root filesystem).
if ! mountpoint -q "$DEST"; then mount "$DEST" 2>/dev/null; fi
mountpoint -q "$DEST" || { log "ERROR: $DEST not mounted; backup skipped"; exit 1; }

stamp=$(date +%Y%m%d-%H%M%S)
mkdir -p "$DEST/pool-db" "$DEST/dom0-files"

if xe pool-dump-database file-name="$DEST/pool-db/pool-db-$stamp.xml" >/dev/null 2>&1; then
  gzip -f "$DEST/pool-db/pool-db-$stamp.xml"
  log "pool database saved: pool-db-$stamp.xml.gz"
else
  log "ERROR: xe pool-dump-database failed"; rc=1
fi

tar -czf "$DEST/dom0-files/dom0-files-$stamp.tar.gz" -C / \
  etc/xensource-inventory etc/fstab etc/sysconfig/network-scripts etc/chrony.conf \
  etc/cron.d root/.ssh/authorized_keys usr/local/sbin 2>/dev/null \
  && log "dom0 files saved: dom0-files-$stamp.tar.gz" || { log "ERROR: dom0 files archive failed"; rc=1; }

# Rotation: keep the newest $KEEP of each kind.
for d in pool-db dom0-files; do
  ls -1t "$DEST/$d"/* 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
done
sync
exit ${rc:-0}
