<#
.SYNOPSIS
  Registers (or removes) a Task Scheduler task that starts the Taskpilot hub or the device app (runner)
  automatically. For the runner it also makes the Start Menu entry "Taskpilot" and starts the app.
.EXAMPLE
  .\scripts\install-autostart.ps1 -Role hub       # starts at boot, even before you log in (asks for your Windows password once)
  .\scripts\install-autostart.ps1 -Role runner    # starts hidden when you log in (install-device.cmd runs this)
  .\scripts\install-autostart.ps1 -Role runner -Remove
  .\scripts\install-autostart.ps1 -Role hub -DryRun   # print what would be registered, change nothing
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('hub', 'runner')][string]$Role,
  [switch]$Remove,
  [switch]$DryRun,
  [string]$StartMenuDir = [Environment]::GetFolderPath('Programs')
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$name = if ($Role -eq 'hub') { 'Taskpilot Hub' } else { 'Taskpilot Runner' }
$entry = Join-Path $StartMenuDir 'Taskpilot.url'
if ($Role -eq 'runner') { . (Join-Path $PSScriptRoot 'runner-process.ps1') }

# The port of the local page. A damaged config.json counts as none, as in runner\config.js.
function Get-UiPort {
  $file = Join-Path $root 'runner\config.json'
  if (-not (Test-Path -LiteralPath $file)) { return 4320 }
  $text = [IO.File]::ReadAllText($file)
  try { $port = (ConvertFrom-Json $text).uiPort } catch { $port = $null }
  if ($port) { [int]$port } else { 4320 }
}

function Write-StartMenuEntry([string]$Url) {
  [IO.File]::WriteAllText($entry, "[InternetShortcut]`r`nURL=$Url`r`n")
}

# Disabled first, so that the task does not start the app again in between.
function Stop-RunnerTask {
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($task) { $task | Disable-ScheduledTask | Out-Null }
  Stop-Runner $root
  if ($task) { $task | Stop-ScheduledTask -ErrorAction SilentlyContinue }
}

if ($Remove) {
  if ($DryRun) {
    if ($Role -eq 'hub') { Write-Host "[dry run] Would unregister task '$name'"; return }
    Get-Runner $root | ForEach-Object { Write-Host "[dry run] Would stop the running app (pid $($_.Id))" }
    Write-Host "[dry run] Would stop and remove task '$name'"
    Write-Host "[dry run] Would remove the Start Menu entry $entry"
    return
  }
  if ($Role -eq 'runner') { Stop-RunnerTask }
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Host "Removed task '$name'."
  } else {
    Write-Host "Task '$name' is not registered."
  }
  if ($Role -eq 'runner' -and (Test-Path -LiteralPath $entry)) {
    Remove-Item -LiteralPath $entry
    Write-Host "Removed the Start Menu entry 'Taskpilot'."
  }
  return
}

if ($Role -eq 'hub' -and -not $DryRun) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) { throw 'Run PowerShell as administrator for -Role hub (a task that starts at boot needs it).' }
}

$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$user = "$env:USERDOMAIN\$env:USERNAME"
# From the project folder, without a cmd window that waits for a key.
if ($Role -eq 'hub') {
  $action = New-ScheduledTaskAction -Execute $node -Argument 'server\index.js' -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtStartup
} else {
  # conhost --headless gives node a console without a window.
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
    -Argument "--headless `"$node`" runner\index.js --background" -WorkingDirectory $root
  # conhost does not pass on node's exit code, so Task Scheduler never sees a crash. Instead the task is
  # started every 5 minutes, which does nothing while it is still running (MultipleInstances IgnoreNew).
  $trigger = @(
    (New-ScheduledTaskTrigger -AtLogOn -User $user),
    (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))
  )
}
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
$logonType = if ($Role -eq 'hub') { 'Password' } else { 'Interactive' }
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType $logonType -RunLevel Limited
if ($Role -eq 'runner') {
  $port = Get-UiPort
  $url = "http://127.0.0.1:$port"
}

if ($DryRun) {
  if ($Role -eq 'runner') {
    Get-Runner $root | ForEach-Object { Write-Host "[dry run] Would stop the running app (pid $($_.Id))" }
    Write-Host "[dry run] Would stop a running copy of task '$name', replace the task and start it"
    Write-Host "[dry run] Would write the Start Menu entry $entry"
    Write-Host "[dry run] It opens $url"
  }
  Write-Host "[dry run] Task '$name' for $user (logon type $logonType) - nothing registered"
  $action | Format-List Execute, Arguments, WorkingDirectory
  $trigger | Format-List CimClass, Enabled, UserId
  if ($Role -eq 'runner') { $trigger[1].Repetition | Format-List Interval }
  $settings | Format-List RestartCount, RestartInterval, StartWhenAvailable, ExecutionTimeLimit
  $principal | Format-List UserId, LogonType, RunLevel
  return
}

if ($Role -eq 'hub') {
  # Runs at boot without anyone logged in, so Windows needs the password stored with the task.
  $cred = Get-Credential -UserName $user -Message "Windows password for $user (stored by Task Scheduler so the hub can start at boot)"
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings `
    -User $cred.UserName -Password $cred.GetNetworkCredential().Password -RunLevel Limited -Force | Out-Null
} else {
  try {
    Stop-RunnerTask
    Assert-RunnerStopped $root $port
  } catch {
    Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue | Enable-ScheduledTask | Out-Null
    throw
  }
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Write-StartMenuEntry $url
  Start-ScheduledTask -TaskName $name
}
Write-Host "Registered task '$name'. Check it with: Get-ScheduledTask '$name'"
Write-Host "Remove it with: .\scripts\install-autostart.ps1 -Role $Role -Remove"
