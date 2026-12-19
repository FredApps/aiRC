# aiRC installer for Windows/IIS. Stages source, verifies readiness, and restores a previous release on failure.
# Copies source to C:\ProgramData\aiRC\current, generates secrets on first run,
# registers the aiRC scheduled task, adds IIS rewrite rules (web.config backed up).
param([string]$BaseUrl)
$ErrorActionPreference = 'Stop'
# Validate the public health target before creating accounts or changing ACLs.
$envFile = 'C:\ProgramData\aiRC\.env'
if (Test-Path -LiteralPath $envFile) {
  $configured = @(Get-Content -LiteralPath $envFile | Where-Object { $_ -cmatch '^BASE_URL=' })
  if ($configured.Count -ne 1) { throw 'Set one BASE_URL in the installed .env' }
  $existing = ($configured[0] -replace '^BASE_URL=', '').Trim().Trim('"').Trim("'").TrimEnd('/')
  if ($BaseUrl -and $BaseUrl -cne $existing) { throw 'BaseUrl must match the installed BASE_URL' }
  $BaseUrl = $existing
}
if ($BaseUrl -cnotmatch '^https://[a-z0-9.-]+(:[0-9]+)?/airc$' -or ![Uri]::IsWellFormedUriString($BaseUrl, 'Absolute')) {
  throw 'Supply -BaseUrl https://chat.example.org/airc on first install'
}
. (Join-Path $PSScriptRoot 'install-support.ps1')
. (Join-Path $PSScriptRoot 'isolation.ps1')
$Source = Split-Path $PSScriptRoot -Parent
$Root = 'C:\ProgramData\aiRC'
$Current = Join-Path $Root 'current'
$Data = Join-Path $Root 'data'
$Logs = Join-Path $Root 'logs'
$Media = if (Test-Path 'W:\') { 'W:\aiRC\media' } else { Join-Path $Root 'media' }
$BackupRoot = Join-Path (Split-Path $Media -Parent) 'backups'
Initialize-AircStorage $Root $Media $BackupRoot
Initialize-AircBackupKey $Root
foreach ($d in @($Root, $Data, $Logs, $Media, (Join-Path $Root 'releases'))) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}
$stamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$release = Join-Path $Root "releases\$stamp"
New-Item -ItemType Directory -Force -Path $release | Out-Null
foreach ($item in @('package.json', 'README.md', 'LICENSE', 'src', 'scripts', 'public')) {
  Copy-Item -LiteralPath (Join-Path $Source $item) -Destination $release -Recurse -Force
}
# Stage and verify the complete copy outside the active path and on the same volume.
$stage = Join-Path $Root "staging-$stamp"
$prior = Join-Path $Root "previous-$stamp"
robocopy $release $stage /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "source staging failed: $LASTEXITCODE" }

function New-Secret([int]$bytes = 32) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
if (-not (Test-Path $envFile)) {
  New-Item -ItemType Directory -Force -Path "$Root\bootstrap" | Out-Null
  Set-AircDirectory "$Root\bootstrap" @{}
  $adminPw = New-Secret 18
  @"
PORT=3096
HOST=127.0.0.1
BASE_URL=$BaseUrl
DATA_DIR=$Data
MEDIA_DIR=$Media
PEPPER=$(New-Secret)
SESSION_SECRET=$(New-Secret)
ADMIN_HANDLE=admin
ADMIN_NAME=Administrator
PERMISSION_MODE=enforce
ADMIN_PASSWORD=$adminPw
HANDOFF_CAP=6
"@ | Set-Content -LiteralPath $envFile -Encoding ascii
  @"
aiRC initial admin login
URL: $BaseUrl/login
Handle: admin
Password: $adminPw
Change it after first login, then delete this file.
"@ | Set-Content -LiteralPath (Join-Path $Root 'bootstrap\initial-admin.txt') -Encoding ascii
  Write-Host 'Generated secrets + bootstrap\initial-admin.txt'
}
$startCmd = Join-Path $Root 'start.cmd'
$nextStart = Join-Path $stage 'start.cmd.next'
$priorStart = Join-Path $Root "start-$stamp.bak"
@"
@echo off
set "PATH=%ProgramFiles%\nodejs;%SystemRoot%\System32;%SystemRoot%"
cd /d "$Current"
set "AIRC_LOG_FILE=$Logs\airc.log"
"%ProgramFiles%\nodejs\node.exe" --env-file="$envFile" scripts\run-service.mjs
exit /b %errorlevel%
"@ | Set-Content -LiteralPath $nextStart -Encoding ascii

$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c $startCmd"  -WorkingDirectory $Current
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Hours 0)
# Build but do not publish new IIS rules before the staged upgrade.
$oldTask = Get-ScheduledTask -TaskName 'aiRC' -ErrorAction SilentlyContinue
$oldTaskXml = if ($oldTask) { Export-ScheduledTask -TaskName 'aiRC' }
$wasRunning = $null -ne $oldTask -and $oldTask.State -eq 'Running'
if (Test-Path -LiteralPath $startCmd) { Copy-Item -LiteralPath $startCmd -Destination $priorStart }

$webConfig = 'C:\inetpub\wwwroot\web.config'
[xml]$xml = Get-Content -LiteralPath $webConfig -Raw
$rules = $xml.configuration.'system.webServer'.rewrite.rules
$existing = @($rules.rule | ForEach-Object { $_.name })
$toAdd = @(
  @{ name = 'aiRC reverse proxy'; match = '^airc(/.*)?$'; action = 'http://127.0.0.1:3096/airc{R:1}' },
  @{ name = 'aiRC OAuth protected resource'; match = '^\.well-known/oauth-protected-resource(/.*)?$'; action = 'http://127.0.0.1:3096/.well-known/oauth-protected-resource{R:1}' },
  @{ name = 'aiRC OAuth authorization server'; match = '^\.well-known/oauth-authorization-server(/.*)?$'; action = 'http://127.0.0.1:3096/.well-known/oauth-authorization-server{R:1}' }
)
$added = $false
foreach ($r in $toAdd) {
  if ($existing -contains $r.name) { continue }
  $rule = $xml.CreateElement('rule'); $rule.SetAttribute('name', $r.name); $rule.SetAttribute('stopProcessing', 'true')
  $match = $xml.CreateElement('match'); $match.SetAttribute('url', $r.match); $rule.AppendChild($match) | Out-Null
  $actionEl = $xml.CreateElement('action'); $actionEl.SetAttribute('type', 'Rewrite'); $actionEl.SetAttribute('url', $r.action); $actionEl.SetAttribute('appendQueryString', 'true')
  $rule.AppendChild($actionEl) | Out-Null
  # insert after the first rule (normalize), before https redirect / app proxies
  $rules.InsertAfter($rule, $rules.rule[0]) | Out-Null
  $added = $true; Write-Host "IIS rule added: $($r.name)"
}
$iisBackup = "$webConfig.bak-airc-$stamp"
if ($added) { Copy-Item -LiteralPath $webConfig -Destination $iisBackup }
$deployment = @{ oldMoved = $false; newMoved = $false; launchChanged = $false; taskChanged = $false; iisChanged = $false }

Invoke-AircDeployment -Apply {
  if ($oldTask) { Stop-ScheduledTask -TaskName 'aiRC' -ErrorAction SilentlyContinue }
  # Stop only our own orphaned node child (env-file + server.mjs match);
  # unrelated listeners survive and Assert then refuses the upgrade.
  Stop-AircOwnedListener -Port 3096 -EnvFile $envFile
  Assert-AircPortIsFree -Port 3096
  if (Test-Path -LiteralPath $Current) {
    Move-Item -LiteralPath $Current -Destination $prior -ErrorAction Stop
    $deployment.oldMoved = $true
  }
  Move-Item -LiteralPath $stage -Destination $Current -ErrorAction Stop
  $deployment.newMoved = $true
  $deployment.launchChanged = $true
  Copy-Item -LiteralPath (Join-Path $Current 'start.cmd.next') -Destination $startCmd -Force
  Remove-Item -LiteralPath (Join-Path $Current 'start.cmd.next') -Force
  $deployment.taskChanged = $true
  Register-AircJob 'aiRC' 'svcAiRC' $action $settings $trigger
  Start-ScheduledTask -TaskName 'aiRC' -ErrorAction Stop
  if ($added) {
    $deployment.iisChanged = $true
    $xml.Save($webConfig)
  }
} -Verify {
  $localOk = $false
  foreach ($i in 1..30) {
    if (Test-AircHealth 'http://127.0.0.1:3096/airc/health') { $localOk = $true; break }
    Start-Sleep -Seconds 1
  }
  if (-not $localOk) { throw 'aiRC local health check failed' }
  $publicOk = $false
  foreach ($i in 1..5) {
    if (Test-AircHealth "$BaseUrl/health" -TimeoutSec 8) { $publicOk = $true; break }
    Start-Sleep -Seconds 1
  }
  if (-not $publicOk) { throw 'aiRC is responding locally but the public IIS route failed readiness' }
} -Rollback {
  $errors = New-Object 'System.Collections.Generic.List[string]'
  if ($deployment.taskChanged) {
    try { Stop-ScheduledTask -TaskName 'aiRC' -ErrorAction Stop
      Stop-AircOwnedListener -Port 3096 -EnvFile $envFile
      Assert-AircPortIsFree -Port 3096
    } catch { $errors.Add($_.Exception.Message) }
  }
  if ($deployment.iisChanged) {
    try { Copy-Item -LiteralPath $iisBackup -Destination $webConfig -Force } catch { $errors.Add($_.Exception.Message) }
  }
  try {
    if ($deployment.newMoved) { Move-Item -LiteralPath $Current -Destination "$stage.failed" -ErrorAction Stop }
    if ($deployment.oldMoved) { Move-Item -LiteralPath $prior -Destination $Current -ErrorAction Stop }
    if ($deployment.launchChanged) {
      if (Test-Path -LiteralPath $priorStart) { Copy-Item -LiteralPath $priorStart -Destination $startCmd -Force }
      elseif (Test-Path -LiteralPath $startCmd) { Remove-Item -LiteralPath $startCmd -Force }
    }
  } catch { $errors.Add($_.Exception.Message) }
  try {
    if ($deployment.taskChanged) {
      if ($oldTask -and ($oldTask.Principal.UserId -split '\\')[-1] -eq 'svcAiRC') {
        Register-AircJob 'aiRC' 'svcAiRC' $oldTask.Actions[0] $oldTask.Settings $oldTask.Triggers[0]
      }
      elseif ($oldTaskXml) { Register-ScheduledTask -TaskName 'aiRC' -Xml $oldTaskXml -Force | Out-Null }
      elseif (Get-ScheduledTask -TaskName 'aiRC' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName 'aiRC' -Confirm:$false }
    }
    if ($oldTask -and -not $errors.Count) { Start-ScheduledTask -TaskName 'aiRC' -ErrorAction Stop }
  } catch { $errors.Add($_.Exception.Message) }
  if ($errors.Count) { throw ($errors -join '; ') }
}
# A healthy first start has persisted the bootstrap password hash.
$lines = [IO.File]::ReadAllLines($envFile)
if ($lines -match '^ADMIN_PASSWORD=') {
  [IO.File]::WriteAllLines("$envFile.new", [string[]]($lines -notmatch '^ADMIN_PASSWORD='))
  [IO.File]::Replace("$envFile.new",$envFile,[Management.Automation.Language.NullString]::Value)
}
# Prune only artifacts named and owned by this installer, after both probes
# passed. Keep the active directory and latest rollback copies untouched.
try {
  Remove-OldAircArtifacts -Root $Root -Pattern '^previous-\d{8}-\d{6}-[0-9a-f]{8}$' -Keep 2 -Directories
  Remove-OldAircArtifacts -Root $Root -Pattern '^start-\d{8}-\d{6}-[0-9a-f]{8}\.bak$' -Keep 2
  Remove-OldAircArtifacts -Root (Join-Path $Root 'releases') -Pattern '^\d{8}-\d{6}(-[0-9a-f]{8})?$' -Keep 5 -Directories
} catch { Write-Warning "aiRC is healthy, but old installer artifacts could not be pruned: $($_.Exception.Message)" }
Write-Host 'aiRC installed; local and public health: OK'
