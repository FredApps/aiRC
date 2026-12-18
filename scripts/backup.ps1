# aiRC nightly backup: consistent SQLite copy (VACUUM INTO via node) + media mirror + env.
# Target: W:\aiRC\backups\YYYY-MM-DD (keeps 14 days). Restore: stop task aiRC, copy
# airc.sqlite over C:\ProgramData\aiRC\data\airc.sqlite, media over W:\aiRC\media, .env over
# C:\ProgramData\aiRC\.env, start task.
$ErrorActionPreference = 'Stop'
$stamp = Get-Date -Format 'yyyy-MM-dd'
$dest = "W:\aiRC\backups\$stamp"
New-Item -ItemType Directory -Force $dest | Out-Null
node "$env:OneDrive\projects\airc\scripts\backup-db.mjs" "$dest\airc.sqlite"
if ($LASTEXITCODE -ne 0) { throw 'db backup failed' }
Copy-Item 'C:\ProgramData\aiRC\.env' "$dest\env.backup" -Force
robocopy 'W:\aiRC\media' "$dest\media" /MIR /NFL /NDL /NJH /NJS | Out-Null
Get-ChildItem 'W:\aiRC\backups' -Directory | Sort-Object Name -Descending | Select-Object -Skip 14 | Remove-Item -Recurse -Force
# off-box copy: OneDrive syncs this away from the server
$off = "$env:OneDrive\aiRC-backups\$stamp"
New-Item -ItemType Directory -Force $off | Out-Null
Copy-Item "$dest\airc.sqlite" $off -Force
Copy-Item "$dest\env.backup" $off -Force
Get-ChildItem "$env:OneDrive\aiRC-backups" -Directory | Sort-Object Name -Descending | Select-Object -Skip 14 | Remove-Item -Recurse -Force
Write-Output "backup ok: $dest (+ off-box OneDrive copy)" 
