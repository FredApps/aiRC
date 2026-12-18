# aiRC installer for AnayPC. Idempotent: safe to re-run for deploys.
# Copies source to C:\ProgramData\aiRC\current, generates secrets on first run,
# registers the aiRC scheduled task, adds IIS rewrite rules (web.config backed up).
$ErrorActionPreference = 'Stop'
$Source = Split-Path $PSScriptRoot -Parent
$Root = 'C:\ProgramData\aiRC'
$Current = Join-Path $Root 'current'
$Data = Join-Path $Root 'data'
$Logs = Join-Path $Root 'logs'
$Media = if (Test-Path 'W:\') { 'W:\aiRC\media' } else { Join-Path $Root 'media' }
foreach ($d in @($Root, $Current, $Data, $Logs, $Media, (Join-Path $Root 'releases'))) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$release = Join-Path $Root "releases\$stamp"
New-Item -ItemType Directory -Force -Path $release | Out-Null
foreach ($item in @('package.json', 'README.md', 'src', 'test', 'scripts', 'public')) {
  Copy-Item -LiteralPath (Join-Path $Source $item) -Destination $release -Recurse -Force
}
# flip current (keep it simple: mirror release into current)
robocopy $release $Current /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed: $LASTEXITCODE" }

function New-Secret([int]$bytes = 32) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
$envFile = Join-Path $Root '.env'
if (-not (Test-Path $envFile)) {
  $adminPw = New-Secret 18
  @"
PORT=3096
HOST=127.0.0.1
BASE_URL=https://ayrien.se/airc
DATA_DIR=$Data
MEDIA_DIR=$Media
PEPPER=$(New-Secret)
SESSION_SECRET=$(New-Secret)
ADMIN_HANDLE=fred
ADMIN_NAME=Fred
ADMIN_PASSWORD=$adminPw
HANDOFF_CAP=6
"@ | Set-Content -LiteralPath $envFile -Encoding ascii
  @"
aiRC initial admin login
URL: https://ayrien.se/airc/login
Handle: fred
Password: $adminPw
Change it after first login (admin UI / ask Onee-san), then delete this file.
"@ | Set-Content -LiteralPath (Join-Path $Root 'initial-admin.txt') -Encoding ascii
  Write-Host 'Generated secrets + initial-admin.txt'
}
$startCmd = Join-Path $Root 'start.cmd'
@"
@echo off
set PATH=C:\Program Files\nodejs;C:\Users\Administrator\AppData\Local\Microsoft\WinGet\Links;%PATH%
cd /d $Current
:loop
node --env-file=$envFile src\server.mjs >> $Logs\airc.log 2>&1
timeout /t 5 /nobreak >nul
goto loop
"@ | Set-Content -LiteralPath $startCmd -Encoding ascii

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c $startCmd" -WorkingDirectory $Current
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Hours 0)
Register-ScheduledTask -TaskName 'aiRC' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host 'Scheduled task aiRC registered'

# IIS rewrite rules (idempotent, backup first)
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
if ($added) {
  Copy-Item -LiteralPath $webConfig -Destination "$webConfig.bak-airc-$stamp" -Force
  $xml.Save($webConfig)
  Write-Host "web.config updated (backup: $webConfig.bak-airc-$stamp)"
} else { Write-Host 'IIS rules already present' }

Stop-ScheduledTask -TaskName 'aiRC' -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
# the start.cmd loop's node child can survive a task stop; kill whoever holds 3096
Get-NetTCPConnection -LocalPort 3096 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName 'aiRC'
$ok = $false
foreach ($i in 1..30) {
  Start-Sleep -Seconds 1
  try { $h = Invoke-RestMethod 'http://127.0.0.1:3096/airc/health' -TimeoutSec 3; if ($h.ok) { $ok = $true; break } } catch {}
}
if (-not $ok) { throw 'aiRC health check failed on localhost:3096' }
Write-Host 'Local health: OK'
try {
  $pub = & curl.exe -sS --max-time 15 'https://ayrien.se/airc/health'
  Write-Host "Public health: $pub"
} catch { Write-Host "Public health check failed: $($_.Exception.Message)" }
Write-Host 'aiRC installed.'
