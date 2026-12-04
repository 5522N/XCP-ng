#!/bin/zsh
# agent-access-win.zsh: the management agent's OWN account on a WINDOWS guest (phase 10 stage 6, 2026-12-04; owner's
# go-ahead "Yes, as planned"). Sourced by agent-access.sh install (it sets vm, uuid, ip, AKEY, here, xo()) for a VM
# tagged os:windows; not run on its own.
#
# On Windows every administrator's key lives in ONE shared file, __PROGRAMDATA__/ssh/administrators_authorized_keys
# ("Match Group administrators" in sshd_config). The owner's existing Administrator route depends on it, so a bad edit
# would lock that route out. The safeguards, in order:
#   1. a snapshot of the VM through XO (as on Linux);
#   2. a byte copy of the keys file next to it (<file>.vmh-bak-<stamp>);
#   3. a DEAD-MAN rollback: a scheduled task, running as SYSTEM 5 minutes later, that writes the copy's bytes back over
#      the file (writing INTO the existing file keeps its strict ACL; a copied file would inherit a looser one, and sshd
#      ignores a keys file other users can write). It is cancelled only after this Mac has proved, over NEW connections,
#      that the Administrator login still works AND the agent's gate answers. Any failure after the edit leaves the task
#      in place: the file restores itself, with no console needed;
#   4. the edit rewrites the file's bytes in place (ASCII/UTF-8, CR LF), keeping every other line, and replaces an older
#      line for the same agent key (a re-install after site.conf gains SITE_MAC_ADDR).
# What it installs: local user vmh-agent (member of Administrators; a random password made and dropped on the guest,
# never seen; password logins are off in sshd), C:\ProgramData\vmh-agent\ (gate.ps1, work\, run\; SYSTEM and
# Administrators only), the event source "vmh-agent" in the Application log, and the key line with the forced command.
# Then it tags the VM vmh-agent and deletes the snapshot. Last line AGENT_ACCESS_OK / AGENT_ACCESS_FAILED.
GATE_PS=$here/../guest/vmh-agent-gate.ps1
[[ -r $GATE_PS ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: gate script missing: $GATE_PS"; exit 1; }
[[ -r $AKEY.pub ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: no agent key $AKEY.pub (run: agent-access.sh key)"; exit 1; }
KHW=(-o UserKnownHostsFile=$HOME/.ssh/known_hosts_vmh000)
SSHO=(-o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=10 -o StrictHostKeyChecking=yes $KHW)
A=(ssh $SSHO -i ~/.ssh/vmh000_xcpng_ed25519 Administrator@$ip 'powershell -NoProfile -NonInteractive -Command -')
G=(ssh $SSHO -o IdentitiesOnly=yes -i $AKEY vmh-agent@$ip)
# The key line: the forced command runs the gate; from= once the Mac's address is reserved (site.conf SITE_MAC_ADDR).
# sshd's DefaultShell here is Windows PowerShell, so sshd runs the forced command inside `powershell -c "…"`, and that
# wrapper reports exit 1 for ANY failed native command (seen live 2026-12-04 16:49: the gate logged exit=7, ssh saw 1):
# "; exit $LASTEXITCODE" hands the gate's own exit code through.
fc='powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\ProgramData\vmh-agent\gate.ps1; exit $LASTEXITCODE'
opts="restrict,command=\"$fc\""
[[ -n ${SITE_MAC_ADDR:-} ]] && opts="restrict,from=\"$SITE_MAC_ADDR\",command=\"$fc\""
pub=$(<$AKEY.pub); blob=${${(s: :)pub}[2]}
[[ $blob =~ '^[A-Za-z0-9+/]{40,}={0,2}$' ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the agent key file is not an OpenSSH public key"; exit 1; }
k64=$(print -rn -- "$opts $pub" | base64 | tr -d '\n'); b64=$(print -rn -- $blob | base64 | tr -d '\n'); g64=$(base64 < $GATE_PS | tr -d '\n')

# 0. The Administrator route must work BEFORE anything is changed.
[[ $(print -r -- '"ADMIN_OK"' | $A 2>&1 | tr -d '\r') == *ADMIN_OK* ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the Administrator route does not answer: nothing done"; exit 1; }
snapid=$(xo "vms/$uuid/actions/snapshot?sync=true" -X POST -H 'Content-Type: application/json' -d "$(jq -cn --arg n "pre agent-access $(date +%F)" '{name_label: $n}')" | jq -r 'if type == "object" then .id else . end' | sed 's#.*/##')
[[ $snapid =~ '^[0-9a-f-]{36}$' ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: snapshot failed: nothing done"; exit 1; }
print -r -- "$(date +%T) $vm: snapshot $snapid"

# 1-4. The guest steps. powershell -Command - runs stdin LINE BY LINE and carries on after a line that fails, even under
# $ErrorActionPreference = 'Stop' (checked live 2026-12-04: a throw, then the next line still ran). So the payload is sent
# as ONE script block (base64 of its UTF-8 text, on one line; a 15 KB line arrived whole in the same test): inside the
# block the first error ends everything after it. Placeholders filled below.
payload=$(cat <<'PSEOF'
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$base = 'C:\ProgramData\vmh-agent'; $keys = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'; $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
New-Item -ItemType Directory -Force -Path $base, (Join-Path $base 'work'), (Join-Path $base 'run') | Out-Null
$null = icacls $base /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'; if ($LASTEXITCODE -ne 0) { throw 'icacls failed on the gate folder' }
[IO.File]::WriteAllBytes((Join-Path $base 'gate.ps1'), [Convert]::FromBase64String('__G64__'))
if (-not [Diagnostics.EventLog]::SourceExists('vmh-agent')) { New-EventLog -LogName Application -Source 'vmh-agent' }
if (-not (Get-LocalUser -Name 'vmh-agent' -ErrorAction SilentlyContinue)) { $rb = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($rb); $pw = ConvertTo-SecureString ([Convert]::ToBase64String($rb) + 'aA1!') -AsPlainText -Force; New-LocalUser -Name 'vmh-agent' -Password $pw -PasswordNeverExpires -AccountNeverExpires -Description 'management agent: key login via its gate only' | Out-Null; $pw = $null; $rb = $null }
if (-not (Get-LocalGroupMember -Group Administrators -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*\vmh-agent' })) { Add-LocalGroupMember -Group Administrators -Member 'vmh-agent' }
$line = [Text.Encoding]::ASCII.GetString([Convert]::FromBase64String('__K64__')); $blob = [Text.Encoding]::ASCII.GetString([Convert]::FromBase64String('__B64__'))
$bak = "$keys.vmh-bak-$stamp"; [IO.File]::WriteAllBytes($bak, [IO.File]::ReadAllBytes($keys))
$restore = "[IO.File]::WriteAllBytes('$keys', [IO.File]::ReadAllBytes('$bak'))"; $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($restore))
Register-ScheduledTask -TaskName 'vmh-agent-keys-rollback' -Action (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -EncodedCommand $enc") -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5)) -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
if (-not (Test-Path -LiteralPath $bak) -or -not (Get-ScheduledTask -TaskName 'vmh-agent-keys-rollback' -ErrorAction SilentlyContinue)) { throw 'no backup or no rollback task: the keys file was not touched' }
$kept = @([IO.File]::ReadAllText($keys) -split "`r?`n" | Where-Object { $_.Trim() -ne '' -and $_ -notlike "*$blob*" })
[IO.File]::WriteAllText($keys, ((@($kept) + $line) -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding($false)))
"AGENT_ACCOUNT_DONE lines=$(@($kept).Count + 1) backup=$bak"
PSEOF
)
payload=${payload//__G64__/$g64}; payload=${payload//__K64__/$k64}; payload=${payload//__B64__/$b64}
pb=$(print -r -- $payload | base64 | tr -d '\n')
out=$(print -r -- "\$ErrorActionPreference = 'Stop'; & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$pb'))))" | $A 2>&1 | tr -d '\r')
if [[ $out != *AGENT_ACCOUNT_DONE* ]]; then
  # Did the edit happen? The task exists only if the steps reached it: then the file restores itself in 5 min.
  print -r -- "AGENT_ACCESS_FAILED $vm: the guest steps stopped (snapshot $snapid kept; if the keys file was already changed, the rollback task restores it within 5 min): ${${out//[[:cntrl:]]/?}[1,300]}"; exit 1
fi
dl=(${(M)${(f)out}:#AGENT_ACCOUNT_DONE*}); print -r -- "$(date +%T) $vm: ${dl[1]}"
fail() { print -r -- "AGENT_ACCESS_FAILED $vm: $* (snapshot $snapid kept; the keys file RESTORES ITSELF within 5 min of the edit: the rollback task was not cancelled)"; exit 1; }

# Proofs over NEW connections. a) the owner's Administrator route still works.
[[ $(print -r -- '"ADMIN_OK"' | $A 2>&1 | tr -d '\r') == *ADMIN_OK* ]] || fail "the Administrator route no longer answers"
# b) the gate answers as the agent's account and logs the probe's exact hash (the hash of the bytes sent, LF included).
ref=probe-$(date +%s)
probe='[Environment]::UserName'
who=$(print -r -- $probe | $G "run-root $ref" 2>&1 | tr -d '\r'); wl=("${(@f)who}")
[[ ${wl[-1]} == vmh-agent ]] || fail "the gate did not answer as vmh-agent ('${${who//[[:cntrl:]]/?}[1,200]}')"
want=$(print -r -- $probe | shasum -a 256 | cut -d' ' -f1)
ev=$(print -r -- "Get-EventLog -LogName Application -Source vmh-agent -Newest 20 | Where-Object { \$_.EventID -eq 1000 -and \$_.Message -like 'ref=$ref *' } | ForEach-Object { \$_.Message }" | $A 2>&1 | tr -d '\r')
[[ $ev == *"sha256=$want"* ]] || fail "the event log does not show the probe $ref with the hash of what was sent ($want)"
# c) through sshd and Windows PowerShell 5.1 (which the offline pwsh test cannot show): a payload that writes to stderr
# and ends "exit 7" comes back with exit code 7, and the gate logs event 1002 exit=7.
ref7=probe7-$(date +%s)
print -r -- "[Console]::Error.WriteLine('PROBE_STDERR'); exit 7" | $G "run-root $ref7" >/dev/null 2>&1; rc7=$?
(( rc7 == 7 )) || fail "the gate did not return the payload's exit code (7; got $rc7)"
ev7=$(print -r -- "Get-EventLog -LogName Application -Source vmh-agent -Newest 20 | Where-Object { \$_.EventID -eq 1002 -and \$_.Message -eq 'ref=$ref7 exit=7' } | Measure-Object | ForEach-Object { 'N=' + \$_.Count }" | $A 2>&1 | tr -d '\r')
[[ $ev7 == *N=1* ]] || fail "the event log does not show exit=7 for $ref7 ('${${ev7//[[:cntrl:]]/?}[1,120]}')"
# d) the agent's key runs nothing but the gate.
other=$(print -r -- '' | $G "whoami" 2>&1 | tr -d '\r')
[[ $other == *refused* ]] || fail "the agent's key ran a request that is not the gate's ('${${other//[[:cntrl:]]/?}[1,200]}')"
# All proven: cancel the rollback (the Administrator route, again over a new connection).
[[ $(print -r -- "Unregister-ScheduledTask -TaskName 'vmh-agent-keys-rollback' -Confirm:\$false; 'ROLLBACK_CANCELLED'" | $A 2>&1 | tr -d '\r') == *ROLLBACK_CANCELLED* ]] || fail "could not cancel the rollback task (it will restore the keys file: re-run the install)"
# Proven again AFTER the cancel: had the task fired just before it, the keys file is back to the old one and the agent's
# line is gone (then re-run the install).
[[ $(print -r -- '"ADMIN_OK"' | $A 2>&1 | tr -d '\r') == *ADMIN_OK* ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the Administrator route does not answer after the cancel (snapshot $snapid kept): use the console"; exit 1; }
who2=$(print -r -- $probe | $G "run-root probe2-$(date +%s)" 2>&1 | tr -d '\r'); wl2=("${(@f)who2}")
[[ ${wl2[-1]} == vmh-agent ]] || { print -r -- "AGENT_ACCESS_FAILED $vm: the gate no longer answers after the cancel (the rollback may have fired first: re-run the install; snapshot $snapid kept)"; exit 1; }
print -r -- "$(date +%T) $vm: Administrator route, gate (hash $want logged), exit code, refusal proven; rollback cancelled; both routes proven again"
ssh -o BatchMode=yes -o LogLevel=ERROR -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0 "xe vm-param-add uuid=$uuid param-name=tags param-key=vmh-agent" || { print -r -- "AGENT_ACCESS_FAILED $vm: could not tag it vmh-agent (snapshot $snapid kept; the keys change stands)"; exit 1; }
xo "vm-snapshots/$snapid" -X DELETE -o /dev/null && print -r -- "$(date +%T) $vm: snapshot deleted"
print -r -- "AGENT_ACCESS_OK $vm (Windows: Administrator route kept, gate answers as vmh-agent and logs to the Application event log, other requests refused; tagged vmh-agent)"
exit 0
