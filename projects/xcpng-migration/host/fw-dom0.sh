#!/bin/bash
# fw-dom0.sh: the dom0 half of a firmware update by HPE smart component (phase 13, method dom0-rpm).
# It is NOT installed on dom0: firmware-apply.sh sends it on ssh's standard input each time and runs it as
#     ssh root@<dom0> bash -s -- <command> <args…>  < fw-dom0.sh
# so the copy that runs is always the reviewed one in the repository.
#
# Commands (each prints its result as ONE line starting with a fixed word; firmware-apply.sh reads only those lines):
#   mkdir                         make a private upload folder /tmp/fwapply.XXXXXX          -> DIR <folder>
#   prepare <rpm> <keyid16>       rpm -K the package (signature AND digests, against the keys in dom0's rpm database),
#                                 check that the signing key's id is the pinned one (the last 16 hex digits of the
#                                 catalogue's signer fingerprint), find the smart component's folder from the package's
#                                 OWN file list (the folder holding its `setup`), and install the files without running
#                                 any scriptlet (rpm -i --noscripts). Nothing is flashed.      -> PREPARED <name> <folder>
#   install <folder> <upload-dir> <seconds>
#                                 run the smart component silently (`setup -s`, as on 2026-12-08) in a session of its
#                                 own (setsid), so an ssh drop does not kill a flash in progress, and wait at most
#                                 <seconds> for it. Its pid, exit code and log go to the UPLOAD folder (not the
#                                 package's folder, where rpm -e would leave them behind)   -> RC <n> | RC timeout
#   cleanup <name> <upload-dir>   remove the package (rpm -e --noscripts) and the upload folder; refused while the
#                                 flasher started by `install` is still running            -> CLEANED
#   ctrl-version                  the Smart Array controller's firmware version (ssacli)     -> VERSION <text>
#   bootid                        this boot's id (a host reboot is proven by a NEW id)        -> BOOTID <id>
# A refusal or error prints `ERROR <reason>` and exits non-zero.
#
# Smart component exit codes (HPE's Linux smart components; the list is probably still current, it was not found in
# the 2.82 package's readme): 0 = installed, no reboot needed; 1 = installed, reboot needed (seen 2026-12-08 on the
# H240); 2 = not attempted (already current); 3 and above = not applicable or failed. firmware-apply.sh decides.
#
# Time limit on install: when <seconds> pass the wait ends with `RC timeout`, but the flasher is NOT killed: stopping
# a firmware write half-way can leave the controller without a valid image, which is worse than waiting. Its exit code
# still lands in the status file, and its log in the folder, for the owner to read.
set -u
export LC_ALL=C

err() { echo "ERROR $*"; exit 1; }
cmd=${1:-}
shift || true

case $cmd in
  mkdir)
    d=$(mktemp -d /tmp/fwapply.XXXXXX) || err "mktemp failed"
    chmod 700 "$d" && echo "DIR $d" ;;

  prepare)
    rpmf=${1:-} keyid=${2:-}
    [[ -f $rpmf && $rpmf == /tmp/fwapply.*/firmware-*.rpm ]] || err "no package at the expected place"
    [[ $keyid =~ ^[0-9a-f]{16}$ ]] || err "key id must be 16 lower-case hex digits"
    # rpm -K checks the digests and the signature against the keys imported into dom0's rpm database (HPE's key is
    # there since 2026-12-08 for ssacli). rpm 4.11 (CentOS 7 base) prints e.g. "rsa sha1 (md5) pgp md5 OK"; newer rpm
    # "digests signatures OK". A missing key or a bad signature prints NOT OK and exits non-zero.
    out=$(rpm -K "$rpmf" 2>&1); rc=$?
    out=${out//$'\n'/ }
    (( rc == 0 )) || err "rpm -K failed (exit $rc): ${out:0:200}"
    [[ $out == *"NOT OK"* || $out == *MISSING* ]] && err "rpm -K: ${out:0:200}"
    [[ ${out,,} == *pgp* || ${out,,} == *signatures* ]] || err "rpm -K reported no signature check: ${out:0:200}"
    # Which key signed it: rpm prints "Key ID <16 hex>" in the signature tags; one of them must name the pinned key.
    sig=$(rpm -qp --qf '%{RSAHEADER:pgpsig}|%{SIGPGP:pgpsig}|%{DSAHEADER:pgpsig}|%{SIGGPG:pgpsig}\n' "$rpmf" 2>/dev/null)
    [[ ${sig,,} == *"key id $keyid"* ]] || err "the package is not signed by the pinned key ($keyid): ${sig:0:200}"
    name=$(rpm -qp --qf '%{NAME}' "$rpmf" 2>/dev/null)
    [[ $name =~ ^firmware-[a-z0-9._-]+$ ]] || err "unexpected package name: ${name:0:80}"
    # The smart component's folder, from the package's own file list (it varies: /usr/lib/x86_64-linux-gnu/<name>-<ver>/
    # for the H240 on 2026-12-08, /usr/lib/i386-linux-gnu/... for the iLO). Exactly one `setup` inside a firmware-* folder.
    mapfile -t setups < <(rpm -qlp "$rpmf" 2>/dev/null | grep -E '^/usr/lib/[^/]+/firmware-[^/]+/setup$')
    (( ${#setups[@]} == 1 )) || err "expected one smart component setup in the package, found ${#setups[@]}"
    dir=${setups[0]%/setup}
    # A copy left by an earlier, interrupted run would make rpm -i refuse: remove it first (files only, no scriptlets).
    if rpm -q "$name" >/dev/null 2>&1; then rpm -e --noscripts "$name" >/dev/null 2>&1 || err "could not remove an earlier copy of $name"; fi
    # --noscripts: no package scriptlet runs (the files are all the smart component needs). Dependencies are still
    # checked (the design said --nodeps too; the 2026-12-08 install needed none, so a missing one is a refusal here,
    # before any guest goes down: probably the safer choice).
    out=$(rpm -i --noscripts "$rpmf" 2>&1) || err "rpm -i failed: ${out//$'\n'/ }"
    [[ -x $dir/setup ]] || err "setup not found after install in $dir"
    echo "PREPARED $name $dir" ;;

  install)
    dir=${1:-} up=${2:-} lim=${3:-}
    [[ $dir =~ ^/usr/lib/[^/]+/firmware-[^/]+$ && -x $dir/setup ]] || err "no smart component at $dir"
    [[ $up =~ ^/tmp/fwapply\.[A-Za-z0-9]+$ && -d $up ]] || err "no upload folder at $up"
    [[ $lim =~ ^[0-9]+$ ]] && (( lim > 0 && lim <= 3600 )) || err "limit must be 1-3600 seconds"
    st=$up/rc log=$up/setup.log
    [[ -e $st || -e $up/pid ]] && err "this upload folder has already run an install"
    # setsid: a session of its own, so the flasher survives this ssh session ending (the Mac's side has its own limit).
    # The exit code is written to a temporary name and renamed, so a half-written file is never read.
    cd "$dir" || err "cannot enter $dir"
    UP=$up setsid bash -c './setup -s > "$UP/setup.log" 2>&1; echo $? > "$UP/rc.tmp"; mv -f "$UP/rc.tmp" "$UP/rc"' </dev/null >/dev/null 2>&1 &
    echo $! > "$up/pid"
    start=$SECONDS
    while (( SECONDS - start < lim )); do
      if [[ -s $st ]]; then
        rc=$(cat "$st")
        [[ $rc =~ ^[0-9]+$ ]] || err "unreadable exit code"
        tail -n 5 "$log" 2>/dev/null | tr -cd '[:print:]\n' | sed 's/^/LOG /'
        echo "RC $rc"; exit 0
      fi
      sleep 5
    done
    echo "RC timeout" ;;

  cleanup)
    name=${1:-} up=${2:-}
    # A flasher still running (started, no exit code yet, its pid alive) keeps its package and folder.
    if [[ -n $up && -s $up/pid && ! -e $up/rc ]] && kill -0 "$(cat "$up/pid")" 2>/dev/null; then err "the flasher is still running: nothing removed"; fi
    if [[ -n $name ]]; then
      [[ $name =~ ^firmware-[a-z0-9._-]+$ ]] || err "unexpected package name"
      if rpm -q "$name" >/dev/null 2>&1; then rpm -e --noscripts "$name" >/dev/null 2>&1 || err "rpm -e $name failed"; fi
    fi
    if [[ -n $up ]]; then
      [[ $up =~ ^/tmp/fwapply\.[A-Za-z0-9]+$ ]] || err "unexpected upload folder"
      rm -rf -- "$up"
    fi
    echo "CLEANED" ;;

  ctrl-version)
    # The first controller's "Firmware Version" line (this host has one Smart Array controller, the H240).
    v=$(ssacli ctrl all show detail 2>/dev/null | sed -n 's/^ *Firmware Version: *//p' | head -1 | tr -cd '[:alnum:]._ -')
    [[ -n $v ]] || err "ssacli gave no firmware version"
    echo "VERSION $v" ;;

  bootid)
    b=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
    [[ $b =~ ^[0-9a-f-]{36}$ ]] || err "no boot id"
    echo "BOOTID $b" ;;

  *) err "usage: fw-dom0.sh mkdir|prepare|install|cleanup|ctrl-version|bootid" ;;
esac
