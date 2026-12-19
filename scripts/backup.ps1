# Nightly aiRC backup. Node reads the same runtime configuration as the server.
[CmdletBinding()]
param(
  [string]$InstallRoot = (Join-Path $env:ProgramData 'aiRC'),
  [string]$BackupRoot,
  [string]$MetadataRoot,
  [switch]$NoOffBox
)
$ErrorActionPreference = 'Stop'
$envFile = Join-Path $InstallRoot '.env'
if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) { throw 'aiRC runtime configuration is missing' }
$env:AIRC_BACKUP_KEY_FILE = Join-Path $InstallRoot 'backup-keys\backup.key'
$runtime = Join-Path $InstallRoot 'current'
if (-not $BackupRoot) {
  $BackupRoot = if (Test-Path -LiteralPath 'W:\' -PathType Container) { 'W:\aiRC\backups' } else { Join-Path $InstallRoot 'backups' }
}
if (-not $NoOffBox -and -not $MetadataRoot -and $env:OneDrive -and (Test-Path -LiteralPath $env:OneDrive -PathType Container)) {
  $MetadataRoot = Join-Path $env:OneDrive 'aiRC-backups'
}
$BackupRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BackupRoot)
if ($MetadataRoot) { $MetadataRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($MetadataRoot) }
$envFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($envFile)
$arguments = @("--env-file=$envFile", (Join-Path $PSScriptRoot 'backup-db.mjs'), 'snapshot', $BackupRoot, $envFile)
if (-not $NoOffBox -and $MetadataRoot) { $arguments += $MetadataRoot }
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (!(Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -CommandType Application).Source }
# Heartbeat for aiRC backup monitoring: status metadata only, in a folder
# the server may read. Snapshot contents stay inaccessible to the server.
$statusFile = Join-Path $InstallRoot 'backup-status\status.json'
function Write-BackupHeartbeat([string]$Mode, [string]$Detail) {
  try {
    & $node (Join-Path $PSScriptRoot 'backup-status.mjs') $Mode $statusFile $Detail
    if ($LASTEXITCODE -ne 0) { Write-Warning 'aiRC backup heartbeat could not be written' }
  } catch { Write-Warning 'aiRC backup heartbeat could not be written' }
}
Push-Location -LiteralPath $runtime
try {
  $output = & $node @arguments
  if ($LASTEXITCODE -ne 0) { throw "aiRC backup failed (exit $LASTEXITCODE)" }
  $output | Write-Output
  $snapshot = ''
  foreach ($line in @($output)) {
    if ($line -match '^Complete local backup verified: (.+)$') { $snapshot = Split-Path $Matches[1] -Leaf }
  }
  Write-BackupHeartbeat 'success' $snapshot
} catch {
  Write-BackupHeartbeat 'failure' $_.Exception.Message
  throw
} finally { Pop-Location }
