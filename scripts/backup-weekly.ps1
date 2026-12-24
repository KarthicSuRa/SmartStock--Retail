# Run by Windows Task Scheduler: starts Docker if needed, makes a backup, and
# closes Docker again only if this script started it. A failed run leaves a
# note on the Desktop, which the next good run removes.
$ErrorActionPreference = 'Continue'
$backups = Join-Path $env:USERPROFILE 'SmartStock-backups'
New-Item -ItemType Directory -Force $backups | Out-Null
$log = Join-Path $backups 'backup.log'
$note = Join-Path ([Environment]::GetFolderPath('Desktop')) 'SmartStock backup FAILED.txt'

$started = $false
docker info *> $null
if ($LASTEXITCODE -ne 0) {
    docker desktop start *>> $log
    $started = $true
}
"--- $(Get-Date -Format s)" | Add-Content $log
node (Join-Path $PSScriptRoot 'backup-database.mjs') *>> $log
$ok = $LASTEXITCODE -eq 0
if ($started) { docker desktop stop *>> $log }

if ($ok) {
    Remove-Item $note -ErrorAction SilentlyContinue
    exit 0
}
"The SmartStock database backup failed on $(Get-Date). Details: $log" | Set-Content $note
exit 1
