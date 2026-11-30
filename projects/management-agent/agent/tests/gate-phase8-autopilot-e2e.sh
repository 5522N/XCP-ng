#!/bin/zsh
# gate-phase8-autopilot-e2e.sh: phase 8 live test (PHASE8.md), first run 2026-11-30 from the session scratch folder as ap_e2e.sh.
# Changes real VMs on vmh000 (the test VM p5-test-arch, removed 2026-11-30: rebuild it, or edit the VM name, first).
# Autopilot end-to-end test on the test VM p5-test-arch (PHASE8.md 8b gate). The AUTOPILOT does every fix; this
# script only sets up the faults and watches. Each observation is one line in $OUT (so a Monitor can follow it).
#   A service: a oneshot unit that fails on its first run per boot is on the VM's list -> the autopilot restarts it
#   B start:   the guest powers itself off (no API shutdown) -> announced, started after the 10 min grace
#   C reboot:  sshd stopped (port 22 silent) -> rebooted after 15 min
# Cleanup: p5-test-arch removed from remediation.json, the unit removed, the VM shut down through xe (deliberate).
set -u
OUT=${OUT:-${TMPDIR:-/tmp}/gate-phase8-autopilot-e2e.out}   # one line per step; follow it with tail -f
ROOT=${0:A:h}/../../../..   # repository root (tests -> agent -> management-agent -> projects -> root)
CFG=$ROOT/projects/management-agent/remediation.json
K=~/.ssh/vmh000_xcpng_ed25519
source $ROOT/projects/xcpng-migration/scripts/site.sh || exit 1   # dom0's address (site.conf)
DOM0=(ssh -o BatchMode=yes -i $K root@$SITE_DOM0)
say() { echo "$(date +%T) $*" >> $OUT; }
U=$("${DOM0[@]}" 'xe vm-list name-label=p5-test-arch --minimal' 2>/dev/null)
pw() { "${DOM0[@]}" "xe vm-param-get uuid=$U param-name=power-state" 2>/dev/null; }
ipof() { "${DOM0[@]}" "xe vm-param-get uuid=$U param-name=networks" 2>/dev/null | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}'; }
G() { ssh -o BatchMode=yes -o ConnectTimeout=5 -o UserKnownHostsFile=~/.ssh/known_hosts_vmh000 -i $K ops@$(ipof) "$@"; }
cfgset() { /usr/bin/python3 -I -c 'import json,sys; p=sys.argv[1]; c=json.load(open(p))
if sys.argv[2]=="add": c["keep_running"]["p5-test-arch"]={"probe":22}; c["services"]["p5-test-arch"]=["p8-test.service"]
else: c["keep_running"].pop("p5-test-arch",None); c["services"].pop("p5-test-arch",None)
open(p,"w").write(json.dumps(c,indent=1)+"\n")' $CFG $1; }
: > $OUT
say "START uuid $U power $(pw)"
[[ $(pw) == halted ]] && { "${DOM0[@]}" "xe vm-start uuid=$U" >/dev/null 2>&1; say "started by the test (setup)"; }
for i in {1..40}; do [[ -n $(ipof) ]] && G true 2>/dev/null && break; sleep 10; done
say "setup: up at $(ipof)"
G 'sudo tee /etc/systemd/system/p8-test.service >/dev/null <<EOF
[Unit]
Description=phase 8 autopilot test: fails on its first run after each boot, succeeds when restarted
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c "test -f /run/p8ok || { touch /run/p8ok; exit 1; }"
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload; sudo systemctl enable p8-test.service >/dev/null 2>&1; sudo rm -f /run/p8ok; sudo systemctl start p8-test.service; systemctl is-failed p8-test.service' 2>&1 | tail -1 | read st
say "setup: p8-test.service is $st"
cfgset add; say "setup: p5-test-arch added to remediation.json (keep-running probe 22, services p8-test.service)"
# A: wait for the autopilot to restart the unit (checked every 5 min).
for i in {1..80}; do s=$(G 'systemctl is-active p8-test.service' 2>/dev/null); [[ $s == active ]] && break; sleep 10; done
say "A service: p8-test.service is ${s:-unknown} (expected active, restarted by the autopilot)"
# B: the guest powers itself off.
G 'sudo systemctl poweroff' >/dev/null 2>&1; sleep 20
say "B start: guest powered itself off; power $(pw); waiting for the autopilot (grace 10 min)"
for i in {1..120}; do [[ $(pw) == running ]] && break; sleep 10; done
say "B start: power $(pw) (expected running, started by the autopilot)"
for i in {1..40}; do [[ -n $(ipof) ]] && G true 2>/dev/null && break; sleep 10; done
say "B start: ssh answers at $(ipof)"
# After the boot the unit failed again; the autopilot restarts it once more (limit 3/day).
for i in {1..80}; do s=$(G 'systemctl is-active p8-test.service' 2>/dev/null); [[ $s == active ]] && break; sleep 10; done
say "A' service after boot: p8-test.service is ${s:-unknown}"
# C: sshd stopped -> port 22 silent -> reboot after 15 min.
boot1=$(G 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null)
G 'sudo systemctl stop sshd.socket sshd.service 2>/dev/null; sudo systemctl stop sshd' >/dev/null 2>&1
say "C reboot: sshd stopped (boot $boot1); waiting for the autopilot (15 min)"
for i in {1..180}; do b=$(G 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null); [[ -n $b && $b != $boot1 ]] && break; sleep 10; done
say "C reboot: boot id now ${b:-unreachable} (expected a new one, rebooted by the autopilot)"
# Cleanup.
cfgset remove; say "cleanup: p5-test-arch removed from remediation.json"
G 'sudo systemctl disable --now p8-test.service >/dev/null 2>&1; sudo rm -f /etc/systemd/system/p8-test.service; sudo systemctl daemon-reload' 2>/dev/null
"${DOM0[@]}" "xe vm-shutdown uuid=$U" >/dev/null 2>&1; say "cleanup: unit removed; p5-test-arch shut down through xe (power $(pw))"
say "DONE"
