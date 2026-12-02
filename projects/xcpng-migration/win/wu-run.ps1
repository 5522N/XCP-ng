# wu-run.ps1: one Windows Update pass for a vmh000 guest, run as SYSTEM by the scheduled task
# "vmh000-wu" (registered by scripts/patch-windows.sh). The Windows Update Agent refuses to download or
# install from a remote (SSH/WinRM) logon, hence a local task.
#   -SearchOnly  only count what is still missing (the after-patch check)
# Writes C:\Windows\vmh000\wu-result.json (atomically, at the end) and appends to wu.log there.
# Result codes from the WUA API: 2 = succeeded, 3 = succeeded with errors, 4 = failed, 5 = aborted.
param([switch]$SearchOnly)
$ErrorActionPreference = 'Stop'
# Under C:\Windows, where only administrators may create or change anything, so no other local account can own this
# folder, plant links for the writes below or forge the result file (it was C:\ProgramData\vmh000, which any local user
# could create first; security finding F7, 2026-12-02). patch-windows.sh and broker/inventory.ts use the same path.
$dir = 'C:\Windows\vmh000'
$res = Join-Path $dir 'wu-result.json'
$log = Join-Path $dir 'wu.log'
function Log($m) { "$(Get-Date -Format s) $m" | Add-Content -Path $log -Encoding ascii }
Remove-Item $res -ErrorAction SilentlyContinue
$r = [ordered]@{ mode = $(if ($SearchOnly) { 'search' } else { 'install' }); started = (Get-Date -Format s) }
try {
  $s = New-Object -ComObject Microsoft.Update.Session
  # Same criteria as the console runs: software updates (incl. Defender definitions, Arc agent), not hidden.
  $found = $s.CreateUpdateSearcher().Search("IsInstalled=0 and Type='Software' and IsHidden=0").Updates
  $r.found = $found.Count
  $r.titles = @($found | ForEach-Object { $_.Title })
  Log "$($r.mode): found $($found.Count): $($r.titles -join '; ')"
  $r.rebootRequired = $false
  if (-not $SearchOnly -and $found.Count -gt 0) {
    $c = New-Object -ComObject Microsoft.Update.UpdateColl
    foreach ($u in $found) { if (-not $u.EulaAccepted) { $u.AcceptEula() }; [void]$c.Add($u) }
    $d = $s.CreateUpdateDownloader(); $d.Updates = $c
    $r.download = $d.Download().ResultCode
    $i = $s.CreateUpdateInstaller(); $i.Updates = $c
    $ir = $i.Install()
    $r.install = $ir.ResultCode
    $r.rebootRequired = $ir.RebootRequired
    Log "download $($r.download) install $($r.install) reboot $($r.rebootRequired)"
  }
  $r.pendingReboot = Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'
  $r.ok = $true
} catch {
  $r.ok = $false; $r.error = $_.Exception.Message; Log "ERROR $($r.error)"
}
$r.finished = (Get-Date -Format s)
$r | ConvertTo-Json -Compress | Set-Content -Encoding ascii "$res.tmp"
Move-Item -Force "$res.tmp" $res
