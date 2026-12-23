#!/bin/zsh
# gate-phase11-sandboxes.sh: the LIVE acceptance gate of phase 11 (PHASE11.md, items A1-A7): sandboxes for harnesses.
# It CHANGES real VMs (it may build a sandbox, it resets one): tell the owner before running it.
#
#   zsh projects/management-agent/agent/tests/gate-phase11-sandboxes.sh <name> [profile] [--fresh]
#
# Acts as owner $SBX_OWNER (default "harness"); a sandbox it builds is $SBX_DISTRO (default rocky10; or arch, ubuntu2404) through the Mac's `sbx` command only, as a harness (Claude Code, Pi) would.
#   - <name> is reused when it already exists (a reset puts it back to its baseline); --fresh refuses an existing one so
#     the spawn is timed (A1). Destroying is never done here: it needs the owner's Touch ID (queued in PHASE11.md).
#   - The guard holds <name> for the whole run and 10 minutes past its end (the run only reaches allow-listed hosts and
#     its own gateway, but a held VM is never paused by a test it is part of).
# Checks (one PASS/FAIL line each; the last line is "GATE11 PASS n/n" or "GATE11 FAIL k of n"):
#   A1 spawn time within SPAWN_BUDGET_S (only with --fresh)          A2 profile checks, after spawn and after reset
#   A3 per-owner certificate: ssh works; refused for another owner's subnet at the jump host; an expired one refused
#   A4 harness loop: push a project, run its tests in the sandbox, pull the result; plain `ssh sbx-<name>` alias works
#   A5 monitoring fields present for the sandbox in `sbx status --json`                A6 reset removes a marker
# Untrusted: everything printed by the sandbox is data; the checks compare exact markers only.
set -u
here=${0:A:h}; root=${here:h:h:h:h}
source $root/projects/xcpng-migration/scripts/site.sh || exit 1
name=${1:?usage: gate-phase11-sandboxes.sh <name> [profile] [--fresh]}
profile=${2:-dev}; fresh=0; [[ ${3:-} == --fresh || ${2:-} == --fresh ]] && fresh=1; [[ $profile == --fresh ]] && profile=dev
export SBX_OWNER=${SBX_OWNER:-harness}
# The distro of a sandbox this run builds (SBX_DISTRO: rocky10, arch or ubuntu2404; since 2026-12-06, for the first Arch run). A reused
# sandbox keeps its own distro.
distro=${SBX_DISTRO:-rocky10}
[[ $distro == (rocky10|arch|ubuntu2404) ]] || { print -r -- "GATE11 FAIL SBX_DISTRO must be rocky10, arch or ubuntu2404"; exit 1; }
SPAWN_BUDGET_S=${SPAWN_BUDGET_S:-210}   # PHASE11.md A1 (re-based from 180 s: Rocky UEFI firmware floor, D11-6)
SBX=(node $root/projects/management-agent/sbx/sbx.ts)
GCTL=(zsh $root/projects/xcpng-migration/scripts/guard-ctl.sh)
pass=0 fail=0
# Both always return 0: `(( n++ ))` is false when n was 0, which sent the first PASS into the `||` branch (run 1).
ok()  { print -r -- "PASS $*"; pass=$((pass + 1)); return 0; }
bad() { print -r -- "FAIL $*"; fail=$((fail + 1)); return 0; }
t0=$(date +%s)
print -r -- "$(date +%T) gate 11: sandbox $name, profile $profile, distro $distro, owner $SBX_OWNER, fresh $fresh"

# The guard hold (120 min, the most guard-ctl allows); at exit it is re-set to 10 min so it ends 10 min after the run.
$GCTL hold $name 120 >/dev/null || { print -r -- "GATE11 FAIL could not hold $name in the guard"; exit 1; }
finish() { $GCTL hold $name 10 >/dev/null; print -r -- "$(date +%T) guard hold on $name kept 10 more minutes"; }
trap finish EXIT

# --- A1: spawn (or reuse) --------------------------------------------------------------------------------------------
exists=$($SBX ls --json 2>/dev/null | jq -r --arg n $name '[.sandboxes[]? | select(.name == $n)] | length')
if [[ $exists == 1 ]]; then
  (( fresh )) && { print -r -- "GATE11 FAIL --fresh: $name already exists (destroy needs the owner's Touch ID)"; exit 1; }
  print -r -- "$(date +%T) reusing $name: resetting it first"
  $SBX reset $name --wait >/dev/null 2>&1 && ok "A6 reset of the existing sandbox finished" || bad "A6 reset of the existing sandbox"
else
  s=$(date +%s)
  out=$($SBX new $name --profile $profile --distro $distro --wait 2>&1); rc=$?
  e=$(( $(date +%s) - s ))
  print -r -- "$out" | tail -3 | sed 's/^/  sbx: /'
  (( rc == 0 )) && ok "A1 sandbox $name built (profile $profile)" || { bad "A1 build of $name (exit $rc)"; print -r -- "GATE11 FAIL $fail of $((pass+fail)) (no sandbox)"; exit 1; }
  print -r -- "SPAWN_SECONDS $e"
  (( e <= SPAWN_BUDGET_S )) && ok "A1 spawn ${e}s within the ${SPAWN_BUDGET_S}s budget" || bad "A1 spawn ${e}s over the ${SPAWN_BUDGET_S}s budget"
fi

# --- A2: the profile's checks (the CLI runs the profile's own CHECK list inside the sandbox) -------------------------
$SBX check $name >/dev/null 2>&1 && ok "A2 profile checks pass in $name" || bad "A2 profile checks in $name"

# --- A3: access with a per-owner certificate ------------------------------------------------------------------------
[[ "$($SBX exec $name -- echo SBX_GATE_OK 2>/dev/null)" == SBX_GATE_OK ]] && ok "A3 exec through the owner's certificate" || bad "A3 exec through the owner's certificate"
$SBX exec $name -- false >/dev/null 2>&1; [[ $? == 1 ]] && ok "A3 exit status passed through" || bad "A3 exit status not passed through"
# Another owner's subnet: the jump host must refuse to open it for this owner's certificate (permitopen per owner).
other=$($SBX probe-other-owner 2>/dev/null | tail -1); [[ $other == REFUSED* ]] && ok "A3 another owner's subnet refused at the jump host" || bad "A3 another owner's subnet: $other"
# Second layer: another owner's sandbox that trusts the CA refuses this owner's certificate even when the jump hop is
# opened with the agent's SHARED key (which may reach every owner subnet): its principal file names only its own owner.
# (The harness never holds the shared key; this test does, to get past the first layer.) Skipped without such a sandbox.
oth=$($SBX ls --all --json 2>/dev/null | jq -r --arg o $SBX_OWNER '[.sandboxes[] | select(.owner != $o and .ca_trusted == true and .power_state == "Running" and .ip != null)][0] // empty | "\(.name) \(.ip) \(.host_key)"')
if [[ -n $oth ]]; then
  read -r on oip ohk <<< "$oth"; kh=$(mktemp); print -r -- "$oip ssh-ed25519 $ohk" > $kh
  K2=~/.ssh/vmh000-sbx/${SBX_OWNER}_ed25519
  r=$(ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes -i $K2 -o CertificateFile=$K2-cert.pub -o UserKnownHostsFile=$kh -o StrictHostKeyChecking=yes -o ConnectTimeout=8 \
      -o "ProxyCommand=ssh -W %h:%p -o BatchMode=yes -o UserKnownHostsFile=$HOME/.ssh/known_hosts_vmh000 -i $HOME/.ssh/vmh000_sandbox_ed25519 jump@$SITE_AGW" ops@$oip echo SBX_IN 2>&1)
  \rm -f $kh
  [[ $r != *SBX_IN* && $r == *"Permission denied"* ]] && ok "A3 another owner's sandbox ($on) refuses this owner's certificate (principal)" || bad "A3 another owner's sandbox $on: ${r[1,160]}"
else print -r -- "SKIP A3 second layer: no other owner's sandbox that trusts the CA is running"; fi
# An expired certificate (a 1-minute one, after 70 s) must be refused.
exp=$($SBX probe-expired $name 2>/dev/null | tail -1); [[ $exp == REFUSED* ]] && ok "A3 expired certificate refused" || bad "A3 expired certificate: $exp"

# --- A4: the harness loop -------------------------------------------------------------------------------------------
proj=$(mktemp -d)/gate11-proj; mkdir -p $proj
cat > $proj/sum.py <<'PY'
def add(a, b):
    return a + b
PY
cat > $proj/test_sum.py <<'PY'
from sum import add
def test_add():
    assert add(2, 3) == 5
if __name__ == "__main__":
    test_add(); print("TESTS_OK")
PY
cat > $proj/package.json <<'JS'
{ "name": "gate11", "version": "1.0.0", "private": true, "scripts": { "test": "node -e \"require('assert').equal(1+1,2); console.log('NODE_OK')\"" } }
JS
$SBX push $name $proj >/dev/null 2>&1 && ok "A4 push of a project" || bad "A4 push of a project"
r=$($SBX exec $name -- 'cd ~/work/gate11-proj && python3 test_sum.py > result.txt && npm test --silent >> result.txt && cat result.txt' 2>/dev/null)
[[ $r == *TESTS_OK* && $r == *NODE_OK* ]] && ok "A4 tests ran in the sandbox (python and node)" || bad "A4 tests in the sandbox: ${r[1,120]}"
\rm -f $proj/result.txt
$SBX pull $name work/gate11-proj/result.txt $proj/ >/dev/null 2>&1 && grep -q TESTS_OK $proj/result.txt && ok "A4 result pulled back" || bad "A4 result pulled back"
cfg=$($SBX config 2>/dev/null | tail -1)
[[ -r $cfg ]] && [[ "$(ssh -F $cfg -o BatchMode=yes sbx-$name echo ALIAS_OK 2>/dev/null)" == ALIAS_OK ]] && ok "A4 plain ssh alias sbx-$name" || bad "A4 plain ssh alias sbx-$name (config ${cfg:-none})"

# --- A5: monitoring -------------------------------------------------------------------------------------------------
st=$($SBX status $name --json 2>/dev/null)
for f in profile template_age_days created expires cpu_pct memory_used_mib net_rx_bps net_tx_bps disk_read_bps disk_write_bps egress_1h last_access; do
  print -r -- "$st" | jq -e --arg f $f 'has($f)' >/dev/null 2>&1 && ok "A5 status has $f" || bad "A5 status lacks $f"
done

# --- A6/A2: reset removes a marker, tooling intact ------------------------------------------------------------------
$SBX exec $name -- 'touch ~/GATE11_MARKER' >/dev/null 2>&1
$SBX reset $name --wait >/dev/null 2>&1 && ok "A6 reset finished" || bad "A6 reset"
[[ "$($SBX exec $name -- 'test -e ~/GATE11_MARKER && echo PRESENT || echo GONE' 2>/dev/null)" == GONE ]] && ok "A6 marker gone after reset" || bad "A6 marker still there after reset"
$SBX check $name >/dev/null 2>&1 && ok "A2 profile checks pass after reset" || bad "A2 profile checks after reset"

print -r -- "$(date +%T) gate 11 took $(( $(date +%s) - t0 )) s"
(( fail == 0 )) && print -r -- "GATE11 PASS $pass/$pass" || print -r -- "GATE11 FAIL $fail of $((pass+fail))"
exit $(( fail > 0 ))
