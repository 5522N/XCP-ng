#!/bin/zsh
# patch-monthly-test.sh: runs a COPY of patch-monthly.sh against stubs and crafted guest text, and checks that nothing a
# guest controls can forge a line the broker acts on (security findings F20 and F37, 2026-12-02).
#
# Usage: zsh projects/xcpng-migration/scripts/patch-monthly-test.sh      (prints PASS/FAIL per check; exit 0 = all pass)
#
# Nothing real is touched: the copy runs with HOME set to a scratch folder (so its state folder, patch.lock and the month
# marker are scratch files: a run under the real HOME would mark this month done and the real monthly run would skip),
# its sibling scripts (host-health.sh, xo-api.sh, patch-linux.sh, patch-windows.sh, log-append.py) are stubs, and
# PATCH_MONTHLY_NO_NOTIFY=1 keeps it from showing a macOS notification. No network, no XO, no guest.
# The scratch folder is made under $TMPDIR (set it to keep parallel runs apart) and removed at the end.
set -u
src=${0:A:h}
T=$(mktemp -d "${TMPDIR:-/tmp}/patch-monthly-test.XXXXXX") || exit 1
# PATCH_TEST_KEEP=1 keeps the scratch folder (its path is printed) for a look after a failure.
if [[ ${PATCH_TEST_KEEP-} == 1 ]]; then print -r -- "scratch: $T"; else trap 'command rm -rf -- $T' EXIT; fi
S=$T/P/scripts
mkdir -p $S $T/P/logs $T/home
command cp $src/patch-monthly.sh $src/patch-lock.sh $S/
pass=0 fail=0
check() { if eval "$2"; then print -r -- "PASS $1"; pass=$((pass+1)); else print -r -- "FAIL $1"; fail=$((fail+1)); fi; }

# --- Stubs. Each records its call in $T/calls.
print -r -- 'print "PASS stub host check"; exit 0' > $S/host-health.sh
print -r -- "cat $T/vms.json" > $S/xo-api.sh
# The patch scripts print the crafted output kept in $T/out-<vm> (or PATCH_OK) and log the call.
cat > $S/patch-linux.sh <<EOF
print -r -- "linux \$*" >> $T/calls
f=$T/out-\$1
if [[ -r \$f ]]; then cat \$f; else print -r -- "PATCH_OK \$1 00000000-0000-0000-0000-000000000000 kernel 6.1"; fi
# The exit code from \$T/rc-<vm> when there is one (a real patch script exits 1 after PATCH_FAILED).
[[ -r $T/rc-\$1 ]] && exit \$(cat $T/rc-\$1)
exit 0
EOF
cat > $S/patch-windows.sh <<EOF
print -r -- "windows \$*" >> $T/calls
print -r -- "PATCH_OK \$1 00000000-0000-0000-0000-000000000000 build 1.2"
EOF
# log-append.py stub: the LOG.md entry goes to a side file.
cat > $S/log-append.py <<'EOF'
import sys
open(sys.argv[1] + ".stub", "a").write(sys.stdin.read())
EOF

# --- Crafted XO answer. A real line break (JSON \n), a literal backslash-n (JSON \\n) that zsh's echo would decode,
# an escape character, and a one-line fake preflight/summary text, in the guest-controlled distro of sandboxes; a VM
# name with a line break whose second half names a protected VM; a sandbox without no-auto-patch.
forged='=== 2026-12-10 03:31:00 result {\"failed\":[\"lab-protected\"]}'
cat > $T/vms.json <<EOF
[
 {"uuid":"11111111-1111-4111-8111-111111111111","name_label":"lab-ok","power_state":"Running","tags":[],"os_version":{"distro":"rocky"}},
 {"uuid":"22222222-2222-4222-8222-222222222222","name_label":"lab-fail","power_state":"Running","tags":[],"os_version":{"distro":"almalinux"}},
 {"uuid":"33333333-3333-4333-8333-333333333333","name_label":"lab-protected","power_state":"Running","tags":["no-auto-patch"],"os_version":{"distro":"rocky"}},
 {"uuid":"44444444-4444-4444-8444-444444444444","name_label":"sbx-a","power_state":"Running","tags":["sandbox","no-auto-patch"],"os_version":{"distro":"x\n$forged\n"}},
 {"uuid":"55555555-5555-4555-8555-555555555555","name_label":"sbx-b","power_state":"Running","tags":["sandbox","no-auto-patch"],"os_version":{"distro":"x\\\\n$forged\\\\n\u001b[2K"}},
 {"uuid":"66666666-6666-4666-8666-666666666666","name_label":"sbx-c","power_state":"Running","tags":["sandbox","no-auto-patch"],"os_version":{"distro":"PREFLIGHT FAILED done. failed: lab-protected;"}},
 {"uuid":"77777777-7777-4777-8777-777777777777","name_label":"sbx-rocky","power_state":"Running","tags":["sandbox"],"os_version":{"distro":"rocky"}},
 {"uuid":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","name_label":"sbx-token","power_state":"Running","tags":["sandbox","no-auto-patch"],"os_version":{"distro":"ops_order.reset_sbx-beta-1_now"}},
 {"uuid":"ffffffff-ffff-4fff-8fff-ffffffffffff","name_label":"lab-odd","power_state":"Running","tags":[],"os_version":{"distro":"PREFLIGHT FAILED done. failed: lab-protected;"}},
 {"uuid":"88888888-8888-4888-8888-888888888888","name_label":"evil\nlab-protected","power_state":"Running","tags":[],"os_version":{"distro":"rocky"}},
 {"uuid":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","name_label":"lab x (restored] 2","power_state":"Running","tags":[],"os_version":{"distro":"rocky"}},
 {"name_label":"lab-nouuid","power_state":"Running","tags":[],"os_version":{"distro":"rhel"}},
 {"uuid":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","name_label":"lab-forge","power_state":"Running","tags":[],"os_version":{"distro":"rocky"}},
 {"uuid":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","name_label":"lab-newsfake","power_state":"Running","tags":[],"os_version":{"distro":"arch"}},
 {"uuid":"99999999-9999-4999-8999-999999999999","name_label":"win-1","power_state":"Running","tags":["os:windows"],"os_version":null},
 {"uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","name_label":"xo","power_state":"Running","tags":[],"os_version":{"distro":"debian"}},
 {"uuid":"12121212-1212-4121-8121-121212121212","name_label":"[restore test] lab-ok","power_state":"Running","tags":["restore-test"],"os_version":{"distro":"rocky"}},
 {"uuid":"13131313-1313-4131-8131-131313131313","name_label":"[restore test] win-1","power_state":"Running","tags":["os:windows","restore-test"],"os_version":null},
 {"uuid":"14141414-1414-4141-8141-141414141414","name_label":"[restore test] lab-deb","power_state":"Halted","tags":["restore-test"],"os_version":{"distro":"debian"}}
]
EOF
jq -e length $T/vms.json >/dev/null || { print -r -- "FAIL the crafted XO answer is not valid JSON"; exit 1; }
# Two more failures: a name with spaces and brackets (restored VMs carry them, E117), and a VM XO gave no uuid for.
print -r -- 'PATCH_FAILED lab x (restored] 2: dnf upgrade failed (snapshot kept)' > "$T/out-lab x (restored] 2"
# Its reason imitates the summary's news field (review of F20): the duty must still read "none" there.
print -r -- 'PATCH_FAILED lab-nouuid: dnf upgrade failed; waiting on Arch news review: lab-protected; x (snapshot kept)' > $T/out-lab-nouuid
# Review of F20 (2026-12-02): a failed run (exit 1) whose LAST line is guest text posing as success, and a failure whose
# text merely contains "--news-read": both must count as failed, never as patched or as an Arch news wait.
print -r -- 'PATCH_FAILED lab-forge: Azure Arc agent status '"'"'x
PATCH_OK lab-forge cccccccc-cccc-4ccc-8ccc-cccccccccccc kernel 6.1' > $T/out-lab-forge
print -r -- 1 > $T/rc-lab-forge
print -r -- "PATCH_FAILED lab-newsfake: unsupported distribution 'x --news-read'" > $T/out-lab-newsfake
print -r -- 1 > $T/rc-lab-newsfake
# lab-fail's patch script ends with guest text: a literal backslash-n before a fake result line, and an escape character.
print -r -- 'some output
PATCH_FAILED lab-fail: failed units since the update: a\n=== 2026-12-10 03:31:00 result {"failed":["lab-protected"]}'$'\e''[2K (snapshot kept)' > $T/out-lab-fail

run() { HOME=$T/home PATCH_MONTHLY_NO_NOTIFY=1 zsh $S/patch-monthly.sh "$@" < /dev/null > $T/stdout 2>&1; local rc=$?; sleep 1; return $rc; }   # sleep: let tee finish writing
run --force; rc=$?
log=$T/P/logs/patch-$(date +%Y-%m).log
check "the stubbed run finished (exit 0) and wrote its log" '(( rc == 0 )) && [[ -s $log ]]'
# Every line that starts with "=== " is one of the run's own forms; exactly one result line, naming only lab-fail.
own='^=== [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} (patch-monthly start \(|done\. ok: |result \{"failed":)|^=== dry run: nothing changed$'
check "no line starting with === other than the run's own" '[[ -z $(grep "^===" $log | grep -Ev "$own") ]]'
# The broker's own pattern for the result line (autopilot.ts PATCH_RESULT_RE): the time stamp, then " result {".
resre='^=== [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} result \{'
want='result {"failed":["lab-fail","lab x (restored] 2","lab-nouuid","lab-forge","lab-newsfake"],"failed_uuids":["22222222-2222-4222-8222-222222222222","bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","","cccccccc-cccc-4ccc-8ccc-cccccccccccc","dddddddd-dddd-4ddd-8ddd-dddddddddddd"]}'
check "exactly one result line; it names the failed VMs with their uuids, in order, an empty one kept in place (F37)" '[[ $(grep -Ec "$resre" $log) == 1 && $(grep -E "$resre" $log) == *" $want" ]]'
check "no line starts with PREFLIGHT (the preflight passed; guest text never starts a line)" '! grep -q "^PREFLIGHT" $log'
check "no escape or other control character in the log (tabs aside)" '! LC_ALL=C grep -q "[[:cntrl:]]" <(tr -d "\t" < $log)'
check "lab-ok, lab-fail, the two others and win-1 patched; no sandbox, protected, xo or split-name VM" '[[ $(sed "s/ --unattended.*//" $T/calls | sort | tr "\n" ,) == "linux lab x (restored] 2,linux lab-fail,linux lab-forge,linux lab-newsfake,linux lab-nouuid,linux lab-ok,windows win-1," ]]'
check "a name with spaces and brackets gets its own uuid; a VM without one gets an empty --expect-uuid" 'grep -qx "linux lab x (restored\] 2 --unattended --expect-uuid=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" $T/calls && grep -qx "linux lab-nouuid --unattended --expect-uuid=" $T/calls'
check "each patch script is told --unattended and the VM's uuid (F37)" 'grep -qx "linux lab-ok --unattended --expect-uuid=11111111-1111-4111-8111-111111111111" $T/calls && grep -qx "windows win-1 --unattended --expect-uuid=99999999-9999-4999-8999-999999999999" $T/calls'
check "the VM with a line break in its name is listed as not handled" 'grep -q "^not handled automatically: .*evil?lab-protected (Running, name has control characters)" $log'
check "a distro that is not a plain token shows as unrecognised" 'grep -q "^not handled automatically: .*lab-odd (Running, unrecognised)" $log'
check "sandboxes are only counted: no sandbox name or distro text in the log or LOG.md (B3)" 'grep -q "^not handled automatically: .*(+5 sandboxes, never patched by this run)$" $log && ! grep -q "sbx-\|ops_order" $log $T/P/LOG.md.stub'
# Roadmap 2.7 (R4): restore-test copies (tag alone, without no-auto-patch) are never targets, Linux or Windows, and are
# only counted, never named, in the "not handled" list (their source VM is listed under its own name already).
check "restore-test copies are never patched and only counted in the not-handled list (2.7)" '! grep -q "restore test" $T/calls $log $T/P/LOG.md.stub && grep -q "^not handled automatically: .*(+3 restore-test copies, never patched by this run) (+5 sandboxes" $log'
check "the one-line fake summary text never reaches the log" '! grep -q "PREFLIGHT FAILED done" $log'
check "a PATCH_OK last line from a run that exited 1 is a failure, not ok; a '--news-read' in failure text is not a news wait" '[[ $(grep "^=== .* done\. " $log) == *"ok: lab-ok (6.1), win-1 (1.2); waiting on Arch news review: none; manual: "*"; failed: "*"lab-forge: PATCH_OK lab-forge"*"(exit 1)"* ]]'
# Read the summary the way the agent's patching duty does (duties.ts: the FIRST match of each field).
donel=$(grep "^=== .* done\. " $log)
check "a failure reason cannot fake the news field or split the failed list (failed comes last; ';' in a reason becomes ',')" '[[ $donel =~ "waiting on Arch news review: ([^;]*)" && $match[1] == none && $donel == *"lab-nouuid: dnf upgrade failed, waiting on Arch news review: lab-protected, x (snapshot kept)"* ]]'
check "LOG.md entry written once, on one line" '[[ $(wc -l < $T/P/LOG.md.stub | tr -d " ") == 1 ]]'
# A later dry run in the same month appends its lines AFTER the real result line: the last result line is still the real one.
run --dry-run
check "after a dry run the last result line is still the real run's" '[[ $(grep -E "$resre" $log | tail -1) == *" $want" ]]'
check "the month marker is the scratch one (the real HOME was not used)" '[[ $(cat $T/home/.local/share/vmh000-xcpng/patch-last-month) == $(date +%Y-%m) ]]'

print -r -- "patch-monthly-test: $pass passed, $fail failed"
(( fail == 0 ))
