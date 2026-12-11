#!/bin/zsh
# firmware-apply-exittest.sh: firmware-apply.sh's stop and unexpected-exit paths around the host reboot (review M8 of
# the host-cycle library, Task 1 fix round 1), which firmware-apply-stubtest.sh does not reach:
#   - TERM while the host reboots: noted, never acted on mid-reboot, no guest started before dom0 is back;
#   - an unexpected exit after the guests went down: the EXIT trap starts them again, "aborted" final line;
#   - an unexpected exit just after host-reboot was sent: the EXIT trap starts NO guest (the host-down guard,
#     `rebooting`, now a library global, is still read correctly), "aborted … guests NOT started".
#
# It reuses firmware-apply-stubtest.sh's fixture WITHOUT copying it: the stubtest's text up to its first case (marker
# "# A. exit 1:") is run as this test's set-up, so the fake host, stubs and shims stay one definition. The unexpected
# exits are injected into the temporary COPY of firmware-apply.sh only (an `exit 3` behind a flag file), at two fixed
# points; the tracked script is not changed. A TERM is sent by an ssh wrapper to the job (ssh's grandparent: ssh <- lim
# <- firmware-apply.sh) when host-reboot is called.
# (No "! cmd" lines: under zsh -n a negated pipeline leaves status 1, so the parse check would report a false failure.)
# Usage: zsh firmware-apply-exittest.sh     (PASS/FAIL per check; exit status = number of failures)
set -u
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
src=$here/firmware-apply-stubtest.sh
grep -q '^# A\. exit 1:' $src || { print -r -- "FAIL  fixture marker not found in firmware-apply-stubtest.sh"; exit 1; }
# The fixture text: everything before the first case, with `here` pointing at this folder (not the temporary file).
fx=$(mktemp "${TMPDIR:-/tmp}/fwapply-exit-fixture.XXXXXX") || exit 1
sed -e '/^# A\. exit 1:/,$d' -e "s|^here=\${0:A:h}\$|here=${(q)here}|" $src > $fx
source $fx
command rm -f -- $fx
# (the fixture set its own EXIT trap that removes its temporary tree $t)

# Inject the two unexpected exits into the copy. Each sed must change the copy exactly once.
F=$X/scripts/firmware-apply.sh
inj() {   # inj <sed address pattern> <a|i> <flag>
  local before=$(cksum < $F)
  sed -i '' -e "/$1/$2\\
  [[ -e \$FWT_STATE/$3 ]] && exit 3   # exittest injection
" $F
  [[ $(cksum < $F) != $before && $(grep -c "FWT_STATE/$3 ]]" $F) == 1 ]]
}
inj 'undo_and_fail stopped "stop requested before the flash; nothing was flashed"$' i abort-flash &&
  ok "injection: unexpected exit after the guests went down (before the flash)" || bad "injection abort-flash failed"
inj '^    cycle_host_reboot_send$' a abort-reboot &&
  ok "injection: unexpected exit just after host-reboot was sent" || bad "injection abort-reboot failed"
zsh -n $F && ok "zsh -n of the injected copy" || bad "the injected copy does not parse"

# ssh wrapper: TERM to the job when host-reboot is sent (flag termreboot), then the fixture's own shim
command mv -f $B/ssh $B/ssh-fixture
print -r -- '#!/bin/zsh
if [[ ${@[-1]} == *host-reboot* && -e $FWT_STATE/termreboot ]]; then
  j=$(ps -o ppid= -p $PPID); j=${j//[^0-9]/}
  [[ $(ps -o command= -p $j) == *firmware-apply.sh* ]] && kill -TERM $j && print -r -- "TERM sent to the job" >> $FWT_STATE/calls
fi
exec ${0:h}/ssh-fixture "$@"' > $B/ssh
chmod +x $B/ssh

# C1. TERM during the reboot: the cycle is past the point of no return, so it finishes; no guest is
# started before dom0 answers with its new boot id
run_scn test-h240-9.99 rc=1 termreboot
r=$(first_line_no "host-reboot") s=$(first_line_no "xe vm-start")
nb=$(print -r -- "$calls" | sed -n "$((r+1)),\$p" | grep -nF "'bootid'" | head -1 | cut -d: -f1)
# (The trap's own "stop requested" line is not asserted: TRAPTERM runs when the ssh call returns, still inside that
# call's >/dev/null redirection, so the line is lost there. Unchanged from before the library; recorded in the report.)
has "TERM sent to the job" && ok "TERM during the reboot: the job received TERM as host-reboot was sent" || bad "TERM reboot: no TERM sent: ${calls//$'\n'/ | }"
[[ -n $nb ]] && (( s > r + nb )) && ok "TERM during the reboot: no guest started before dom0's new boot id was read" || bad "TERM reboot: start order r=$r bootid+$nb start=$s"
[[ $last == FIRMWARE_OK\ * || $last == FIRMWARE_FAILED\ * ]] && ok "TERM during the reboot: a final line is the last line ($last)" || bad "TERM reboot: last '$last'"
ap_restored && ok "TERM during the reboot: autopilot restored" || bad "TERM reboot: autopilot not restored"

# C2. unexpected exit after the guests went down: aborted, guests started again (XO first), autopilot restored
run_scn test-h240-9.99 rc=1 abort-flash
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 aborted: the script stopped unexpectedly (exit 3); guests started again" ]] &&
  ok "abort after guests down: FIRMWARE_FAILED aborted …; guests started again" || bad "abort-flash: rc $rc last '$last'"
x=$(first_line_no "xe vm-start uuid=$XO") g=$(first_line_no "xe vm-start uuid=$AGW") a=$(first_line_no "xe vm-start uuid=$GA")
inst=0; has "'install'" && inst=1
(( x > 0 && x < g && g < a && inst == 0 )) && ok "abort after guests down: XO, then the gateway, then the rest started; nothing flashed" || bad "abort-flash: x=$x g=$g a=$a"
ap_restored && ok "abort after guests down: autopilot restored" || bad "abort-flash: autopilot not restored"

# C3. unexpected exit just after host-reboot was sent: aborted, NO guest started (the host is rebooting)
run_scn test-h240-9.99 rc=1 abort-reboot
[[ $rc == 1 && $last == "FIRMWARE_FAILED test-h240-9.99 aborted: the script stopped unexpectedly (exit 3); firmware may be applied; guests NOT started (the host was rebooting)" ]] &&
  ok "abort after host-reboot: FIRMWARE_FAILED aborted …; guests NOT started (the host was rebooting)" || bad "abort-reboot: rc $rc last '$last'"
has "xe vm-start" && bad "abort-reboot: a guest was started" || ok "abort after host-reboot: no guest started"
ap_restored && ok "abort after host-reboot: autopilot restored" || bad "abort-reboot: autopilot not restored"

print -r -- "$((n-fails))/$n passed"
exit $fails
