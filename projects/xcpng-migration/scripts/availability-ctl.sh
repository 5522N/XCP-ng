#!/bin/zsh
# availability-ctl.sh: the OWNER's controls for the VM outage history (roadmap 2.5/2.6; broker availability.ts). Mac only.
# The broker records outages and their causes by itself; this script only reads them and lets the owner re-class one.
#
# Usage: availability-ctl.sh status                     each VM's 7-day availability and badge, then the last 7 days' outages
#                                                      with their ids (GET /v1/availability and /v1/availability/outages)
#        availability-ctl.sh mark <outage id> planned|unplanned|unexplained "<why>"
#                                                      asks the broker to re-class one outage. Appends one JSON line
#                                                      {id, cls, why, at, by: "owner"} to the request file
#                                                      ~/.local/share/vmh000-xcpng/availability-marks.jsonl (mode 0600); the
#                                                      broker reads new lines every minute, applies each valid one once (the
#                                                      original cause stays beside the mark) and logs what it skipped.
# Why a file and not a route: the agent container shares the broker's token but has no access to that folder, so the agent
# cannot re-class anything (the plan's ruling, as hardware-ctl.sh does for the hardware monitor).
#
# Test overrides (never set them for real use): AVAILABILITY_STATE_DIR (state folder, default the real one),
# BROKER_URL (default the live broker), BROKER_TOKEN (skips the Keychain read).
set -u
umask 077
here=${0:A:h}
S=${AVAILABILITY_STATE_DIR:-~/.local/share/vmh000-xcpng}
MARKS=$S/availability-marks.jsonl
BROKER=${BROKER_URL:-http://127.0.0.1:8471}
cmd=${1:-status}
# A scratch file for the broker's replies (status), removed on every way out. Set at the top level (a trap set inside a
# function would fire when that function returns).
tmp=""
trap '[[ -n $tmp ]] && command rm -f -- $tmp' EXIT
py() { /usr/bin/python3 -I -c "$1" "${@:2}"; }   # every value goes in as an argument, never into the code
say() { print -r -- "${*//[[:cntrl:]]/ }"; }      # one line, control characters replaced
# The broker token reaches curl as a config file on its standard input (-K -), never as an argument (ps would show it).
broker_call() {   # broker_call <path>: prints the reply body
  if [[ -z ${BROKER_TOKEN:-} ]]; then source $here/secrets.sh && secret_load BROKER_TOKEN >/dev/null || return 1; fi
  { print -r -- "header = \"Authorization: Bearer ${BROKER_TOKEN}\""; } | curl -s --max-time 20 -K - "$BROKER$1"
}
[[ $cmd == (status|mark) ]] || { say "usage: availability-ctl.sh status | mark <outage id> planned|unplanned|unexplained \"<why>\" (see the header)"; exit 2; }
case $cmd in
  mark)
    [[ $# -eq 4 ]] || { say "usage: availability-ctl.sh mark <outage id> planned|unplanned|unexplained \"<why>\""; exit 2; }
    id=$2 cls=$3 why=$4
    # The id is a whole number (no sign, no leading zero, at most 15 digits: a safe JSON integer); the class one of three.
    [[ $id == <1-999999999999999> && $id != 0* ]] || { say "refused: the outage id must be a whole number (from availability-ctl.sh status)"; exit 2; }
    [[ $cls == (planned|unplanned|unexplained) ]] || { say "refused: the class must be planned, unplanned or unexplained"; exit 2; }
    why=${why//[[:cntrl:]]/ }
    [[ -n ${why//[[:space:]]/} ]] || { say "refused: give a reason (why)"; exit 2; }
    (( ${#why} <= 500 )) || { say "refused: the reason may be at most 500 characters"; exit 2; }
    [[ -d $S ]] || mkdir -p -m 700 -- $S || { say "could not create the state folder $S"; exit 1; }
    # One JSON line, built by python from the arguments and appended in ONE write (O_APPEND), so the broker never reads half a
    # request. The file is created 0600 and put back to 0600 if it was changed: the broker refuses a file others may write.
    py 'import json, os, sys, datetime
p, i, c, w = sys.argv[1:5]
line = json.dumps({"id": int(i), "cls": c, "why": w, "at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "by": "owner"}) + "\n"
fd = os.open(p, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
try:
    os.fchmod(fd, 0o600)
    os.write(fd, line.encode("utf-8"))
finally:
    os.close(fd)' $MARKS $id $cls $why || { say "could not write the request to $MARKS"; exit 1; }
    say "request written: outage $id -> $cls; the broker applies it within about a minute (its log says applied or why it skipped it)"
    ;;
  status)
    tmp=$(mktemp -t availability-ctl) || { say "could not make a scratch file"; exit 1; }
    broker_call /v1/availability >$tmp || { say "the broker did not answer at $BROKER (is it running?)"; exit 1; }
    [[ -s $tmp ]] || { say "the broker answered with an empty reply (is it running, and is the token right?)"; exit 1; }
    py '
import json, sys
d = json.load(open(sys.argv[1]))
one = lambda s: " ".join(str(s).split())[:160]
if "error" in d: print("broker:", one(d["error"])); sys.exit(0)
if "vms" not in d: sys.exit(1)
for v in d["vms"]:
    f = v.get("figures") or {}
    up = f.get("upPct")
    hs = f.get("haltedSince")
    fig = ("%.2f %%" % up) if isinstance(up, (int, float)) else ("halted since first seen or the window start" if hs else "no figure yet")
    print(one("%s: 7 days %s%s" % (v.get("name"), fig, (" | " + v["badge"]) if v.get("badge") else "")))' $tmp 2>/dev/null || { say "the broker's reply is not an availability answer (wrong address, or not the broker?)"; exit 1; }
    from=$(py 'import datetime; print((datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ"))')
    broker_call "/v1/availability/outages?from=$from" >$tmp || { say "the broker did not answer the outages request"; exit 1; }
    py '
import json, sys, datetime
d = json.load(open(sys.argv[1]))
one = lambda s: " ".join(str(s).split())[:200]
t = lambda ms: datetime.datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d %H:%M") if isinstance(ms, (int, float)) else "still down"
if "error" in d: print("broker:", one(d["error"])); sys.exit(0)
o = d.get("outages") or []
print("outages in the last 7 days: %d (newest first; re-class with: availability-ctl.sh mark <id> <class> \"<why>\")" % len(o))
for x in o[:40]:
    c = x.get("cause") or {}
    m = x.get("mark")
    cls = (m or {}).get("cls") or c.get("cls")
    print(one("  id %s  %s  %s -> %s  %s  %s%s%s" % (x.get("id"), x.get("name"), t(x.get("start")), t(x.get("end")), cls, c.get("text", ""),
        " (backfill, probably)" if x.get("source") == "backfill" else "", " (re-classed by the owner)" if m else "")))' $tmp 2>/dev/null || { say "the broker's outages reply could not be read"; exit 1; }
    ;;
esac
