param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Watch', 'Apply', 'OnExit', 'Restart')]
  [string]$Mode,
  [Parameter(Mandatory = $true)]
  [string]$Exe,
  [Parameter(Mandatory = $true)]
  [string]$PendingAsar,
  [Parameter(Mandatory = $true)]
  [string]$TargetAsar,
  [string]$StagedNew = '',
  [string]$Manifest = ''
)

$ErrorActionPreference = 'Continue'
$Dir = Split-Path -Parent $PendingAsar
if (-not $Dir) { $Dir = Split-Path -Parent $TargetAsar }
$Log = Join-Path $Dir 'apply.log'
$Go = Join-Path $Dir 'go.json'
$Applied = Join-Path $Dir 'applied.json'
$LockPath = Join-Path $Dir 'applying.lock'
$Incoming = "$TargetAsar.incoming"

function Write-Log([string]$Message) {
  try {
    Add-Content -LiteralPath $Log -Value ("{0} {1}" -f (Get-Date -Format o), $Message)
  } catch {}
}

function Get-CueTwinPids {
  $pids = @()
  $raw = & tasklist.exe /FI "IMAGENAME eq CueTwin.exe" /FO CSV /NH 2>$null
  foreach ($line in @($raw)) {
    if ($line -match '^"CueTwin\.exe","(\d+)"') {
      $pids += [int]$Matches[1]
    }
  }
  return $pids
}

function Test-AlreadyApplied {
  if (-not (Test-Path -LiteralPath $Applied) -or -not (Test-Path -LiteralPath $Manifest)) { return $false }
  try {
    $aRaw = (Get-Content -LiteralPath $Applied -Raw) -replace '^\uFEFF',''
    $mRaw = (Get-Content -LiteralPath $Manifest -Raw) -replace '^\uFEFF',''
    $a = $aRaw | ConvertFrom-Json
    $m = $mRaw | ConvertFrom-Json
    return $a.id -and $m.id -and ($a.id -eq $m.id) -and (Test-Path -LiteralPath $TargetAsar)
  } catch {
    return $false
  }
}

function Get-ApplyLock {
  try {
    return [System.IO.File]::Open(
      $LockPath,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::Write,
      [System.IO.FileShare]::None
    )
  } catch {
    return $null
  }
}

function Invoke-Apply {
  if (Test-AlreadyApplied) {
    Write-Log 'already applied'
    return $true
  }

  if ((Get-CueTwinPids).Count -gt 0) {
    Write-Log 'waiting for CueTwin to close'
    return $false
  }

  # Newest payload wins, but only a payload that could actually be an app
  # bundle. A half-written or interrupted copy used to leave a 0-byte
  # .incoming, and copying that over app.asar left Electron with nothing to
  # load - the app then would not start at all.
  $MinPayloadBytes = 8MB
  $candidates = @()
  foreach ($candidate in @($Incoming, $StagedNew, $PendingAsar)) {
    if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) { continue }
    $item = Get-Item -LiteralPath $candidate
    if ($item.Length -lt $MinPayloadBytes) {
      Write-Log "skip undersized payload $candidate ($($item.Length) bytes)"
      continue
    }
    $candidates += $item
  }
  $src = $null
  if ($candidates.Count -gt 0) {
    $src = ($candidates | Sort-Object -Property LastWriteTimeUtc -Descending | Select-Object -First 1).FullName
  }
  if (-not $src) {
    # Nothing usable: leave app.asar exactly as it is rather than truncating it.
    Write-Log 'no usable update payload - leaving the installed app untouched'
    return $false
  }

  Write-Log "copy $src -> $TargetAsar"
  if (Test-Path -LiteralPath $TargetAsar) {
    Copy-Item -LiteralPath $TargetAsar -Destination "$TargetAsar.bak_before_update" -Force
  }

  $ok = $false
  for ($i = 0; $i -lt 10; $i++) {
    try {
      Copy-Item -LiteralPath $src -Destination $TargetAsar -Force
      $ok = $true
      break
    } catch {
      Write-Log ("copy retry $i $($_.Exception.Message)")
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $ok) {
    Write-Log 'copy failed'
    return $false
  }

  if ($Manifest -and (Test-Path -LiteralPath $Manifest)) {
    Copy-Item -LiteralPath $Manifest -Destination $Applied -Force
  }
  try { Remove-Item -LiteralPath $Go -Force -ErrorAction SilentlyContinue } catch {}

  Write-Log 'done'
  return $true
}

function Try-Apply {
  $lock = Get-ApplyLock
  if (-not $lock) {
    Write-Log 'apply already in progress'
    # Must be false: a true here made Restart think apply succeeded, then
    # loop forever without relaunching after CueTwin had already quit.
    return $false
  }
  try {
    return Invoke-Apply
  } finally {
    try { $lock.Close() } catch {}
    try {
      if ((Test-Path -LiteralPath $LockPath) -and ((Get-Item -LiteralPath $LockPath).Length -eq 0)) {
        Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
}

function Test-InstallSignal {
  if (Test-Path -LiteralPath $Go) { return $true }
  return $false
}

function Complete-Restart([switch]$EvenIfNotApplied) {
  # Only Restart mode relaunches. OnExit never opens the app again.
  if ($Mode -ne 'Restart') { return }
  if (-not $EvenIfNotApplied -and -not (Test-AlreadyApplied)) { return }
  if ((Get-CueTwinPids).Count -gt 0) { return }
  Start-Process -FilePath $Exe -WorkingDirectory (Split-Path -Parent $Exe)
  Write-Log 'restarted after explicit install request'
}

try {
  Write-Log "start mode=$Mode"
  if (Test-AlreadyApplied) {
    Complete-Restart
    Write-Log 'nothing to do'
    exit 0
  }

  $startedAt = Get-Date
  $restartDeadline = $startedAt.AddMinutes(2)
  while ($true) {
    if (Test-AlreadyApplied) {
      Complete-Restart
      Write-Log 'watch: applied'
      exit 0
    }
    if (($Mode -ne 'Watch' -or (Test-InstallSignal)) -and (Get-CueTwinPids).Count -eq 0) {
      if ((Try-Apply) -and (Test-AlreadyApplied)) {
        Complete-Restart
        exit 0
      }
    }
    # Install and restart must never leave CueTwin dead after a contested lock.
    if ($Mode -eq 'Restart' -and (Get-Date) -gt $restartDeadline -and (Get-CueTwinPids).Count -eq 0) {
      Write-Log 'restart deadline - relaunching even if apply did not finish'
      Complete-Restart -EvenIfNotApplied
      exit 1
    }
    Start-Sleep -Milliseconds 800
  }
} catch {
  Write-Log ("fatal $($_.Exception.Message)")
  if ($Mode -eq 'Restart' -and (Get-CueTwinPids).Count -eq 0) {
    try { Complete-Restart -EvenIfNotApplied } catch {}
  }
  exit 1
}
