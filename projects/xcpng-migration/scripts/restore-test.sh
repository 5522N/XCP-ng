#!/bin/zsh
# restore-test.sh: prove that a VM's newest XO backup restores and boots (roadmap 2.7, "restore proof"; design
# docs/superpowers/specs/2026-12-13-restore-proof-design.md, rulings R2, R3, R5, R7, R8 and Ambitions 2, 3 and 5).
#
# Usage: restore-test.sh <source-vm-name> <source-vm-uuid> <plan-id>
#   Run by the broker as the job of an approved restore_test plan. The broker holds the operation lock (holder
#   broker-plan:<plan-id>, naming the source; it adds the copy's REAL name once this script's "STEP imported" line names
#   the copy: Ruling E) for the job's whole life and releases it when this script exits: this script never takes a lock.
#
# What it does, in order (every step prints one line "STEP <name> <detail>"):
#   gates     only the exact RESTORE_DRYRUN=1 means a dry run (any other non-empty value is refused); a live run needs
#             the ops lock to be this plan's (holder broker-plan:<plan-id>) and held by THIS script's parent (the
#             broker's job wrapper), exactly as firmware-apply.sh; the source must not be the XO VM (SITE_XO_UUID), must
#             exist on dom0 under that name, and must not be a sandbox or a restore copy itself (tag restore-test or
#             other-config:restore-test-of), nor carry a passed-through device (PCI, VUSB, vGPU: final review M5)
#   backups   XO's restore points for the VM (xo-backup.sh list): none = refused. Chain health (Ambition 3): number of
#             points, the newest one's age, and the number of 24 h windows in the last 7 days without a point; a gap or
#             a newest point older than 36 h is printed as a finding (STEP chain), it does not fail the proof
#   storage   R7 on the SR the restore writes to ("Local storage"): free space at least 3x the restore's size and the
#             import must not take the SR past 80 % used. The size is the LARGER of the newest point's size and the
#             source's disks' physical utilisation: with incremental (delta) backups the newest point's size is only the
#             last night's change, so "3x newest" alone would under-protect
#   copies    the restore copies of this source already on dom0 (restore-dom0.sh copies), so a copy XO makes during an import
#             that then fails, times out or is stopped can be told apart and isolated (final review I1, below)
#   import    xo-backup.sh restore <uuid> (XO's importVmBackup of the newest point: name "[restore test] <name>", tag
#             restore-test, new MACs, halted; XO appends a time suffix to the name, so the copy's REAL name-label is
#             read back from dom0 by uuid and used from then on). Its LAST JSON line gives restoredVm, fromBackup and timestamp. The uuid
#             must be a uuid, not the source's and not XO's; otherwise nothing is touched. "STEP imported <copy-uuid>"
#             follows at once, so a run killed later still names its copy in the log; the ISOLATION (below) runs straight
#             after it, before any other check, so every later ending leaves an isolated copy. After the import the SR must be
#             at most 80 % used (else the copy is kept, halted, never started). An XO import cannot be cancelled from
#             here (that would need a change to xo-vm/xo-backup.mjs, which is deployed on the XO VM): the 80 % rule is
#             checked before (predicted) and after (measured), not during.
#             An import that ends WITHOUT naming its copy (XO's restore failed or timed out, or a TERM ended the job) may still
#             have made one (final review I1): the copies are listed again, and a copy new since the first list, tagged
#             restore-test, halted and unstamped becomes this run's copy: "STEP imported <uuid> …" names it for the broker,
#             and it is isolated like any other. A copy that cannot be isolated (no tag, not halted, another plan's stamp, a
#             failed list) is named in the final line as NOT isolated.
#   isolate   R3 on dom0 (host/restore-dom0.sh isolate; refused when the VM already carries ANOTHER plan's
#             other-config:restore-test-plan, i.e. it is not this plan's fresh import): every VIF destroyed, inherited tags vmh-agent, agent-built,
#             os:*, sbx-*, hostkey-* removed, tags restore-test, no-auto-patch, maintenance added,
#             other-config:restore-test-of=<source uuid> and restore-test-plan=<plan id> set (the destroy guard requires
#             both), other-config:auto_poweron removed. Then READ BACK
#             (readback) and judged here: any mismatch stops the run before the start, the copy kept halted
#   start     restore-dom0.sh start: in ONE dom0 invocation it re-checks zero VIFs and the tags, starts the copy PAUSED,
#             counts its VIFs again on the built domain and only with zero unpauses it (review focus 1: the copy never
#             runs a single instruction with a VIF, even if the strip half-failed or XO re-added one). A VIF seen while
#             paused leaves the copy paused (it has run nothing) and fails the run
#   boot      R5 from dom0 only (never guest text): every poll requires zero VIFs (a VIF on the running copy pauses it at
#             once, BEFORE any stop check: final review I2); power-state running, a start-time
#             different from the one read before the start, and guest metrics present (os-version for Linux, or
#             PV-drivers-detected for Windows: review focus 5) within T_METRICS
#   cpu       the domain's CPU time (dom0's toolstack) read three times over T_CPU: strictly rising, with the same
#             domain id and start-time throughout (a boot loop or crash fails it)
#   screenshot  a console capture through vnc-bridge.py, stored as restores/<source-uuid>-<plan-id>.png beside the
#             ledger; best effort, never parsed, never a gate; the VIFs are polled while it runs (final review M4)
#   shutdown  a CLEAN shutdown (xe vm-shutdown, no force), halted within T_SHUTDOWN; the request runs in the background
#             and the VIFs are polled meanwhile (M4): a VIF on the still-running copy pauses it at once
#   uninstall restore-dom0.sh uninstall: the R2 guard (recorded uuid, tag restore-test, name prefix, restore-test-of,
#             halted, no snapshots, every Disk VDI with one VBD and not the source's, no inserted CD) and xe vm-uninstall
#             in ONE dom0 invocation; then every recorded disk is looked up again (a leftover fails the run)
#
# Output contract (read by the broker, Task 3): progress lines "STEP <name> <detail>"; then, once the backup list was read
# (also on a failure; fields unknown at that point are null), one line "PROOF <json>" just before the last line, with
#   { source, source_uuid, copy_uuid, copy_name, restore_point, restore_point_at, restore_point_age_s, import_s, boot_s, shutdown_s,
#     checks: { vifs_zero, start_time_new, guest_metrics, cpu_advancing, clean_shutdown }, screenshot,
#     chain: { points, newest_age_s, gaps_7d }, throughput_gib_min }
# (restore_point is XO's backup id (fromBackup), restore_point_at that point's time, ISO-8601 (final review M2);
# checks are true, false, or null = not reached; screenshot is a file name in ~/.local/share/vmh000-xcpng/restores or
# null; throughput is the copy's disk bytes per minute of import, in GiB/min). The LAST line is exactly
#   RESTORE_OK <source-vm-name> <copy-uuid>                  exit 0, the only ending with exit 0 in a live run
#   RESTORE_FAILED <step> <reason>                           exit 1; after an import the reason ends with what became of
#                                                            the copy: "copy <uuid> kept, halted|paused|still running …",
#                                                            with ", NOT isolated …" when its isolation was not proven
# Nothing is printed after it. A failure after the import NEVER destroys the copy (review focus 2): a running copy gets a
# clean shutdown (bounded, never forced), a paused one is left paused, and the copy is kept for the owner
# (restore_cleanup); a CHANGES.md row records it.
# TERM, HUP or INT (the Mac shutting down, the broker gone): acted on at the next checkpoint (between steps and in every
# wait; zsh runs the trap only once the command in hand returns, so an import in progress finishes or reaches its limit
# first). If the copy is running it gets ONE clean shutdown request (xe waits for it, at most T_TERM), a halted copy not
# yet isolated is isolated, a failure path that meets the signal ends the same way, nothing is destroyed, a "STEP
# stopped" line is printed and the script exits 143 with no RESTORE_ line: the broker reports it.
#
# RESTORE_DRYRUN=1 (Ambition 5): every READ is made (dom0's clock, the source, XO's backup list, the SR), then the exact
# xe steps the run would take are printed as "STEP plan …" lines and the last line is "RESTORE_DRYRUN <name> …" (exit 0;
# deliberately not RESTORE_OK, so a dry run can never complete a plan). It needs no lock, writes no record, and changes
# nothing on dom0, XO or any VM. A dry run does read XO (xo-backup.sh, which loads the agent token from the Keychain).
#
# Time limits: every external call is bounded (lim from lib/host-cycle.zsh ends the whole process group), every wait by
# SECONDS; the T_* lines below (one per line, so the stub test can shorten them with sed).
set -u
umask 077
here=${0:A:h}
P=${here:h}

# ----- time limits (seconds) -----
T_CALL=60          # one ordinary dom0 call
T_LIST=180         # XO's backup list
T_IMPORT=5400      # the XO import (the first restore by hand took 7 min 44 s)
T_START=300        # the paused start, VIF re-check and unpause
T_METRICS=600      # guest metrics after the start (R5: 10 min; seen about 90 s)
T_POLL=10          # between two polls
T_CPU=60           # the CPU-time window (R5: 60 s)
T_SHUTDOWN=300     # clean shutdown to halted (R5: 5 min)
T_SHOT=60          # one console capture
T_TERM=20          # the one clean shutdown request sent on a TERM (xe vm-shutdown waits; bounded short for the Mac's shutdown)

UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# ======================= pure functions (restore-test-test.sh sources this file for them) =======================

# valid_args <name> <uuid> <plan-id>: the argument shapes; prints the reason and returns 1 on a refusal.
#   name: the source VM's name-label (letters, digits, space, dot, underscore, dash; 1-64); uuid: lower-case XAPI uuid;
#   plan id: the broker's shape p-<10 to 40 lower-case letters or digits>.
valid_args() {
  [[ $1 =~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$' ]] || { print -r -- "the VM name is missing or malformed"; return 1; }
  [[ $2 =~ $UUID_RE ]] || { print -r -- "the VM uuid is missing or malformed"; return 1; }
  [[ $3 =~ '^p-[a-z0-9]{10,40}$' ]] || { print -r -- "the plan id is missing or malformed"; return 1; }
  return 0
}

# chain_health <list.json> <vm-uuid> <now-epoch>: Ambition 3, from xo-backup.sh list's JSON ({uuid: [{id, mode, size,
# timestamp}]}). Prints "<points> <newest_age_s> <gaps_7d> <newest_size> <newest_id> <newest_epoch>", or NONE (no point
# for the VM), or "BAD <why>" (unreadable). gaps_7d = how many of the seven 24 h windows before <now> hold no point (the
# job runs nightly, so each window should hold one). Points with a malformed id, size or timestamp are not counted.
chain_health() {
  /usr/bin/python3 -I - "$@" <<'PYEOF'
import json, re, sys, datetime
f, uuid, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    d = json.load(open(f, encoding="utf-8"))
except Exception:
    print("BAD unreadable"); sys.exit()
if not isinstance(d, dict):
    print("BAD shape"); sys.exit()
pts = []
for p in d.get(uuid) or []:
    try:
        i, s, ts = p["id"], p["size"], p["timestamp"]
        if not (isinstance(i, str) and re.fullmatch(r"[A-Za-z0-9._:/=+-]{1,255}", i)): continue
        if not (isinstance(s, int) and not isinstance(s, bool) and s >= 0): continue
        e = int(datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp())
    except Exception:
        continue
    pts.append((e, s, i))
if not pts:
    print("NONE"); sys.exit()
e, s, i = max(pts)
gaps = sum(1 for k in range(7) if not any(now - (k + 1) * 86400 <= t < now - k * 86400 for t, _, _ in pts))
print("%d %d %d %d %s %d" % (len(pts), now - e, gaps, s, i, e))
PYEOF
}

# iso_epoch <ISO-8601 text>: seconds since the epoch, or nothing when unreadable
iso_epoch() {
  /usr/bin/python3 -I -c 'import sys, datetime
try: print(int(datetime.datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00")).timestamp()))
except Exception: pass' "$1" 2>/dev/null
}

# storage_check <sr size> <sr used> <need>: R7 (bytes). Prints ok, or the reason.
storage_check() {
  local size=$1 used=$2 need=$3 G=1073741824
  (( size > 0 )) || { print -r -- "the SR's size reads 0"; return 0; }
  (( size - used >= 3 * need )) ||
    { print -r -- "free space $(( (size - used) / G )) GiB is under 3x the restore's size ($(( need / G )) GiB)"; return 0; }
  (( (used + need) * 100 <= 80 * size )) ||
    { print -r -- "the import would take the SR past 80 % used ($(( (used + need) * 100 / size )) %)"; return 0; }
  print ok
}

# kv <text> <KEY>: the value of the first line "KEY value" in <text> (restore-dom0.sh's fixed-word lines)
kv() { print -r -- "$1" | sed -n "s/^$2 //p" | head -1; }

# forbidden_tag <tag>: the inherited tags R3 removes (the same list as host/restore-dom0.sh)
forbidden_tag() { [[ $1 == vmh-agent || $1 == agent-built || $1 == os:* || $1 == sbx-* || $1 == hostkey-* ]]; }

# judge_isolation <readback text> <source uuid> <plan id>: R3's read-back, judged. Returns 0 when the copy is halted, named
# with the prefix, has zero VIFs, carries restore-test, no-auto-patch and maintenance and none of the inherited tags, names
# the source in restore-test-of and THIS plan in restore-test-plan, and has no auto_poweron; else prints the first reason
# and returns 1.
judge_isolation() {
  local o=$1 src=$2 pl=$3 t
  local -a tags=(${(f)"$(print -r -- "$o" | sed -n 's/^TAG //p')"})
  [[ $(kv "$o" VIFS) == 0 ]] || { print -r -- "the copy has ${$(kv "$o" VIFS):-an unknown number of} VIF(s)"; return 1; }
  [[ $(kv "$o" POWER) == halted ]] || { print -r -- "the copy is not halted"; return 1; }
  [[ $(kv "$o" NAME_OK) == yes ]] || { print -r -- "the copy's name lacks the prefix"; return 1; }
  [[ $(kv "$o" RTO) == $src ]] || { print -r -- "other-config:restore-test-of does not name the source"; return 1; }
  [[ -n $pl && $(kv "$o" PLAN) == $pl ]] || { print -r -- "other-config:restore-test-plan does not name this plan"; return 1; }
  [[ $(kv "$o" AUTOPOWER) == no ]] || { print -r -- "other-config:auto_poweron is still set"; return 1; }
  for t in restore-test no-auto-patch maintenance; do (( ${tags[(Ie)$t]} )) || { print -r -- "the tag $t is missing"; return 1; }; done
  for t in $tags; do forbidden_tag $t && { print -r -- "the inherited tag $t is still there"; return 1; }; done
  return 0
}

# metrics_ok <OSVER yes|no> <PVDRV yes|no> <WINDOWS yes|no>: R5's guest metrics. A Linux source needs os-version (its
# guest agent reports it); a Windows source (XAPI's platform:viridian, read from the source) passes on os-version OR the
# PV drivers, since Windows often reports no os-version (review focus 5).
metrics_ok() { [[ $1 == yes ]] || [[ $3 == yes && $2 == yes ]]; }

# vnc_port <plan id>: the console bridge's socket number, fixed per plan in 6100-6999 (no random clash with a bridge
# started by hand, which uses 59xx; two runs of one plan never overlap: the plan holds the ops lock)
vnc_port() { print -r -- $(( 6100 + $(print -rn -- "$1" | cksum | cut -d' ' -f1) % 900 )); }

# Sourced (the pure test): stop here, before anything runs.
[[ $ZSH_EVAL_CONTEXT == *:file* ]] && return 0

# ======================= the job =======================
src_name=${1-} src_uuid=${2-} plan_id=${3-}
DRY=0; [[ ${RESTORE_DRYRUN-} == 1 ]] && DRY=1
final_done=0 stop_req=0 proof_ready=0 shut_tried=0
copy="" copy_uuid="" copy_name="" copy_gone=0 leftovers="" iso_ok=0 tmp="" rp_id="" rp_at="" rp_age="" import_s="" boot_s="" shutdown_s="" shot="" copy_bytes=""
# final review I1: iso_why = why the read-back found the isolation incomplete ("" = not judged wrong); import_started = the
# XO import was started; adopted = the copies were already looked for after it; pre_copies = the copies before it;
# orphan_note = what that look found, for the final line
iso_why="" import_started=0 adopted=0 orphan_note=""
typeset -a pre_copies=()
c_points="" c_age="" c_gaps="" c_size="" c_id=""
typeset -A checks=(vifs_zero "" start_time_new "" guest_metrics "" cpu_advancing "" clean_shutdown "")
name_safe=${${src_name//[^A-Za-z0-9 ._-]/?}[1,64]}

# step <name> <text…>: one progress line, control characters replaced
step() { local s=$1; shift; local m="$*"; print -r -- "STEP $s ${m//[[:cntrl:]]/ }"; }
# refuse <step> <detail>: the final line and nothing else, for refusals before anything is read or changed
refuse() { final_done=1; local d=${2//[[:cntrl:]]/ }; print -r -- "RESTORE_FAILED $1 ${d[1,300]}"; exit 1; }

# lim, SSHO: lib/host-cycle.zsh (sourcing it only defines functions and globals)
lib_ok=0
[[ -r $here/lib/host-cycle.zsh ]] && source $here/lib/host-cycle.zsh && (( $+functions[lim] )) && lib_ok=1
(( lib_ok )) || refuse args "lib/host-cycle.zsh is missing; nothing was run"
[[ -z ${RESTORE_DRYRUN-} || $RESTORE_DRYRUN == 1 ]] || refuse args "RESTORE_DRYRUN must be exactly 1 (a dry run) or unset; nothing was run"
why=$(valid_args "$src_name" "$src_uuid" "$plan_id") || refuse args "$why; nothing was run"

# A LIVE run happens only as the broker's job for an approved restore_test plan. Proof (as firmware-apply.sh): the ops
# lock record (~/.local/share/vmh000-xcpng/ops.lock/owner.json) is held by exactly broker-plan:<plan-id> and its pid is
# THIS script's parent (plans.ts startJob runs `zsh -c '…; zsh <script> …; …'` and lockSetPid records that wrapper's pid
# just after the spawn, so the record is read again for up to 5 s). The lock's kind is not checked: a restore touches
# VMs only, so its lock is a plain one naming the VMs. A hand run is refused here before anything is read.
if (( ! DRY )); then
  # The shared rule: ops_lock_mine in lib/host-cycle.zsh (holder, kind, parent pid; re-read for up to 5 s).
  lock_ok=0; lock_why=$(ops_lock_mine "$plan_id" $PPID) && lock_ok=1
  (( lock_ok )) || refuse lock "${lock_why:-ops lock unreadable}: a live restore test runs only as the broker's job of an approved restore_test plan (use RESTORE_DRYRUN=1 for a dry run); nothing was changed"
fi
source $here/site.sh >/dev/null 2>&1 || refuse args "site.conf could not be read (scripts/site.sh); nothing was run"
[[ -n ${SITE_XO_UUID-} && $src_uuid == $SITE_XO_UUID ]] && refuse source "the XO VM is never restore-tested (not in the VM backup job); nothing was run"

# ----- the dom0 half and the readers -----
# rd <seconds> <restore-dom0.sh command> <args…>: run host/restore-dom0.sh on dom0 (sent on stdin, arguments quoted (qq))
rd() {
  local n=$1; shift
  lim $n ssh $SSHO -o StrictHostKeyChecking=yes -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 \
    "bash -s -- ${(j: :)${(qq)@}}" < $P/host/restore-dom0.sh 2>&1
}
# errline <output>: the reason from an ERROR line, else a fixed text (dom0's other output is not echoed)
errline() { local e=$(print -r -- "$1" | sed -n 's/^ERROR //p' | tail -1); print -r -- "${${e:-dom0 gave no usable answer}[1,200]}"; }
# copy_power: the copy's power state on dom0 (lower-case letters; empty when unknown)
copy_power() { kv "$(rd $T_CALL state $copy)" POWER; }

# ----- records (live runs only) -----
records() {   # records <ok|failed> <text>
  (( DRY )) && return 0
  print -r -- "**$(date +%H:%M) Restore test ${name_safe} ${(U)1}** (restore-test.sh, broker job of plan ${plan_id}): $2" |
    /usr/bin/python3 -I $here/log-append.py $P/LOG.md $(date +%F) >/dev/null 2>&1 || step warn "could not append to LOG.md"
}
changes_row() {   # changes_row <note>: the kept copy, with its undo
  (( DRY )) && return 0
  [[ -f $P/CHANGES.md ]] || return 0
  print -r -- "| $(date '+%F %H:%M') (restore-test.sh, plan ${plan_id}) | ${SITE_HOST_NAME:-host} | Restore-test copy ${copy_uuid} of ${name_safe} kept after a failed proof: $1 | the owner's restore_cleanup ${copy_uuid} (same R2 guard), after a look at it |" >> $P/CHANGES.md ||
    step warn "could not append to CHANGES.md"
}

# emit_proof: the PROOF line (once the backup list was read; nulls for what was not reached)
emit_proof() {
  (( proof_ready )) || return 0
  local j
  j=$(jq -nc --arg source "$src_name" --arg su "$src_uuid" --arg cu "$copy_uuid" --arg cn "$copy_name" --arg rp "$rp_id" --arg rpt "$rp_at" --arg rpa "$rp_age" \
    --arg is "$import_s" --arg bs "$boot_s" --arg ss "$shutdown_s" --arg shot "$shot" --arg cp "$c_points" --arg ca "$c_age" \
    --arg cg "$c_gaps" --arg cb "$copy_bytes" --arg v "${checks[vifs_zero]}" --arg st "${checks[start_time_new]}" \
    --arg gm "${checks[guest_metrics]}" --arg cpu "${checks[cpu_advancing]}" --arg cs "${checks[clean_shutdown]}" '
    def s: if . == "" then null else . end;
    def n: if . == "" then null else tonumber end;
    def b: if . == "true" then true elif . == "false" then false else null end;
    { source: $source, source_uuid: $su, copy_uuid: ($cu | s), copy_name: ($cn | s), restore_point: ($rp | s), restore_point_at: ($rpt | s), restore_point_age_s: ($rpa | n),
      import_s: ($is | n), boot_s: ($bs | n), shutdown_s: ($ss | n),
      checks: { vifs_zero: ($v | b), start_time_new: ($st | b), guest_metrics: ($gm | b), cpu_advancing: ($cpu | b),
                clean_shutdown: ($cs | b) },
      screenshot: ($shot | s),
      chain: { points: ($cp | n), newest_age_s: ($ca | n), gaps_7d: ($cg | n) },
      throughput_gib_min: (if ($cb | n) != null and ($is | n) != null and ($is | n) > 0
                           then (($cb | tonumber) / 1073741824 / (($is | tonumber) / 60) * 100 | floor) / 100 else null end) }' 2>/dev/null)
  [[ -n $j ]] && print -r -- "PROOF $j"
}

# shutdown_copy [quiet]: a clean shutdown of the copy, then halted within T_SHUTDOWN; never forced. Sets shut_tried,
# shutdown_s. Final review M4: xe vm-shutdown waits until the guest has halted, so the request runs in the BACKGROUND
# (its own lim, its own process group) while the copy's state and VIFs are polled here. A VIF on the copy while it still
# runs pauses it at once: without "quiet" the run then fails (isolate); with "quiet" (called from fail(), which reports
# the state itself) it returns 2. Status 0 = halted, 1 = not halted within T_SHUTDOWN. A pause during a shutdown XAPI is
# still working on may be refused (probably: another operation in progress); the state read afterwards is reported.
shutdown_copy() {
  shut_tried=1
  local t0=$SECONDS o st v spid
  rd $(( T_SHUTDOWN + 30 )) shutdown $copy > /dev/null 2>&1 &
  spid=$!
  while :; do
    sleep $T_POLL
    o=$(rd $T_CALL state $copy)
    st=$(kv "$o" POWER) v=$(kv "$o" VIFS)
    if [[ $st == running && $v != 0 ]]; then
      pause_copy
      kill $spid 2>/dev/null
      [[ ${1-} == quiet ]] && return 2
      checks[vifs_zero]=false
      fail isolate "the copy shows ${v:-an unknown number of} VIF(s) during its clean shutdown: paused at once"
    fi
    [[ $st == halted ]] && { shutdown_s=$(( SECONDS - t0 )); wait $spid 2>/dev/null; return 0; }
    (( SECONDS - t0 >= T_SHUTDOWN )) && { kill $spid 2>/dev/null; return 1; }
  done
}

# vif_guard <where>: one state read of the copy (review I2 / M4). A VIF count other than 0 while the copy RUNS pauses it
# at once and fails the run (isolate). The pause comes BEFORE any stop check: fail() hands a pending TERM to term_exit
# only after the pause, so a copy with a VIF never keeps running through a shutdown request. Status 0 otherwise.
vif_guard() {
  local o v p
  o=$(rd $T_CALL state $copy)
  v=$(kv "$o" VIFS) p=$(kv "$o" POWER)
  [[ $v == 0 || $p != running ]] && return 0
  checks[vifs_zero]=false
  pause_copy
  fail isolate "the running copy shows ${v:-an unknown number of} VIF(s) ($1): paused at once"
}

# iso_note: ", NOT isolated (…)" when this run never proved the copy isolated (final review I1 rider), else nothing
iso_note() {
  (( iso_ok )) && [[ -z $iso_why ]] && return 0
  print -rn -- ", NOT isolated (${iso_why:-its isolation was refused or did not answer}; it may still have network interfaces)"
}

# adopt_orphans: final review I1. The import ended WITHOUT naming its copy (XO's restore failed or reached T_IMPORT, or a
# TERM ended the job), yet XO may have made one. The copies of this source are listed again (restore-dom0.sh copies); a copy
# that was not in the list taken before the import (pre_copies) is XO's work from this run. The first one that carries the
# tag restore-test, is halted and has no other plan's stamp becomes this run's copy: "STEP imported <uuid>" names it (the
# broker's ledger records the copy from that line, and restore_cleanup accepts only a recorded copy), it is isolated with
# this plan's stamp and read back. Any further such copy is isolated too but only named (no run records it: removal by
# hand). A copy that cannot be isolated here is named NOT isolated. Sets copy, copy_uuid, copy_name, iso_ok, iso_why,
# orphan_note. Changes nothing but isolations; never destroys.
adopt_orphans() {
  adopted=1
  local o l x u pw tg sp first="" r why
  local -a extra=() bad=() notes=()
  o=$(rd $T_CALL copies $src_uuid "$src_name")
  if ! print -r -- "$o" | grep -qx 'COPIES done'; then
    orphan_note="the restore copies could not be listed after the import ended ($(errline "$o")): a copy may exist or still appear, NOT isolated: look for VMs tagged restore-test"
    return 0
  fi
  for l in ${(f)"$(print -r -- "$o" | grep '^COPY ')"}; do
    read -r x u pw tg sp <<< "$l"
    [[ $u =~ $UUID_RE ]] || continue
    (( ${pre_copies[(Ie)$u]} )) && continue
    [[ $u == $src_uuid || $u == ${SITE_XO_UUID-none} ]] && continue
    if [[ $tg == yes && $pw == halted && ( $sp == - || $sp == $plan_id ) ]]; then
      if [[ -z $first ]]; then first=$u; else extra+=$u; fi
    else
      why=${pw:-state unknown}; [[ $tg == yes ]] || why+=", no restore-test tag"; [[ $sp == - || $sp == $plan_id ]] || why+=", another plan's mark"
      bad+="$u ($why)"
    fi
  done
  if [[ -n $first ]]; then
    copy=$first copy_uuid=$first
    step imported "$first (found on dom0 after the import ended without naming it; isolating it now)"
    try_isolate
    if (( iso_ok )); then
      o=$(rd $T_CALL readback $copy)
      why=$(judge_isolation "$o" $src_uuid $plan_id) || iso_why=$why
      copy_name=$(kv "$o" NAME)
    fi
  fi
  for u in $extra; do
    r=$(rd $T_CALL isolate $u $src_uuid $plan_id)
    if [[ -n $(kv "$r" ISOLATED) ]] && judge_isolation "$(rd $T_CALL readback $u)" $src_uuid $plan_id >/dev/null; then
      notes+="another copy $u was isolated too (no run records it: remove it by hand, with the owner's OK)"
    else bad+="$u (its isolation failed)"; fi
  done
  (( ${#bad} )) && notes+="NOT isolated: ${(j:, :)bad} (look at them; remove by hand, with the owner's OK)"
  [[ -z $first ]] && (( ! ${#bad} )) && notes+="no restore copy of this VM is on dom0 now: a copy may still appear if XO finishes the import (look for VMs tagged restore-test)"
  orphan_note=${(j:; :)notes}
}

# fail <step> <reason>: the failing ending. Before the import: the final line (and PROOF once the list was read). After
# it: the copy is NEVER destroyed: a running copy gets a clean shutdown (unless one was already tried), a paused or
# halted one is left as it is, a CHANGES.md row records it, and the final line says what became of it.
fail() {
  # A TERM/HUP/INT already received wins (review fix 5): a signal to the whole process group also kills the dom0 call in
  # hand, whose empty answer would otherwise read as a failure; the broker expects exit 143 and no final line then.
  (( stop_req )) && term_exit
  local s=$1 r=${2//[[:cntrl:]]/ } note="" st
  exec 1>&${job_out:-1} 2>&1
  # Final review I1: an import that ended without naming its copy: look for one XO made anyway, and isolate it.
  [[ -z $copy ]] && (( import_started && ! adopted )) && adopt_orphans
  if [[ -n $copy ]] && (( copy_gone )); then
    # The copy VM was uninstalled but disks are left (review fix 2): name them, record them, keep them.
    note="copy VM $copy uninstalled; disk(s) left: ${leftovers:-unknown}"
    changes_row "$s: ${r[1,200]}; $note"
  elif [[ -n $copy ]]; then
    st=$(copy_power)
    # Every exit after the import leaves an ISOLATED copy (review fix 3): if the isolation was never tried, try it now.
    if [[ $st == halted ]] && (( ! iso_ok )); then try_isolate; fi
    if [[ $st == running ]] && (( ! shut_tried )); then
      step shutdown "clean shutdown of the copy after the failure (limit ${T_SHUTDOWN} s; never forced; a VIF pauses it)"
      shutdown_copy quiet; st=$(copy_power)
    fi
    case $st in
      halted)  note="copy $copy kept, halted" ;;
      paused)  note="copy $copy kept, paused" ;;
      running) note="copy $copy kept, still running (a clean shutdown did not complete within ${T_SHUTDOWN} s; never forced)" ;;
      *)       note="copy $copy kept, state ${st:-unknown}" ;;
    esac
    note+=$(iso_note)
    changes_row "$s: ${r[1,200]}; $note"
  fi
  [[ -n $orphan_note ]] && note+="${note:+; }$orphan_note"
  emit_proof
  records failed "$s: ${r[1,300]}${note:+; $note}"
  [[ -n $tmp && -d $tmp ]] && command rm -rf -- $tmp
  final_done=1
  print -r -- "RESTORE_FAILED $s ${r[1,300]}${note:+; $note}"
  exit 1
}

# term_exit: the TERM/HUP/INT ending (header): a halted copy not yet isolated is isolated; a running copy gets one clean
# shutdown request (xe waits for it, bounded by T_TERM); nothing destroyed; exit 143 with no RESTORE_ line.
term_exit() {
  final_done=1
  exec 1>&${job_out:-1} 2>&1
  local st
  # Final review I1: a TERM during the import (no copy named yet): look for one XO made, and isolate it.
  [[ -z $copy ]] && (( import_started && ! adopted )) && adopt_orphans
  if [[ -n $copy ]] && (( ! copy_gone )); then
    st=$(copy_power)
    if [[ $st == halted ]] && (( ! iso_ok )); then try_isolate; fi
    if [[ $st == running ]]; then
      rd $T_TERM shutdown $copy >/dev/null
      step stopped "terminated: a clean shutdown of copy $copy was requested and waited for at most ${T_TERM} s; the copy is kept$(iso_note)${orphan_note:+; $orphan_note}"
    else
      step stopped "terminated: copy $copy kept, ${st:-state unknown}$(iso_note)${orphan_note:+; $orphan_note}"
    fi
  else
    step stopped "terminated before any copy was named${orphan_note:+; $orphan_note}"
  fi
  [[ -n $tmp && -d $tmp ]] && command rm -rf -- $tmp
  exit 143
}
chk_stop() { (( stop_req )) && term_exit; return 0; }
# try_isolate: the isolation again, for the failure and TERM paths, while no isolate has answered ISOLATED (review minor a:
# an isolate cut short by a signal, or answering ERROR, is retried; a refusal by dom0 is harmless). Sets iso_ok on success.
try_isolate() { [[ -n $(kv "$(rd $T_CALL isolate $copy $src_uuid $plan_id)" ISOLATED) ]] && iso_ok=1; return 0; }
# pause_copy: a VIF on the RUNNING copy: freeze it at once (restore-dom0.sh pause; xe vm-pause, not a hard action) instead
# of a clean shutdown that would let it run for minutes; fail() then finds it paused and leaves it so (review, minor 1).
pause_copy() { kv "$(rd $T_CALL pause $copy)" PAUSED >/dev/null; }

# The EXIT trap (top level, per the zsh rule): an ending that did not go through fail/term_exit/the OK line.
on_exit() {
  local rc=$?
  (( final_done )) && return
  (( stop_req )) && term_exit
  fail aborted "the script stopped unexpectedly (exit $rc)"
}
job_out=1; exec {job_out}>&1
trap on_exit EXIT
TRAPTERM() { stop_req=1; return 0; }
TRAPHUP()  { stop_req=1; return 0; }
TRAPINT()  { stop_req=1; return 0; }

tmp=$(mktemp -d "${TMPDIR:-/tmp}/restore-test.XXXXXX") || refuse args "no private temporary folder"

# ================= gates =================
step gates "restore proof of ${name_safe} (${src_uuid}), plan ${plan_id}$( (( DRY )) && print ' DRY RUN')"
now0=$(kv "$(rd $T_CALL now)" NOW)
[[ $now0 =~ '^[0-9]+$' ]] || fail gates "dom0 did not answer"
o=$(rd $T_CALL source $src_uuid)
[[ -n $(kv "$o" NAME) ]] || fail source "$(errline "$o")"
[[ $(kv "$o" NAME) == $src_name ]] || fail source "the VM with this uuid is not named ${name_safe}"
src_tags=(${(f)"$(print -r -- "$o" | sed -n 's/^TAG //p')"})
(( ${src_tags[(Ie)sandbox]} || ${src_tags[(Ie)restore-test]} )) && fail source "a sandbox or a restore copy is never restore-tested"
# A VM carrying other-config:restore-test-of is a restore copy (review minor 3), whatever its tags say.
[[ $(kv "$o" RTO) == - ]] || fail source "the VM carries other-config:restore-test-of: a restore copy is never restore-tested"
src_disk=$(kv "$o" DISKBYTES); [[ $src_disk =~ '^[0-9]+$' ]] || src_disk=0
src_win=$(kv "$o" WINDOWS); [[ $src_win == yes ]] || src_win=no
# Final review M5: a passed-through device (PCI, VUSB, vGPU) would come with the copy and is a path the VIF strip cannot
# close; "?" (an xe read failed) refuses too. Read here so a dry run sees it; restore-dom0.sh start checks the copy again.
pt=$(kv "$o" PASSTHRU)
[[ $pt == none ]] || fail source "the VM has a passed-through device (passthrough: ${pt:-unknown}): a restore copy could reach out without a VIF; not restore-tested"
step source "${name_safe} is $(kv "$o" POWER), disks $(( src_disk / 1073741824 )) GiB"
chk_stop

# ----- backups and chain health -----
step backups "reading the restore points from XO"
lim $T_LIST zsh $here/xo-backup.sh list > $tmp/list.out 2>&1; lrc=$?
grep '^{' $tmp/list.out | tail -1 > $tmp/list.json
(( lrc == 0 )) && [[ -s $tmp/list.json ]] || fail backups "the backup list could not be read from XO (exit $lrc)"
ch=$(chain_health $tmp/list.json $src_uuid $now0)
[[ $ch == NONE ]] && fail backups "XO holds no backup of this VM"
[[ $ch == BAD* || -z $ch ]] && fail backups "XO's backup list is unreadable"
read c_points c_age c_gaps c_size c_id c_ts <<< "$ch"
proof_ready=1
step chain "$c_points restore points, newest $c_age s old, $c_gaps gap(s) in the nightly chain over 7 days"
(( c_gaps > 0 )) && step chain "finding: $c_gaps nightly gap(s) over 7 days"
(( c_age > 129600 )) && step chain "finding: the newest restore point is older than 36 h"
chk_stop

# ----- storage (R7) -----
o=$(rd $T_CALL sr)
read sr_uuid sr_size sr_used <<< "$(kv "$o" SR)"
[[ ${sr_size-} =~ '^[0-9]+$' && ${sr_used-} =~ '^[0-9]+$' ]] || fail storage "the SR could not be read: $(errline "$o")"
need=$(( c_size > src_disk ? c_size : src_disk ))
sc=$(storage_check $sr_size $sr_used $need)
[[ $sc == ok ]] || fail storage "$sc"
step storage "SR $(( sr_used * 100 / sr_size )) % used, $(( (sr_size - sr_used) / 1073741824 )) GiB free, restore about $(( need / 1073741824 )) GiB"
chk_stop

# ----- the restore copies of this source already on dom0 (final review I1) -----
# The list an import that ends without naming its copy is compared with. A list that cannot be read refuses (nothing changed).
o=$(rd $T_CALL copies $src_uuid "$src_name")
print -r -- "$o" | grep -qx 'COPIES done' || fail gates "the restore copies on dom0 could not be listed ($(errline "$o")); nothing was changed"
pre_copies=(${(f)"$(print -r -- "$o" | sed -n 's/^COPY \([^ ]*\) .*/\1/p')"})
step copies "${#pre_copies} restore cop$( (( ${#pre_copies} == 1 )) && print y || print ies) of this VM on dom0 before the import"
chk_stop

# ================= the dry run ends here =================
if (( DRY )); then
  step plan "zsh xo-backup.sh restore ${src_uuid}  (XO imports the newest point ${c_id} to SR ${sr_uuid} as '[restore test] ${name_safe} (<time stamp>)', tag restore-test, halted)"
  step plan "xe vif-destroy uuid=<each VIF of the copy>"
  for tg in $src_tags; do forbidden_tag $tg && step plan "xe vm-param-remove uuid=<copy> param-name=tags param-key=$tg"; done
  for tg in restore-test no-auto-patch maintenance; do step plan "xe vm-param-add uuid=<copy> param-name=tags param-key=$tg"; done
  step plan "xe vm-param-set uuid=<copy> other-config:restore-test-of=${src_uuid}"
  step plan "xe vm-param-remove uuid=<copy> param-name=other-config param-key=auto_poweron  (if set)"
  step plan "read back: zero VIFs, the tags, restore-test-of, halted; any mismatch ends the run, the copy never started"
  step plan "xe vm-start uuid=<copy> paused=true; xe vif-list vm-uuid=<copy> (must be empty); xe vm-unpause uuid=<copy>"
  step plan "poll power-state, start-time, os-version/PV-drivers-detected and VIFs (limit ${T_METRICS} s); CPU time rising over ${T_CPU} s"
  step plan "console screenshot (best effort) to restores/${src_uuid}-${plan_id}.png"
  step plan "xe vm-shutdown uuid=<copy>  (clean, limit ${T_SHUTDOWN} s, never forced)"
  step plan "R2 guard, then xe vm-uninstall uuid=<copy> force=true; every disk looked up again"
  final_done=1
  command rm -rf -- $tmp
  print -r -- "RESTORE_DRYRUN ${name_safe} newest point ${c_id}, ${c_points} points, SR $(( sr_used * 100 / sr_size )) % used: nothing was changed"
  exit 0
fi

# ================= import =================
step import "restoring the newest backup through XO (limit ${T_IMPORT} s)"
t0=$SECONDS
import_started=1
lim $T_IMPORT zsh $here/xo-backup.sh restore $src_uuid > $tmp/restore.out 2>&1; irc=$?
import_s=$(( SECONDS - t0 ))
rl=$(grep '^{' $tmp/restore.out | tail -1)
# On a failure here fail() looks for a copy XO made anyway and isolates it (adopt_orphans: final review I1).
(( irc == 0 )) || fail import "XO's restore failed (exit $irc$( (( irc == 142 )) && print ', time limit'))"
rv=$(print -r -- "$rl" | jq -r '.restoredVm | strings' 2>/dev/null)
[[ $rv =~ $UUID_RE ]] || fail import "no restoredVm uuid in XO's answer"
[[ $rv != $src_uuid && $rv != ${SITE_XO_UUID-none} ]] || fail import "XO named the source or the XO VM as the restored copy: refused, nothing was changed"
copy=$rv copy_uuid=$rv
step imported "$copy in ${import_s} s"
fb=$(print -r -- "$rl" | jq -r '.fromBackup | strings' 2>/dev/null)
[[ $fb =~ '^[A-Za-z0-9._:/=+-]{1,255}$' ]] && rp_id=$fb || rp_id=""
rp_ep=$(iso_epoch "$(print -r -- "$rl" | jq -r '.timestamp | strings' 2>/dev/null)")
# Final review M2: the point's time travels as ISO-8601 UTC (restore_point_at) beside XO's id (restore_point).
[[ $rp_ep =~ '^[0-9]+$' ]] && { rp_age=$(( now0 - rp_ep )); rp_at=$(date -u -r $rp_ep +%Y-%m-%dT%H:%M:%SZ 2>/dev/null); }
[[ -n $rp_id && $rp_id != $c_id ]] && step warn "the restore used restore point $rp_id, not the newest listed ($c_id)"
# ================= isolate (R3) at once, then read back =================
# Before ANY other check or exit (review fix 3): from here on every ending leaves an isolated copy (no VIF, no inherited
# identity tags, no auto_poweron), so even a copy kept by a failure can never come up as the live guest.
step isolate "destroying every VIF, fixing the tags, marking the copy"
o=$(rd $T_CALL isolate $copy $src_uuid $plan_id)
[[ -n $(kv "$o" ISOLATED) ]] && iso_ok=1 || fail isolate "$(errline "$o")"
chk_stop
o=$(rd $T_CALL sr)
read sr_uuid sr_size sr_used <<< "$(kv "$o" SR)"
[[ ${sr_size-} =~ '^[0-9]+$' && ${sr_used-} =~ '^[0-9]+$' ]] || fail storage "the SR could not be read after the import: $(errline "$o")"
(( sr_used * 100 <= 80 * sr_size )) || fail storage "the SR is $(( sr_used * 100 / sr_size )) % used after the import (over 80 %)"
o=$(rd $T_CALL readback $copy)
if ! why=$(judge_isolation "$o" $src_uuid $plan_id); then
  iso_why=$why
  [[ $(kv "$o" VIFS) == 0 ]] && checks[vifs_zero]=true || checks[vifs_zero]=false
  fail isolate "read-back after the isolation: $why; the copy was never started"
fi
checks[vifs_zero]=true
copy_bytes=$(kv "$o" DISKBYTES); [[ $copy_bytes =~ '^[0-9]+$' ]] || copy_bytes=""
# The copy's REAL name-label, read from dom0 by its uuid: XO appends a time suffix to "[restore test] <source>" (seen on
# 2026-11-29: "… (20261129T220856Z)"), so a name built here would be wrong. Used for the console bridge and in PROOF.
copy_name=$(kv "$o" NAME)
step readback "zero VIFs, tags and restore-test-of as set"
chk_stop

# ================= start (paused, VIF re-check, unpause) =================
st0=$(kv "$(rd $T_CALL state $copy)" START)
step start "starting the copy paused; unpaused only with zero VIFs"
t_start=$SECONDS
o=$(rd $T_START start $copy $src_uuid $plan_id)
[[ -n $(print -r -- "$o" | grep -x STARTED) ]] || fail start "$(errline "$o")"
chk_stop

# ================= boot evidence (R5) =================
step boot "waiting for guest metrics (limit ${T_METRICS} s)"
booted=0
while :; do
  chk_stop
  o=$(rd $T_CALL state $copy)
  v=$(kv "$o" VIFS)
  # Final review I2: the pause comes first; fail() hands a pending TERM on only after it (no clean shutdown of a copy
  # that has a VIF). A copy not running (paused, halted) is not paused here: the checks below fail it.
  [[ $v == 0 ]] || { checks[vifs_zero]=false; [[ $(kv "$o" POWER) == running ]] && pause_copy; fail isolate "the running copy shows ${v:-an unknown number of} VIF(s): paused at once"; }
  p=$(kv "$o" POWER) s=$(kv "$o" START)
  [[ $p == running && -n $s && $s != $st0 && $s != 19700101T00:00:00Z ]] && checks[start_time_new]=true
  if [[ $p == running && ${checks[start_time_new]} == true ]] && metrics_ok "$(kv "$o" OSVER)" "$(kv "$o" PVDRV)" $src_win; then booted=1; break; fi
  [[ $p == halted ]] && { checks[guest_metrics]=false; fail boot "the copy halted by itself during the boot"; }
  (( SECONDS - t_start >= T_METRICS )) && break
  sleep $T_POLL
done
if (( ! booted )); then
  checks[guest_metrics]=false
  [[ ${checks[start_time_new]} == true ]] || checks[start_time_new]=false
  fail boot "no guest metrics within ${T_METRICS} s of the start"
fi
checks[guest_metrics]=true
boot_s=$(( SECONDS - t_start ))
step boot "guest metrics after ${boot_s} s"

# ----- CPU time rising, same domain, for T_CPU -----
step cpu "checking that the domain's CPU time keeps rising for ${T_CPU} s"
d0=$(kv "$o" DOMID) s0=$(kv "$o" START) prev="" cwhy=""
for i in 1 2 3; do
  (( i > 1 )) && { sleep $(( T_CPU / 2 )); chk_stop; }
  o=$(rd $T_CALL state $copy)
  [[ $(kv "$o" VIFS) == 0 ]] || { checks[vifs_zero]=false; [[ $(kv "$o" POWER) == running ]] && pause_copy; fail isolate "the running copy shows ${$(kv "$o" VIFS):-an unknown number of} VIF(s): paused at once"; }
  [[ $(kv "$o" POWER) == running && $(kv "$o" DOMID) == $d0 && $(kv "$o" START) == $s0 ]] || { cwhy="the domain stopped or restarted"; break; }
  c=$(kv "$o" CPU)
  [[ $c =~ '^[0-9]+(\.[0-9]+)?$' ]] || { cwhy="the domain's CPU time could not be read"; break; }
  [[ -z $prev ]] || (( c > prev )) || { cwhy="the domain's CPU time did not rise ($prev s, then $c s)"; break; }
  prev=$c
done
[[ -z $cwhy ]] || { checks[cpu_advancing]=false; fail cpu "$cwhy"; }
checks[cpu_advancing]=true

# ----- screenshot (best effort, never parsed, never a gate) -----
VNCDO=$HOME/.local/share/vmh000-xcpng/vncvenv/bin/vncdo VNCPY=$HOME/.local/share/vmh000-xcpng/vncvenv/bin/python
# take_shot: sets shot (the PNG's file name, or ""). Not run in a command substitution: the VIF poll below (final review M4)
# may end the run through fail(), which must happen in the job's own shell. The bridge is killed before that.
take_shot() {
  shot=""
  local dir=$HOME/.local/share/vmh000-xcpng/restores png port bpid cpid i ready=0
  mkdir -p $dir 2>/dev/null && chmod 700 $dir 2>/dev/null || return 1
  png=$dir/$src_uuid-$plan_id.png
  command rm -f -- $png
  port=$(vnc_port $plan_id)
  # vnc-bridge.py looks the running domain up by name-label once: the copy's real name as read back from dom0.
  [[ -n $copy_name ]] || return 1
  # The vnc venv's interpreter (as vnc-type-secret.sh), so the bridge runs where vncdotool is installed.
  [[ -x $VNCPY ]] || return 1
  $VNCPY $here/vnc-bridge.py "$copy_name" $port > $tmp/bridge.log 2>&1 &
  bpid=$!
  for i in {1..100}; do
    grep -q '^bridge for' $tmp/bridge.log 2>/dev/null && { ready=1; break; }
    kill -0 $bpid 2>/dev/null || break
    sleep 0.2
  done
  if (( ready )); then
    lim $T_SHOT $VNCDO -s $HOME/.local/share/vmh000-xcpng/vnc/$port.sock capture $png >/dev/null 2>&1 &
    cpid=$!
    # The copy's VIFs while the capture runs (M4): one state read per T_POLL; the guard pauses and fails on a VIF.
    while kill -0 $cpid 2>/dev/null; do
      sleep $T_POLL
      kill -0 $cpid 2>/dev/null || break
      o=$(rd $T_CALL state $copy)
      if [[ $(kv "$o" VIFS) != 0 && $(kv "$o" POWER) == running ]]; then kill $cpid $bpid 2>/dev/null; vif_guard "during the screenshot"; fi
    done
    wait $cpid 2>/dev/null
  fi
  kill $bpid 2>/dev/null; wait $bpid 2>/dev/null
  [[ -s $png ]] && shot=${png:t}
  return 0
}
take_shot 2>/dev/null
[[ -n $shot ]] && step screenshot "$shot" || { shot=""; step screenshot "no console capture (best effort; not a gate)"; }
# One more read right after the capture (M4): a VIF that came during a capture too short to poll is still seen.
vif_guard "after the screenshot"
chk_stop

# ================= clean shutdown =================
step shutdown "clean shutdown of the copy (limit ${T_SHUTDOWN} s; never forced)"
if shutdown_copy; then checks[clean_shutdown]=true
else checks[clean_shutdown]=false; fail shutdown "the copy did not halt within ${T_SHUTDOWN} s of a clean shutdown"; fi
step shutdown "halted after ${shutdown_s} s"
chk_stop

# ================= R2 guard and uninstall (one dom0 invocation) =================
step uninstall "R2 guard, then the copy and its disks uninstalled"
o=$(rd $(( T_CALL * 5 )) uninstall $copy $src_uuid $plan_id)
left=$(kv "$o" UNINSTALLED)
if [[ ! $left =~ '^[0-9]+$' ]]; then
  e=$(errline "$o")
  [[ $e == refused:* ]] && fail guard "the destroy guard refused: ${e#refused: }; nothing was destroyed"
  fail uninstall "$e"
fi
print -r -- "$o" | sed -n 's/^DESTROYED vdi /disk destroyed after vm-uninstall: /p' | while IFS= read -r l; do step uninstall "$l"; done
if (( left > 0 )); then
  lo=${(j:, :)${(f)"$(print -r -- "$o" | sed -n 's/^LEFTOVER //p')"}}
  # The copy stays named in the final line (review fix 2). With the VM itself gone only disks are left: fail() records them.
  # "LEFTOVER ? …" = the look-up failed (dom0 fails closed): reported as a possible leftover, never as gone.
  if ! print -r -- "$o" | grep -qE '^LEFTOVER (\? )?vm '; then
    copy_gone=1
    leftovers=${(j:, :)${(f)"$(print -r -- "$o" | sed -nE 's/^LEFTOVER (\? )?vdi /\1/p')"}}
  fi
  fail uninstall "$left item(s) left after xe vm-uninstall of copy $copy_uuid: $lo"
fi
copy_gone=1

# ================= the ending =================
emit_proof
records ok "copy ${copy_uuid} from restore point ${rp_id:-?} (age ${rp_age:-?} s): import ${import_s} s, metrics ${boot_s} s, clean shutdown ${shutdown_s} s; copy uninstalled"
command rm -rf -- $tmp
final_done=1
print -r -- "RESTORE_OK ${src_name} ${copy_uuid}"
exit 0
