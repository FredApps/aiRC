# Windows PowerShell 5.1, elevated. Limit inherited grants before staging code or secrets.
function Get-AircIdentity([string]$Name) {
  $u = Get-LocalUser -Name $Name -ErrorAction SilentlyContinue
  if (!$u) {
    $b = New-Object byte[] 48
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
      $rng.GetBytes($b)
      $pw = ConvertTo-SecureString ([Convert]::ToBase64String($b)+'!5aZ') -AsPlainText -Force
      $u = New-LocalUser -Name $Name -Password $pw -UserMayNotChangePassword -PasswordNeverExpires -Description 'aiRC scheduled job'
    } finally { $rng.Dispose(); [array]::Clear($b,0,$b.Length) }
  }
  if (!$u.Enabled -or $u.Description -ne 'aiRC scheduled job' -or
      (Get-LocalGroupMember -SID S-1-5-32-544 | Where-Object { $_.SID -eq $u.SID })) {
    throw "Refusing unexpected or privileged identity $Name"
  }
  if (Get-LocalGroup -Name LocalBackendJobs -ErrorAction SilentlyContinue) {
    if (!(Get-LocalGroupMember LocalBackendJobs | Where-Object { $_.SID -eq $u.SID })) {
      Add-LocalGroupMember -Group LocalBackendJobs -Member $u
    }
  }
  $u.SID
}
function Set-AircDirectory([string]$Path, [hashtable]$Grants) {
  $dir = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected a physical directory at $Path"
  }
  $acl = Get-Acl -LiteralPath $Path
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($ace in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($ace) }
  $Grants['S-1-5-18']='FullControl'
  $Grants['S-1-5-32-544']='FullControl'
  foreach ($id in $Grants.Keys) {
    $sid = [Security.Principal.SecurityIdentifier]::new($id)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $sid,$Grants[$id],'ContainerInherit,ObjectInherit','None','Allow'))
  }
  Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop
}
function Initialize-AircStorage {
  param([string]$Root,[string]$Media,[string]$BackupRoot)
  $svc = (Get-AircIdentity 'svcAiRC').Value
  $job = (Get-AircIdentity 'svcAiRCBackup').Value
  if ($Root -ne "$env:ProgramData\aiRC" -or $Media -notin @("$Root\media",'W:\aiRC\media') -or
      $BackupRoot -ne (Join-Path (Split-Path $Media -Parent) 'backups')) { throw 'Unexpected installation path' }
  foreach ($base in @($Root,(Split-Path $Media -Parent)) | Select-Object -Unique) {
    if (!(Test-Path -LiteralPath $base)) { New-Item -ItemType Directory -Path $base | Out-Null }
    Set-AircDirectory $base @{$svc='ReadAndExecute';$job='ReadAndExecute'}
  }
  foreach ($dir in @("$Root\data","$Root\logs",$Media,$BackupRoot,"$Root\backup-keys","$Root\backup-status")) {
    if (!(Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
  }
  foreach ($dir in @("$Root\data",$Media)) { Set-AircDirectory $dir @{$svc='Modify';$job='ReadAndExecute'} }
  Set-AircDirectory "$Root\logs" @{$svc='Modify'}
  Set-AircDirectory $BackupRoot @{$job='Modify'}
  Set-AircDirectory "$Root\backup-keys" @{$job='ReadAndExecute'}
  # Heartbeat metadata only: backup job writes, server reads. The snapshot
  # tree itself stays job-only (it holds a plaintext database copy).
  Set-AircDirectory "$Root\backup-status" @{$job='Modify';$svc='ReadAndExecute'}
}
function Initialize-AircBackupKey([string]$Root) {
  $key = Join-Path $Root 'backup-keys\backup.key'
  if (!(Test-Path -LiteralPath $key)) {
    $b = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
      $rng.GetBytes($b)
      $stream = [IO.File]::Open($key,'CreateNew','Write','None')
      try { $stream.Write($b,0,$b.Length) } finally { $stream.Dispose() }
    } finally { $rng.Dispose(); [array]::Clear($b,0,$b.Length) }
    Write-Warning 'Escrow backup-keys\backup.key separately before relying on encrypted backups.'
  }
  if ((Get-Item -LiteralPath $key).Length -ne 32) { throw 'Incorrect backup key length' }
}
function Register-AircJob {
  param([string]$TaskName, [ValidateSet('svcAiRC','svcAiRCBackup')][string]$Name, $Action, $Settings, $Trigger)
  $null = Get-AircIdentity $Name
  $b = New-Object byte[] 48
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($b)
    $pw = [Convert]::ToBase64String($b)+'!5aZ'
    Set-LocalUser -Name $Name -Password (ConvertTo-SecureString $pw -AsPlainText -Force)
    $opts = @{TaskName=$TaskName;User="$env:COMPUTERNAME\$Name";Password=$pw;RunLevel='Limited'
              Action=$Action;Settings=$Settings;Trigger=$Trigger;Force=$true;ErrorAction='Stop'}
    Register-ScheduledTask @opts | Out-Null
  } finally { $opts=$null; $pw=$null; $rng.Dispose(); [array]::Clear($b,0,$b.Length) }
}
