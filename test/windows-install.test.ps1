# Local synthetic tests; no installer, service, network or production files.
. (Join-Path $PSScriptRoot '../scripts/install-support.ps1')
$ErrorActionPreference = 'Stop'
function Invoke-WebRequest { param($Uri, $TimeoutSec, $MaximumRedirection, $ErrorAction, [switch] $UseBasicParsing)
  if ($script:response -eq 'timeout') { throw 'timeout' }
  return [pscustomobject]@{ StatusCode = $script:status; Content = $script:response }
}
function Get-NetTCPConnection { param($State, $ErrorAction) return $script:listeners }
function Assert-True($value, $label) { if (-not $value) { throw $label } }
$script:status = 200; $script:response = '{"ok":true,"service":"aiRC"}'
Assert-True (Test-AircHealth 'http://fixture.test') 'ready aiRC should pass'
foreach ($response in @('timeout','<html>bad gateway</html>','{"ok":"true","service":"aiRC"}','{"ok":true,"service":"other"}')) {
  $script:response = $response
  Assert-True (-not (Test-AircHealth 'http://fixture.test')) 'invalid health must fail'
}
$script:status = 503; $script:response = '{"ok":true,"service":"aiRC"}'
Assert-True (-not (Test-AircHealth 'http://fixture.test')) 'non-200 health must fail'
$script:listeners = @([pscustomobject]@{LocalPort=3100;OwningProcess=123})
Assert-AircPortIsFree -Port 3096 -Attempts 1
try { Assert-AircPortIsFree -Port 3100 -Attempts 1; throw 'missed port conflict' } catch {
  Assert-True ($_.Exception.Message -like '*No process was terminated*') 'occupied port must halt'
}
$script:events = New-Object 'System.Collections.Generic.List[string]'
Invoke-AircDeployment -Apply { $script:events.Add('apply') } -Verify { $script:events.Add('verify') } -Rollback { $script:events.Add('rollback') }
Assert-True (($script:events -join ',') -eq 'apply,verify') 'healthy deployment must not roll back'
$script:events.Clear()
try {
  Invoke-AircDeployment -Apply { $script:events.Add('apply') } -Verify { $script:events.Add('verify'); throw 'proxy fail' } -Rollback { $script:events.Add('rollback') }
  throw 'missed deployment failure'
} catch { Assert-True ($_.Exception.Message -like '*changes were rolled back*proxy fail*') 'readiness failure must propagate' }
Assert-True (($script:events -join ',') -eq 'apply,verify,rollback') 'rollback must follow verification failure'
Write-Output 'installer helper tests passed'

$fixture = Join-Path ([System.IO.Path]::GetTempPath()) ("airc-prune-" + [guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $fixture | Out-Null
  foreach ($name in @('current','previous-20261201-010101-abcdef12','previous-20261202-010101-abcdef12','previous-20261203-010101-abcdef12','previous-unmanaged')) {
    New-Item -ItemType Directory -Path (Join-Path $fixture $name) | Out-Null
  }
  Remove-OldAircArtifacts -Root $fixture -Pattern '^previous-\d{8}-\d{6}-[0-9a-f]{8}$' -Keep 2 -Directories
  Assert-True (-not (Test-Path (Join-Path $fixture 'previous-20261201-010101-abcdef12'))) 'old owned copy must be removed'
  Assert-True (Test-Path (Join-Path $fixture 'previous-20261202-010101-abcdef12')) 'newer rollback must be retained'
  Assert-True (Test-Path (Join-Path $fixture 'current')) 'active folder must be retained'
  Assert-True (Test-Path (Join-Path $fixture 'previous-unmanaged')) 'unmanaged directory must be retained'
} finally {
  Remove-Item -LiteralPath $fixture -Recurse -Force
}
