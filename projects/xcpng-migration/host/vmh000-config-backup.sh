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
# A dump counts as saved only when the compressed file passes `gzip -t` and is at least 1 KiB (E108, 2026-12-01: a
# full card used to leave a cut-short .gz that was logged as "saved"). Failures go to syslog only, so
# scripts/host-health.sh checks from the Mac that the newest pool-db dump is younger than 36 h, at least 1 KiB and
# gzip-valid.
set -u
DEST=/mnt/sdbackup
KEEP=14
log() { logger -t vmh000-backup "$*"; }

# Only write to the card if it is really mounted (otherwise we would fill the root filesystem).
if ! mountpoint -q "$DEST"; then mount "$DEST" 2>/dev/null; fi
mountpoint -q "$DEST" || { log "ERROR: $DEST not mounted; backup skipped"; exit 1; }

stamp=$(date +%Y%m%d-%H%M%S)
mkdir -p "$DEST/pool-db" "$DEST/dom0-files"

dump="$DEST/pool-db/pool-db-$stamp.xml"
if xe pool-dump-database file-name="$dump" >/dev/null 2>&1 && [ -s "$dump" ]; then
  # gzip's status, the archive's integrity and its size are all checked: any one failing means no good copy.
  if gzip -f "$dump" && gzip -t "$dump.gz" 2>/dev/null && [ "$(stat -c %s "$dump.gz")" -ge 1024 ]; then
    log "pool database saved: pool-db-$stamp.xml.gz ($(stat -c %s "$dump.gz") bytes)"
  else
    log "ERROR: compressing the pool database failed (card full?): pool-db-$stamp.xml.gz is missing, damaged or under 1 KiB"; rc=1
  fi
else
  log "ERROR: xe pool-dump-database failed or wrote an empty file"; rc=1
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
