#!/bin/bash
# hw-read.sh: READ-ONLY hardware readings from dom0 for the broker's hardware monitor (phase 12).
# Run from the Mac as:  ssh -o BatchMode=yes -i <admin key> root@<dom0> 'bash -s' < hw-read.sh
# (the script travels on stdin, so nothing is installed on dom0 and a stale copy can never run).
#
# Prints four sections, each opened by a line "### <name>" that broker/hw-rules.ts parseDom0() splits on:
#   ### ssacli-status   `ssacli ctrl all show status`  (finds the controller's slot)
#   ### ssacli-detail   `ssacli ctrl slot=<n> show detail`  (status, firmware, Controller Temperature)
#   ### ssacli-config   `ssacli ctrl slot=<n> show config`  (arrays, logical and physical drives)
#   ### xl-dmesg        Xen's ring buffer, only lines that mention machine checks or hardware errors
#
# Safety: every command runs under `timeout -k 5 20` so a hung RAID controller cannot hang the SSH session (a hung
# ssacli is itself a finding: the section simply comes out empty or short). The script only reads: no writes, no
# state change, no controller commands other than `show`. A section that fails prints nothing after its header;
# the exit status is always 0 so the broker judges by the content, not by this script's status.
# Never prints a serial number deliberately, but ssacli does: the broker keeps the text in memory only.

SSACLI=$(command -v ssacli || true)
# Fall back to the usual install paths when root's PATH lacks ssacli (the HPE package puts it outside /usr/bin).
for p in /usr/sbin/ssacli /opt/smartstorageadmin/ssacli/bin/ssacli /opt/hp/hpssacli/bld/hpssacli; do
	[ -z "$SSACLI" ] && [ -x "$p" ] && SSACLI=$p
done

# run <timeout seconds> <command...>: one command under a time limit; its stderr is dropped (ssacli warns noisily).
# `-k 5` sends SIGKILL five seconds after the SIGTERM at the limit: a controller that hangs in uninterruptible I/O ignores
# SIGTERM, and without -k the session would hang with it. dom0 is CentOS-based with GNU coreutils, whose timeout takes -k.
run() { timeout -k 5 "$@" 2>/dev/null; }

echo "### ssacli-status"
STATUS=""
if [ -n "$SSACLI" ]; then
	STATUS=$(run 20 "$SSACLI" ctrl all show status)
	printf '%s\n' "$STATUS"
fi
echo

# The slot is the number in "... in Slot 4"; the first controller is the one the monitor watches (the H240).
SLOT=$(printf '%s\n' "$STATUS" | sed -n 's/.* in Slot \([0-9][0-9]*\).*/\1/p' | head -1)

echo "### ssacli-detail"
if [ -n "$SSACLI" ] && [ -n "$SLOT" ]; then
	run 20 "$SSACLI" ctrl slot="$SLOT" show detail
fi
echo

echo "### ssacli-config"
if [ -n "$SSACLI" ] && [ -n "$SLOT" ]; then
	run 20 "$SSACLI" ctrl slot="$SLOT" show config
fi
echo

echo "### xl-dmesg"
# grep exits 1 when nothing matches: harmless, the section is just empty.
run 20 xl dmesg | grep -iE 'machine check|mce|hardware error' | tail -20
exit 0
