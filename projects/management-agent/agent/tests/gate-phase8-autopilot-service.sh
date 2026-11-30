#!/bin/zsh
# gate-phase8-autopilot-service.sh: phase 8 live test (PHASE8.md), first run 2026-11-30 from the session scratch folder as ap_svc.sh.
# Changes real VMs on vmh000 (the test VM p5-test-arch, removed 2026-11-30: rebuild it, or edit the VM name, first).
# One UNDISTURBED autopilot service fix on p5-test-arch (PHASE8.md 8b): the two live service runs were disturbed by the
# end-to-end test (power-off, then sshd stopped inside the 2-minute verification), so "done" was never seen.
# The autopilot does the fix; this script only plants the fault, waits for the plan's outcome in the autopilot status,
# then cleans up (VM out of remediation.json, unit removed, VM shut down through xe). One line per step in $OUT.
set -u
OUT=${OUT:-${TMPDIR:-/tmp}/gate-phase8-autopilot-service.out}   # one line per step; follow it with tail -f
ROOT=${0:A:h}/../../../..   # repository root (tests -> agent -> management-agent -> projects -> root)
CFG=$ROOT/projects/management-agent/remediation.json
APC=$ROOT/projects/xcpng-migration/scripts/autopilot-ctl.sh
K=~/.ssh/vmh000_xcpng_ed25519
source $ROOT/projects/xcpng-migration/scripts/site.sh || exit 1   # dom0's address (site.conf)
DOM0=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
say() { echo "$(date +%T) $*" >> $OUT; }
U=$("${DOM0[@]}" 'xe vm-list name-label=p5-test-arch --minimal' 2>/dev/null)
pw() { "${DOM0[@]}" "xe vm-param-get uuid=$U param-name=power-state" 2>/dev/null; }
ipof() { "${DOM0[@]}" "xe vm-param-get uuid=$U param-name=networks" 2>/dev/null | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}'; }
G() { ssh -o BatchMode=yes -o ConnectTimeout=5 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$(ipof) "$@"; }
# The service check runs only for keep-running VMs, so the VM is added to both lists (it stays up and its SSH answers
# throughout, so the start and reboot rules have nothing to do); removed from both BEFORE the deliberate xe shutdown.
cfgset() { /usr/bin/python3 -I -c 'import json,sys; p=sys.argv[1]; c=json.load(open(p))
if sys.argv[2]=="add": c["keep_running"]["p5-test-arch"]={"probe":22}; c["services"]["p5-test-arch"]=["p8-test.service"]
else: c["keep_running"].pop("p5-test-arch",None); c["services"].pop("p5-test-arch",None)
open(p,"w").write(json.dumps(c,indent=1)+"\n")' $CFG $1; }
: > $OUT
say "START power $(pw)"
[[ $(pw) == halted ]] && { "${DOM0[@]}" "xe vm-start uuid=$U" >/dev/null 2>&1; say "started by the test (setup)"; }
for i in {1..40}; do [[ -n $(ipof) ]] && G true 2>/dev/null && break; sleep 10; done
say "setup: up at $(ipof)"
G 'sudo tee /etc/systemd/system/p8-test.service >/dev/null <<UNIT
[Unit]
Description=phase 8 autopilot test: fails on its first run after each boot, succeeds when restarted
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c "test -f /run/p8ok || { touch /run/p8ok; exit 1; }"
UNIT
sudo systemctl daemon-reload; sudo rm -f /run/p8ok; sudo systemctl start p8-test.service; systemctl is-failed p8-test.service' 2>&1 | tail -1 | read st
say "setup: p8-test.service is $st"
cfgset add; say "setup: p5-test-arch keep-running (probe 22) with services p8-test.service"
# Wait until the autopilot status shows an outcome for a service fix on this unit started after setup.
t0=$(date -u +%Y-%m-%dT%H:%M)
for i in {1..90}; do
  line=$(zsh $APC status 2>/dev/null | grep "service p5-test-arch/p8-test.service" | head -1)
  at=$(print -r -- $line | awk '{print $1}')
  [[ -n $line && ! $at < $t0 && $line != *" - running - "* ]] && break
  sleep 20
done
say "autopilot: ${line:-no outcome seen}"
cfgset remove; say "cleanup: p5-test-arch removed from remediation.json"
G 'sudo systemctl disable --now p8-test.service >/dev/null 2>&1; sudo rm -f /etc/systemd/system/p8-test.service; sudo systemctl daemon-reload' 2>/dev/null
"${DOM0[@]}" "xe vm-shutdown uuid=$U" >/dev/null 2>&1; say "cleanup: unit removed; p5-test-arch shut down through xe (power $(pw))"
say "DONE"
