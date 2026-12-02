#!/bin/zsh
# patch-scripts-test.sh: runs COPIES of patch-linux.sh and patch-windows.sh against a stubbed XO (xo-api.sh) and stubbed
# ssh/scp, to check their refusals and time limits without any guest, XO or network (security findings F37 and F15,
# 2026-12-02).
#
# Usage: zsh projects/xcpng-migration/scripts/patch-scripts-test.sh     (PASS/FAIL per check; exit 0 = all pass)
#
# The copies run with HOME set to a scratch folder and PATH starting with a folder of stubs (ssh, scp); xo-api.sh is a
# stub beside them that answers from files and records every call. The scratch folder is made under $TMPDIR and removed
# at the end (PATCH_TEST_KEEP=1 keeps it and prints its path).
set -u
src=${0:A:h}
T=$(mktemp -d "${TMPDIR:-/tmp}/patch-scripts-test.XXXXXX") || exit 1
if [[ ${PATCH_TEST_KEEP-} == 1 ]]; then print -r -- "scratch: $T"; else trap 'command rm -rf -- $T' EXIT; fi
S=$T/scripts B=$T/bin
mkdir -p $S $B $T/home $T/win
command cp $src/patch-linux.sh $src/patch-windows.sh $S/
print -r -- 'Write-Output stub' > $T/win/wu-run.ps1
pass=0 fail=0
check() { if eval "$2"; then print -r -- "PASS $1"; pass=$((pass+1)); else print -r -- "FAIL $1"; fail=$((fail+1)); fi; }

# --- Stubs. xo-api.sh: the VM list from $T/vms.json, a snapshot id for a snapshot, "ok" for anything else.
cat > $S/xo-api.sh <<EOF
print -r -- "xo \$*" >> $T/calls
case \$1 in
  vms\?*) cat $T/vms.json ;;
  *actions/snapshot*) print -r -- '{"id":"5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a"}' ;;
  *) print -r -- ok ;;
esac
EOF
# ssh: records the call; answers from $T/ssh-mode: "refuse" (exit 255) or "hang" (never returns: sleeps for an hour).
cat > $B/ssh <<EOF
#!/bin/zsh
print -r -- "ssh \$*" >> $T/calls
case \$(cat $T/ssh-mode 2>/dev/null) in
  hang) exec sleep 3600 ;;
  *) exit 255 ;;
esac
EOF
command cp $B/ssh $B/scp
chmod +x $B/ssh $B/scp
U=12345678-1234-4234-8234-123456789abc
vmjson() {   # vmjson <name> <tags as JSON array>
  print -r -- "[{\"uuid\":\"$U\",\"name_label\":\"$1\",\"mainIpAddress\":\"192.0.2.30\",\"tags\":$2,\"power_state\":\"Running\"}]" > $T/vms.json
}
# run <script> <args…>: the output's last line in $last, the exit code in $rc, the calls in $T/calls.
run() { : > $T/calls; local out; out=$(HOME=$T/home PATH=$B:/opt/homebrew/bin:/usr/bin:/bin zsh $S/$1 "${@:2}" 2>&1 < /dev/null); rc=$?; last=${out##*$'\n'}; }
nossh() { ! grep -q '^ssh ' $T/calls && ! grep -q 'actions/snapshot' $T/calls; }

# --- F37: --unattended refuses no-auto-patch and sandbox, --expect-uuid refuses another VM; both before SSH or snapshot.
for s in patch-linux.sh patch-windows.sh; do
  vmjson lab-p '["no-auto-patch"]'; run $s lab-p --unattended --expect-uuid=$U
  check "F37 $s: --unattended refuses a VM tagged no-auto-patch, before any SSH or snapshot" '(( rc == 1 )) && [[ $last == "PATCH_FAILED lab-p: tagged no-auto-patch or sandbox"* ]] && nossh'
  vmjson lab-p '["sandbox","owner:alpha"]'; run $s lab-p --unattended
  check "F37 $s: --unattended refuses a sandbox" '(( rc == 1 )) && [[ $last == *"tagged no-auto-patch or sandbox"* ]] && nossh'
  vmjson lab-p '[]'; run $s lab-p --unattended --expect-uuid=99999999-9999-4999-8999-999999999999
  check "F37 $s: --expect-uuid refuses a VM with another uuid" '(( rc == 1 )) && [[ $last == *"is not the one this patch was meant for"* ]] && nossh'
  vmjson lab-p '["no-auto-patch"]'; run $s lab-p
  check "F37 $s: without --unattended (an owner-approved patch) the tag does not refuse (it goes on to SSH)" 'grep -q "^ssh " $T/calls && [[ $last != *"no-auto-patch"* ]]'
  vmjson lab-p '[]'; run $s lab-p --unattended --expect-uuid=${(U)U}
  check "F37 $s: the expected uuid matches in any case (it goes on to SSH)" 'grep -q "^ssh " $T/calls && [[ $last != *"meant for"* ]]'
  run $s lab-p --bogus
  check "F37 $s: an unknown option is refused" '(( rc == 2 ))'
done

print -r -- "patch-scripts-test: $pass passed, $fail failed"
(( fail == 0 ))
