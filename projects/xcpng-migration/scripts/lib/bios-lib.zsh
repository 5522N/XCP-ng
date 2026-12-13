# bios-lib.zsh: the pure parts of the host_bios job (roadmap 2.2; design docs/superpowers/specs/2026-12-13-host-bios-design.md,
# rulings A-H), sourced by scripts/bios-apply.sh AND by its tests (bios-apply-test.sh runs bios_rule over
# projects/xcpng-migration/bios-rule-fixtures.json, the same file the broker self-test runs broker/bios.ts evalBackout over,
# so the zsh copy of the rule and the TypeScript one cannot drift apart unseen). Sourcing runs nothing: it only defines
# functions. Nothing here reads the host, the iLO, the Keychain or the network.
#
#   bios_valid <x>           status 0 when <x> is a usable temperature: a plain decimal number within 5-125 C (bios.ts validTemp)
#   bios_rule <now> <started> <ctrl_c> <slot_c> <consecutive> <blind_min>
#                            the back-out rule over the readings in the global arrays BR_AT, BR_CTRL, BR_SLOT (parallel; "-" =
#                            no value); prints "none", or "ctrl <peak>", "slot <peak>", "blind"
#   bios_cat_read <file> <setting>
#                            the catalogue entry (validated as bios.ts checkBiosCatalogue does for that entry); prints
#                            "VALUES <v…>" and "RULE <watch_min> <ctrl_c> <slot_c> <consecutive> <blind_min>", or one line
#                            "ERROR <why>" with status 1
#   bios_a1_state <file>     the hardware monitor's overheat (A1) episode: none | open | closed | unreadable
#   bios_too_late <now> <budget_s> <watch_min>
#                            Ruling F's RESUME test: status 0 when a full watch plus ONE (back-out) cycle can no longer end
#                            before 21:30 local (or now is inside quiet hours, 21:30-09:00). Not the broker's START rule
#                            (bios.ts latestStart: two cycles and the watch), which stays in the broker
# Values reach python as arguments, never inside its code.

# The pattern of a BIOS value as bios.ts VALUE_RE has it: plain letters and digits, so nothing odd can reach a PATCH body.
BIOS_VALUE_RE='^[A-Za-z][A-Za-z0-9]{0,39}$'

# bios_valid <x>: a reading counts only when it is a finite number within 5-125 C inclusive (0, 255, garbage = no reading).
bios_valid() {
  [[ ${1-} =~ '^-?[0-9]+(\.[0-9]+)?$' ]] || return 1
  (( $1 >= 5 && $1 <= 125 ))
}

# bios_rule <now> <started> <ctrl_c> <slot_c> <consecutive> <blind_min>: the port of bios.ts evalBackout, step by step:
#   1. only readings whose time is a whole number with started <= at <= now count, ordered by time;
#   2. for ctrl, then slot: a VALID value at or over the limit adds to a run (peak kept), a valid value under it resets the
#      run, an invalid or missing value neither counts nor resets; run >= consecutive trips ("ctrl <peak>" / "slot <peak>");
#   3. blind: no valid value of either source for blind_min minutes, measured from the newest valid reading (or from
#      started when there is none), exactly blind_min counting ("blind");
#   4. otherwise "none". A trip is reported before blindness.
# Reads BR_AT BR_CTRL BR_SLOT; changes nothing.
bios_rule() {
  local now=$1 started=$2 ctrl_c=$3 slot_c=$4 cons=$5 blind_min=$6
  local -a keys idx
  local i k src lim v run peak last
  for (( i = 1; i <= ${#BR_AT}; i++ )); do
    [[ $BR_AT[i] =~ '^[0-9]+$' ]] || continue
    (( BR_AT[i] >= started && BR_AT[i] <= now )) || continue
    keys+=("$BR_AT[i]:$i")
  done
  # (n) sorts on the leading number: the reading's time; ties keep the order of the arrays
  for k in ${(on)keys}; do idx+=(${k#*:}); done
  for src in ctrl slot; do
    if [[ $src == ctrl ]]; then lim=$ctrl_c; else lim=$slot_c; fi
    run=0 peak=""
    for i in $idx; do
      if [[ $src == ctrl ]]; then v=$BR_CTRL[i]; else v=$BR_SLOT[i]; fi
      bios_valid "$v" || continue
      if (( v >= lim )); then
        run=$(( run + 1 ))
        if [[ -z $peak ]] || (( v > peak )); then peak=$v; fi
        (( run >= cons )) && { print -r -- "$src $peak"; return 0; }
      else
        run=0 peak=""
      fi
    done
  done
  last=$started
  for i in $idx; do
    if bios_valid "$BR_CTRL[i]" || bios_valid "$BR_SLOT[i]"; then (( BR_AT[i] > last )) && last=$BR_AT[i]; fi
  done
  (( now - last >= blind_min * 60 )) && { print blind; return 0; }
  print none
}

# bios_cat_read <file> <setting>: the catalogue's entry for <setting>. The checks are bios.ts checkBiosCatalogue's for that
# entry (known setting, fields, values plain and unique, the rule's numbers whole and in range), so a catalogue the broker
# refuses is refused here too.
bios_cat_read() {
  /usr/bin/python3 -I -c 'import json, re, sys
RANGES = {"watch_min": (5, 180), "ctrl_c": (40, 110), "slot_c": (40, 110), "consecutive": (1, 10), "blind_min": (1, 30)}
VAL = re.compile(r"[A-Za-z][A-Za-z0-9]{0,39}")
def die(w):
    print("ERROR " + w); sys.exit(1)
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    die("the BIOS catalogue cannot be read")
key = sys.argv[2]
if key != "ThermalConfig":
    die("the setting is not one the code knows")
ents = d.get("entries") if isinstance(d, dict) else None
if not isinstance(ents, dict) or key not in ents:
    die("the setting is not in the catalogue")
e = ents[key]
if not isinstance(e, dict) or set(e) - {"setting", "values", "backout", "_why"}:
    die("the catalogue entry has an unknown shape")
if e.get("setting") != key:
    die("the catalogue entry names another setting")
vs = e.get("values")
if not isinstance(vs, list) or not vs or len(set(map(str, vs))) != len(vs) or not all(isinstance(v, str) and VAL.fullmatch(v) for v in vs):
    die("the catalogue values are empty, repeated or not plain letters and digits")
b = e.get("backout")
if not isinstance(b, dict) or set(b) != set(RANGES):
    die("the back-out rule has missing or unknown fields")
for f, (lo, hi) in RANGES.items():
    x = b[f]
    if not isinstance(x, int) or isinstance(x, bool) or x < lo or x > hi:
        die("the back-out rule field " + f + " is not a whole number in " + str(lo) + "-" + str(hi))
print("VALUES " + " ".join(vs))
print("RULE %d %d %d %d %d" % (b["watch_min"], b["ctrl_c"], b["slot_c"], b["consecutive"], b["blind_min"]))' "$1" "$2" 2>/dev/null ||
    { [[ $? == 1 ]] || print "ERROR the BIOS catalogue reader failed"; return 1; }
}

# bios_a1_state <file>: the hardware monitor's state file (broker/hardware.ts hardware-state.json). An A1 episode is OPEN when
# st.a1 is a record and the top-level a1Closed is not true (hardware.ts a1Open: a closed episode keeps st.a1 as the owner's
# record). A missing file is "none" (the monitor never ran or is off); a file that cannot be read or parsed is "unreadable"
# (each caller decides: the start refuses it, the watch does not back out on it, the back-out does not wait for it).
bios_a1_state() {
  [[ -e $1 ]] || { print none; return 0; }
  /usr/bin/python3 -I -c 'import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    st = d["st"]
    if not isinstance(st, dict): raise ValueError
except Exception:
    print("unreadable"); sys.exit()
a1 = st.get("a1")
if a1 is None: print("none")
elif isinstance(a1, dict): print("closed" if d.get("a1Closed") is True else "open")
else: print("unreadable")' "$1" 2>/dev/null || print unreadable
}

# bios_too_late <now epoch> <budget_s> <watch_min>: Ruling F's resume test ("a full window plus a back-out cycle"): too late
# (status 0) when now is inside quiet hours (21:30-09:00 local) or now + the watch + ONE cycle budget ends at or after 21:30
# the same day. A resume reaches the watch with the experiment's cycle already behind it, so only the watch and a possible
# back-out cycle are still ahead (final review item 3). The broker's start rule (bios.ts latestStart: two cycles and the
# watch) is a different, stricter test and is not this one.
bios_too_late() {
  local now=$1 budget=$2 watch=$3 hm d limit
  zmodload zsh/datetime 2>/dev/null
  strftime -s hm %H%M $now
  (( 10#$hm >= 2130 || 10#$hm < 900 )) && return 0
  strftime -s d %Y-%m-%d $now
  # 21:30 local on the same day, as epoch seconds (strftime -r reads local time)
  strftime -r -s limit '%Y-%m-%d %H:%M' "$d 21:30" || return 0
  (( now + budget + watch * 60 >= limit ))
}
