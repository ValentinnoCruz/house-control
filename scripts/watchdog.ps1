# House Control Self-Healing Watchdog (Windows)
# Keeps server/index.mjs (with Govee LAN/Cloud, go2rtc, and YOLOv8 detector) alive 24/7.
$ErrorActionPreference = 'SilentlyContinue'

$mutex = New-Object System.Threading.Mutex($false, 'Global\HouseControlWatchdog')
if (-not $mutex.WaitOne(0)) {
  exit 0
}

try {
  $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
  $env:PATH = "C:\Users\Didis\AppData\Local\Programs\REA;$env:PATH"
  Set-Location $repoRoot

  $dataDir = Join-Path $repoRoot '.house-data'
  New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  $logPath = Join-Path $dataDir 'watchdog.log'

  function Write-WatchdogLog([string]$msg) {
    try {
      if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 1048576)) {
        Move-Item -Path $logPath -Destination "$logPath.old" -Force
      }
      $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
      Add-Content -Path $logPath -Value "[$stamp] $msg" -Encoding UTF8
    } catch {}
  }

  $backoff = @(2, 5, 15, 30)
  $failCount = 0

  Write-WatchdogLog "Watchdog started (PID $PID, Root $repoRoot)"

  while ($true) {
    $startTime = Get-Date
    $proc = $null
    try {
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = 'node'
      $psi.Arguments = 'server\index.mjs'
      $psi.WorkingDirectory = $repoRoot
      $psi.UseShellExecute = $false
      $psi.CreateNoWindow = $true
      $proc = [System.Diagnostics.Process]::Start($psi)
      Write-WatchdogLog "Started backend node process (PID $($proc.Id))"
    } catch {
      Write-WatchdogLog "Failed to start node server/index.mjs: $_"
      $waitSec = $backoff[[Math]::Min($failCount, $backoff.Count - 1)]
      $failCount++
      Start-Sleep -Seconds $waitSec
      continue
    }

    Start-Sleep -Seconds 5
    $badHealth = 0

    while (-not $proc.HasExited) {
      Start-Sleep -Seconds 30
      if ($proc.HasExited) { break }
      try {
        $resp = Invoke-RestMethod -Uri 'http://127.0.0.1:5200/api/health' -TimeoutSec 5
        if ($resp -and $resp.ok) {
          $badHealth = 0
          if (((Get-Date) - $startTime).TotalSeconds -ge 60) {
            $failCount = 0
          }
        } else {
          $badHealth++
          Write-WatchdogLog "Health check unhealthy ($badHealth/3)"
        }
      } catch {
        $badHealth++
        Write-WatchdogLog "Health check failed ($badHealth/3): $_"
      }
      if ($badHealth -ge 3) {
        Write-WatchdogLog "Restarting stalled backend (PID $($proc.Id)) after 3 failed health probes"
        try { Stop-Process -Id $proc.Id -Force } catch {}
        break
      }
    }

    $ranSec = [int]((Get-Date) - $startTime).TotalSeconds
    if ($ranSec -ge 60) { $failCount = 0 }
    $waitSec = $backoff[[Math]::Min($failCount, $backoff.Count - 1)]
    $failCount++
    $exitCode = try { $proc.ExitCode } catch { -1 }
    Write-WatchdogLog "Backend exited (code=$exitCode, uptime=${ranSec}s); restarting in ${waitSec}s"
    Start-Sleep -Seconds $waitSec
  }
} finally {
  $mutex.ReleaseMutex() | Out-Null
  $mutex.Dispose()
}
