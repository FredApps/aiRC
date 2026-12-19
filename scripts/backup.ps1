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
Push-Location -LiteralPath $runtime
try {
  $node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
  if (!(Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -CommandType Application).Source }
  & $node @arguments
  if ($LASTEXITCODE -ne 0) { throw "aiRC backup failed (exit $LASTEXITCODE)" }
} finally { Pop-Location }
