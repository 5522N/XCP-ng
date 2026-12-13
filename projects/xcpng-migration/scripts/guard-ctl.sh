#!/bin/zsh
# guard-ctl.sh: the OWNER's controls for the broker's guard (emergency containment, projects/management-agent/PHASE8.md 8c).
# The guard's settings live only in ~/.local/share/vmh000-xcpng/guard.json on the Mac; the broker re-reads them every
# 30 s and has no HTTP route to change them, so neither the agent nor its model can turn the guard down or off.
#
# Usage: guard-ctl.sh status                         settings, last run, would-act counts, recent findings, contained VMs
#        guard-ctl.sh on | off                       the guard as a whole (off: no sampling, no findings, no containment)
#        guard-ctl.sh mode <sandboxes|others> <observe|act>
#        guard-ctl.sh act-from <sandboxes|others> <YYYY-MM-DD|none>   date to switch to act if the observe period was clean
#        guard-ctl.sh hold <vm> <minutes>            exempt one VM (tests that probe on purpose); at most 120 min
#        guard-ctl.sh unhold <vm>
# Release a contained VM: approve its vm_release plan in the broker's approval window (Touch ID; the console links to it),
# or by hand:
#        zsh scripts/vm-contain.sh release <vm> "<why>"
# Every change is written to LOG.md, with who ran it (VMH000_ACTOR, see below) and the parent process.
set -u
here=${0:A:h}
S=~/.local/share/vmh000-xcpng
CFG=$S/guard.json HOLD=$S/guard-hold.json
cmd=${1:-status}
# Who made the change, for LOG.md (E112, 2026-12-01: every entry used to say "by the owner", whoever ran it, so the
# audit trail of this safety switch could not tell the owner from an agent session or a test script). Set
# VMH000_ACTOR (for example VMH000_ACTOR=owner); otherwise a run from Claude Code (CLAUDECODE set) says so, and
# anything else is "an unknown session". The parent process's executable name is logged too (only the name, not its
# command line, which could carry typed text into the record; review finding 6). Both are cut short and stripped
# of control characters, as they land in the operations record.
actor=${VMH000_ACTOR:-${CLAUDECODE:+a Claude Code session}}
actor=${${${actor:-an unknown session}//[[:cntrl:]]/ }[1,60]}
parent=$(ps -o comm= -p $PPID 2>/dev/null)
parent=${${parent//[[:cntrl:]]/ }[1,80]}
logit() { print -r -- "**$(date +%H:%M) Guard settings** (guard-ctl.sh, by $actor on the Mac; parent process: ${parent:-unknown}): $*" | /usr/bin/python3 -I $here/log-append.py $here/../LOG.md $(date +%F) >/dev/null; echo "$*"; }
py() { /usr/bin/python3 -I -c "$1" "${@:2}"; }   # every value goes in as an argument, never into the code
# Settings files are replaced whole, never rewritten in place (E113, 2026-12-01): the broker re-reads them every
# 30-60 s, and a read between the truncate and the write saw an empty or partial file (a crash there left it empty).
# put(p, s) writes a complete, fsync'd copy in the same folder and renames it over p; if a sandbox refuses the
# rename (EPERM) it falls back to writing in place, as before. Prepended to every Python program below that writes.
# (No single quotes in it: the programs are single-quoted shell words.)
PUT='import os, tempfile
def put(p, s):
    fd, t = tempfile.mkstemp(dir=os.path.dirname(p) or ".", prefix=".ctl-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(s); f.flush(); os.fsync(f.fileno())
        if os.path.exists(p):
            os.chmod(t, os.stat(p).st_mode & 0o777)   # keep the mode of the file (mkstemp makes 0600)
        os.replace(t, p)
    except PermissionError:
        os.unlink(t)
        with open(p, "w") as f:
            f.write(s)
    except BaseException:
        os.unlink(t)
        raise
'
[[ -f $CFG ]] || { echo "no $CFG yet: the broker writes it on its first start with the guard"; exit 1; }
case $cmd in
  status)
    py 'import json,sys; c=json.load(open(sys.argv[1])); print("guard", "ON" if c["enabled"] else "OFF", "| sandboxes:", c["sandboxes"], "| others:", c["others"], "| act_from:", c.get("act_from"))' $CFG
    [[ -f $HOLD ]] && py 'import json,sys; print("holds:", json.load(open(sys.argv[1])).get("vms"))' $HOLD
    source $here/secrets.sh && secret_load BROKER_TOKEN >/dev/null || exit 1
    # The broker token reaches curl as a config file on its standard input (`-K -`), never as an argument: a `-H`
    # value sits in curl's argument list, which any local user can read with `ps` while curl runs. `print` is a zsh
    # builtin, so it starts no process of its own. xo-api.sh and gate-phase3.sh hand their tokens over the same way.
    { print -r -- "header = \"Authorization: Bearer ${BROKER_TOKEN}\""; } | curl -s -K - http://127.0.0.1:8471/v1/guard | py '
import json,sys
d=json.load(sys.stdin)
print("last run:", d.get("last_run"), "| errors:", d.get("errors"), d.get("last_error") or "", "| would-act:", d.get("would_act"), "| samples:", d.get("samples"), "| gw events (5 min):", d.get("events_5min"))
print("contained:", d.get("contained"))
for f in d.get("findings", [])[:15]: print(" ", f["last"][:16], f["rule"], f["vm"], "-", f.get("action"), "-", f["evidence"][:110])'
    ;;
  on|off)
    py "$PUT"'import json,sys; p=sys.argv[1]; c=json.load(open(p)); c["enabled"]=sys.argv[2]=="on"; put(p, json.dumps(c,indent=1))' $CFG $cmd
    logit "guard turned ${(U)cmd}" ;;
  mode)
    scope=${2:?scope: sandboxes|others} m=${3:?mode: observe|act}
    [[ $scope == (sandboxes|others) && $m == (observe|act) ]] || { echo "usage: guard-ctl.sh mode <sandboxes|others> <observe|act>"; exit 2; }
    py "$PUT"'import json,sys; p=sys.argv[1]; c=json.load(open(p)); c[sys.argv[2]]=sys.argv[3]; put(p, json.dumps(c,indent=1))' $CFG $scope $m
    logit "$scope set to $m" ;;
  act-from)
    scope=${2:?scope} d=${3:?date or none}
    [[ $scope == (sandboxes|others) && ( $d == none || $d =~ '^20[0-9]{2}-[01][0-9]-[0-3][0-9]$' ) ]] || { echo "usage: guard-ctl.sh act-from <sandboxes|others> <YYYY-MM-DD|none>"; exit 2; }
    py "$PUT"'import json,sys; p=sys.argv[1]; c=json.load(open(p)); a=c.setdefault("act_from",{}); (a.pop(sys.argv[2],None) if sys.argv[3]=="none" else a.__setitem__(sys.argv[2],sys.argv[3])); put(p, json.dumps(c,indent=1))' $CFG $scope $d
    logit "$scope act-from set to $d" ;;
  hold|unhold)
    vm=${2:?vm name}
    [[ $vm != */* && $vm != *[[:cntrl:]]* ]] || { echo "bad VM name"; exit 2; }
    mins=${3:-0}
    [[ $cmd == unhold || ( $mins =~ '^[0-9]+$' && $mins -ge 1 && $mins -le 120 ) ]] || { echo "minutes: 1-120"; exit 2; }
    py "$PUT"'import json,sys,os,datetime
p,vm,cmd,m=sys.argv[1],sys.argv[2],sys.argv[3],int(sys.argv[4])
d=json.load(open(p)) if os.path.exists(p) else {"vms":{}}
if cmd=="hold": d.setdefault("vms",{})[vm]=(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=m)).strftime("%Y-%m-%dT%H:%M:%SZ")
else: d.setdefault("vms",{}).pop(vm,None)
put(p, json.dumps(d,indent=1))' $HOLD $vm $cmd $mins
    [[ $cmd == hold ]] && logit "hold $vm for $mins min" || logit "unhold $vm" ;;
  *) echo "usage: guard-ctl.sh status|on|off|mode|act-from|hold|unhold (see the header)"; exit 2 ;;
esac
