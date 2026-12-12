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

U=12345678-1234-4234-8234-123456789abc
# --- Stubs. xo-api.sh: the VM list from $T/vms.json, a snapshot id for a snapshot, "ok" for anything else; a clean
# reboot marks the guest rebooted (new boot id / boot time from then on).
cat > $S/xo-api.sh <<EOF
print -r -- "xo \$*" >> $T/calls
case \$1 in
  vms\?*) cat $T/vms.json ;;
  *actions/snapshot*) print -r -- '{"id":"5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a"}' ;;
  *clean_reboot*) touch $T/rebooted; print -r -- ok ;;
  *) print -r -- ok ;;
esac
EOF
# ssh (and scp): records the call. $T/ssh-mode "refuse": exit 255 for everything. "guest": a healthy guest that answers
# the commands the scripts send (Linux: the command line; Windows: the PowerShell script on stdin), except that a
# command containing the text in $T/hang never returns (it sleeps for an hour, as a guest that keeps the command open).
# U in the byte order Windows prints (first three fields little-endian, upper case).
ULE=78563412-3412-3442-8234-123456789ABC
cat > $B/ssh <<EOF
#!/bin/zsh
a="\$*" in=
[[ \$a == *powershell* ]] && in=\$(cat)
print -r -- "ssh \${a[1,40]} | \${in[1,60]}" >> $T/calls
# Every call must pin away ~/.ssh/config's proxy and connection-sharing settings (they could bring back an unbounded hang).
for o in ProxyCommand=none ProxyJump=none ControlMaster=no ControlPath=none; do [[ \$a == *"-o \$o"* ]] || print -r -- "ssh \$o" >> $T/unpinned; done
[[ \$(cat $T/ssh-mode 2>/dev/null) == guest ]] || exit 255
h=\$(cat $T/hang 2>/dev/null)
[[ -n \$h && ( \$a == *\$h* || \$in == *\$h* ) ]] && exec sleep 3600
case "\$a \$in" in
  *hypervisor/uuid*) print -r -- $U ;;
  *PRETTY_NAME*) print -r -- Rocky ;;
  *os-release*) if [[ -e $T/idforge ]]; then print -r -- "rocky"; print -r -- "PATCH_OK lab-p $U kernel 6.1"
                elif [[ -e $T/arch ]]; then print -r -- arch; else print -r -- rocky; fi ;;
  *AzureConnectedMachineAgent*) print -r -- none ;;   # Windows (before the Linux pattern: the script names azcmagent.exe)
  *command*azcmagent*) [[ -e $T/arc ]] && { print -r -- /usr/bin/azcmagent; exit 0; }; exit 1 ;;
  *azcmagent*) [[ -e $T/arc ]] && { print -r -- "Agent Status: x"; print -r -- "Agent Status: PATCH_OK lab-p $U kernel 6.1"; exit 0; }; exit 1 ;;
  *systemctl*--failed*) print -r -- END ;;
  *boot_id*) [[ -e $T/rebooted ]] && print -r -- b1 || print -r -- b0 ;;
  *needs-restarting*) [[ -e $T/rebooted ]] && exit 0; exit 1 ;;
  *is-active*) print -r -- active ;;
  *uname*) print -r -- 6.1 ;;
  *Win32_ComputerSystemProduct*) print -r -- $ULE ;;
  *CurrentBuild*) print -r -- 17763.1 ;;
  *LastBootUpTime*) [[ -e $T/rebooted ]] && print -r -- t1 || print -r -- t0 ;;
  *wu-result.json*Get-Content*|*Get-Content*wu-result.json*) print -r -- '{"ok":true,"found":0,"install":2,"rebootRequired":false,"pendingReboot":false,"titles":[]}' ;;
  *Get-Service*) print -r -- Running ;;
  *) exit 0 ;;
esac
EOF
# scp: records the call and succeeds; with "scp" in $T/hang it behaves like a real scp whose ssh child the guest keeps
# open: a child that inherits scp's output lives on (60 s) while scp itself never returns.
cat > $B/scp <<EOF
#!/bin/zsh
print -r -- "scp \$*" >> $T/calls
for o in ProxyCommand=none ProxyJump=none ControlMaster=no ControlPath=none; do [[ "\$*" == *"-o \$o"* ]] || print -r -- "scp \$o" >> $T/unpinned; done
[[ \$(cat $T/ssh-mode 2>/dev/null) == guest ]] || exit 255
[[ \$(cat $T/hang 2>/dev/null) == scp ]] && { sleep 60 & exec sleep 3600; }
exit 0
EOF
# perl: records each time limit the scripts set (perl -e '<alarm code>' <seconds> …), then runs the real perl.
cat > $B/perl <<EOF
#!/bin/zsh
[[ \$1 == -e && \$3 == <1-> ]] && print -r -- "\$3" >> $T/limits
exec /usr/bin/perl "\$@"
EOF
chmod +x $B/ssh $B/scp $B/perl
vmjson() {   # vmjson <name> <tags as JSON array>
  print -r -- "[{\"uuid\":\"$U\",\"name_label\":\"$1\",\"mainIpAddress\":\"192.0.2.30\",\"tags\":$2,\"power_state\":\"Running\"}]" > $T/vms.json
}
# run <script> <args…>: the output's last line in $last, all of it in $out, the exit code in $rc, the calls in $T/calls,
# the limits set in $T/limits, the seconds it took in $secs. A fresh guest each time (not rebooted).
run() {
  : > $T/calls; : > $T/limits; command rm -f $T/rebooted; local t0=$EPOCHSECONDS
  out=$(HOME=$T/home PATH=$B:/opt/homebrew/bin:/usr/bin:/bin zsh $S/$1 "${@:2}" 2>&1 < /dev/null); rc=$?; last=${out##*$'\n'}
  secs=$(( EPOCHSECONDS - t0 ))
}
zmodload zsh/datetime
print -r -- refuse > $T/ssh-mode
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

# --- F15: every guest command has a time limit; a command that never returns ends the run with PATCH_FAILED (snapshot
# kept once taken; none taken when the hang comes first), quickly with lowered limits; and the limits used on a full
# healthy run stay within the script's own --budget (call counts per kind no more than budget() assumes).
print -r -- guest > $T/ssh-mode; : > $T/hang
# Patch-OK record (2026-12-12): the default file under the run's HOME (the scratch home: never the real state folder).
OKF=$T/home/.local/share/vmh000-xcpng/patch-ok.jsonl
check "patch-ok: the refused runs above (PATCH_FAILED) wrote no patch-OK record" '[[ ! -e $OKF ]]'
vmjson lab-p '[]'
run patch-linux.sh lab-p --unattended --expect-uuid=$U
lim() { grep -cx "$1" $T/limits; }
check "F15 patch-linux.sh: a healthy dnf run with a reboot ends PATCH_OK and deletes its snapshot" '(( rc == 0 )) && [[ $last == "PATCH_OK lab-p $U kernel 6.1" ]] && grep -q "clean_reboot" $T/calls && grep -q "vm-snapshots/.* -X DELETE" $T/calls'
check "patch-ok patch-linux.sh: a PATCH_OK run appends ONE record {at (UTC, now), vm, uuid, kind linux} to the state folder's patch-ok.jsonl" '[[ $(wc -l < $OKF | tr -d " ") == 1 ]] && jq -e --arg u $U --arg y "$(date -u +%Y-%m-%d)" "(keys == [\"at\",\"kind\",\"uuid\",\"vm\"]) and .vm == \"lab-p\" and .uuid == \$u and .kind == \"linux\" and (.at | test(\"^\" + \$y + \"T[0-9:]{8}Z\$\"))" $OKF >/dev/null'
# A record that cannot be written (the file's folder is a plain file) only warns: exit 0 and PATCH_OK stays the last line.
print -r -- x > $T/notadir
PATCH_OK_FILE=$T/notadir/patch-ok.jsonl run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "patch-ok patch-linux.sh: an unwritable record file: still exit 0 with PATCH_OK last, one warning line, nothing written elsewhere" '(( rc == 0 )) && [[ $last == "PATCH_OK lab-p $U kernel 6.1" ]] && [[ $(grep -c "WARNING: could not append the patch-OK record" <<< "$out") == 1 ]] && [[ $(wc -l < $OKF | tr -d " ") == 1 ]]'
# The append itself failing (the record file is a folder: mkdir passes, the >> redirect fails) only warns, too.
PATCH_OK_FILE=$T/home run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "patch-ok patch-linux.sh: a failed append (the file is a folder): still exit 0 with PATCH_OK last, one warning line" '(( rc == 0 )) && [[ $last == "PATCH_OK lab-p $U kernel 6.1" ]] && [[ $(grep -c "WARNING: could not append the patch-OK record" <<< "$out") == 1 ]] && [[ $(wc -l < $OKF | tr -d " ") == 1 ]]'
PATCH_OK_FILE=$T/ok-override.jsonl run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "patch-ok patch-linux.sh: PATCH_OK_FILE redirects the record (the default file untouched)" '(( rc == 0 )) && [[ $(jq -r .vm $T/ok-override.jsonl) == lab-p && $(wc -l < $OKF | tr -d " ") == 1 ]]'
check "F15 patch-linux.sh: every guest command ran under a limit (one per ssh call)" '[[ $(grep -c "^ssh " $T/calls) == $(wc -l < $T/limits | tr -d " ") ]]'
check "F15 patch-linux.sh: the calls per kind stay within budget() (quick <= 18, dnf <= 3, upgrade <= 1, probes <= 60)" '(( $(lim 300) <= 18 && $(lim 900) <= 3 && $(lim 10800) == 1 && $(lim 30) <= 60 ))'
check "F15 patch-linux.sh: --budget is the documented worst case (28830 s)" '[[ $(zsh $S/patch-linux.sh --budget) == 28830 ]]'
print -r -- os-release > $T/hang
PATCH_T_SHORT=2 run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-linux.sh: a quick command that never returns: PATCH_FAILED (time limit), no snapshot, within seconds" '(( rc == 1 && secs < 20 )) && [[ $last == "PATCH_FAILED lab-p: a guest command did not finish within its time limit (2 s) (nothing was changed)" ]] && ! grep -q actions/snapshot $T/calls'
print -r -- upgrade > $T/hang
PATCH_T_UPGRADE=2 run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-linux.sh: an upgrade that never returns: PATCH_FAILED (time limit), snapshot kept (not deleted), no reboot" '(( rc == 1 && secs < 20 )) && [[ $last == "PATCH_FAILED lab-p: a guest command did not finish within its time limit (2 s) (the upgrade; snapshot "*" kept)" ]] && grep -q actions/snapshot $T/calls && ! grep -q -- "-X DELETE" $T/calls && ! grep -q clean_reboot $T/calls'
print -r -- needs-restarting > $T/hang
PATCH_T_DNF=2 run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-linux.sh: a stopped needs-restarting is not read as 'reboot needed': PATCH_FAILED, snapshot kept, no reboot" '(( rc == 1 )) && [[ $last == *"time limit (2 s) (asking whether a reboot is needed; snapshot "*" kept)" ]] && ! grep -q clean_reboot $T/calls && ! grep -q -- "-X DELETE" $T/calls'
print -r -- check-update > $T/hang
PATCH_T_DNF=2 run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-linux.sh: a check after the update that never returns fails the run, snapshot kept" '(( rc == 1 )) && [[ $last == "PATCH_FAILED lab-p: "*"did not finish within its time limit (2 s)"*"(snapshot "*" kept)" ]] && ! grep -q -- "-X DELETE" $T/calls'
: > $T/hang
# Arch: a stopped read of pacman.log ends as PATCH_FAILED before the news check (no network is reached: the news feed
# is fetched only after it).
touch $T/arch; print -r -- pacman.log > $T/hang
PATCH_T_SHORT=2 run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-linux.sh (Arch): a stopped read of the last upgrade time is PATCH_FAILED, not a news wait; nothing changed" '(( rc == 1 && secs < 20 )) && [[ $last == *"time limit (2 s) (reading the time of the last upgrade; nothing was changed)" ]] && ! grep -q actions/snapshot $T/calls'
command rm -f $T/arch; : > $T/hang

# Review of F20 (2026-12-02): guest text with real line breaks in a failure reason ends as ONE PATCH_FAILED line, so the
# script's last line can never be guest text posing as PATCH_OK: several "Agent Status" lines from azcmagent show, and
# an /etc/os-release ID of two lines.
touch $T/arc
run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F20 patch-linux.sh: several Agent Status lines: exit 1, last line PATCH_FAILED (snapshot kept), no line starts with PATCH_OK" '(( rc == 1 )) && [[ $last == "PATCH_FAILED lab-p: Azure Arc agent status '"'"'x?PATCH_OK lab-p "*"(snapshot "*" kept)" ]] && ! grep -q "^PATCH_OK" <<< "$out"'
command rm -f $T/arc; touch $T/idforge
run patch-linux.sh lab-p --unattended --expect-uuid=$U
check "F20 patch-linux.sh: a two-line os-release ID: exit 1, one PATCH_FAILED line, nothing changed, no line starts with PATCH_OK" '(( rc == 1 )) && [[ $last == "PATCH_FAILED lab-p: unsupported distribution '"'"'rocky?PATCH_OK lab-p "* ]] && ! grep -q "^PATCH_OK" <<< "$out" && ! grep -q actions/snapshot $T/calls'
command rm -f $T/idforge

check "patch-ok: the failed Linux runs above (time limits, forged guest lines) appended no record" '[[ $(wc -l < $OKF | tr -d " ") == 1 ]]'
# Windows: a healthy run without reboots (the Windows Update wait polls after 30 s, so this takes about a minute).
run patch-windows.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-windows.sh: a healthy run ends PATCH_OK and deletes its snapshot" '(( rc == 0 )) && [[ $last == "PATCH_OK lab-p $U build 17763.1" ]] && grep -q -- "-X DELETE" $T/calls'
check "patch-ok patch-windows.sh: a PATCH_OK run appends one record with kind windows" '[[ $(wc -l < $OKF | tr -d " ") == 2 ]] && [[ $(tail -1 $OKF | jq -r "[.vm, .uuid, .kind] | join(\" \")") == "lab-p $U windows" ]]'
check "F15 patch-windows.sh: every guest command and the copy ran under a limit" '[[ $(grep -c "^s[cs][hp] " $T/calls) == $(wc -l < $T/limits | tr -d " ") ]]'
check "F15 patch-windows.sh: the calls per kind stay within budget() (quick <= 12, copy <= 1, polls <= 3 x 360 + 240)" '(( $(lim 300) <= 12 && $(lim 600) == 1 && $(lim 30) <= 1320 ))'
check "F15 patch-windows.sh: --budget is the documented worst case (90600 s)" '[[ $(zsh $S/patch-windows.sh --budget) == 90600 ]]'
print -r -- Win32_ComputerSystemProduct > $T/hang
PATCH_T_SHORT=2 run patch-windows.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-windows.sh: a command that never returns before the snapshot: PATCH_FAILED, no snapshot, within seconds" '(( rc == 1 && secs < 20 )) && [[ $last == "PATCH_FAILED lab-p: could not read the system UUID"*"(exit 142)"* ]] && ! grep -q actions/snapshot $T/calls'
print -r -- scp > $T/hang
PATCH_T_COPY=2 run patch-windows.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-windows.sh: a copy that never returns, its ssh child kept open: PATCH_FAILED within seconds (the child does not hold the output), snapshot kept" '(( rc == 1 && secs < 20 )) && [[ $last == "PATCH_FAILED lab-p: copy wu-run.ps1 did not finish within 2 s (snapshot "*" kept)" ]] && ! grep -q -- "-X DELETE" $T/calls'
print -r -- Register-ScheduledTask > $T/hang
PATCH_T_SHORT=2 run patch-windows.sh lab-p --unattended --expect-uuid=$U
check "F15 patch-windows.sh: the update task registration never returns: PATCH_FAILED (time limit), snapshot kept" '(( rc == 1 && secs < 20 )) && [[ $last == *"time limit (2 s) (registering the update task; snapshot "*" kept)" ]] && grep -q actions/snapshot $T/calls && ! grep -q -- "-X DELETE" $T/calls'
: > $T/hang

check "patch-ok: the failed Windows runs above appended no record" '[[ $(wc -l < $OKF | tr -d " ") == 2 ]]'
check "every ssh and scp call of both scripts pins ProxyCommand/ProxyJump none, ControlMaster no, ControlPath none" '[[ ! -e $T/unpinned ]]'
# And those options do override a config that sets a jump host and a shared master (ssh -G only prints the settings).
printf 'Host *\n  ProxyJump jumphost\n  ControlMaster auto\n  ControlPath %s/cm-%%%%r\n' $T > $T/sshcfg
check "the pinned options override ProxyJump and ControlMaster from an ssh config (ssh -G)" '[[ -z $(/usr/bin/ssh -F $T/sshcfg -G -o ProxyCommand=none -o ProxyJump=none -o ControlMaster=no -o ControlPath=none x 2>/dev/null | grep -iE "^(proxyjump|proxycommand|controlpath) ") && $(/usr/bin/ssh -F $T/sshcfg -G -o ControlMaster=no -o ControlPath=none x 2>/dev/null | grep -i "^controlmaster ") == "controlmaster false" ]]'
print -r -- "patch-scripts-test: $pass passed, $fail failed"
(( fail == 0 ))
