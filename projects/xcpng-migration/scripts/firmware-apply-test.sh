#!/bin/zsh
# firmware-apply-test.sh: local tests for firmware-apply.sh (dry runs only), host/fw-dom0.sh (parse) and
# fw-serve-once.py (loopback). Touches nothing on the iLO, dom0, XO or any guest, and nothing under
# ~/.local/share/vmh000-xcpng: every run uses fixture catalogues, a fixture key list and a temporary package cache.
# The fixture packages are tar archives named .rpm: bsdtar reads them like an RPM payload (the real-RPM case was
# checked by hand on HPE's firmware-ilo4-2.82 package, see the phase 13 task 4 report).
# Usage: zsh firmware-apply-test.sh          (prints PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
P=${here:h}
S=$here/firmware-apply.sh
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
t=$(mktemp -d "${TMPDIR:-/tmp}/fwapply-test.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT

# ---- parse checks ----
zsh -n $S && ok "zsh -n firmware-apply.sh" || bad "zsh -n firmware-apply.sh"
zsh -n $0 && ok "zsh -n firmware-apply-test.sh" || bad "zsh -n firmware-apply-test.sh"
bash -n $P/host/fw-dom0.sh && ok "bash -n host/fw-dom0.sh" || bad "bash -n host/fw-dom0.sh"
/usr/bin/python3 -I -c 'import py_compile,sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)' $here/fw-serve-once.py $t/serve.pyc &&
  ok "py_compile fw-serve-once.py" || bad "py_compile fw-serve-once.py"

# ---- fixtures ----
FPR=0123456789ABCDEF0123456789ABCDEF01234567
print -r -- "# fixture key list" > $t/fpr.txt
print -r -- $FPR >> $t/fpr.txt
mkdir -p $t/cache $t/pkg/usr/lib/i386-linux-gnu/firmware-testilo-9.99-1.1
print -r -- "fake iLO image bytes" > $t/pkg/usr/lib/i386-linux-gnu/firmware-testilo-9.99-1.1/ilo4_999.bin
print -r -- "#!/bin/sh" > $t/pkg/usr/lib/i386-linux-gnu/firmware-testilo-9.99-1.1/setup
( cd $t/pkg && bsdtar -cf $t/cache/firmware-testilo-9.99-1.1.i386.rpm ./usr )
RPM=$t/cache/firmware-testilo-9.99-1.1.i386.rpm
SHA=$(shasum -a 256 $RPM | awk '{print $1}') SIZE=$(stat -f %z $RPM)
WRONG=$(print -r -- other | shasum -a 256 | awk '{print $1}')
# cat_file <file> <key> <method> <sha> : write a one-entry catalogue (owner-supplied package, so nothing is downloaded)
cat_file() {
  local comp=ilo4 reb=none img=',"image":"ilo4_999.bin"'
  [[ $3 == dom0-rpm ]] && { comp=h240; reb=host; img=""; }
  print -r -- "{\"entries\":{\"$2\":{\"component\":\"$comp\",\"match\":{\"redfish_id\":\"SystemBMC\"},\"version\":\"9.99\",\"package\":{\"file\":\"firmware-testilo-9.99-1.1.i386.rpm\",\"folder\":\"owner-supplied\",\"sha256\":\"$4\",\"size\":$SIZE},\"signer\":\"$FPR\",\"signature_checked\":\"2026-12-10\",\"method\":\"$3\",\"reboot\":\"$reb\"$img,\"description\":\"test fixture\"}}}" > $1
}
# run_dry <label> <catalogue> <key> <sha> [VAR=value…]: a dry run with the fixtures; sets out, last, rc
run_dry() {
  local cat=$2 k=$3 s=$4; shift 4
  out=$(env FWAPPLY_DRYRUN=1 FW_CATALOGUE=$cat FW_FINGERPRINTS=$t/fpr.txt FW_CACHE=$t/cache "$@" zsh $S $k $s 2>&1); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]   # an array: a one-line value would otherwise index characters
}

# 1. a key the catalogue does not hold: one-line refusal (an empty fixture catalogue, so the shipped one does not matter)
print -r -- '{"entries":{}}' > $t/cat-empty.json
out=$(FWAPPLY_DRYRUN=1 FW_CATALOGUE=$t/cat-empty.json FW_FINGERPRINTS=$t/fpr.txt FW_CACHE=$t/cache zsh $S ilo4-2.82 $SHA 2>&1); rc=$?
lines=("${(@f)out}")
[[ $rc == 1 && $out == "FIRMWARE_FAILED ilo4-2.82 catalogue: no catalogue entry for this key (known: none)" && ${#lines} == 1 ]] &&
  ok "key not in the catalogue: refused in one line ($out)" || bad "key not in the catalogue: rc $rc, output: $out"

# 1b. the SHIPPED catalogue and key list validate in the script's own reader: every entry, with a deliberately wrong
# approved SHA-256, gets as far as R5 ("changed"), which comes only after the entry passed validation. Nothing is downloaded.
shipped=(${(f)"$(/usr/bin/python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))["entries"]))' $P/firmware-catalogue.json)"})
for k in $shipped; do
  out=$(FWAPPLY_DRYRUN=1 FW_CACHE=$t/cache zsh $S $k $WRONG 2>&1); rc=$?
  [[ $rc == 1 && $out == "FIRMWARE_FAILED $k changed: "* ]] && ok "shipped catalogue entry $k validates (reaches the R5 check)" || bad "shipped entry $k: rc $rc, output: $out"
done
(( ${#shipped} )) || ok "shipped catalogue holds no entries (nothing to validate)"

# 2. wrong hash in the catalogue entry for the local package: refused at the hash step
cat_file $t/cat-wrong.json test-ilo-9.99 ilo-uri $WRONG
run_dry x $t/cat-wrong.json test-ilo-9.99 $WRONG
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-ilo-9.99 hash: "* ]] && ok "wrong package hash: refused at the hash step" || bad "wrong hash: rc $rc, last: $last"

# 3. R5: the approved SHA-256 differs from the entry's: refused before any download
cat_file $t/cat-good.json test-ilo-9.99 ilo-uri $SHA
run_dry x $t/cat-good.json test-ilo-9.99 $WRONG
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-ilo-9.99 changed: "* ]] && ok "R5: approved SHA-256 differs: refused (changed)" || bad "R5: rc $rc, last: $last"

# 4. ilo-uri dry run, SITE_MAC_LAN on loopback (held by lo0): verified, extracted, every step printed, DRYRUN line, exit 0
run_dry x $t/cat-good.json test-ilo-9.99 $SHA SITE_MAC_LAN=127.0.0.1
[[ $rc == 0 && $last == "FIRMWARE_DRYRUN test-ilo-9.99 9.99 package verified; nothing changed" && $out == *"image extracted: ilo4_999.bin"* && $out == *"DRY would POST"* ]] &&
  ok "ilo-uri dry run: verified, image extracted, steps printed, ends FIRMWARE_DRYRUN (never FIRMWARE_OK)" || bad "ilo-uri dry run: rc $rc, out: ${out//$'\n'/ | }"
[[ $out != *PUSH* && $out != *FIRMWARE_OK* ]] && ok "dry run prints no PUSH and no FIRMWARE_OK line" || bad "dry run printed PUSH or FIRMWARE_OK"

# 5. ilo-uri: SITE_MAC_LAN not held by this Mac -> refused (network)
run_dry x $t/cat-good.json test-ilo-9.99 $SHA SITE_MAC_LAN=192.0.2.250
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-ilo-9.99 network: "* ]] && ok "SITE_MAC_LAN not on an interface: refused" || bad "SITE_MAC_LAN check: rc $rc, last: $last"

# 6. dom0-rpm dry run: every step printed, DRYRUN line
cat_file $t/cat-dom0.json test-h240-9.99 dom0-rpm $SHA
run_dry x $t/cat-dom0.json test-h240-9.99 $SHA
[[ $rc == 0 && $last == "FIRMWARE_DRYRUN test-h240-9.99 9.99 package verified; nothing changed" && $out == *"host-disable"* ]] &&
  ok "dom0-rpm dry run: steps printed, ends FIRMWARE_DRYRUN" || bad "dom0-rpm dry run: rc $rc, out: ${out//$'\n'/ | }"

# 7. a NIC entry, an ilo4 entry with dom0-rpm, a signer not in the key list: refused by the script's own validation
sed 's/"test fixture"/"nic firmware"/' $t/cat-good.json > $t/cat-nic.json
run_dry x $t/cat-nic.json test-ilo-9.99 $SHA
[[ $rc == 1 && $last == *"catalogue: catalogue entry invalid: NIC firmware is refused"* ]] && ok "NIC entry refused" || bad "NIC: $last"
sed 's/"method":"ilo-uri","reboot":"none"/"method":"dom0-rpm","reboot":"host"/' $t/cat-good.json > $t/cat-ilodom0.json
run_dry x $t/cat-ilodom0.json test-ilo-9.99 $SHA
[[ $rc == 1 && $last == *"ilo4 needs ilo-uri"* ]] && ok "ilo4 with dom0-rpm refused" || bad "ilo4/dom0-rpm: $last"
print -r -- "# empty" > $t/fpr-empty.txt
out=$(FWAPPLY_DRYRUN=1 FW_CATALOGUE=$t/cat-good.json FW_FINGERPRINTS=$t/fpr-empty.txt FW_CACHE=$t/cache zsh $S test-ilo-9.99 $SHA 2>&1); rc=$?
[[ $rc == 1 && $out == *"signer not in the trusted key list"* ]] && ok "signer not in the key list refused" || bad "signer: $out"

# 8. malformed arguments
out=$(FWAPPLY_DRYRUN=1 zsh $S 'bad key!' $SHA 2>&1); rc=$?
[[ $rc == 1 && $out == "FIRMWARE_FAILED "*" args: "* ]] && ok "malformed key refused" || bad "malformed key: $out"
out=$(FWAPPLY_DRYRUN=1 zsh $S test-ilo-9.99 2>&1); rc=$?
[[ $rc == 1 && $out == "FIRMWARE_FAILED test-ilo-9.99 args: "* ]] && ok "missing SHA-256 argument refused" || bad "missing sha: $out"

# 9. a live run refuses unless the broker started it (ops lock kind maintenance, holder broker-plan:…, pid = this
# script's parent, the broker's zsh -c wrapper), and FWAPPLY_DRYRUN takes only "1". HOME is a temporary folder, so the
# real lock is never read or written. live <lock json or ""> : run the script live from a wrapper like the broker's
# (zsh -c, the script NOT the last command, so it is a child of the wrapper, not exec'd); @PID@ = the wrapper's pid.
mkdir -p $t/home/.local/share/vmh000-xcpng
# A copy of the script tree, so a live run that gets past the lock check writes its LOG.md record into the copy, never
# into this checkout's LOG.md (site.conf, catalogue and key list are copied as they are).
LT=$t/tree/xcpng-migration
mkdir -p $LT/scripts $LT/scripts/lib
command cp -f $S $here/site.sh $here/log-append.py $LT/scripts/
command cp -f $here/lib/host-cycle.zsh $here/lib/cycle-state.py $LT/scripts/lib/
command cp -f $P/site.conf $P/firmware-catalogue.json $LT/
command cp -R $P/firmware-keys $LT/
print -r -- "# test LOG" > $LT/LOG.md
live() {
  local L=$t/home/.local/share/vmh000-xcpng/ops.lock
  command rm -rf -- $L
  out=$(env -u FWAPPLY_DRYRUN HOME=$t/home FWT_LOCK=$1 FWT_LOCKDIR=$L zsh -c '
    if [[ -n $FWT_LOCK ]]; then mkdir -p $FWT_LOCKDIR; print -r -- ${FWT_LOCK//@PID@/$$} > $FWT_LOCKDIR/owner.json; fi
    zsh "$@" 2>&1; r=$?; exit $r' job $LT/scripts/firmware-apply.sh ilo4-2.82 $WRONG); rc=$?
  local -a lines=("${(@f)out}"); last=$lines[-1]
}
live ""
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 lock: "* ]] && ok "live run without the ops lock: refused ($last)" || bad "no lock: rc $rc, last: $last"
live '{"holder":"broker-plan:p-abcdefghij","op":"x","pid":@PID@,"since":"2026-12-10T00:00:00Z"}'
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 lock: "* ]] && ok "live run under a lock that is not kind maintenance: refused" || bad "wrong kind: rc $rc, last: $last"
live '{"holder":"broker-plan:p-abcdefghij","op":"x","pid":1,"since":"2026-12-10T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 lock: "* ]] && ok "live run under a maintenance lock held by another pid: refused" || bad "wrong pid: rc $rc, last: $last"
live '{"holder":"owner-hand-work","op":"x","pid":@PID@,"since":"2026-12-10T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 lock: "* ]] && ok "live run under a maintenance lock not held by a broker plan: refused" || bad "wrong holder: rc $rc, last: $last"
live '{"holder":"broker-plan:p-abcdefghij","op":"x","pid":@PID@,"since":"2026-12-10T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 changed: "* ]] && ok "live run under the broker's own maintenance lock: passes the lock check (stops at R5 here)" || bad "right lock: rc $rc, last: $last"
for v in true yes 0 2 " 1"; do
  out=$(env FWAPPLY_DRYRUN=$v HOME=$t/home zsh $S ilo4-2.82 $WRONG 2>&1); rc=$?
  lines=("${(@f)out}")
  [[ $rc == 1 && $out == "FIRMWARE_FAILED ilo4-2.82 args: FWAPPLY_DRYRUN"* && ${#lines} == 1 ]] && ok "FWAPPLY_DRYRUN='$v': refused in one line, nothing run" || bad "FWAPPLY_DRYRUN='$v': rc $rc, out: $out"
done

# 10. (roadmap 2.1, Task 4) FWAPPLY_PLAN_ID and FWAPPLY_RESUME, the broker's resume switches: a bad shape or a bad
# combination is refused as "args" in one line BEFORE the lock check (so a live run says args, not lock); with a plan
# id, the lock must be held by exactly that plan. HOME stays the temporary folder, so no real lock or state is touched.
out=$(env FWAPPLY_DRYRUN=1 FWAPPLY_RESUME=1 FWAPPLY_PLAN_ID=p-abcdefghij HOME=$t/home zsh $S ilo4-2.82 $WRONG 2>&1); rc=$?
lines=("${(@f)out}")
[[ $rc == 1 && $out == "FIRMWARE_FAILED ilo4-2.82 args: "* && ${#lines} == 1 ]] && ok "FWAPPLY_RESUME=1 with FWAPPLY_DRYRUN=1: refused (args) in one line" || bad "resume+dry: rc $rc, out: $out"
out=$(env -u FWAPPLY_DRYRUN FWAPPLY_RESUME=yes FWAPPLY_PLAN_ID=p-abcdefghij HOME=$t/home zsh $S ilo4-2.82 $WRONG 2>&1); rc=$?
lines=("${(@f)out}")
[[ $rc == 1 && $out == "FIRMWARE_FAILED ilo4-2.82 args: FWAPPLY_RESUME"* && ${#lines} == 1 ]] && ok "FWAPPLY_RESUME=yes: refused (args, not lock) in one line" || bad "resume=yes: rc $rc, out: $out"
out=$(env -u FWAPPLY_DRYRUN -u FWAPPLY_PLAN_ID FWAPPLY_RESUME=1 HOME=$t/home zsh $S ilo4-2.82 $WRONG 2>&1); rc=$?
lines=("${(@f)out}")
[[ $rc == 1 && $out == "FIRMWARE_FAILED ilo4-2.82 args: "* && ${#lines} == 1 ]] && ok "FWAPPLY_RESUME=1 without FWAPPLY_PLAN_ID: refused (args)" || bad "resume without plan: rc $rc, out: $out"
for v in P-ABCDEFGHIJ p-short p-abcdefghij/../x 'p-abcdefghij ' p-abc_defghij; do
  out=$(env FWAPPLY_DRYRUN=1 FWAPPLY_PLAN_ID=$v HOME=$t/home zsh $S ilo4-2.82 $WRONG 2>&1); rc=$?
  lines=("${(@f)out}")
  [[ $rc == 1 && $out == "FIRMWARE_FAILED ilo4-2.82 args: FWAPPLY_PLAN_ID"* && ${#lines} == 1 ]] && ok "malformed FWAPPLY_PLAN_ID '$v': refused (args)" || bad "plan id '$v': rc $rc, out: $out"
done
export FWAPPLY_PLAN_ID=p-abcdefghij
live '{"holder":"broker-plan:p-otherplan01","op":"x","pid":@PID@,"since":"2026-12-10T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 lock: "* ]] && ok "FWAPPLY_PLAN_ID set, the lock held by another plan's job: refused (lock)" || bad "other plan's lock: rc $rc, last: $last"
live '{"holder":"broker-plan:p-abcdefghij","op":"x","pid":@PID@,"since":"2026-12-10T00:00:00Z","kind":"maintenance"}'
[[ $rc == 1 && $last == "FIRMWARE_FAILED ilo4-2.82 changed: "* ]] && ok "FWAPPLY_PLAN_ID set, the lock held by that plan's job: passes the lock check (stops at R5)" || bad "own plan's lock: rc $rc, last: $last"
unset FWAPPLY_PLAN_ID
[[ ! -e $t/home/.local/share/vmh000-xcpng/maintenance ]] && ok "no run above made a maintenance state folder" || bad "a maintenance folder was made by a refused run"

# ---- fw-serve-once.py ----
print -r -- "payload $(date +%s) for the one-shot server" > $t/file.bin
serve() {  # serve [allowed] : start the server on loopback, wait for READY, set spid/sport/spath
  # The old output files go first: the background job truncates them only after the fork, so a check in that instant
  # read the previous run's READY line.
  command rm -f -- $t/s.out $t/s.err
  /usr/bin/python3 -I $here/fw-serve-once.py $t/file.bin 127.0.0.1 0 "$@" > $t/s.out 2> $t/s.err &
  spid=$!
  local i
  for i in {1..50}; do grep -q '^READY ' $t/s.out 2>/dev/null && break; sleep 0.1; done
  local r=$(head -1 $t/s.out)
  [[ $r =~ '^READY ([0-9]+) (/[0-9a-f]{32}/file\.bin)$' ]] && { sport=$match[1] spath=$match[2]; return 0; }
  return 1
}
if serve; then
  ok "server READY line: port and 32-hex path"
  c404=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:$sport/nothing/file.bin)
  [[ $c404 == 404 ]] && ok "wrong path: 404, not counted" || bad "wrong path gave $c404"
  curl -s --fail --max-time 10 -o $t/got.bin http://127.0.0.1:$sport$spath && cmp -s $t/file.bin $t/got.bin &&
    ok "one GET: bytes equal" || bad "first GET failed or bytes differ"
  wait $spid; src=$?
  [[ $src == 0 ]] && ok "server exited 0 after the one GET" || bad "server exit $src"
  curl -s --fail --max-time 5 -o /dev/null http://127.0.0.1:$sport$spath && bad "second GET succeeded" || ok "second GET fails"
  kill -0 $spid 2>/dev/null && bad "server process still there" || ok "server process gone"
else
  bad "server did not print READY: $(cat $t/s.err)"
fi
# A client that is not the allowed one gets 403 and the file is not served; the deadline then ends it (exit 3).
export FW_SERVE_LIMIT=3
if serve 192.0.2.1; then
  c403=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:$sport$spath)
  [[ $c403 == 403 ]] && ok "other client: 403" || bad "other client gave $c403"
  wait $spid; src=$?
  [[ $src == 3 ]] && ok "deadline without the fetch: exit 3" || bad "deadline exit $src"
else
  bad "server (allowed client) did not start"
fi

# Since 2026-12-10 (first live run: the iLO closed its first download after 128 KiB): a broken GET does not end the
# server; a later whole GET does (exit 0). Ranges are served 206 and their union counts. After 5 GETs it gives up (2).
unset FW_SERVE_LIMIT
head -c 4000000 /dev/urandom > $t/file.bin
if serve; then
  curl -s --max-time 10 http://127.0.0.1:$sport$spath | head -c 1000 > /dev/null
  sleep 0.5
  kill -0 $spid 2>/dev/null && ok "a broken GET leaves the server running" || bad "server ended after a broken GET"
  curl -s --fail --max-time 10 -o $t/got.bin http://127.0.0.1:$sport$spath && cmp -s $t/file.bin $t/got.bin &&
    ok "a second, whole GET: bytes equal" || bad "second GET failed or bytes differ"
  wait $spid; src=$?
  [[ $src == 0 ]] && ok "server exited 0 once the whole file was sent" || bad "server exit $src after broken + whole"
  grep -q 'GET 1 of 5: Range none' $t/s.err && grep -q 'the whole file was sent (2 GET' $t/s.err &&
    ok "each GET is logged" || bad "GET log lines missing: $(tr '\n' '|' < $t/s.err | head -c 300)"
else
  bad "server did not start (broken + whole)"
fi
if serve; then
  curl -s --fail --max-time 10 -r 0-1999999 -o $t/p1 http://127.0.0.1:$sport$spath
  c=$(curl -s --max-time 10 -r 1999999-1999999,5-6 -o /dev/null -w '%{http_code}' http://127.0.0.1:$sport$spath)
  [[ $c == 416 ]] && ok "two ranges in one request: 416" || bad "multi-range gave $c"
  curl -s --fail --max-time 10 -r 2000000- -o $t/p2 http://127.0.0.1:$sport$spath
  cat $t/p1 $t/p2 > $t/got.bin
  wait $spid; src=$?
  cmp -s $t/file.bin $t/got.bin && [[ $src == 0 ]] && ok "two ranges covering the file: bytes equal, exit 0" || bad "ranges: exit $src, cmp $(cmp $t/file.bin $t/got.bin 2>&1 | head -c 80)"
else
  bad "server did not start (ranges)"
fi
if serve; then
  for i in 1 2 3 4 5; do curl -s --max-time 10 http://127.0.0.1:$sport$spath | head -c 100 > /dev/null; sleep 0.2; done
  wait $spid; src=$?
  [[ $src == 2 ]] && ok "five broken GETs: exit 2" || bad "five broken GETs: exit $src"
else
  bad "server did not start (five broken)"
fi

unset FW_SERVE_LIMIT
print -r -- "$((n-fails))/$n passed"
exit $fails
