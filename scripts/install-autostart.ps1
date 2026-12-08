<#
.SYNOPSIS
  Starts the Taskpilot hub or the device app (runner) automatically with a Task Scheduler task, or removes
  that task. For the runner it also makes the Start Menu entry "Taskpilot" and starts the app.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Role hub      # starts at boot, even before you log in (asks for your Windows password once)
  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Role runner   # starts hidden when you log in (install-device.cmd runs this)
  Add -Remove to undo it, or -DryRun to only print what would be done.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('hub', 'runner')][string]$Role,
  [switch]$Remove,
  [switch]$DryRun,
  [string]$StartMenuDir = [Environment]::GetFolderPath('Programs')
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$user = "$env:USERDOMAIN\$env:USERNAME"

if ($Role -eq 'runner') {
  . (Join-Path $PSScriptRoot 'runner-task.ps1')
  $entry = Join-Path $StartMenuDir 'Taskpilot.url'
  try {
    # -Remove also works without node.
    $node = (Get-Command node -CommandType Application -ErrorAction $(if ($Remove) { 'SilentlyContinue' } else { 'Stop' }) | Select-Object -First 1).Source
    if (-not $DryRun) {
      if ($Remove) { Remove-Runner $root $entry $node; exit 0 }
      # The task does not get the variables of this window.
      if ($env:TASKPILOT_HOME -and $env:TASKPILOT_HOME -notin @('User', 'Machine' | ForEach-Object { [Environment]::GetEnvironmentVariable('TASKPILOT_HOME', $_) })) {
        throw 'TASKPILOT_HOME is only set in this window. Set it in the Windows environment variables of your account first.'
      }
      Install-Runner $root $entry $node $user
      exit 0
    }

    $other = Get-OtherRoot $root (Get-ScheduledTask -TaskName $RunnerTask -ErrorAction SilentlyContinue)
    if ($Remove -and $other) { Write-Host "[dry run] $(Get-OtherRootMessage $other)"; exit 0 }
    foreach ($r in @($other, $root | Where-Object { $_ })) {
      Get-Runner $r | ForEach-Object { Write-Host "[dry run] Would stop the running app (pid $($_.Id)) of $r" }
    }
    if ($Remove) {
      Write-Host "[dry run] Would stop and remove task '$RunnerTask'"
      Write-Host "[dry run] Would remove the Start Menu entry $entry"
      exit 0
    }
    $task = New-RunnerTask $root $node $user
    $info = Get-RunnerInfo $root $node
    if ($other) { Write-Host "[dry run] Would replace the Taskpilot that was installed from $other" }
    Write-Host "[dry run] Would stop a running copy of task '$RunnerTask', replace the task and start it"
    Write-Host "[dry run] Would write the Start Menu entry $entry"
    Write-Host "[dry run] It opens http://127.0.0.1:$($info.uiPort)"
    Write-Host "[dry run] The app keeps its files in $($info.home)"
    Write-Host "[dry run] Task '$RunnerTask' for $user - nothing registered"
    $task.Action | Format-List Execute, Arguments, WorkingDirectory
    $task.Trigger | Format-List CimClass, Enabled, UserId
    $task.Trigger[1].Repetition | Format-List Interval
    $task.Settings | Format-List RestartCount, RestartInterval, Priority, StartWhenAvailable, ExecutionTimeLimit
    $task.Principal | Format-List UserId, LogonType, RunLevel
    exit 0
  } catch {
    Write-Host $_.Exception.Message
    exit 1
  }
}

$name = 'Taskpilot Hub'

if ($Remove) {
  if ($DryRun) { Write-Host "[dry run] Would unregister task '$name'"; return }
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop
    Write-Host "Removed task '$name'."
  } else {
    Write-Host "Task '$name' is not registered."
  }
  return
}

if (-not $DryRun) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) { throw 'Run PowerShell as administrator for -Role hub (a task that starts at boot needs it).' }
}

$node = (Get-Command node).Source
# Run node directly (no cmd window that waits for a key), from the project folder.
$action = New-ScheduledTaskAction -Execute $node -Argument 'server\index.js' -WorkingDirectory $root -ErrorAction Stop
$trigger = New-ScheduledTaskTrigger -AtStartup -ErrorAction Stop
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -ErrorAction Stop

if ($DryRun) {
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Password -RunLevel Limited -ErrorAction Stop
  Write-Host "[dry run] Task '$name' for $user (logon type Password) - nothing registered"
  $action | Format-List Execute, Arguments, WorkingDirectory
  $trigger | Format-List CimClass, Enabled, UserId
  $settings | Format-List RestartCount, RestartInterval, StartWhenAvailable, ExecutionTimeLimit
  $principal | Format-List UserId, LogonType, RunLevel
  return
}

# Runs at boot without anyone logged in, so Windows needs the password stored with the task.
$cred = Get-Credential -UserName $user -Message "Windows password for $user (stored by Task Scheduler so the hub can start at boot)"
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings `
  -User $cred.UserName -Password $cred.GetNetworkCredential().Password -RunLevel Limited -Force -ErrorAction Stop | Out-Null
Write-Host "Registered task '$name'. Check it with: Get-ScheduledTask '$name'"
Write-Host "Remove it with: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Role hub -Remove"
