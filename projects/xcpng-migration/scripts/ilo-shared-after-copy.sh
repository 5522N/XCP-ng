#!/bin/zsh
# OBSOLETE since 2026-11-29: written for the ESXi host that XCP-ng replaced (ESXi SSH key, /opt/tools/hponcfg); kept
# only as a record of the migration (owner's decision: not deleted, not moved). It CHANGES the iLO's network port,
# and site.conf's SITE_DOM0 now names the XCP-ng dom0, so it refuses to start unless VMH000_RUN_OBSOLETE=1 is set
# (fix pass 2026-12-01, E114); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# ilo-shared-after-copy.sh: once the VM copy (pull-flats.sh) logs "ALL DONE: verified",
# switch the iLO 4 from its (absent) dedicated port to the Shared Network Port on NIC 1,
# then confirm the setting and that the iLO (SITE_ILO) answers. Authorised by the user 2026-11-29.
# If the copy finishes WITH FAILURES, the iLO is left alone so a re-copy is not disturbed.
# Results go to ~/VMs/vmh000-export/ilo-shared.log (watched by a Monitor).
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
LOG=~/VMs/vmh000-export/ilo-shared.log
PULL=~/VMs/vmh000-export/pull.log
K=~/.ssh/esxi_vmh000_rsa; H=root@$SITE_DOM0
SSH=(ssh -o BatchMode=yes -i $K $H)
# The two RIBCL files are written to a fresh temporary folder, removed on exit (E114: this used to be one old
# Claude Code session's scratch folder, gone after a reboot, so the files were never written).
D=$(mktemp -d "${TMPDIR:-/tmp}/ilo-shared.XXXXXX") || exit 1
trap 'command rm -rf -- "$D"' EXIT
log() { echo "$(date +%T) $*" >> $LOG; }
log "waiting for copy to finish"
# Only count ALL DONE lines written after the pull-flats.sh restart marker.
until sed -n '/restart: SSH stream copy of flat extents/,$p' $PULL | grep -q 'ALL DONE'; do sleep 20; done
if ! sed -n '/restart: SSH stream copy of flat extents/,$p' $PULL | grep -q 'ALL DONE: verified'; then
  log "SKIPPED: copy finished with failures; iLO not changed"; exit 1
fi
log "copy verified; switching iLO to shared network port"
# RIBCL write: hponcfg ignores the LOGIN credentials when run on the host itself.
printf '<RIBCL VERSION="2.0"><LOGIN USER_LOGIN="x" PASSWORD="x"><RIB_INFO MODE="write"><MOD_NETWORK_SETTINGS><SHARED_NETWORK_PORT VALUE="Y"/></MOD_NETWORK_SETTINGS></RIB_INFO></LOGIN></RIBCL>\n' > $D/ilo-snp.xml
printf '<RIBCL VERSION="2.0"><LOGIN USER_LOGIN="x" PASSWORD="x"><RIB_INFO MODE="read"><GET_NETWORK_SETTINGS/></RIB_INFO></LOGIN></RIBCL>\n' > $D/ilo-get.xml
scp -q -o BatchMode=yes -i $K $D/ilo-snp.xml $D/ilo-get.xml $H:/tmp/ 2>/dev/null
$SSH '/opt/tools/hponcfg -f /tmp/ilo-snp.xml 2>&1 | grep -iE "STATUS|MESSAGE|succeed|error"' >> $LOG 2>/dev/null
log "change sent; iLO resets itself (about a minute)"
# Wait up to 5 minutes for the iLO to come back on SITE_ILO via NIC 1.
ok=0
for i in $(seq 1 30); do
  sleep 10
  if curl -sk -o /dev/null --max-time 4 https://$SITE_ILO/; then ok=1; break; fi
done
$SSH '/opt/tools/hponcfg -f /tmp/ilo-get.xml 2>&1 | grep -E "SHARED_NETWORK_PORT|IP_ADDRESS|ENABLE_NIC"; rm -f /tmp/ilo-snp.xml /tmp/ilo-get.xml' >> $LOG 2>/dev/null
\rm -f $D/ilo-snp.xml $D/ilo-get.xml
if [[ $ok == 1 ]]; then log "ILO DONE: $SITE_ILO answers HTTPS"; else log "ILO DONE: NOT reachable after 5 minutes"; fi
