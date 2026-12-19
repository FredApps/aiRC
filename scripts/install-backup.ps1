# Run elevated after install-server.ps1. An explicit OneDrive destination is optional.
[CmdletBinding()]
param([string]$MetadataRoot)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'isolation.ps1')
$root = Join-Path $env:ProgramData 'aiRC'
$installed = Join-Path $root 'current\scripts\backup.ps1'
if (!(Test-Path -LiteralPath $installed) -or !(Test-Path -LiteralPath "$root\backup-keys\backup.key")) {
  throw 'Install aiRC and its backup key first'
}
$job = (Get-AircIdentity 'svcAiRCBackup').Value
$svc = (Get-AircIdentity 'svcAiRC').Value
$statusDir = Join-Path $root 'backup-status'
if (!(Test-Path -LiteralPath $statusDir)) { New-Item -ItemType Directory -Path $statusDir | Out-Null }
Set-AircDirectory $statusDir @{$job='Modify';$svc='ReadAndExecute'}
$argsText = '-NoLogo -NoProfile -NonInteractive -File "' + $installed + '"'
$destination = if (Test-Path -LiteralPath 'W:\aiRC\backups') { 'W:\aiRC\backups' } else { "$root\backups" }
$argsText += ' -BackupRoot "' + $destination + '"'
if ($MetadataRoot) {
  $full = [IO.Path]::GetFullPath($MetadataRoot)
  if ((Split-Path $full -Leaf) -ne 'aiRC-backups' -or $full.Contains('"')) {
    throw 'Use a dedicated absolute path ending in aiRC-backups'
  }
  if (!(Test-Path -LiteralPath $full)) { New-Item -ItemType Directory -Path $full | Out-Null }
  $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Set-AircDirectory $full @{$job='Modify';$owner='Modify'}
  $argsText += ' -MetadataRoot "' + $full + '"'
} else { $argsText += ' -NoOffBox' }
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument $argsText -WorkingDirectory "$root\current"
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
$trigger = New-ScheduledTaskTrigger -Daily -At '03:30'
Register-AircJob 'aiRC Backup' 'svcAiRCBackup' $action $settings $trigger
