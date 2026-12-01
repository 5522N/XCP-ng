#!/bin/zsh
# autopilot-ctl.sh: the OWNER's controls for the broker's autopilot (routine fixes, projects/management-agent/PHASE8.md 8b).
# The switch lives only in ~/.local/share/vmh000-xcpng/autopilot.json on the Mac (no HTTP route changes it), and
# what it may do is in projects/management-agent/remediation.json (keep-running VMs and their probe ports, the services
# it may restart). A VM tagged `maintenance` in XO is left alone.
#
# Usage: autopilot-ctl.sh status            switch, liveness of keep-running VMs, running fixes, breakers, recent fixes
#        autopilot-ctl.sh on | off
#        autopilot-ctl.sh reset <runbook> <target>   clear a circuit breaker (after 2 failures in a row), e.g. reset start <vm-name>
# Every change is written to LOG.md, with who ran it (VMH000_ACTOR, see below) and the parent process.
set -u
here=${0:A:h}
S=~/.local/share/vmh000-xcpng
SW=$S/autopilot.json ST=$S/autopilot-state.json
cmd=${1:-status}
# Who made the change, for LOG.md (E112, 2026-12-01: every entry used to say "by the owner", whoever ran it, so the
# audit trail of this safety switch could not tell the owner from an agent session or a test script). Set
# VMH000_ACTOR (for example VMH000_ACTOR=owner); otherwise a run from Claude Code (CLAUDECODE set) says so, and
# anything else is "an unknown session". The parent process's command line is logged too. Both are cut short and
# stripped of control characters, as they land in the operations record.
actor=${VMH000_ACTOR:-${CLAUDECODE:+a Claude Code session}}
actor=${${${actor:-an unknown session}//[[:cntrl:]]/ }[1,60]}
parent=$(ps -o command= -p $PPID 2>/dev/null)
parent=${${parent//[[:cntrl:]]/ }[1,80]}
logit() { print -r -- "**$(date +%H:%M) Autopilot settings** (autopilot-ctl.sh, by $actor on the Mac; parent process: ${parent:-unknown}): $*" | /usr/bin/python3 -I $here/log-append.py $here/../LOG.md $(date +%F) >/dev/null; echo "$*"; }
py() { /usr/bin/python3 -I -c "$1" "${@:2}"; }
case $cmd in
  status)
    source $here/secrets.sh && secret_load BROKER_TOKEN >/dev/null || exit 1
    curl -s -H "Authorization: Bearer $BROKER_TOKEN" http://127.0.0.1:8471/v1/autopilot | py '
import json,sys,time
d=json.load(sys.stdin)
if d.get("running") is False: print("autopilot not running in the broker"); sys.exit()
# (No single quotes in this Python: the whole program is one single-quoted shell word.)
hm=lambda ms: time.strftime("%H:%M", time.localtime(ms/1000))
print("autopilot", "ON" if d["enabled"] else "OFF", "| keep-running:", ", ".join("%s:%s" % (k, v["probe"]) for k,v in d["config"]["keep_running"].items()))
for vm,l in d["liveness"].items():
  ok=l.get("lastOk"); f=l.get("failingSince")
  print("  %s: last ok %s%s" % (vm, hm(ok) if ok else "never", "; FAILING since " + hm(f) if f else ""))
print("running:", d["running"] or "nothing", "| breakers open:", d["breaker"] or "none", "| halted, waiting to start:", d["halted_waiting"] or "none")
for r in d["recent"][:12]: print(" ", r["at"][:16], r["rb"], r["target"], "-", r.get("outcome","running"), "-", r["why"][:90])'
    ;;
  on|off)
    py 'import json,sys; open(sys.argv[1],"w").write(json.dumps({"enabled": sys.argv[2]=="on"}, indent=1))' $SW $cmd
    logit "autopilot turned ${(U)cmd}" ;;
  reset)
    rb=${2:?runbook} target=${3:?target}
    [[ $rb == (start|reboot|service|backup|snapshot|patch) ]] || { echo "runbook: start|reboot|service|backup|snapshot|patch"; exit 2; }
    # The broker applies the request on its next cycle (within a minute) and deletes the file.
    py 'import json,sys,os; p=sys.argv[1]; d=json.load(open(p)) if os.path.exists(p) else {"keys":[]}; d["keys"].append(sys.argv[2]+":"+sys.argv[3]); open(p,"w").write(json.dumps(d))' $S/autopilot-reset.json $rb $target
    logit "circuit breaker reset requested: $rb $target (applied within a minute)" ;;
  *) echo "usage: autopilot-ctl.sh status|on|off|reset <runbook> <target>"; exit 2 ;;
esac
