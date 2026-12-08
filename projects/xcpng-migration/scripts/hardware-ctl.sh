#!/bin/zsh
# hardware-ctl.sh: the OWNER's controls for the broker's hardware monitor (phase 12: iLO Redfish + dom0 readings, overheat
# guest shutdown "A1", hung-host NMI / ForceRestart "A2"). The settings live only in ~/.local/share/vmh000-xcpng/hardware.json
# on the Mac; the broker re-reads them every tick and has no HTTP route to change them, so neither the agent nor its model
# can switch an action on, or clear the breaker. (The broker's GET /v1/hardware and POST /v1/hardware/test-push only read
# and push.)
#
# Usage: hardware-ctl.sh status                          settings, breaker, A1/A2 records, scopes, readings and findings
#        hardware-ctl.sh on | off                        the monitor as a whole (off: no readings, no findings, no action)
#        hardware-ctl.sh mode <overheat|hung> <observe|act>
#        hardware-ctl.sh reset [--close-a1] [--close-a2]
#                                                        clears the breaker (the hung scope stays in observe: switch it
#                                                        back with `mode hung act`). --close-a1 also closes the overheat
#                                                        episode record (a1; what was stopped stays on record), --close-a2
#                                                        the finished hung-host record (a2; only when its phase is done or
#                                                        failed). `status` shows both records, so decide first.
#                                                        Writes hardware-reset.json; the broker applies it at its next
#                                                        tick (within about 30 s) and logs who asked.
#        hardware-ctl.sh rebaseline [fans|health|power|all]
#                                                        takes a fresh baseline from the next good reading (default all):
#                                                        fans = the missing-fan list, health = the system health, power =
#                                                        the power supplies. Use it after fitting a new fan or replacing a
#                                                        part, so "health improved vs baseline" and the missing-fan note
#                                                        stop. The controller slot and firmware are kept. The broker
#                                                        REFUSES it while an overheat (a1) or hung-host (a2) record is open
#                                                        (it could hide a real fault). `status` shows the baseline.
#                                                        Writes hardware-rebaseline.json (a request still waiting is merged,
#                                                        not overwritten). The broker keeps it pending and takes it only when
#                                                        no episode is open and no maintenance lock is held; it only ever
#                                                        forgives what has mended (a fan that now reads, health OK, a PSU no
#                                                        worse), never a new fault, and logs what it did not retake.
#        hardware-ctl.sh test-push                       one test push through the broker's Pushover sender
# Every change is written to LOG.md, with who ran it (VMH000_ACTOR) and the parent process.
#
# Test overrides (never set them for real use): HARDWARE_STATE_DIR (state folder, default the real one),
# BROKER_URL (default the live broker), BROKER_TOKEN (skips the Keychain read), HARDWARE_CTL_LOG (LOG.md to append to).
set -u
here=${0:A:h}
S=${HARDWARE_STATE_DIR:-~/.local/share/vmh000-xcpng}
CFG=$S/hardware.json RESET=$S/hardware-reset.json REBASE=$S/hardware-rebaseline.json
BROKER=${BROKER_URL:-http://127.0.0.1:8471}
LOGFILE=${HARDWARE_CTL_LOG:-$here/../LOG.md}
cmd=${1:-status}
# Who made the change (see guard-ctl.sh, E112): VMH000_ACTOR (for example VMH000_ACTOR=owner), else a Claude Code session,
# else an unknown session; stripped of control characters and cut short, as it lands in the operations record.
actor=${VMH000_ACTOR:-${CLAUDECODE:+a Claude Code session}}
actor=${${${actor:-an unknown session}//[[:cntrl:]]/ }[1,60]}
parent=$(ps -o comm= -p $PPID 2>/dev/null)
parent=${${parent//[[:cntrl:]]/ }[1,80]}
logit() { print -r -- "**$(date +%H:%M) Hardware monitor settings** (hardware-ctl.sh, by $actor on the Mac; parent process: ${parent:-unknown}): $*" | /usr/bin/python3 -I $here/log-append.py $LOGFILE $(date +%F) >/dev/null; echo "$*"; }
py() { /usr/bin/python3 -I -c "$1" "${@:2}"; }   # every value goes in as an argument, never into the code
# put(p, s): a complete, fsync'd copy in the same folder renamed over p (the broker re-reads the file every tick and must
# never see a partial one); falls back to writing in place if a sandbox refuses the rename. Same helper as guard-ctl.sh.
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
# The broker token reaches curl as a config file on its standard input (-K -), never as an argument (ps would show it).
broker_call() {   # broker_call <GET|POST> <path>: prints the reply body
  if [[ -z ${BROKER_TOKEN:-} ]]; then source $here/secrets.sh && secret_load BROKER_TOKEN >/dev/null || return 1; fi
  { print -r -- "header = \"Authorization: Bearer ${BROKER_TOKEN}\""; } | curl -s --max-time 20 -K - -X $1 "$BROKER$2"
}
[[ $cmd == (status|on|off|mode|reset|rebaseline|test-push) ]] || { echo "usage: hardware-ctl.sh status|on|off|mode <overheat|hung> <observe|act>|reset [--close-a1] [--close-a2]|rebaseline [fans|health|power|all]|test-push (see the header)"; exit 2; }
# status and test-push need no settings file; the changes do (the broker writes it on its first start with the monitor).
if [[ $cmd != (status|test-push) && ! -f $CFG ]]; then echo "no $CFG yet: the broker writes it on its first start with the hardware monitor"; exit 1; fi
case $cmd in
  status)
    rc=0
    if [[ -f $CFG ]]; then
      py 'import json,sys; c=json.load(open(sys.argv[1])); print("hardware monitor", "ON" if c.get("enabled", True) else "OFF", "| overheat:", c.get("overheat"), "| hung:", c.get("hung"))' $CFG 2>/dev/null || { echo "settings file $CFG is not readable JSON"; rc=1; }
    else echo "no $CFG yet"; fi
    [[ -f $RESET ]] && echo "a reset request is waiting for the broker's next tick"
    [[ -f $REBASE ]] && echo "a rebaseline request is waiting for the broker's next tick (the baseline below is still the old one)"
    # One line and a non-zero exit when the broker is down, answers nothing or answers something that is not the status.
    reply=$(broker_call GET /v1/hardware) || { echo "the broker did not answer at $BROKER (is it running?)"; exit 1; }
    [[ -n $reply ]] || { echo "the broker answered with an empty reply (is it running, and is the token right?)"; exit 1; }
    print -r -- "$reply" | py '
import json,sys
d=json.load(sys.stdin)
if "running" not in d: sys.exit(1)
if not d.get("running"): print("broker: the monitor is not running (HARDWARE_OFF=1, or the broker is down)"); sys.exit(0)
print("breaker:", "ON (hung scope back in observe; hardware-ctl.sh reset)" if d.get("breaker") else "off", "| last reset:", d.get("lastResetAt"), "| last tick:", d.get("last_tick"))
if d.get("last_reset_from_state_loss"): print("  the 24 h guard was set from a STATE LOSS at", d["last_reset_from_state_loss"], "(no real reset is known): the monitor will not reset the host before 24 h have passed")
if d.get("config_error"): print("settings file problem:", d["config_error"])
for k,v in (d.get("scopes") or {}).items(): print(" ", k, v.get("mode"), "| observed:", v.get("observedHours"), "h of successful ticks")
a1=d.get("a1"); a2=d.get("a2")
print("a1 (overheat shutdown):", ("none" if not a1 else "%s phase %s, stopped %d guest(s)" % (a1.get("at"), a1.get("phase"), len(a1.get("stopped", [])))))
print("a2 (hung host):", ("none" if not a2 else "%s phase %s" % (a2.get("at"), a2.get("phase"))))
b=d.get("baseline") or {}
print("baseline: missing fans:", ", ".join(b.get("fansMissing") or []) or "none", "| system health:", b.get("health") or "not taken yet", "| power supplies:", ", ".join("%s %s" % kv for kv in (b.get("psus") or {}).items()) or "not taken yet", "| controller firmware:", b.get("firmware") or "not taken yet")
if d.get("silentSince"): print("silent since:", d["silentSince"])
if d.get("state_lost"): print("state file was unreadable at:", d["state_lost"], "| acknowledged by a reset:", d.get("state_lost_acknowledged") or "no")
if d.get("save_error"): print("state could not be saved:", d["save_error"])
for f in (d.get("findings") or [])[:15]: print(" ", f.get("level"), f.get("key"), "-", str(f.get("text") or "")[:110])
for w in (d.get("wouldAct") or [])[-5:]: print("  would act:", w.get("at"), w.get("scope"), w.get("what"))' 2>/dev/null || { echo "the broker's reply is not a hardware status (wrong address, or not the broker?)"; exit 1; }
    exit $rc
    ;;
  rebaseline)
    part=${2:-all}
    [[ $part == (fans|health|power|all) && $# -le 2 ]] || { echo "usage: hardware-ctl.sh rebaseline [fans|health|power|all]"; exit 2; }
    # The request file carries who asked; the broker applies it at its next tick, deletes it and writes its own LOG line.
    # (A request while an a1 or a2 record is open is refused by the broker, which says so in LOG.md.)
    py "$PUT"'import json,sys,os,datetime; p,actor,part=sys.argv[1:4]
want=["fans","health","power"] if part=="all" else [part]
# A request still waiting is merged, never overwritten: its parts are kept (a second call must not lose the first).
try:
    old=json.load(open(p)).get("parts", []) if os.path.exists(p) else []
except Exception:
    old=[]
parts=[x for x in ["fans","health","power"] if x in want or x in old]
d={"actor":actor,"at":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),"parts":parts}
put(p, json.dumps(d,indent=1))' $REBASE $actor $part 2>/dev/null || { echo "could not write $REBASE"; exit 1; }
    logit "rebaseline requested ($part); the next good reading takes the new baseline (the broker applies it at its next tick, and refuses while an a1 or a2 record is open)" ;;
  test-push)
    reply=$(broker_call POST /v1/hardware/test-push) || { echo "the broker did not answer at $BROKER (is it running?)"; exit 1; }
    print -r -- "$reply" | py 'import json,sys; d=json.load(sys.stdin); print("test push:", "sent" if d.get("ok") else "the broker refused it"); sys.exit(0 if d.get("ok") else 1)' 2>/dev/null || { echo "test push: not sent (empty or unexpected reply from the broker)"; exit 1; }
    ;;
  on|off)
    py "$PUT"'import json,sys; p=sys.argv[1]; c=json.load(open(p)); c["enabled"]=sys.argv[2]=="on"; put(p, json.dumps(c,indent=1))' $CFG $cmd 2>/dev/null || { echo "could not change $CFG (not readable JSON, or not writable)"; exit 1; }
    logit "hardware monitor turned ${(U)cmd}" ;;
  mode)
    scope=${2:?scope: overheat|hung} m=${3:?mode: observe|act}
    [[ $scope == (overheat|hung) && $m == (observe|act) ]] || { echo "usage: hardware-ctl.sh mode <overheat|hung> <observe|act>"; exit 2; }
    # Only the key the broker's checkConfig accepts is written; every other key in the file is kept.
    py "$PUT"'import json,sys; p=sys.argv[1]; c=json.load(open(p)); c[sys.argv[2]]=sys.argv[3]; put(p, json.dumps(c,indent=1))' $CFG $scope $m 2>/dev/null || { echo "could not change $CFG (not readable JSON, or not writable)"; exit 1; }
    logit "$scope set to $m" ;;
  reset)
    close_a1=0 close_a2=0
    for a in "${@:2}"; do
      case $a in --close-a1) close_a1=1 ;; --close-a2) close_a2=1 ;; *) echo "usage: hardware-ctl.sh reset [--close-a1] [--close-a2]"; exit 2 ;; esac
    done
    # The request file carries who asked; the broker applies it at its next tick, deletes it and writes its own LOG line.
    py "$PUT"'import json,sys,datetime; p,actor,a1,a2=sys.argv[1:5]
d={"actor":actor,"at":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
if a1=="1": d["a1"]="close"
if a2=="1": d["a2"]="close"
put(p, json.dumps(d,indent=1))' $RESET $actor $close_a1 $close_a2 2>/dev/null || { echo "could not write $RESET"; exit 1; }
    logit "reset requested (breaker$( ((close_a1)) && print ', a1 close')$( ((close_a2)) && print ', a2 close')); the broker applies it at its next tick" ;;
esac
