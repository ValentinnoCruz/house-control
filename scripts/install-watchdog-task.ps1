# Registers per-user Windows Scheduled Task "HouseControlWatchdog" at logon (no Admin required).
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$vbsPath = Join-Path $repoRoot 'start-background.vbs'
$taskName = 'HouseControlWatchdog'

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsPath`"" -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'House Control 24/7 Self-Healing Smart Home & NVR Watchdog' -Force | Out-Null
Write-Output "Registered scheduled task '$taskName' -> $vbsPath"
