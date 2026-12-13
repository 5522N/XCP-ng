#!/bin/bash
# restore-dom0.sh: the dom0 half of a restore proof (roadmap 2.7; design docs/superpowers/specs/2026-12-13-restore-proof-design.md,
# rulings R2, R3, R5, R7). It is NOT installed on dom0: scripts/restore-test.sh sends it on ssh's standard input each time
# and runs it as
#     ssh root@<dom0> bash -s -- <command> <args…>  < restore-dom0.sh
# so the copy that runs is always the reviewed one in the repository (same pattern as fw-dom0.sh).
#
# Every check that guards a WRITE runs in the same invocation as that write (review focus 1 and 2): a check on the Mac
# followed by a second ssh would leave a gap in which XO could re-add a VIF or another VM could take the copy's place.
#
# Commands (each prints result lines that start with a fixed word; restore-test.sh reads only those lines; a refusal or
# error prints `ERROR <reason>` and exits non-zero). <copy> and <source> are VM uuids.
#   now                      dom0's clock                                              -> NOW <epoch seconds>
#   sr                       the SR the XO restore writes to ("Local storage", the name xo-backup.mjs uses)
#                                                                                      -> SR <uuid> <size bytes> <used bytes>
#   source <source>          the source VM: name, power state, tags, disks             -> NAME <name-label>, POWER <state>,
#                            WINDOWS yes|no, RTO <restore-test-of or ->, TAG <tag> (one per tag), VDI <uuid> <bytes> (one per Disk VBD), DISKBYTES <sum>,
#                            PASSTHRU none|pci|vusb|vgpu|? (final review M5: a passed-through device is a path the VIF strip
#                            cannot close; "?" = an xe read failed; restore-test.sh refuses anything but none)
#   copies <source> <name>   final review I1: every VM (not a template, snapshot or dom0) that is a restore copy of this source
#                            by name ("[restore test] <name> (" …) or by other-config:restore-test-of = <source>
#                                                                                      -> COPY <uuid> <power> <tag restore-test yes|no> <restore-test-plan or ->
#                            (one per copy), then COPIES done (the list is complete; without it the answer is unknown)
#   isolate <copy> <source> <plan>  R3 on a HALTED copy (refused when ANOTHER plan's restore-test-plan is on it): destroy every VIF; remove the tags vmh-agent, agent-built, os:*, sbx-*,
#                            hostkey-*; add restore-test, no-auto-patch, maintenance; set other-config:restore-test-of and restore-test-plan;
#                            remove other-config:auto_poweron (so a host boot never starts the copy). Refuses unless the
#                            copy is halted, is not the source, carries the tag restore-test and the name prefix
#                            "[restore test] ". It does NOT judge the result: restore-test.sh reads it back with `readback`.
#                                                                                      -> ISOLATED <vifs destroyed>
#   readback <copy>          the copy as it is now                                     -> POWER, NAME_OK yes|no, NAME <label>, VIFS <n>, PLAN <restore-test-plan or ->,
#                            TAG <tag>…, RTO <restore-test-of value or ->, AUTOPOWER yes|no, DISKBYTES <sum>
#   start <copy> <source> <plan>  re-checks (the plan stamp too) everything isolate set (zero VIFs, tags, name, restore-test-of, halted),
#                            refuses a copy the guard CONTAINED (tag contained, final review M6) or one with a passed-through
#                            device (PCI, VUSB or vGPU; an unreadable list refuses: M5), starts the
#                            copy PAUSED (its CPUs run nothing yet), counts its VIFs again on the built domain, and only
#                            with zero unpauses it. A VIF seen while paused: the copy is left PAUSED (it never ran a single
#                            instruction, so it cannot have used the network) and the command fails; the owner decides.
#                                                                                      -> STARTED | ERROR …
#   state <copy>             boot evidence from XAPI and the toolstack only, never guest text (AGENTS.md rule 4): the
#                            guest-written values are tested for PRESENCE, their text is never printed
#                                                                                      -> POWER, START <start-time>,
#                            DOMID <n>, OSVER yes|no, PVDRV yes|no, CPU <seconds|?>, VIFS <n|?>
#   shutdown <copy>          a CLEAN shutdown (xe vm-shutdown without force: the guest's OS is asked through ACPI or the PV
#                            drivers). Never a hard shutdown, from any command here.       -> SHUTDOWN_SENT | ERROR …
#   guard <copy> <source> <plan>  the R2 destroy guard alone (read-only)                    -> GUARD ok, VDI <uuid> … | ERROR …
#   uninstall <copy> <source> <plan>  the R2 guard again, then xe vm-uninstall; every disk the guard recorded that is still there
#                            (vm-uninstall takes only disks whose VBD has other-config:owner) is destroyed with xe
#                            vdi-destroy once it has NO VBD and is none of the source's; then each is looked up again
#                                                                -> DESTROYED vdi <uuid>…, LEFTOVER vm|vdi <uuid>…, UNINSTALLED <n left>
#   ident <copy> <source> <plan>  the identity checks of the guard without the power state (restore-cleanup.sh) -> IDENT ok
#   unpause <copy> <source> <plan>  a PAUSED copy with zero VIFs is unpaused (restore-cleanup.sh)          -> UNPAUSED
#   pause <copy>             xe vm-pause (a VIF appeared on the running copy)         -> PAUSED
#
# R2 (what may be destroyed): the copy's uuid is the one restore-test.sh recorded from XO's restoredVm line (the caller
# passes it); the VM still carries the tag restore-test, the name prefix "[restore test] " and other-config:restore-test-of
# = the source's uuid; it is halted, not a template, snapshot or control domain, and has no snapshots of its own (an xe
# error on any of these reads refuses: the guard fails closed); every
# Disk VBD's VDI has exactly ONE VBD (this one) and is none of the source's VDIs; and it has at least one disk. CD drives
# (ruling for R2's "every VDI"): an EMPTY CD drive has no VDI and is allowed; a CD with an ISO inserted is refused (the ISO's
# VDI is shared by design, and vm-uninstall's handling of it is not something to find out on a live run).
#
# Written for the bash on dom0 AND macOS's /bin/bash 3.2 (the stub tests run it locally against a fake xe): no associative
# arrays, no mapfile, no ${var,,}.
set -u
export LC_ALL=C

err() { echo "ERROR $*"; exit 1; }
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
PREFIX='[restore test] '
PLAN_RE='^p-[a-z0-9]{10,40}$'
SR_NAME='Local storage'

# xget <uuid> <param> [key]: one VM parameter, empty when absent (xe prints an error for a missing map key)
xget() {
  if [[ $# -ge 3 ]]; then xe vm-param-get uuid="$1" param-name="$2" param-key="$3" 2>/dev/null
  else xe vm-param-get uuid="$1" param-name="$2" 2>/dev/null; fi
}
# csv_words: turn xe's "a,b,c" (--minimal) into one item per line, blanks dropped
csv_words() { tr ',' '\n' | sed -e 's/^ *//' -e 's/ *$//' | grep -v '^$' || true; }
# tags_of <uuid>: the VM's tags, one per line (xe prints them as "a, b, c")
tags_of() { xget "$1" tags | csv_words; }
has_tag() { tags_of "$1" | grep -qxF -- "$2"; }
# count_vifs <uuid>: the number of VIFs the VM has now (any device, plugged or not). FAILS CLOSED (review fix 1): when xe
# itself fails it prints "?", which every caller refuses (only the exact "0" lets a copy start or pass the read-back).
count_vifs() {
  local o
  o=$(xe vif-list vm-uuid="$1" --minimal 2>/dev/null) || { echo "?"; return 0; }
  echo "$o" | csv_words | grep -c . || true
}
# disk_vdis <uuid>: the VDIs behind the VM's Disk VBDs, one per line (for figures only: errors read as no disk)
disk_vdis() { xe vbd-list vm-uuid="$1" type=Disk params=vdi-uuid --minimal 2>/dev/null | csv_words | grep -v '^<not in database>$' || true; }
# disk_vdis_strict <uuid>: the same, but status 1 when xe fails (the guard must not read "no source disk" from an error)
disk_vdis_strict() {
  local o
  o=$(xe vbd-list vm-uuid="$1" type=Disk params=vdi-uuid --minimal 2>/dev/null) || return 1
  echo "$o" | csv_words | grep -v '^<not in database>$' || true
}
# vbd_count <vdi>: how many VBDs use the disk; "?" when xe fails (callers accept only an exact number)
vbd_count() {
  local o
  o=$(xe vbd-list vdi-uuid="$1" --minimal 2>/dev/null) || { echo "?"; return 0; }
  echo "$o" | csv_words | grep -c . || true
}
vdi_bytes() { local b; b=$(xe vdi-param-get uuid="$1" param-name=physical-utilisation 2>/dev/null); [[ $b =~ ^[0-9]+$ ]] && echo "$b" || echo 0; }
# chain_bytes <vdi>: physical utilisation of the disk's whole VHD chain (the leaf plus each sm-config vhd-parent, at
# most 32 levels). A VM with an XO backup snapshot has a small leaf (only what changed since the snapshot) over a large
# parent, so the leaf alone understated the source's disk use (2.2 GiB of about 28 GiB, first live run 2026-12-13).
# Parents are shared with the snapshot, so this is the data a full restore must write, not extra space on the SR.
# A parent that cannot be read ends the walk (what was summed so far is kept); reads only.
chain_bytes() {
  local cur="$1" sum=0 n=0 p
  while [[ -n $cur && $n -lt 32 ]]; do
    sum=$((sum + $(vdi_bytes "$cur")))
    p=$(xe vdi-param-get uuid="$cur" param-name=sm-config param-key=vhd-parent 2>/dev/null) || break
    [[ $p =~ ^[0-9a-f-]{36}$ && $p != "$1" && $p != "$cur" ]] || break   # a damaged self-reference ends the walk
    cur=$p; n=$((n + 1))
  done
  echo "$sum"
}
# passthru_of <uuid>: final review M5. "none" when the VM has no PCI passthrough (other-config:pci), no VUSB and no vGPU;
# else the first kind found (pci, vusb, vgpu), or "?" when an xe read failed (callers accept only "none": fails closed).
# The other-config map is read whole, so an xe error ("?") is told apart from a key that is simply absent.
passthru_of() {
  local o
  o=$(xe vm-param-get uuid="$1" param-name=other-config 2>/dev/null) || { echo "?"; return 0; }
  echo "$o" | tr ';' '\n' | sed 's/^ *//' | grep -q '^pci: *[^ ]' && { echo pci; return 0; }
  o=$(xe vusb-list vm-uuid="$1" --minimal 2>/dev/null) || { echo "?"; return 0; }
  [[ -z ${o//[[:space:]]/} ]] || { echo vusb; return 0; }
  o=$(xe vgpu-list vm-uuid="$1" --minimal 2>/dev/null) || { echo "?"; return 0; }
  [[ -z ${o//[[:space:]]/} ]] || { echo vgpu; return 0; }
  echo none
}
# forbidden_tag <tag>: true for the inherited tags R3 removes
forbidden_tag() { case $1 in vmh-agent|agent-built|os:*|sbx-*|hostkey-*) return 0 ;; esac; return 1; }

# is_copy <copy> <source>: the identity checks every writing command repeats (prints the reason and returns 1 on a refusal)
is_copy() {
  local c=$1 s=$2 n
  [[ $c =~ $UUID_RE && $s =~ $UUID_RE ]] || { echo "malformed uuid"; return 1; }
  [[ $c != "$s" ]] || { echo "the copy's uuid is the source's"; return 1; }
  [[ $(xe vm-list uuid="$c" --minimal 2>/dev/null) == "$c" ]] || { echo "no VM with the copy's uuid"; return 1; }
  [[ $(xget "$c" is-a-template) == false && $(xget "$c" is-a-snapshot) == false && $(xget "$c" is-control-domain) == false ]] ||
    { echo "the copy's uuid names a template, snapshot or control domain"; return 1; }
  n=$(xget "$c" name-label)
  [[ ${n:0:${#PREFIX}} == "$PREFIX" ]] || { echo "the copy's name lacks the prefix '[restore test] '"; return 1; }
  has_tag "$c" restore-test || { echo "the copy lacks the tag restore-test"; return 1; }
  return 0
}

# ident_check <copy> <source> <plan>: the copy's identity without the power state (restore-cleanup.sh, Ruling G): is_copy,
# restore-test-of = the source, restore-test-plan = <plan>. Prints the reason and returns 1 on a refusal.
ident_check() {
  local c=$1 s=$2 pl=$3 why
  why=$(is_copy "$c" "$s") || { echo "$why"; return 1; }
  [[ $(xget "$c" other-config restore-test-of) == "$s" ]] || { echo "other-config:restore-test-of does not name the source"; return 1; }
  [[ $pl =~ $PLAN_RE && $(xget "$c" other-config restore-test-plan) == "$pl" ]] || { echo "other-config:restore-test-plan does not name the stamp plan"; return 1; }
  return 0
}

# guard_check <copy> <source> <plan>: R2 (header). Prints VDI lines for the copy's disks; on a refusal prints the reason and
# returns 1. Freshness (review minor 3): the copy must carry other-config:restore-test-plan = THIS plan, stamped by this
# plan's isolate, so an older kept copy of the same source can never pass.
guard_check() {
  local c=$1 s=$2 pl=$3 why vbd vbds snaps typ vdi n src disks=0
  why=$(is_copy "$c" "$s") || { echo "$why"; return 1; }
  [[ $(xget "$c" other-config restore-test-of) == "$s" ]] || { echo "other-config:restore-test-of does not name the source"; return 1; }
  [[ $pl =~ $PLAN_RE && $(xget "$c" other-config restore-test-plan) == "$pl" ]] || { echo "other-config:restore-test-plan does not name this plan"; return 1; }
  [[ $(xget "$c" power-state) == halted ]] || { echo "the copy is not halted"; return 1; }
  # Snapshots are listed only with is-a-snapshot=true (plain vm-list hides them); an xe error refuses (fails closed).
  snaps=$(xe vm-list is-a-snapshot=true snapshot-of="$c" --minimal 2>/dev/null) || { echo "the copy's snapshots could not be listed"; return 1; }
  [[ -z $snaps ]] || { echo "the copy has snapshots"; return 1; }
  src=$(disk_vdis_strict "$s") || { echo "the source's disks could not be read"; return 1; }
  vbds=$(xe vbd-list vm-uuid="$c" --minimal 2>/dev/null) || { echo "the copy's VBDs could not be read"; return 1; }
  for vbd in $(echo "$vbds" | csv_words); do
    typ=$(xe vbd-param-get uuid="$vbd" param-name=type 2>/dev/null)
    if [[ $typ == CD ]]; then
      [[ $(xe vbd-param-get uuid="$vbd" param-name=empty 2>/dev/null) == true ]] || { echo "a CD is inserted in the copy"; return 1; }
      continue
    fi
    [[ $typ == Disk ]] || { echo "a VBD of unknown type"; return 1; }
    vdi=$(xe vbd-param-get uuid="$vbd" param-name=vdi-uuid 2>/dev/null)
    [[ $vdi =~ $UUID_RE ]] || { echo "a disk VBD without a VDI"; return 1; }
    echo "$src" | grep -qxF -- "$vdi" && { echo "a disk of the copy is one of the source's"; return 1; }
    n=$(vbd_count "$vdi")
    [[ $n == 1 ]] || { echo "a disk of the copy has $n VBDs (another VM uses it)"; return 1; }
    echo "VDI $vdi"
    disks=$((disks + 1))
  done
  (( disks > 0 )) || { echo "the copy has no disk"; return 1; }
  return 0
}

cmd=${1:-}
shift || true
case $cmd in
  now) echo "NOW $(date +%s)" ;;

  sr)
    sr=$(xe sr-list name-label="$SR_NAME" --minimal 2>/dev/null)
    [[ $sr =~ $UUID_RE ]] || err "not exactly one SR named '$SR_NAME'"
    size=$(xe sr-param-get uuid="$sr" param-name=physical-size 2>/dev/null)
    used=$(xe sr-param-get uuid="$sr" param-name=physical-utilisation 2>/dev/null)
    [[ $size =~ ^[0-9]+$ && $used =~ ^[0-9]+$ && $size -gt 0 ]] || err "the SR's size could not be read"
    echo "SR $sr $size $used" ;;

  source)
    s=${1:-}
    [[ $s =~ $UUID_RE ]] || err "malformed uuid"
    [[ $(xe vm-list uuid="$s" --minimal 2>/dev/null) == "$s" ]] || err "no VM with the source's uuid"
    echo "NAME $(xget "$s" name-label | tr -d '\000-\037')"
    echo "POWER $(xget "$s" power-state | tr -cd 'a-z')"
    # Windows or not, for R5's guest-metrics rule: platform:viridian (Hyper-V enlightenments) is set by Windows templates
    # and is XAPI's own data, never the guest's. A Linux VM made from a template that sets it only gets the weaker rule.
    [[ $(xget "$s" platform viridian) == true ]] && echo "WINDOWS yes" || echo "WINDOWS no"
    # A source that is itself a restore copy (it carries restore-test-of) is refused by restore-test.sh (review minor 3).
    r=$(xget "$s" other-config restore-test-of); echo "RTO ${r:--}"
    tags_of "$s" | while IFS= read -r t; do echo "TAG $t"; done
    sum=0
    for v in $(disk_vdis "$s"); do b=$(chain_bytes "$v"); echo "VDI $v $b"; sum=$((sum + b)); done
    echo "DISKBYTES $sum"
    echo "PASSTHRU $(passthru_of "$s")" ;;

  copies)
    # Final review I1: restore-test.sh lists these before the import and again after an import that ended without naming
    # its copy; a copy that is new in the second list is the one XO made. Reads only. An xe error on the VM list fails the
    # whole answer (no "COPIES done"), so "none found" can never be read from an error.
    s=${1:-} nm=${2:-}
    [[ $s =~ $UUID_RE && -n $nm ]] || err "malformed arguments"
    all=$(xe vm-list is-control-domain=false is-a-snapshot=false is-a-template=false --minimal 2>/dev/null) || err "the VM list could not be read"
    want="${PREFIX}${nm} ("
    for v in $(echo "$all" | csv_words); do
      [[ $v =~ $UUID_RE && $v != "$s" ]] || continue
      n=$(xget "$v" name-label)
      r=$(xget "$v" other-config restore-test-of)
      [[ ${n:0:${#want}} == "$want" || $r == "$s" ]] || continue
      has_tag "$v" restore-test && tg=yes || tg=no
      p=$(xget "$v" other-config restore-test-plan | tr -cd 'a-z0-9-')
      echo "COPY $v $(xget "$v" power-state | tr -cd 'a-z') $tg ${p:--}"
    done
    echo "COPIES done" ;;

  isolate)
    c=${1:-} s=${2:-} pl=${3:-}
    [[ $pl =~ $PLAN_RE ]] || err "malformed plan id"
    why=$(is_copy "$c" "$s") || err "refused: $why"
    [[ $(xget "$c" power-state) == halted ]] || err "refused: the copy is not halted"
    # Freshness (review minor 3): a VM already stamped by ANOTHER plan is not this plan's fresh import (a retry by this
    # plan, after a part-done isolation, carries this plan's own stamp and is allowed).
    old=$(xget "$c" other-config restore-test-plan)
    [[ -z $old || $old == "$pl" ]] || err "refused: the VM is already marked by another restore plan"
    n=0
    for v in $(xe vif-list vm-uuid="$c" --minimal 2>/dev/null | csv_words); do
      xe vif-destroy uuid="$v" >/dev/null 2>&1 && n=$((n + 1))
    done
    tags_of "$c" | while IFS= read -r t; do
      forbidden_tag "$t" && xe vm-param-remove uuid="$c" param-name=tags param-key="$t" >/dev/null 2>&1
    done
    for t in restore-test no-auto-patch maintenance; do
      has_tag "$c" "$t" || xe vm-param-add uuid="$c" param-name=tags param-key="$t" >/dev/null 2>&1
    done
    xe vm-param-set uuid="$c" other-config:restore-test-of="$s" >/dev/null 2>&1
    xe vm-param-set uuid="$c" other-config:restore-test-plan="$pl" >/dev/null 2>&1
    [[ -n $(xget "$c" other-config auto_poweron) ]] && xe vm-param-remove uuid="$c" param-name=other-config param-key=auto_poweron >/dev/null 2>&1
    echo "ISOLATED $n" ;;

  readback)
    c=${1:-}
    [[ $c =~ $UUID_RE ]] || err "malformed uuid"
    [[ $(xe vm-list uuid="$c" --minimal 2>/dev/null) == "$c" ]] || err "no VM with the copy's uuid"
    echo "POWER $(xget "$c" power-state | tr -cd 'a-z')"
    n=$(xget "$c" name-label)
    [[ ${n:0:${#PREFIX}} == "$PREFIX" ]] && echo "NAME_OK yes" || echo "NAME_OK no"
    # The copy's real name-label: XO adds a time suffix ("[restore test] <source> (20261129T220856Z)"), so restore-test.sh
    # uses this name, never one it built itself.
    echo "NAME $(echo "$n" | tr -d '\000-\037')"
    echo "VIFS $(count_vifs "$c")"
    tags_of "$c" | while IFS= read -r t; do echo "TAG $t"; done
    r=$(xget "$c" other-config restore-test-of); echo "RTO ${r:--}"
    r=$(xget "$c" other-config restore-test-plan | tr -cd 'a-z0-9-'); echo "PLAN ${r:--}"
    [[ -n $(xget "$c" other-config auto_poweron) ]] && echo "AUTOPOWER yes" || echo "AUTOPOWER no"
    sum=0
    for v in $(disk_vdis "$c"); do sum=$((sum + $(vdi_bytes "$v"))); done
    echo "DISKBYTES $sum" ;;

  start)
    c=${1:-} s=${2:-} pl=${3:-}
    why=$(is_copy "$c" "$s") || err "refused: $why"
    [[ $pl =~ $PLAN_RE && $(xget "$c" other-config restore-test-plan) == "$pl" ]] || err "refused: other-config:restore-test-plan does not name this plan"
    [[ $(xget "$c" other-config restore-test-of) == "$s" ]] || err "refused: other-config:restore-test-of does not name the source"
    [[ $(xget "$c" power-state) == halted ]] || err "refused: the copy is not halted"
    for t in no-auto-patch maintenance; do has_tag "$c" "$t" || err "refused: the copy lacks the tag $t"; done
    # Final review M6: a copy the guard contained is never started (its containment is the owner's to lift).
    has_tag "$c" contained && err "refused: the copy is contained (tag contained): it is never started"
    # Final review M5: a passed-through device (PCI, VUSB, vGPU) is a way out that the VIF strip does not close.
    pt=$(passthru_of "$c")
    [[ $pt == none ]] || err "refused: passthrough device check: ${pt/\?/the device lists could not be read}; the copy is never started"
    tags_of "$c" | while IFS= read -r t; do forbidden_tag "$t" && { echo "BAD"; break; }; done | grep -q BAD && err "refused: an inherited tag is still on the copy"
    v=$(count_vifs "$c")
    [[ $v == 0 ]] || err "refused: the copy has $v VIF(s) just before the start"
    xe vm-start uuid="$c" paused=true >/dev/null 2>&1 || err "xe vm-start paused=true failed"
    v=$(count_vifs "$c")
    [[ $v == 0 ]] || err "vif-after-start: $v VIF(s) appeared while the copy was paused; it is left PAUSED and has run nothing"
    xe vm-unpause uuid="$c" >/dev/null 2>&1 || err "xe vm-unpause failed; the copy is left paused"
    echo "STARTED" ;;

  state)
    c=${1:-}
    [[ $c =~ $UUID_RE ]] || err "malformed uuid"
    echo "POWER $(xget "$c" power-state | tr -cd 'a-z')"
    echo "START $(xget "$c" start-time | tr -cd '0-9A-Za-z:.-')"
    d=$(xget "$c" dom-id | tr -cd '0-9-'); echo "DOMID ${d:--1}"
    # Presence only (the text is the guest's own): os-version is filled by the Linux guest agent; PV-drivers-detected is
    # XAPI's own flag (Windows guests often report no os-version: review focus 5).
    [[ -n $(xget "$c" os-version | tr -d '[:space:]') && $(xget "$c" os-version) != *"not in database"* ]] && echo "OSVER yes" || echo "OSVER no"
    [[ $(xget "$c" PV-drivers-detected) == true ]] && echo "PVDRV yes" || echo "PVDRV no"
    # The domain's CPU time in seconds (xl list's Time(s) column; dom0's toolstack, not the guest).
    cpu="?"
    if [[ $d =~ ^[0-9]+$ && $d -gt 0 ]]; then
      cpu=$(xl list "$d" 2>/dev/null | awk 'NR == 2 { print $NF }')
      [[ $cpu =~ ^[0-9]+(\.[0-9]+)?$ ]] || cpu="?"
    fi
    echo "CPU $cpu"
    echo "VIFS $(count_vifs "$c")" ;;

  shutdown)
    c=${1:-}
    [[ $c =~ $UUID_RE ]] || err "malformed uuid"
    has_tag "$c" restore-test || err "refused: the VM lacks the tag restore-test"
    n=$(xget "$c" name-label); [[ ${n:0:${#PREFIX}} == "$PREFIX" ]] || err "refused: the VM lacks the name prefix"
    # Clean only: no force=true, ever (a hard shutdown is never this script's to make).
    xe vm-shutdown uuid="$c" >/dev/null 2>&1 || err "xe vm-shutdown (clean) failed"
    echo "SHUTDOWN_SENT" ;;

  ident)
    c=${1:-} s=${2:-} pl=${3:-}
    why=$(ident_check "$c" "$s" "$pl") || err "refused: $why"
    echo "IDENT ok" ;;

  unpause)
    # restore-cleanup.sh only: a PAUSED copy is unpaused (so it can then be shut down cleanly) only when it is this stamp's
    # copy and has ZERO VIFs, checked in this same invocation (an unreadable count, "?", refuses).
    c=${1:-} s=${2:-} pl=${3:-}
    why=$(ident_check "$c" "$s" "$pl") || err "refused: $why"
    [[ $(xget "$c" power-state) == paused ]] || err "refused: the copy is not paused"
    v=$(count_vifs "$c")
    [[ $v == 0 ]] || err "refused: the paused copy has $v VIF(s); it is never unpaused"
    xe vm-unpause uuid="$c" >/dev/null 2>&1 || err "xe vm-unpause failed"
    echo "UNPAUSED" ;;

  pause)
    # A VIF appeared on the RUNNING copy: freeze it at once (xe vm-pause stops its CPUs; not a hard action). It stays
    # paused for the owner: unpaused it could use the network, and a clean shutdown would let it run for minutes.
    c=${1:-}
    [[ $c =~ $UUID_RE ]] || err "malformed uuid"
    has_tag "$c" restore-test || err "refused: the VM lacks the tag restore-test"
    n=$(xget "$c" name-label); [[ ${n:0:${#PREFIX}} == "$PREFIX" ]] || err "refused: the VM lacks the name prefix"
    xe vm-pause uuid="$c" >/dev/null 2>&1 || err "xe vm-pause failed"
    echo "PAUSED" ;;

  guard)
    c=${1:-} s=${2:-} pl=${3:-}
    out=$(guard_check "$c" "$s" "$pl") || err "refused: $(echo "$out" | tail -1)"
    echo "$out"
    echo "GUARD ok" ;;

  uninstall)
    c=${1:-} s=${2:-} pl=${3:-}
    out=$(guard_check "$c" "$s" "$pl") || err "refused: $(echo "$out" | tail -1)"
    # The disks the guard has just passed (each with exactly one VBD, this copy's, and none of the source's), recorded
    # BEFORE the uninstall: xe vm-uninstall destroys only disks whose VBD carries other-config:owner, and XO's import
    # probably sets none (review fix 2), so the rest are destroyed below, one by one, each re-checked first.
    vdis=$(echo "$out" | sed -n 's/^VDI //p')
    # force=true only answers xe's "are you sure" prompt; the VM is halted (checked just above), so nothing is shut down.
    xe vm-uninstall uuid="$c" force=true >/dev/null 2>&1 || err "xe vm-uninstall failed"
    # Every look-up below FAILS CLOSED (review minor b): an xe error is "unknown", reported as "LEFTOVER ? …" (a possible
    # leftover), so an unreadable answer can never end in RESTORE_OK, and no disk is destroyed on an unknown.
    left=0
    if o=$(xe vm-list uuid="$c" --minimal 2>/dev/null); then
      [[ -z $o ]] || { echo "LEFTOVER vm $c"; left=$((left + 1)); }
    else echo "LEFTOVER ? vm $c"; left=$((left + 1)); fi
    src=$(disk_vdis_strict "$s") || src="?"
    for v in $vdis; do
      o=$(xe vdi-list uuid="$v" --minimal 2>/dev/null) || { echo "LEFTOVER ? vdi $v"; left=$((left + 1)); continue; }
      [[ -z $o ]] && continue
      # Still there: destroyed only if NO VBD uses it now and the source's disk list was read and does not hold it.
      if [[ $left == 0 && $src != "?" && $(vbd_count "$v") == 0 ]] && ! echo "$src" | grep -qxF -- "$v"; then
        xe vdi-destroy uuid="$v" >/dev/null 2>&1 && echo "DESTROYED vdi $v"
      fi
      if o=$(xe vdi-list uuid="$v" --minimal 2>/dev/null); then
        [[ -z $o ]] || { echo "LEFTOVER vdi $v"; left=$((left + 1)); }
      else echo "LEFTOVER ? vdi $v"; left=$((left + 1)); fi
    done
    echo "UNINSTALLED $left" ;;

  *) err "unknown command" ;;
esac
