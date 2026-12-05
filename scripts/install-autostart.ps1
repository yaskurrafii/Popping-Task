<#
.SYNOPSIS
  Registers (or removes) a Task Scheduler task that starts the Taskpilot hub or runner automatically.
.EXAMPLE
  .\scripts\install-autostart.ps1 -Role hub       # starts at boot, even before you log in (asks for your Windows password once)
  .\scripts\install-autostart.ps1 -Role runner    # starts when you log in
  .\scripts\install-autostart.ps1 -Role runner -Remove
  .\scripts\install-autostart.ps1 -Role hub -DryRun   # print what would be registered, change nothing
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('hub', 'runner')][string]$Role,
  [switch]$Remove,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$name = if ($Role -eq 'hub') { 'Taskpilot Hub' } else { 'Taskpilot Runner' }
$script = if ($Role -eq 'hub') { 'server\index.js' } else { 'runner\index.js' }

if ($Remove) {
  if ($DryRun) { Write-Host "[dry run] Would unregister task '$name'"; return }
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Host "Removed task '$name'."
  } else {
    Write-Host "Task '$name' is not registered."
  }
  return
}

if ($Role -eq 'hub' -and -not $DryRun) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) { throw 'Run PowerShell as administrator for -Role hub (a task that starts at boot needs it).' }
}

$node = (Get-Command node -ErrorAction Stop).Source
# Run node directly (no cmd window that waits for a key), from the project folder.
$action = New-ScheduledTaskAction -Execute $node -Argument $script -WorkingDirectory $root
$user = "$env:USERDOMAIN\$env:USERNAME"
$trigger = if ($Role -eq 'hub') { New-ScheduledTaskTrigger -AtStartup } else { New-ScheduledTaskTrigger -AtLogOn -User $user }
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
$logonType = if ($Role -eq 'hub') { 'Password' } else { 'Interactive' }
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType $logonType -RunLevel Limited

if ($DryRun) {
  Write-Host "[dry run] Task '$name' for $user (logon type $logonType) - nothing registered"
  $action | Format-List Execute, Arguments, WorkingDirectory
  $trigger | Format-List CimClass, Enabled, UserId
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
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
}
Write-Host "Registered task '$name'. Check it with: Get-ScheduledTask '$name'"
Write-Host "Remove it with: .\scripts\install-autostart.ps1 -Role $Role -Remove"
