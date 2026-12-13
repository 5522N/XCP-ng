#!/bin/zsh
# restore-test-stubtest.sh: runs restore-test.sh's LIVE path (and its dry run) against stubs, to prove the control flow of
# every branch and the output contract (roadmap 2.7, Task 2; review focus 1, 2 and 5).
#
# Nothing real is reached: the script runs from a COPY of the scripts in a temporary tree with its own site.conf and
# LOG.md; HOME is a temporary folder (ops lock, screenshot folder, vncdo); xo-backup.sh and vnc-bridge.py are stubs in
# the copy; ssh, xe, xl and sleep are shims first on PATH. The ssh shim runs the REAL host/restore-dom0.sh with the local
# /bin/bash against the fake xe, so the dom0 guards (R2, R3, the paused start) are tested, not faked. The fake xe keeps a
# fake host in a state folder (one folder per VM, VIF, VBD, VDI) and logs every call; it also records any VIOLATION (a
# start while the VM has a VIF, an unpause with a VIF, a forced shutdown, a write that names the source VM), which every
# scenario asserts is empty. The time limits are shortened in the copy with sed.
# Usage: zsh restore-test-stubtest.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/rst-stub.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

X=$t/proj/xcpng-migration S=$t/state B=$t/bin H=$t/home
mkdir -p $X/scripts/lib $X/host $S $B $H/.local/share/vmh000-xcpng/vncvenv/bin
[[ -f $here/restore-test.sh ]] && command cp -f $here/restore-test.sh $X/scripts/
command cp -f $here/log-append.py $here/site.sh $X/scripts/
command cp -f $here/lib/host-cycle.zsh $X/scripts/lib/
[[ -f $here/../host/restore-dom0.sh ]] && command cp -f $here/../host/restore-dom0.sh $X/host/
# Short limits (seconds) so every wait runs out quickly; the logic is unchanged.
[[ -f $X/scripts/restore-test.sh ]] && sed -i '' -e 's/^T_METRICS=[0-9]*/T_METRICS=2/' -e 's/^T_CPU=[0-9]*/T_CPU=2/' \
  -e 's/^T_SHUTDOWN=[0-9]*/T_SHUTDOWN=2/' -e 's/^T_POLL=[0-9]*/T_POLL=1/' $X/scripts/restore-test.sh

SRC=00000000-0000-4000-8000-0000000000a1 XOU=00000000-0000-4000-8000-000000000008
COPY=00000000-0000-4000-8000-00000000c0c0 OTHER=00000000-0000-4000-8000-0000000000b2
SVDI=00000000-0000-4000-8000-00000000d0a1 CVDI=00000000-0000-4000-8000-00000000d0c0
PLAN=p-rststub0001
print -r -- "SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_XO_UUID=$XOU
SITE_ILO=192.0.2.6
SITE_AGW=192.0.2.9
SITE_LAN_PREFIX=192.0.2
SITE_LAN_GW=192.0.2.1
SITE_DNS1=192.0.2.1
SITE_DNS2=198.51.100.254
SITE_DOMAIN=lab.example
SITE_SBX_PREFIX=10.99
SITE_GUESTS=\"guest-a guest-w\"
SITE_LINUX_GUEST=guest-a
SITE_LINUX_GUEST_ADDR=192.0.2.17
SITE_WINDOWS_GUEST=guest-w" > $X/site.conf
print -r -- "# LOG" > $X/LOG.md
print -r -- "| When | Where | What | Undo |" > $X/CHANGES.md

# ---------------- stubs in the copy ----------------
# xo-backup.sh: list = the fake chain; restore = a new copy VM in the fake host, like XO's importVmBackup (name prefix,
# tag restore-test, the source's tags, two VIFs with fresh MACs, a new disk, an empty CD drive, halted).
print -r -- '#!/bin/zsh
S=$RST_STATE
print -r -- "xo-backup $*" >> $S/calls
now=$(date +%s)
iso() { date -u -r $1 +%Y-%m-%dT%H:%M:%S.000Z; }
case $1 in
  list)
    [[ -e $S/flag-list-fail ]] && { print "Error: XO unreachable"; exit 1; }
    pts=""
    if [[ ! -e $S/flag-no-backup ]]; then
      for k in 0 1 2 3 4 5 6; do
        [[ -e $S/flag-gap && $k == 3 ]] && continue
        ts=$(( now - k * 86400 - 3600 ))
        [[ -e $S/flag-stale ]] && ts=$(( ts - 3 * 86400 ))
        pts+="${pts:+,}{\"id\":\"bk-$k\",\"mode\":\"delta\",\"size\":1073741824,\"timestamp\":\"$(iso $ts)\"}"
      done
    fi
    print "some progress text"
    print -r -- "{\"$RST_SRC\":[$pts],\"$RST_OTHER\":[{\"id\":\"bk-x\",\"mode\":\"delta\",\"size\":5,\"timestamp\":\"$(iso $now)\"}]}" ;;
  restore)
    [[ $2 == $RST_SRC ]] || { print "Error: wrong vm"; exit 1; }
    [[ -e $S/flag-import-fail ]] && { print "Error: import failed"; exit 1; }
    [[ -e $S/flag-import-garbage ]] && { print "not json at all"; exit 0; }
    c=$RST_COPY; [[ -e $S/flag-copy-is-source ]] && c=$RST_SRC
    if [[ $c == $RST_COPY ]]; then
      V=$S/vm/$c; mkdir -p $V/oc
      print -r -- "[restore test] guest-a (20261129T220856Z)" > $V/name
      [[ -e $S/flag-no-prefix ]] && print -r -- "guest-a (20261129T220856Z)" > $V/name
      { cat $S/vm/$RST_SRC/tags; print restore-test; } > $V/tags
      print halted > $V/power; print 19700101T00:00:00Z > $V/start; print -- -1 > $V/domid
      print true > $V/oc/auto_poweron
      [[ -e $S/flag-copy-stale-plan ]] && print -r -- p-oldplan000001 > $V/oc/restore-test-plan
      print -r -- $c > $S/vif/00000000-0000-4000-8000-0000000f0001
      print -r -- $c > $S/vif/00000000-0000-4000-8000-0000000f0002
      [[ -e $S/flag-vif-stick ]] && touch $S/vifstick-00000000-0000-4000-8000-0000000f0002
      ow=false; [[ -e $S/flag-owner-true ]] && ow=true
      print -r -- "$c Disk $RST_CVDI false $ow" > $S/vbd/00000000-0000-4000-8000-0000000e0001
      print 10737418240 > $S/vdi/$RST_CVDI
      if [[ -e $S/flag-cd-iso ]]; then print -r -- "$c CD 00000000-0000-4000-8000-00000000d150 false false" > $S/vbd/00000000-0000-4000-8000-0000000e0002
      else print -r -- "$c CD - true false" > $S/vbd/00000000-0000-4000-8000-0000000e0002; fi
      [[ -e $S/flag-shared-vdi ]] && print -r -- "$RST_OTHER Disk $RST_CVDI false false" > $S/vbd/00000000-0000-4000-8000-0000000e0009
      [[ -e $S/flag-over80 ]] && print -r -- "00000000-0000-4000-8000-00000000500a 1000000000000 850000000000" > $S/sr
    fi
    [[ -e $S/flag-sr-fail-after-import ]] && print -r -- "00000000-0000-4000-8000-00000000500a x y" > $S/sr
    [[ -e $S/flag-term-at-restore ]] && kill -TERM $(<$S/scriptpid)
    # review I1: XO created the copy, then the import "failed" (exit 1, no restoredVm), or a TERM ended the job mid-import
    [[ -e $S/flag-untagged-copy ]] && grep -vxF restore-test $S/vm/$c/tags > $S/vm/$c/tags.n && command mv -f $S/vm/$c/tags.n $S/vm/$c/tags
    [[ -e $S/flag-import-fail-after-copy ]] && { print "Error: import timed out"; exit 1; }
    [[ -e $S/flag-term-in-import ]] && { kill -TERM $(<$S/scriptpid); print "Error: terminated"; exit 1; }
    [[ -e $S/flag-pci ]] && print -r -- "0/0000:03:00.0" > $S/vm/$c/oc/pci
    fb=bk-0; [[ -e $S/flag-other-point ]] && fb=bk-1
    print "importing..."
    print -r -- "{\"restoredVm\":\"$c\",\"fromBackup\":\"$fb\",\"timestamp\":\"$(iso $(( now - 3600 )))\"}" ;;
  *) exit 2 ;;
esac' > $X/scripts/xo-backup.sh
# vnc-bridge.py: prints its ready line and waits (or fails at once with flag shot-fail)
print -r -- 'import os, sys, time
st = os.environ["RST_STATE"]
open(os.path.join(st, "calls"), "a").write("vnc-bridge %s\n" % " ".join(sys.argv[1:]))
if os.path.exists(os.path.join(st, "flag-shot-fail")):
    sys.exit("bridge failed")
print("bridge for %s on sock" % sys.argv[1], flush=True)
time.sleep(30)' > $X/scripts/vnc-bridge.py
print -r -- '#!/bin/zsh
print -r -- "vncdo $*" >> $RST_STATE/calls
[[ $3 == capture ]] && print "PNG" > $4
[[ -e $RST_STATE/flag-vif-at-shot ]] && print -r -- $RST_COPY > $RST_STATE/vif/00000000-0000-4000-8000-0000000f000a
exit 0' > $H/.local/share/vmh000-xcpng/vncvenv/bin/vncdo
print -r -- '#!/bin/zsh
exec /usr/bin/python3 "$@"' > $H/.local/share/vmh000-xcpng/vncvenv/bin/python
chmod +x $H/.local/share/vmh000-xcpng/vncvenv/bin/vncdo $H/.local/share/vmh000-xcpng/vncvenv/bin/python

# ---------------- PATH shims ----------------
# ssh: run the real restore-dom0.sh (stdin) with /bin/bash against the fake xe; anything else is a violation.
print -r -- '#!/bin/zsh
S=$RST_STATE cmd=${@[-1]}
print -r -- "ssh $cmd" >> $S/calls
if [[ $cmd == "bash -s -- "* ]]; then
  a=(${(Q)${(z)${cmd#bash -s -- }}})
  exec /bin/bash -s -- "${a[@]}"
fi
print -r -- "VIOLATION ssh other than the dom0 script: $cmd" >> $S/violations
exit 255' > $B/ssh
print -r -- '#!/bin/zsh
exec /bin/sleep 0.01' > $B/sleep
# xl list <domid>: Time(s) rises by 1.5 per call (flag cpu-flat: never)
print -r -- '#!/bin/zsh
S=$RST_STATE
print -r -- "xl $*" >> $S/calls
c=$(cat $S/cpu 2>/dev/null || print 0)
[[ -e $S/flag-cpu-flat ]] || c=$(printf "%.1f" $(( c + 1.5 )))
print -r -- $c > $S/cpu
print "Name                                        ID   Mem VCPUs	State	Time(s)"
print "copy                                         $2  2048     2     -b----      $c"' > $B/xl
# xe: the fake host
print -r -- '#!/bin/zsh
S=$RST_STATE
print -r -- "xe $*" >> $S/calls
sub=$1; shift
typeset -A a; local -a flags=()
for x in "$@"; do if [[ $x == *=* ]]; then a[${x%%=*}]=${x#*=}; else flags+=$x; fi; done
viol() { print -r -- "VIOLATION $*" >> $S/violations; }
vifs_of() { local f; for f in $S/vif/*(N); do [[ $(<$f) == $1 ]] && print -r -- ${f:t}; done; }
vbds_where() { local f; for f in $S/vbd/*(N); do local -a r=(${=$(<$f)}); [[ ${r[$1]} == $2 ]] && print -r -- ${f:t}; done; }
join() { local IFS=,; print -r -- "$*"; }
# a write that names the source VM, in any argument
case $sub in vm-param-add|vm-param-remove|vm-param-set|vm-start|vm-unpause|vm-shutdown|vm-uninstall)
  [[ ${a[uuid]-} == $RST_SRC ]] && viol "write to the source: $sub $*" ;;
  vif-destroy) [[ $(cat $S/vif/${a[uuid]-none} 2>/dev/null) == $RST_SRC ]] && viol "VIF of the source destroyed" ;;
esac
case $sub in vm-reboot|vm-destroy|vif-create|vif-plug|vm-hard-shutdown|vm-hard-reboot|vm-reset-powerstate) viol "forbidden verb $sub" ;; esac
u=${a[uuid]-}
V=$S/vm/$u
case $sub in
  vm-list)
    if [[ -n ${a[uuid]-} ]]; then
      [[ -e $S/flag-vmlist-fail-after-uninstall && $u == $RST_COPY && ! -d $V && -e $S/uninstalled ]] && exit 1
      [[ -d $V ]] && print -r -- $u || print ""
    elif [[ -n ${a[snapshot-of]-} ]]; then
      [[ -e $S/flag-snaplist-fail ]] && exit 1
      [[ ${a[is-a-snapshot]-} == true && -e $S/flag-has-snapshot && ${a[snapshot-of]} == $RST_COPY ]] && print 00000000-0000-4000-8000-0000000005aa || print ""
    else
      # every VM (restore-dom0.sh copies, review I1); flag vmlist-all-fail: xe fails
      [[ -e $S/flag-vmlist-all-fail ]] && exit 1
      local -a all=($S/vm/*(N:t)); join $all
    fi ;;
  vm-param-get)
    [[ -d $V ]] || { print -u2 "The uuid you supplied was invalid."; exit 1; }
    p=${a[param-name]}
    case $p in
      name-label) cat $V/name ;;
      power-state) cat $V/power ;;
      tags) local -a tl=(${(f)"$(cat $V/tags 2>/dev/null)"}); local IFS=", "; print -r -- "${(j:, :)tl}" ;;
      other-config)
        # vif-before-unpause (restore-cleanup): the SECOND read of restore-test-plan on the copy (the identity check inside
        # the dom0 unpause, after the ident and state reads from the Mac) adds a VIF, so only the same-call count on dom0
        # can stop the unpause
        if [[ -e $S/flag-vif-before-unpause && $u == $RST_COPY && ${a[param-key]} == restore-test-plan ]]; then
          print x >> $S/planreads; (( $(wc -l < $S/planreads) == 2 )) && print -r -- $u > $S/vif/00000000-0000-4000-8000-0000000f0006
        fi
        if [[ -z ${a[param-key]-} ]]; then
          [[ -e $S/flag-oc-fail ]] && exit 1
          local -a kv=(); for f in $V/oc/*(N); do kv+="${f:t}: $(<$f)"; done; print -r -- "${(j:; :)kv}"
        else
          [[ -f $V/oc/${a[param-key]} ]] && cat $V/oc/${a[param-key]} || { print -u2 "Key not found"; exit 1; }
        fi ;;
      start-time) cat $V/start ;;
      dom-id) cat $V/domid ;;
      is-a-template|is-a-snapshot|is-control-domain)
        # isolate-err-once: the first identity read of the copy fails, so the first isolate answers ERROR
        if [[ -e $S/flag-isolate-err-once && $u == $RST_COPY && ! -e $S/isoerr-done ]]; then touch $S/isoerr-done; exit 1; fi
        print false ;;
      os-version) [[ -s $V/osver ]] && print "name: Fake Linux; major: 9" || print "<not in database>" ;;
      PV-drivers-detected) [[ -e $V/pvdrv ]] && print true || print false ;;
      platform) [[ ${a[param-key]-} == viridian && $u == $RST_SRC && -e $S/flag-windows ]] && print true || print false ;;
      *) print -u2 "unknown param"; exit 1 ;;
    esac ;;
  vm-param-add)
    [[ ${a[param-name]} == tags ]] || exit 1
    grep -qxF -- ${a[param-key]} $V/tags || print -r -- ${a[param-key]} >> $V/tags ;;
  vm-param-remove)
    if [[ ${a[param-name]} == tags ]]; then grep -vxF -- ${a[param-key]} $V/tags > $V/tags.n; command mv -f $V/tags.n $V/tags
    else command rm -f -- $V/oc/${a[param-key]}; fi ;;
  vm-param-set)
    for k in ${(k)a}; do [[ $k == other-config:* ]] && print -r -- ${a[$k]} > $V/oc/${k#other-config:}; done
    # contain-before-start (M6): the guard contains the copy just after its isolation stamp
    [[ -e $S/flag-contain-before-start && -n ${a[other-config:restore-test-plan]-} ]] && print contained >> $V/tags ;;
  vif-list)
    [[ -e $S/flag-vif-list-fail ]] && { print -u2 "xe: connection refused"; exit 1; }
    # term-at-vif (review I2): the read that first shows a VIF on the RUNNING copy also brings a TERM (the Mac shutting down)
    if [[ -e $S/flag-term-at-vif && ${a[vm-uuid]-} == $RST_COPY && ! -e $S/termvif-done && $(cat $S/vm/$RST_COPY/power 2>/dev/null) == running && -n $(vifs_of $RST_COPY) ]]; then
      touch $S/termvif-done; kill -TERM $(<$S/scriptpid)
    fi
    join $(vifs_of ${a[vm-uuid]}) ;;
  vusb-list) [[ -e $S/flag-vusb-list-fail ]] && exit 1; [[ -e $S/flag-vusb && ${a[vm-uuid]-} == $RST_COPY ]] && print 00000000-0000-4000-8000-0000000000e5 || print "" ;;
  vgpu-list) [[ -e $S/flag-vgpu && ${a[vm-uuid]-} == $RST_COPY ]] && print 00000000-0000-4000-8000-0000000000e6 || print "" ;;
  vif-destroy) [[ -e $S/vifstick-$u ]] && exit 1; command rm -f -- $S/vif/$u ;;
  vbd-list)
    if [[ -n ${a[vdi-uuid]-} ]]; then join $(vbds_where 3 ${a[vdi-uuid]})
    else
      local -a l=($(vbds_where 1 ${a[vm-uuid]}))
      if [[ ${a[type]-} == Disk ]]; then
        local -a o=(); for b in $l; do local -a r=(${=$(<$S/vbd/$b)}); [[ $r[2] == Disk ]] && o+=$r[3]; done; join $o
      else join $l; fi
    fi ;;
  vbd-param-get)
    local -a r=(${=$(<$S/vbd/$u)})
    case ${a[param-name]} in type) print $r[2] ;; vdi-uuid) [[ $r[3] == - ]] && print "<not in database>" || print -r -- $r[3] ;; empty) print $r[4] ;; esac ;;
  vdi-param-get)
    # sm-config param-key=vhd-parent: the parent named in $S/vdiparent/<vdi>, else the error xe gives for a missing key (exit 1)
    if [[ ${a[param-name]} == sm-config ]]; then [[ -f $S/vdiparent/$u ]] && cat $S/vdiparent/$u || exit 1; else cat $S/vdi/$u; fi ;;
  vdi-list) [[ -e $S/flag-vdi-list-fail ]] && exit 1; [[ -f $S/vdi/$u ]] && print -r -- $u || print "" ;;
  vdi-destroy)
    [[ $u == $RST_SRC_VDI ]] && viol "vdi-destroy of the source disk"
    [[ -n $(vbds_where 3 $u) ]] && viol "vdi-destroy of a disk with a VBD"
    [[ -e $S/flag-vdi-destroy-fail ]] && exit 1
    command rm -f -- $S/vdi/$u ;;
  vm-pause) [[ $(<$V/power) == running ]] || viol "pause of a VM that is not running"; print paused > $V/power ;;
  sr-list) [[ ${a[name-label]} == "Local storage" ]] && print -r -- ${$(<$S/sr)[(w)1]} ;;
  sr-param-get) local -a r=(${=$(<$S/sr)}); [[ ${a[param-name]} == physical-size ]] && print $r[2] || print $r[3] ;;
  vm-start)
    [[ -n $(vifs_of $u) ]] && viol "vm-start with a VIF"
    [[ ${a[paused]-} == true ]] || viol "vm-start not paused"
    print paused > $V/power; print 7 > $V/domid; date -u +%Y%m%dT%H:%M:%SZ > $V/start
    [[ -e $S/flag-vif-on-start ]] && print -r -- $u > $S/vif/00000000-0000-4000-8000-0000000f0009
    [[ -e $S/flag-start-fail ]] && { print halted > $V/power; exit 1; }
    : ;;
  vm-unpause)
    [[ -n $(vifs_of $u) ]] && viol "vm-unpause with a VIF"
    print running > $V/power
    if [[ ! -e $S/flag-no-metrics ]]; then
      if [[ -e $S/flag-windows || -e $S/flag-pv-only ]]; then touch $V/pvdrv; else print x > $V/osver; touch $V/pvdrv; fi
    fi
    [[ -e $S/flag-vif-after-boot ]] && print -r -- $u > $S/vif/00000000-0000-4000-8000-0000000f0008
    [[ -e $S/flag-term-at-unpause ]] && kill -TERM $(<$S/scriptpid)
    # the whole process group (a Mac shutdown): the script and its lim are killed; the answer of this ssh is lost (exit 1, no line)
    [[ -e $S/flag-term-group ]] && { kill -TERM -- -$(<$S/scriptpid); exit 1; }
    : ;;
  vm-shutdown)
    (( ${flags[(I)--force]} )) || [[ -n ${a[force]-} ]] && viol "forced shutdown"
    [[ -e $S/flag-tag-lost ]] && { grep -vxF restore-test $V/tags > $V/tags.n; command mv -f $V/tags.n $V/tags; }
    [[ -e $S/flag-rto-change ]] && print -r -- $RST_OTHER > $V/oc/restore-test-of
    [[ -e $S/flag-plan-change ]] && print -r -- p-otherplan0001 > $V/oc/restore-test-plan
    # restore-cleanup flags: the request refused; a VIF added while the copy shuts down (it stays running); a TERM to
    # the job during the shutdown wait (the copy stays running)
    [[ -e $S/flag-shutdown-fail ]] && exit 1
    [[ -e $S/flag-vif-at-shutdown ]] && { print -r -- $u > $S/vif/00000000-0000-4000-8000-0000000f0007; exit 0; }
    [[ -e $S/flag-term-at-shutdown ]] && { kill -TERM $(<$S/scriptpid); exit 0; }
    [[ -e $S/flag-shutdown-stuck ]] && exit 0
    print halted > $V/power; print -- -1 > $V/domid ;;
  vm-uninstall)
    [[ $(<$V/power) == halted ]] || viol "uninstall of a running VM"
    [[ ${a[force]-} == true ]] || exit 1
    for f in $S/vbd/*(N); do local -a r=(${=$(<$f)}); if [[ $r[1] == $u ]]; then [[ $r[2] == Disk && $r[5] == true ]] && command rm -f -- $S/vdi/$r[3]; command rm -f -- $f; fi; done
    for f in $S/vif/*(N); do [[ $(<$f) == $u ]] && command rm -f -- $f; done
    command rm -rf -- $V; touch $S/uninstalled ;;
  *) print -u2 "fake xe: unknown $sub"; exit 1 ;;
esac
exit 0' > $B/xe
chmod +x $B/*

# new_host [flags…]: a fresh fake host (the source VM running with its tags and disk, another VM, the SR)
new_host() {
  command rm -rf -- $S; mkdir -p $S/vm $S/vif $S/vbd $S/vdi
  : > $S/calls; : > $S/violations
  local V=$S/vm/$SRC; mkdir -p $V/oc
  print -r -- "guest-a" > $V/name; print running > $V/power; print 3 > $V/domid; print 20261201T00:00:00Z > $V/start
  print -l -- os:rhel vmh-agent hostkey-ed25519-abc sbx-ca agent-built keep-me > $V/tags
  print -r -- "$SRC Disk $SVDI false true" > $S/vbd/00000000-0000-4000-8000-0000000e00a1
  print 8589934592 > $S/vdi/$SVDI
  print -r -- $SRC > $S/vif/00000000-0000-4000-8000-0000000f00a1
  V=$S/vm/$OTHER; mkdir -p $V/oc; print -r -- other > $V/name; print running > $V/power; print -l -- os:rocky > $V/tags
  print -r -- "00000000-0000-4000-8000-00000000500a 1000000000000 300000000000" > $S/sr
  local f; for f in "$@"; do touch $S/flag-$f; done
  [[ -e $S/flag-low-storage ]] && print -r -- "00000000-0000-4000-8000-00000000500a 1000000000000 990000000000" > $S/sr
  [[ -e $S/flag-over80 ]] && print -r -- "00000000-0000-4000-8000-00000000500a 1000000000000 700000000000" > $S/sr
  [[ -e $S/flag-source-rto ]] && print -r -- $OTHER > $S/vm/$SRC/oc/restore-test-of
  # source-chain: the source disk is a small leaf over a 20 GiB parent (an XO backup snapshot's base), as on the live host
  [[ -e $S/flag-source-chain ]] && { mkdir -p $S/vdiparent; print -r -- 00000000-0000-4000-8000-0000000cfa01 > $S/vdiparent/$SVDI; print 21474836480 > $S/vdi/00000000-0000-4000-8000-0000000cfa01; }
  [[ -e $S/flag-pci-source ]] && print -r -- "0/0000:03:00.0" > $S/vm/$SRC/oc/pci
  command rm -rf -- $H/.local/share/vmh000-xcpng/restores $H/.local/share/vmh000-xcpng/ops.lock
  return 0
}
ENVS=(HOME=$H PATH=$B:$PATH RST_STATE=$S RST_SRC_VDI=$SVDI RST_SRC=$SRC RST_COPY=$COPY RST_OTHER=$OTHER RST_CVDI=$CVDI)
# run_live <vm name> <source uuid> [plan for the lock]: the LIVE script under a broker-like wrapper: the lock record names
# this wrapper's pid and the plan, and the script is the wrapper's child (backgrounded, so a fake can signal it).
run_live() {
  local lp=${3:-$PLAN}
  out=$(env -u RESTORE_DRYRUN $ENVS zsh -c '
      L=~/.local/share/vmh000-xcpng/ops.lock; rm -rf $L; mkdir -p $L
      print -r -- "{\"holder\":\"broker-plan:$1\",\"op\":\"x\",\"pid\":$$,\"since\":\"2026-12-13T11:00:00Z\",\"vms\":[\"guest-a\"]}" > $L/owner.json
      shift
      perl -e '"'"'setpgrp(0, 0); exec @ARGV'"'"' zsh "$@" 2>&1 & sp=$!; print -r -- $sp > $RST_STATE/scriptpid; wait $sp; exit $?' job $lp $X/scripts/restore-test.sh "$1" "$2" $PLAN 2>&1); rc=$?
  post
}
# run_dry <vm name> <source uuid>: RESTORE_DRYRUN=1, no lock
run_dry() { out=$(env $ENVS RESTORE_DRYRUN=${DRYVAL:-1} zsh $X/scripts/restore-test.sh "$1" "$2" $PLAN 2>&1); rc=$?; post; }
post() {
  local -a lines=("${(@f)out}"); last=$lines[-1]
  calls=$(<$S/calls); viols=$(<$S/violations)
  proof=$(print -r -- "$out" | sed -n 's/^PROOF //p' | tail -1)
}
has()  { print -r -- "$calls" | grep -qF -- "$1"; }
line_no() { local x=$(print -r -- "$calls" | grep -nF -- "$1" | head -1); print ${x%%:*}; }
pj() { print -r -- "$proof" | jq -r "$1" 2>/dev/null; }
copy_exists() { [[ -d $S/vm/$COPY ]]; }
copy_power() { cat $S/vm/$COPY/power 2>/dev/null; }
# copy_isolated: the kept copy has no VIF, no auto_poweron, restore-test-of = the source, and none of the inherited tags
copy_isolated() {
  local f; for f in $S/vif/*(N); do [[ $(<$f) == $COPY ]] && return 1; done
  [[ ! -e $S/vm/$COPY/oc/auto_poweron && $(cat $S/vm/$COPY/oc/restore-test-of 2>/dev/null) == $SRC ]] || return 1
  ! grep -qE '^(os:|vmh-agent$|agent-built$|sbx-|hostkey-)' $S/vm/$COPY/tags
}
# inv <label>: invariants for every scenario: no violation recorded by the fakes; never a hard or forced shutdown
inv() {
  [[ -z $viols ]] && ok "$1: no violation (no start with a VIF, no forced shutdown, no write to the source)" || bad "$1: violations: ${viols//$'\n'/ | }"
  print -r -- "$calls" | grep -E '^xe ' | grep -v '^xe vm-uninstall' | grep -q 'force' && bad "$1: a force= outside vm-uninstall" || ok "$1: no force= outside vm-uninstall"
}
nolines_after_final() { print -r -- "$out" | grep -nE '^RESTORE_(OK|FAILED|DRYRUN)' | tail -1 | cut -d: -f1; }
final_is_last() { local k=$(nolines_after_final); [[ -n $k && $k == ${#${(@f)out}} ]]; }

if [[ ! -f $X/scripts/restore-test.sh || ! -f $X/host/restore-dom0.sh ]]; then
  bad "restore-test.sh and host/restore-dom0.sh exist"
  print -r -- "$n checks, $fails failed"; exit $fails
fi

# ===== A. happy path, Linux source =====
new_host
run_live guest-a $SRC
[[ $rc == 0 && $last == "RESTORE_OK guest-a $COPY" ]] && ok "A: exit 0 and last line exactly RESTORE_OK guest-a <copy>" || bad "A: rc $rc last '$last'"
inv A
[[ -n $proof ]] && print -r -- "$out" | grep -n '^PROOF ' | tail -1 | grep -q "^$(( ${#${(@f)out}} - 1 )):" && ok "A: PROOF is the line before the last" || bad "A: PROOF missing or not second to last"
[[ $(pj '[.checks.vifs_zero,.checks.start_time_new,.checks.guest_metrics,.checks.cpu_advancing,.checks.clean_shutdown] | all') == true ]] && ok "A: every check true" || bad "A: checks $(pj .checks)"
[[ $(pj .source) == guest-a && $(pj .source_uuid) == $SRC && $(pj .copy_uuid) == $COPY && $(pj .restore_point) == bk-0 ]] && ok "A: source, copy and restore point named" || bad "A: proof ids $(pj '[.source,.source_uuid,.copy_uuid,.restore_point]')"
[[ $(pj '[.restore_point_age_s,.import_s,.boot_s,.shutdown_s] | map(type == "number") | all') == true ]] && ok "A: times are numbers" || bad "A: times $(pj '[.restore_point_age_s,.import_s,.boot_s,.shutdown_s]')"
(( $(pj .restore_point_age_s) >= 3500 && $(pj .restore_point_age_s) <= 3700 )) && ok "A: restore point age about 1 h" || bad "A: age $(pj .restore_point_age_s)"
[[ $(pj '.chain.points') == 7 && $(pj '.chain.gaps_7d') == 0 ]] && ok "A: chain 7 points, no gap" || bad "A: chain $(pj .chain)"
[[ $(pj '.throughput_gib_min | type') == number || $(pj '.throughput_gib_min') == null ]] && ok "A: throughput present (number, or null for a 0 s import)" || bad "A: throughput $(pj .throughput_gib_min)"
[[ $(pj .screenshot) == "$SRC-$PLAN.png" && -s $H/.local/share/vmh000-xcpng/restores/$SRC-$PLAN.png ]] && ok "A: screenshot stored beside the ledger and named in PROOF" || bad "A: screenshot $(pj .screenshot)"
(( $(line_no "xe vif-destroy") > 0 && $(line_no "xe vif-destroy") < $(line_no "xe vm-start") )) && ok "A: VIFs destroyed before the start" || bad "A: VIF strip order"
(( $(line_no "xe vm-start uuid=$COPY paused=true") < $(line_no "xe vm-unpause uuid=$COPY") )) && ok "A: started paused, then unpaused" || bad "A: no paused start"
for tg in os:rhel vmh-agent hostkey-ed25519-abc sbx-ca agent-built; do has "xe vm-param-remove uuid=$COPY param-name=tags param-key=$tg" || bad "A: inherited tag $tg not removed"; done
has "xe vm-param-add uuid=$COPY param-name=tags param-key=no-auto-patch" && has "xe vm-param-add uuid=$COPY param-name=tags param-key=maintenance" && ok "A: tags no-auto-patch and maintenance added" || bad "A: tags not added"
has "xe vm-param-set uuid=$COPY other-config:restore-test-of=$SRC" && ok "A: other-config:restore-test-of set" || bad "A: restore-test-of not set"
has "xe vm-param-remove uuid=$COPY param-name=other-config param-key=auto_poweron" && ok "A: auto_poweron removed" || bad "A: auto_poweron kept"
has "xe vm-shutdown uuid=$COPY" && has "xe vm-uninstall uuid=$COPY force=true" && ! copy_exists && [[ ! -f $S/vdi/$CVDI ]] && ok "A: clean shutdown, then the copy and its disk uninstalled" || bad "A: copy not removed"
[[ -d $S/vm/$SRC && -f $S/vdi/$SVDI && $(<$S/vm/$SRC/power) == running ]] && ok "A: the source untouched (running, disk present)" || bad "A: source touched"
[[ $(pj .copy_name) == "[restore test] guest-a (20261129T220856Z)" ]] && ok "A: PROOF names the copy by its real, suffixed name-label" || bad "A: copy_name $(pj .copy_name)"
print -r -- "$out" | grep -q "^STEP source guest-a is running, disks 8 GiB$" && ok "A: source disk use is the single disk (8 GiB, no parent)" || bad "A: source step $(print -r -- "$out" | grep "^STEP source")"
has "vnc-bridge [restore test] guest-a (20261129T220856Z) " && ok "A: the console bridge is opened on the copy's real (suffixed) name" || bad "A: bridge name wrong"
(( $(line_no "xe vm-uninstall") < $(line_no "xe vdi-destroy uuid=$CVDI") )) && ok "A: the copy's unowned disk destroyed after vm-uninstall" || bad "A: no vdi-destroy of the copy's disk"
grep -q "Restore test guest-a OK" $X/LOG.md && ok "A: LOG.md entry" || bad "A: no LOG.md entry"
print -r -- "$out" | grep -vE '^(STEP |PROOF |RESTORE_OK |RESTORE_FAILED )' | grep -q . && bad "A: a line outside the contract: $(print -r -- "$out" | grep -vE '^(STEP |PROOF |RESTORE_)' | head -1)" || ok "A: every line is STEP, PROOF or the final line"
print -r -- "$out" | grep -q 'name: Fake Linux' && bad "A: guest text (os-version) printed" || ok "A: no guest text printed"

# ===== B. Windows source: no os-version, PV drivers detected (review focus 5) =====
# A2: the source's disk use counts its whole VHD chain (follow-up of the first live run, 2026-12-13)
new_host source-chain
run_live guest-a $SRC
[[ $rc == 0 ]] && print -r -- "$out" | grep -q "^STEP source guest-a is running, disks 28 GiB$" && ok "A2: source disk use counts the whole VHD chain (8 GiB leaf + 20 GiB parent)" || bad "A2: rc $rc, $(print -r -- "$out" | grep "^STEP source")"
[[ -f $S/vdi/00000000-0000-4000-8000-0000000cfa01 && -f $S/vdi/$SVDI ]] && ! has "xe vdi-destroy uuid=00000000-0000-4000-8000-0000000cfa01" && ok "A2: the parent and the leaf untouched" || bad "A2: chain touched"
new_host windows
run_live guest-a $SRC
[[ $rc == 0 && $last == "RESTORE_OK guest-a $COPY" && $(pj .checks.guest_metrics) == true ]] && ok "B: Windows (PV drivers, no os-version) passes" || bad "B: rc $rc last '$last'"
inv B

# ===== C. VIF strip half-fails: never started (review focus 1) =====
new_host vif-stick
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED isolate "* ]] && ok "C: half-failed VIF strip -> RESTORE_FAILED isolate" || bad "C: rc $rc last '$last'"
! has "xe vm-start" && copy_exists && [[ $(copy_power) == halted ]] && ! has "vm-uninstall" && ok "C: never started, copy kept halted, nothing destroyed" || bad "C: started or destroyed"
[[ $last == *"$COPY"*halted* ]] && ok "C: the final line names the kept copy and says halted" || bad "C: '$last'"
grep -q "$COPY" $X/CHANGES.md && ok "C: CHANGES.md row for the kept copy" || bad "C: no CHANGES.md row"
[[ $(pj .checks.vifs_zero) == false && $(pj .copy_uuid) == $COPY ]] && ok "C: PROOF on a failure too (vifs_zero false)" || bad "C: proof $proof"
inv C

# ===== D. a VIF appears while the copy is paused: never unpaused, left paused (review focus 1) =====
new_host vif-on-start
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED start "* ]] && ok "D: VIF re-added at the start -> RESTORE_FAILED start" || bad "D: rc $rc last '$last'"
! has "xe vm-unpause" && [[ $(copy_power) == paused ]] && ! has "vm-uninstall" && ! has "xe vm-shutdown" && ok "D: never unpaused, left paused, not shut down or destroyed" || bad "D: unpaused or touched"
[[ $last == *paused* ]] && ok "D: the final line says paused" || bad "D: '$last'"
inv D

# ===== D2. a VIF appears after the boot: shut down cleanly, failed, kept =====
new_host vif-after-boot
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED isolate "*paused* ]] && has "xe vm-pause uuid=$COPY" && ! has "xe vm-shutdown" && [[ $(copy_power) == paused ]] && ! has vm-uninstall &&
  ok "D2: VIF after boot -> paused at once (no clean shutdown), RESTORE_FAILED isolate, copy kept paused" || bad "D2: rc $rc last '$last'"
inv D2

# ===== E. guest metrics never appear: clean shutdown, kept (review focus 2) =====
new_host no-metrics
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED boot "* ]] && ok "E: no metrics -> RESTORE_FAILED boot" || bad "E: rc $rc last '$last'"
has "xe vm-shutdown uuid=$COPY" && [[ $(copy_power) == halted ]] && ! has vm-uninstall && ok "E: shut down cleanly, copy kept halted, nothing destroyed" || bad "E: wrong ending"
[[ $(pj .checks.guest_metrics) == false && $(pj .checks.start_time_new) == true ]] && ok "E: PROOF checks guest_metrics false, start_time_new true" || bad "E: checks $(pj .checks)"
inv E

# ===== F. CPU time does not rise =====
new_host cpu-flat
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED cpu "* ]] && has "xe vm-shutdown uuid=$COPY" && ! has vm-uninstall && ok "F: flat CPU -> RESTORE_FAILED cpu, shut down, kept" || bad "F: rc $rc last '$last'"
inv F

# ===== G. clean shutdown never completes: kept running, never forced (review focus 2) =====
new_host shutdown-stuck
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED shutdown "* && $last == *running* ]] && ok "G: shutdown timeout -> RESTORE_FAILED shutdown, says running" || bad "G: rc $rc last '$last'"
! has vm-uninstall && copy_exists && ok "G: copy kept, nothing destroyed" || bad "G: destroyed"
inv G

# ===== H. R2 legs: each refusal keeps the copy =====
for fl step in tag-lost guard rto-change guard plan-change guard shared-vdi guard cd-iso guard has-snapshot guard; do
  new_host $fl
  run_live guest-a $SRC
  [[ $rc == 1 && $last == "RESTORE_FAILED $step "* ]] && ok "H $fl: RESTORE_FAILED $step" || bad "H $fl: rc $rc last '$last'"
  ! has "xe vm-uninstall" && copy_exists && ok "H $fl: nothing uninstalled, copy kept" || bad "H $fl: uninstalled"
  inv "H $fl"
done

# ===== H2. the imported VM lacks the name prefix: refused before any write, never started =====
new_host no-prefix
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED isolate "*prefix* ]] && ! has "xe vif-destroy" && ! has "xe vm-start" && ! has vm-uninstall && copy_exists &&
  ok "H2: no '[restore test] ' prefix -> RESTORE_FAILED isolate, nothing written, never started, kept" || bad "H2: rc $rc last '$last'"
inv H2

# ===== I. restoredVm names the source: refused before any write =====
new_host copy-is-source
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED import "* ]] && ok "I: restoredVm = source -> RESTORE_FAILED import" || bad "I: rc $rc last '$last'"
print -r -- "$calls" | grep -E '^xe (vif-destroy|vm-param-(add|remove|set)|vm-start|vm-shutdown|vm-uninstall)' | grep -q . && bad "I: an xe write happened" || ok "I: no xe write"
inv I

# ===== J. import fails / garbage =====
for fl in import-fail import-garbage; do
  new_host $fl
  run_live guest-a $SRC
  [[ $rc == 1 && $last == "RESTORE_FAILED import "* ]] && ok "J $fl: RESTORE_FAILED import" || bad "J $fl: rc $rc last '$last'"
  print -r -- "$calls" | grep -E '^xe (vif-destroy|vm-param-(add|remove|set)|vm-start|vm-shutdown|vm-uninstall)' | grep -q . && bad "J $fl: an xe write happened" || ok "J $fl: no xe write"
  [[ -n $proof && $(pj .copy_uuid) == null ]] && ok "J $fl: PROOF with copy_uuid null" || bad "J $fl: proof '$proof'"
  inv "J $fl"
done

# ===== K. gates before the import =====
for fl step in no-backup backups list-fail backups low-storage storage; do
  new_host $fl
  run_live guest-a $SRC
  [[ $rc == 1 && $last == "RESTORE_FAILED $step "* ]] && ok "K $fl: RESTORE_FAILED $step" || bad "K $fl: rc $rc last '$last'"
  ! has "xo-backup restore" && ok "K $fl: no restore started" || bad "K $fl: restore started"
done
new_host over80
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED storage "* ]] && ! has "xe vm-start" && copy_exists && ok "K over80: SR over 80 % after the import -> RESTORE_FAILED storage, never started, copy kept" || bad "K over80: rc $rc last '$last'"
inv "K over80"
new_host gap
run_live guest-a $SRC
[[ $rc == 0 && $(pj .chain.gaps_7d) == 1 && $(pj .chain.points) == 6 ]] && ok "K gap: a chain gap is a finding, the proof still passes (gaps_7d 1)" || bad "K gap: rc $rc chain $(pj .chain)"
print -r -- "$out" | grep -q '^STEP chain .*gap' && ok "K gap: STEP chain names the gap" || bad "K gap: no STEP chain line"
new_host other-point
run_live guest-a $SRC
[[ $rc == 0 && $(pj .restore_point) == bk-1 ]] && print -r -- "$out" | grep -q '^STEP warn .*restore point' && ok "K other-point: the restore's own point is recorded, the difference warned" || bad "K other-point: rc $rc rp $(pj .restore_point)"

# ===== L. the source: name mismatch, XO, sandbox-like tags =====
new_host
run_live other-name $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED source "* ]] && ! has "xo-backup" && ok "L: a name that does not match the uuid -> RESTORE_FAILED source" || bad "L name: rc $rc last '$last'"
new_host
run_live xo $XOU
[[ $rc == 1 && $last == "RESTORE_FAILED source "* ]] && [[ -z $calls ]] && ok "L: the XO VM refused before any call" || bad "L xo: rc $rc last '$last'"

# ===== M. the live guard =====
new_host
run_live guest-a $SRC p-someotherplan1
[[ $rc == 1 && $last == "RESTORE_FAILED lock "* && -z $calls ]] && ok "M: the lock is another plan's -> RESTORE_FAILED lock, nothing called" || bad "M other plan: rc $rc last '$last'"
new_host
out=$(env -u RESTORE_DRYRUN $ENVS zsh $X/scripts/restore-test.sh guest-a $SRC $PLAN 2>&1); rc=$?; post
[[ $rc == 1 && $last == "RESTORE_FAILED lock "* && -z $calls ]] && ok "M: a hand run with no lock -> RESTORE_FAILED lock, nothing called" || bad "M no lock: rc $rc last '$last'"

# ===== N. TERM during the run: exit 143, no final line, never destroyed (review focus 2) =====
new_host term-at-unpause
run_live guest-a $SRC
[[ $rc == 143 ]] && ok "N: TERM -> exit 143" || bad "N: rc $rc"
print -r -- "$out" | grep -qE '^RESTORE_(OK|FAILED)' && bad "N: a final RESTORE_ line was printed" || ok "N: no RESTORE_OK/FAILED line"
! has "vm-uninstall" && copy_exists && ok "N: copy kept" || bad "N: copy destroyed"
has "xe vm-shutdown uuid=$COPY" && ok "N: one clean shutdown request sent to the started copy" || bad "N: no shutdown request"
inv N

# ===== O. screenshot fails: best effort, not a gate =====
new_host shot-fail
run_live guest-a $SRC
[[ $rc == 0 && $last == "RESTORE_OK guest-a $COPY" && $(pj .screenshot) == null ]] && ok "O: screenshot failure does not fail the proof (screenshot null)" || bad "O: rc $rc last '$last'"

# ===== P. a disk left behind after the uninstall =====
new_host vdi-destroy-fail
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED uninstall "* && $last == *$COPY* && $last == *$CVDI* ]] && ok "P: leftover disk -> RESTORE_FAILED uninstall, naming the copy and the disk" || bad "P: rc $rc last '$last'"
grep -q "$CVDI" $X/CHANGES.md && ok "P: CHANGES.md row names the leftover disk" || bad "P: no CHANGES.md row for the disk"
inv P
# ===== P2. disks owned by their VBD go with vm-uninstall: nothing left to destroy =====
new_host owner-true
run_live guest-a $SRC
[[ $rc == 0 && $last == "RESTORE_OK guest-a $COPY" && ! -f $S/vdi/$CVDI ]] && ! has "xe vdi-destroy" && ok "P2: owned disk removed by vm-uninstall, no vdi-destroy" || bad "P2: rc $rc last '$last'"
inv P2

# ===== R. review fix round 1 =====
# R1 a failing vif-list reads as "?", never 0: never started, kept isolated as far as it went
new_host vif-list-fail
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED isolate "* ]] && ! has "xe vm-start" && ok "R1: vif-list failing -> RESTORE_FAILED isolate, never started" || bad "R1: rc $rc last '$last'"
inv R1
# R2 early exits after the import leave an ISOLATED, halted copy
for fl step in over80 storage sr-fail-after-import storage; do
  new_host $fl
  run_live guest-a $SRC
  [[ $rc == 1 && $last == "RESTORE_FAILED $step "* ]] && [[ $(copy_power) == halted ]] && copy_isolated && ! has "xe vm-start" &&
    ok "R2 $fl: RESTORE_FAILED $step, the kept copy is isolated and halted" || bad "R2 $fl: rc $rc last '$last' isolated=$(copy_isolated && print yes || print no)"
  inv "R2 $fl"
done
new_host term-at-restore
run_live guest-a $SRC
[[ $rc == 143 ]] && ! print -r -- "$out" | grep -qE '^RESTORE_' && copy_isolated && [[ $(copy_power) == halted ]] && ! has "xe vm-start" &&
  ok "R2 TERM during the import: exit 143, no final line, the copy isolated and halted" || bad "R2 term-at-restore: rc $rc last '$last'"
inv "R2 term"
# R3 TERM to the whole process group (the in-flight ssh answer lost): still exit 143, no final line
new_host term-group
run_live guest-a $SRC
[[ $rc == 143 ]] && ! print -r -- "$out" | grep -qE '^RESTORE_' && ! has vm-uninstall && copy_exists &&
  ok "R3 TERM to the process group: exit 143, no RESTORE_ line, copy kept" || bad "R3: rc $rc last '$last'"
inv R3
# R4 snapshot listing fails: the guard fails closed
new_host snaplist-fail
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED guard "* ]] && ! has "xe vm-uninstall" && ok "R4: snapshot list unreadable -> guard refuses" || bad "R4: rc $rc last '$last'"
# R5 a Linux source needs os-version: PV drivers alone are not enough (R5)
new_host pv-only
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED boot "* ]] && ok "R5: Linux source with PV drivers but no os-version -> RESTORE_FAILED boot" || bad "R5: rc $rc last '$last'"
inv R5
# ===== fix round 2 =====
# F1 (minor a) an isolate that answers ERROR once is retried by fail(): the kept copy ends isolated
new_host isolate-err-once
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED isolate "* ]] && copy_isolated && [[ $(copy_power) == halted ]] && ! has "xe vm-start" &&
  ok "F1: a failed first isolation is retried on the failure path: the kept copy is isolated" || bad "F1: rc $rc last '$last' isolated=$(copy_isolated && print yes || print no)"
inv F1
# F2 (minor b) the leftover look-up fails closed: an xe error is a possible leftover, never RESTORE_OK
for fl in vdi-list-fail vmlist-fail-after-uninstall; do
  new_host $fl
  run_live guest-a $SRC
  [[ $rc == 1 && $last == "RESTORE_FAILED uninstall "*"?"* ]] && ok "F2 $fl: unreadable leftover check -> RESTORE_FAILED uninstall with '?'" || bad "F2 $fl: rc $rc last '$last'"
  inv "F2 $fl"
done
# F3 (minor 3) a source that is itself a restore copy (restore-test-of set) is refused before any restore
new_host source-rto
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED source "* ]] && ! has "xo-backup restore" && ok "F3: a source carrying restore-test-of -> RESTORE_FAILED source, nothing restored" || bad "F3: rc $rc last '$last'"
# F4 the copy is stamped with this plan; another plan's marker on the imported VM is refused
new_host
run_live guest-a $SRC
has "other-config:restore-test-plan=$PLAN" && ok "F4: isolation stamps other-config:restore-test-plan=<plan id>" || bad "F4: no plan stamp"
new_host copy-stale-plan
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED isolate "* ]] && ! has "xe vm-start" && ! has "xe vif-destroy" && ! has vm-uninstall &&
  ok "F4: an imported VM already marked by another plan -> RESTORE_FAILED isolate, nothing written" || bad "F4 stale: rc $rc last '$last'"
inv "F4 stale"

# R6 the screenshot bridge runs on the vnc venv's interpreter, on a socket number derived from the plan id
new_host
run_live guest-a $SRC
b1=$(print -r -- "$calls" | sed -n 's/^vnc-bridge .* \([0-9]*\)$/\1/p')
run_live guest-a $SRC
b2=$(print -r -- "$calls" | sed -n 's/^vnc-bridge .* \([0-9]*\)$/\1/p' | tail -1)
[[ -n $b1 && $b1 == $b2 ]] && (( b1 >= 6100 && b1 <= 6999 )) && ok "R6: bridge socket number $b1 derived from the plan id" || bad "R6: bridge numbers '$b1' '$b2'"

# ===== final review fixes (2026-12-13) =====
# I1 the import fails AFTER XO created the copy: the copy is found by the before/after listing, named (STEP imported),
# isolated with this plan's stamp, kept halted; the final line and PROOF name it
new_host import-fail-after-copy
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED import "*"$COPY"*halted* ]] && ok "I1: failed import that left a copy -> RESTORE_FAILED import naming the copy, halted" || bad "I1: rc $rc last '$last'"
print -r -- "$out" | grep -q "^STEP imported $COPY " && ok "I1: STEP imported names the found copy (the broker records it)" || bad "I1: no STEP imported line"
copy_isolated && [[ $(copy_power) == halted && $(cat $S/vm/$COPY/oc/restore-test-plan 2>/dev/null) == $PLAN ]] && ! has "xe vm-start" &&
  ok "I1: the found copy is isolated, stamped with this plan, halted, never started" || bad "I1: isolated=$(copy_isolated && print yes || print no) stamp=$(cat $S/vm/$COPY/oc/restore-test-plan 2>/dev/null)"
[[ $(pj .copy_uuid) == $COPY ]] && ok "I1: PROOF names the found copy" || bad "I1: proof copy $(pj .copy_uuid)"
[[ $last != *"NOT isolated"* ]] && ok "I1: an isolated copy is not called NOT isolated" || bad "I1: '$last'"
inv I1
# I1b a TERM during the import, the copy created: exit 143, the copy found and isolated, STEP imported names it
new_host term-in-import
run_live guest-a $SRC
[[ $rc == 143 ]] && ! print -r -- "$out" | grep -qE '^RESTORE_' && print -r -- "$out" | grep -q "^STEP imported $COPY " && copy_isolated && [[ $(copy_power) == halted ]] &&
  ok "I1b: TERM during the import -> exit 143, the found copy named and isolated" || bad "I1b: rc $rc isolated=$(copy_isolated && print yes || print no) out: $(print -r -- "$out" | tail -2 | tr '\n' '|')"
inv I1b
# I1c the copy left by the failed import lacks the restore-test tag: never written to, and the final line says NOT isolated
new_host import-fail-after-copy untagged-copy
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED import "*"NOT isolated"*$COPY* ]] && ! has "xe vif-destroy" && ok "I1c: an untagged left copy -> named NOT isolated, nothing written" || bad "I1c: rc $rc last '$last'"
inv I1c
# I1d the import fails and no copy appears: no write, PROOF copy null, the final line says a copy may still appear
new_host import-fail
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED import "*"may still appear"* && $(pj .copy_uuid) == null ]] && ok "I1d: no copy after a failed import -> says a copy may still appear" || bad "I1d: rc $rc last '$last'"
# I1e the copies cannot be listed before the import: refused, nothing restored
new_host vmlist-all-fail
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED gates "* ]] && ! has "xo-backup restore" && ok "I1e: copies unlistable before the import -> RESTORE_FAILED gates, nothing restored" || bad "I1e: rc $rc last '$last'"
# NI a VIF stays on the copy after a half-failed strip: the final line says NOT isolated
new_host vif-stick
run_live guest-a $SRC
[[ $last == *"NOT isolated"* ]] && ok "NI: a copy whose read-back failed is called NOT isolated" || bad "NI: '$last'"
# I2 a VIF on the RUNNING copy while a TERM is pending: paused first (not a clean shutdown), then exit 143
new_host vif-after-boot term-at-vif
run_live guest-a $SRC
[[ $rc == 143 && $(copy_power) == paused ]] && has "xe vm-pause uuid=$COPY" && ! has "xe vm-shutdown" &&
  ok "I2: VIF with a TERM pending -> paused before the stop, no shutdown request, exit 143" || bad "I2: rc $rc power $(copy_power) shutdown=$(has 'xe vm-shutdown' && print yes || print no)"
inv I2
# M4 a VIF appears during the screenshot, or during the clean shutdown: paused at once, RESTORE_FAILED isolate
for fl in vif-at-shot vif-at-shutdown; do
  new_host $fl
  run_live guest-a $SRC
  [[ $rc == 1 && $last == "RESTORE_FAILED isolate "*paused* && $(copy_power) == paused ]] && has "xe vm-pause uuid=$COPY" && ! has vm-uninstall &&
    ok "M4 $fl: VIF -> paused at once, RESTORE_FAILED isolate, kept" || bad "M4 $fl: rc $rc last '$last' power $(copy_power)"
  inv "M4 $fl"
done
# M5 passthrough: the source carries PCI passthrough (refused before the import); the copy gains a VUSB (refused at start)
new_host pci-source
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED source "*passthrough* ]] && ! has "xo-backup restore" && ok "M5: PCI passthrough on the source -> refused before the import" || bad "M5 pci: rc $rc last '$last'"
new_host vusb
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED start "*passthrough* ]] && ! has "xe vm-start" && [[ $(copy_power) == halted ]] && ok "M5: a VUSB on the copy -> never started" || bad "M5 vusb: rc $rc last '$last'"
inv "M5 vusb"
new_host vusb-list-fail
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED source "* ]] && ! has "xo-backup restore" && ok "M5: an unreadable VUSB list fails closed" || bad "M5 vusb-list-fail: rc $rc last '$last'"
new_host pci-source
run_dry guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED source "*passthrough* ]] && ok "M5: a dry run sees the passthrough too" || bad "M5 dry: rc $rc last '$last'"
# M6 the copy is contained between its isolation and its start: refused, never started
new_host contain-before-start
run_live guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED start "*contained* ]] && ! has "xe vm-start" && ok "M6: a contained copy is never started" || bad "M6: rc $rc last '$last'"
inv M6
# M2 the restore point is carried as XO's backup id AND its time
new_host
run_live guest-a $SRC
[[ $(pj .restore_point) == bk-0 && $(pj .restore_point_at) == 20[0-9][0-9]-*T*Z ]] && ok "M2: PROOF restore_point = XO's id, restore_point_at = its ISO time" || bad "M2: $(pj '[.restore_point,.restore_point_at]')"

# ===== Q. dry run: reads only, prints the planned xe steps (Ambition 5) =====
new_host
run_dry guest-a $SRC
[[ $rc == 0 && $last == "RESTORE_DRYRUN guest-a "* ]] && ok "Q: dry run ends RESTORE_DRYRUN, exit 0" || bad "Q: rc $rc last '$last'"
print -r -- "$calls" | grep -E '^xe (vif-destroy|vm-param-(add|remove|set)|vm-start|vm-unpause|vm-shutdown|vm-uninstall)' | grep -q . && bad "Q: a mutating xe call in a dry run" || ok "Q: no mutating xe call"
! has "xo-backup restore" && has "xo-backup list" && ok "Q: backups listed, nothing restored" || bad "Q: restore called or list missing"
for w in "xe vif-destroy" "xe vm-param-add" "xe vm-param-remove" "other-config:restore-test-of=$SRC" "xe vm-start" "paused=true" "xe vm-unpause" "xe vm-shutdown" "xe vm-uninstall"; do
  print -r -- "$out" | grep '^STEP plan ' | grep -qF -- "$w" || bad "Q: planned steps lack '$w'"
done
print -r -- "$out" | grep '^STEP plan ' | grep -qF "param-key=os:rhel" && ok "Q: the planned tag removals name the source's inherited tags" || bad "Q: inherited tags not planned"
[[ -z $(print -r -- "$out" | grep '^PROOF') ]] && ok "Q: no PROOF in a dry run" || bad "Q: PROOF printed"
lc=$(grep -c "Restore test" $X/LOG.md); run_dry guest-a $SRC; [[ $(grep -c "Restore test" $X/LOG.md) == $lc ]] && ok "Q: a dry run writes no LOG.md entry" || bad "Q: LOG.md written"
inv Q
new_host
DRYVAL=yes run_dry guest-a $SRC
[[ $rc == 1 && $last == "RESTORE_FAILED args "* && -z $calls ]] && ok "Q: RESTORE_DRYRUN=yes refused, nothing called" || bad "Q yes: rc $rc last '$last'"

print -r -- "$n checks, $fails failed"
exit $fails
