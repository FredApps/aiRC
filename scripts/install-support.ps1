# Pure installer helpers. Dot-sourcing this file makes no service or host changes.
function Test-AircHealth {
  param([Parameter(Mandatory)][string] $Uri, [int] $TimeoutSec = 3)
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec $TimeoutSec -MaximumRedirection 0 -ErrorAction Stop
    if ($r.StatusCode -ne 200) { return $false }
    $health = ConvertFrom-Json -InputObject $r.Content -ErrorAction Stop
    return ($health.ok -is [bool] -and $health.ok -and $health.service -ceq 'aiRC')
  } catch {
    return $false
  }
}

function Assert-AircPortIsFree {
  param([int] $Port, [int] $Attempts = 10)
  for ($i = 0; $i -lt $Attempts; $i++) {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $Port)
    if (-not $listeners.Count) { return }
    if ($i + 1 -lt $Attempts) { Start-Sleep -Seconds 1 }
  }
  $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique) -join ', '
  throw "Port $Port remains occupied (process IDs: $owners). No process was terminated."
}

function Stop-AircOwnedListener {
  # Stop only a listener provably ours: node running aiRC server with our env file.
  # Unrelated listeners are left alone; Assert-AircPortIsFree then refuses.
  param([int] $Port, [string] $EnvFile)
  $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -eq $Port)
  foreach ($pid_ in @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$pid_" -ErrorAction SilentlyContinue
    if ($proc -and $proc.Name -eq 'node.exe' -and $proc.CommandLine.Replace('"','') -match ('(?:^|\s)--env-file=' + [regex]::Escape($EnvFile) + '\s+(?:src\\server|scripts\\run-service)\.mjs\s*$')) {
      Stop-Process -Id $pid_ -Force -ErrorAction SilentlyContinue
    }
  }
}

function Invoke-AircDeployment {
  param([scriptblock] $Apply, [scriptblock] $Verify, [scriptblock] $Rollback)
  try {
    & $Apply
    & $Verify
  } catch {
    $deploymentError = $_
    try { & $Rollback } catch {
      throw "aiRC upgrade failed: $($deploymentError.Exception.Message); rollback needs attention: $($_.Exception.Message)"
    }
    throw "aiRC upgrade failed and changes were rolled back: $($deploymentError.Exception.Message)"
  }
}

function Remove-OldAircArtifacts {
  param([string] $Root, [string] $Pattern, [int] $Keep, [switch] $Directories)
  Get-ChildItem -LiteralPath $Root -Force |
    Where-Object { $_.Name -cmatch $Pattern -and $_.PSIsContainer -eq [bool]$Directories -and
      -not ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) } |
    Sort-Object Name -Descending |
    Select-Object -Skip $Keep |
    Remove-Item -Recurse -Force -ErrorAction Stop
}
