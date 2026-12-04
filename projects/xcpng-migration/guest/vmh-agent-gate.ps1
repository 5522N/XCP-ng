# vmh-agent-gate.ps1: the forced command of the management agent's key on a WINDOWS guest (phase 10 stage 6, 2026-12-04;
# the Linux twin is guest/vmh-agent-gate). Installed as C:\ProgramData\vmh-agent\gate.ps1 by scripts/agent-access.sh
# (folder readable and writable by SYSTEM and Administrators only). The key's line in the shared
# __PROGRAMDATA__/ssh/administrators_authorized_keys is
#   restrict,command="powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\ProgramData\vmh-agent\gate.ps1; exit $LASTEXITCODE" ssh-ed25519 …
# (sshd runs a forced command inside its DefaultShell, here powershell -c, which would turn every non-zero exit into 1)
# so whatever the client asks for, sshd runs THIS script with the request in SSH_ORIGINAL_COMMAND. The only requests:
#   run-root <ref> [<dir>]   run the PowerShell script on stdin in <dir> (default C:\ProgramData\vmh-agent\work)
#   run-user <ref> [<dir>]   the same (on Windows the agent's account IS an administrator: there is no lesser user)
# <ref> names the work (the broker's plan id, or probe-<id>): 1-64 of [A-Za-z0-9._:-]. <dir> is a drive path without
# spaces or quotes (the request is split on spaces).
#
# Before anything runs, the WHOLE stdin is read as raw bytes (at most 1 MiB) and the Application event log gets, from
# source "vmh-agent": event 1000 (who: the client address; the ref, the payload's size and SHA-256 of the raw bytes, the
# same hash vm-guest-op.sh computes on the Mac), event 1001 (the payload itself, up to 8 KiB, control characters shown
# as ?), and after the run event 1002 (the exit code). A refused request is event 1003 (warning). The payload then runs
# in a NEW powershell.exe with an empty stdin, so no line of it can read (and swallow) the lines after it.
#
# Honest limit: tamper-EVIDENT, not tamper-proof. The account is an administrator, so a payload could change this file or
# clear the log afterwards; the broker's own record on the Mac is the one the guest cannot reach.
#
# Windows PowerShell 5.1. Offline tests run it under pwsh on the Mac ($IsMacOS): events then go to a file in
# $env:VMH_GATE_TEST_DIR and the payload runs in pwsh. $IsMacOS does not exist in Windows PowerShell, so on the guest
# this is always the real path. The SSH client cannot set the variable (the key is "restrict"; sshd does not accept
# environment from clients).
$ErrorActionPreference = 'Stop'
$Source = 'vmh-agent'
$TestMode = ($IsMacOS -eq $true)
$Base = if ($TestMode) { [string]$env:VMH_GATE_TEST_DIR } else { 'C:\ProgramData\vmh-agent' }
$MaxBytes = 1048576

function Write-GateEvent([int]$Id, [string]$Level, [string]$Text) {
    if ($TestMode) { Add-Content -LiteralPath (Join-Path $Base 'events.log') -Value "$Id $Level $Text"; return }
    Write-EventLog -LogName Application -Source $Source -EventId $Id -EntryType $Level -Message $Text
}
# Text from the request or the payload, safe for one log line: control characters (but line feeds where allowed) as "?".
function Get-Printable([string]$Text, [bool]$KeepLines) {
    if ($KeepLines) { return ($Text -replace "`r`n", "`n" -replace '[\x00-\x09\x0b-\x1f\x7f]', '?') }
    return ($Text -replace '[\x00-\x1f\x7f]', '?')
}
function Stop-Refused([string]$Why) {
    try { Write-GateEvent 1003 'Warning' ('refused: ' + (Get-Printable $Why $false)) } catch { }
    [Console]::Error.WriteLine('vmh-agent-gate: refused: ' + (Get-Printable $Why $false))
    exit 126
}

# --- the request ---------------------------------------------------------------------------------------------------
$req = [string]$env:SSH_ORIGINAL_COMMAND
$words = @($req.Trim() -split ' +' | Where-Object { $_ -ne '' })
if ($words.Count -gt 3) { Stop-Refused 'too many words in the request' }
$verb = if ($words.Count -ge 1) { $words[0] } else { '' }
if ($verb -ne 'run-root' -and $verb -ne 'run-user') { Stop-Refused ("unknown request '" + $verb + "'") }
$ref = if ($words.Count -ge 2) { $words[1] } else { '' }
if ($ref -cnotmatch '^[A-Za-z0-9._:-]{1,64}$') { Stop-Refused 'bad reference' }
$dir = if ($words.Count -ge 3) { $words[2] } else { Join-Path $Base 'work' }
if (-not $TestMode -and $dir -notmatch '^[A-Za-z]:\\[^"*?<>|\x00-\x1f]{0,300}$') { Stop-Refused ('bad directory (ref ' + $ref + ')') }

# --- the payload: all of stdin, raw bytes, at most 1 MiB --------------------------------------------------------------
$in = [Console]::OpenStandardInput()
$ms = New-Object System.IO.MemoryStream
$buf = New-Object byte[] 65536
while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
    $ms.Write($buf, 0, $n)
    if ($ms.Length -gt $MaxBytes) { Stop-Refused ('payload over 1 MiB (ref ' + $ref + ')') }
}
$bytes = $ms.ToArray()
$sha = [System.Security.Cryptography.SHA256]::Create()
$sum = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
$from = ([string]$env:SSH_CLIENT -split ' ')[0]
if (-not $from) { $from = '?' }
Write-GateEvent 1000 'Information' ("ref=$ref verb=$verb dir=$dir bytes=$($bytes.Length) sha256=$sum from=$from")
$shown = [Text.Encoding]::UTF8.GetString($bytes, 0, [Math]::Min($bytes.Length, 8192))
$note = if ($bytes.Length -gt 8192) { "`n[payload cut in the log at 8 KiB of $($bytes.Length) bytes; sha256 in event 1000 covers all of it]" } else { '' }
Write-GateEvent 1001 'Information' ("ref=$ref |`n" + (Get-Printable $shown $true) + $note)

# --- run it: a new PowerShell, empty stdin, in <dir>; the script file carries a UTF-8 BOM (5.1 reads a file without one
# in the ANSI code page) and is deleted afterwards ----------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $dir -PathType Container)) { Stop-Refused ("no such directory $dir (ref $ref)") }
$runDir = Join-Path $Base 'run'
if (-not (Test-Path -LiteralPath $runDir)) { New-Item -ItemType Directory -Path $runDir | Out-Null }
$tmp = Join-Path $runDir ($ref + '-' + [guid]::NewGuid().ToString('N') + '.ps1')
$rc = 1
try {
    [IO.File]::WriteAllBytes($tmp, [byte[]](0xEF, 0xBB, 0xBF) + $bytes)
    $exe = if ($TestMode) { 'pwsh' } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    Push-Location -LiteralPath $dir
    try { $null | & $exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $tmp; $rc = $LASTEXITCODE } finally { Pop-Location }
    if ($null -eq $rc) { $rc = 0 }
} finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
Write-GateEvent 1002 'Information' ("ref=$ref exit=$rc")
exit $rc
