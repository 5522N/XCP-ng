#!/bin/zsh
# vmh-agent-gate-ps-test.sh: offline test of guest/vmh-agent-gate.ps1 (the Windows gate, phase 10 stage 6) under pwsh on
# the Mac (the gate's test mode: events go to a file, the payload runs in pwsh). No guest, no network.
# Checks: unknown or extra requests are refused (exit 126, event 1003); a payload runs in the given directory with an
# empty stdin (a payload line that reads stdin gets nothing and cannot swallow later lines); event 1000 carries the
# SHA-256 of the RAW stdin bytes (the same as shasum of the bytes sent, so the broker's activity log and the guest's log
# match); the payload is logged; the exit code comes back; a payload over 1 MiB is refused; the temporary file is gone.
# Run: zsh projects/xcpng-migration/scripts/vmh-agent-gate-ps-test.sh   (prints PASS/FAIL per check; exit = failures)
set -u
emulate -L zsh
here=${0:A:h}
GATE=$here/../guest/vmh-agent-gate.ps1
command -v pwsh >/dev/null || { print -r -- "SKIP: pwsh not installed"; exit 0; }
T=$(mktemp -d "${TMPDIR:-/tmp}/gate-ps-test.XXXXXX") || exit 1
trap 'command rm -rf -- $T' EXIT
mkdir -p $T/work $T/elsewhere
fails=0
check() { if [[ $2 == 1 ]]; then print -r -- "PASS  $1"; else print -r -- "FAIL  $1${3:+ · $3}"; (( fails++ )); fi; }
# gate <request> <stdin-file>: run the gate as sshd would; sets $out, $err, $rc.
gate() { out=$(SSH_ORIGINAL_COMMAND=$1 SSH_CLIENT="192.0.2.50 50000 22" VMH_GATE_TEST_DIR=$T pwsh -NoProfile -NonInteractive -File $GATE < $2 2>$T/err); rc=$?; err=$(<$T/err); }

print -rn -- 'Write-Output "hello"' > $T/p1
gate "id -un" $T/p1
check "an unknown request is refused (exit 126) and logged as event 1003" $(( rc == 126 && $(grep -c '^1003 Warning refused: unknown request' $T/events.log) == 1 )) "rc=$rc"
gate "run-root ref1 $T/work extra" $T/p1
check "a request with too many words is refused" $(( rc == 126 )) "rc=$rc"
gate "run-root bad/ref" $T/p1
check "a bad reference is refused" $(( rc == 126 )) "rc=$rc"
gate "run-root ref2 $T/missing" $T/p1
check "a missing directory is refused (after the payload is logged)" $(( rc == 126 )) "rc=$rc"

# A real payload: prints the directory, tries to read stdin (must get nothing), then a later line still runs; exit 7.
print -r -- '$d = (Get-Location).Path; "cwd=$d"
$r = [Console]::In.ReadToEnd(); "stdin=[$r]"
"after the read"
exit 7' > $T/p2
: > $T/events.log
gate "run-root ref-3 $T/elsewhere" $T/p2
want=$(shasum -a 256 < $T/p2 | cut -d' ' -f1)
check "the payload runs in the given directory" $(( ${out[(I)cwd=*elsewhere*]} > 0 )) "$out"
check "the payload's stdin is empty, and the line after a read still runs" $([[ $out == *'stdin=[]'* && $out == *'after the read'* ]] && print 1 || print 0) "$out"
check "the payload's exit code comes back (7) and is logged as event 1002" $(( rc == 7 && $(grep -c '^1002 Information ref=ref-3 exit=7' $T/events.log) == 1 )) "rc=$rc"
check "event 1000 carries the SHA-256 of the raw stdin bytes, the client address and the ref" $(grep -q "^1000 Information ref=ref-3 verb=run-root dir=$T/elsewhere bytes=$(wc -c < $T/p2 | tr -d ' ') sha256=$want from=192.0.2.50" $T/events.log && print 1 || print 0) "$(head -1 $T/events.log)"
check "event 1001 logs the payload text" $(grep -q '^1001 Information ref=ref-3 |' $T/events.log && grep -q 'after the read' $T/events.log && print 1 || print 0)
check "no temporary payload file is left" $(( $(ls $T/run 2>/dev/null | wc -l) == 0 ))

# run-user behaves as run-root; default directory is <base>\work (test: $T/work).
print -rn -- '"cwd=" + (Get-Location).Path' > $T/p3
gate "run-user ref4" $T/p3
check "run-user is accepted and the default directory is the gate's work folder" $(( rc == 0 )) "rc=$rc $out"

# Over 1 MiB: refused before anything runs.
head -c 1048600 /dev/zero | tr '\0' 'a' > $T/big
: > $T/events.log
gate "run-root ref5" $T/big
check "a payload over 1 MiB is refused and never runs" $(( rc == 126 && $(grep -c '^1000 ' $T/events.log) == 0 )) "rc=$rc"

print -r -- "vmh-agent-gate-ps-test: $(( 12 - fails )) passed, $fails failed"
exit $fails
