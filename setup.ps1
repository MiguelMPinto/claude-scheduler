# -Destination is for the tests, which must not touch the desktop.
param([string]$Destination)
$ErrorActionPreference = 'Stop'

$folder = if ($Destination) { $Destination } else { [Environment]::GetFolderPath('Desktop') }
if (-not (Test-Path -LiteralPath $folder -PathType Container)) { throw "Folder not found: $folder" }

$file = Join-Path $folder 'Claude Scheduler.lnk'
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($file)
$shortcut.TargetPath = Join-Path $PSScriptRoot 'launcher.bat'
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.Description = 'Schedule AI coding tasks'
$shortcut.IconLocation = "$(Join-Path $PSScriptRoot 'icon.ico'),0"
$shortcut.WindowStyle = 7
$shortcut.Save()

# Windows keeps showing the old icon until its cache is refreshed.
if (-not $Destination) { try { & ie4uinit.exe -show } catch { } }
Write-Host "Shortcut created: $file"
exit 0
