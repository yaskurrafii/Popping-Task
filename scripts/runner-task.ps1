<#
.SYNOPSIS
  Installs and removes the log-on task and the Start Menu entry of the device app. Defines functions for
  install-autostart.ps1; does nothing when run alone.
#>
. (Join-Path $PSScriptRoot 'runner-process.ps1')

# One task per Windows user, whichever copy of the project installed it.
$RunnerTask = 'Taskpilot Runner'

function Get-InstallCommand([string]$Root, [string]$Arguments) {
  "powershell -ExecutionPolicy Bypass -File `"$Root\scripts\install-autostart.ps1`" $Arguments"
}

# runner\home.js decides where the app keeps its files: {home, uiPort}. Without node (-Remove must work
# after Node.js was uninstalled) the same is worked out here.
# $OldRoot: the project folder of the install that will be replaced. Its settings (its port) will be taken over.
function Get-RunnerInfo([string]$Root, [string]$Node, [string]$OldRoot = '') {
  if (-not $Node) {
    $folder = if ($env:TASKPILOT_HOME) { $env:TASKPILOT_HOME } else { "$env:LOCALAPPDATA\Taskpilot" }
    $port = 4320
    try { $port = [int](Get-Content -LiteralPath "$folder\config.json" -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json).uiPort } catch { } # none, or damaged
    if (-not $port) { $port = 4320 }
    return [pscustomobject]@{ home = $folder; uiPort = $port }
  }
  $json = if ($OldRoot) { & $Node "$Root\runner\home.js" --old "$OldRoot\runner" } else { & $Node "$Root\runner\home.js" }
  if ($LASTEXITCODE -ne 0) { throw 'Could not read the settings of Taskpilot. See the message above.' }
  ConvertFrom-Json "$json"
}

function New-RunnerTask([string]$Root, [string]$Node, [string]$User) {
  @{
    # conhost --headless gives node a console without a window.
    Action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
      -Argument "--headless `"$Node`" runner\index.js --background" -WorkingDirectory $Root -ErrorAction Stop
    # conhost does not pass on node's exit code, so Task Scheduler never sees a crash. Instead the task is
    # started every 5 minutes, which does nothing while it is still running (MultipleInstances IgnoreNew).
    Trigger = @(
      (New-ScheduledTaskTrigger -AtLogOn -User $User -ErrorAction Stop),
      (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5) -ErrorAction Stop)
    )
    # Priority 5 is that of a normal program; the default 7 also slows down the agents.
    Settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -Priority 5 `
      -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -ErrorAction Stop
    Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited -ErrorAction Stop
  }
}

# The project folder a task runs in, '' when unknown.
function Get-TaskRoot($Task) {
  $folder = if ($Task) { [string]@($Task.Actions)[0].WorkingDirectory } else { '' }
  if ($folder) { [IO.Path]::GetFullPath($folder).TrimEnd('\') } else { '' }
}

# The project folder of the installed task when it is not $Root, else ''.
function Get-OtherRoot([string]$Root, $Task) {
  $folder = Get-TaskRoot $Task
  if ($folder -and $folder -ne [IO.Path]::GetFullPath($Root).TrimEnd('\')) { $folder } else { '' }
}

# The message of a failed change to the task. $Root: the folder that the task belongs to.
function Get-TaskError($ErrorRecord, [string]$Root) {
  $text = $ErrorRecord.Exception.Message.Trim()
  if ($ErrorRecord.CategoryInfo.Category -eq 'PermissionDenied' -or $ErrorRecord.FullyQualifiedErrorId -match '0x80070005') {
    # Its folder may be gone. Then nothing of it can still run, and removing the task is enough.
    $command = if (Test-Path -LiteralPath "$Root\scripts\install-autostart.ps1") { Get-InstallCommand $Root '-Role runner -Remove' }
      else { "Unregister-ScheduledTask -TaskName '$RunnerTask' -Confirm:`$false" }
    $text += "`nTaskpilot may have been installed from an administrator window. Open PowerShell as administrator, run this once, then try again:`n  $command"
  }
  $text
}

function Write-StartMenuEntry([string]$Entry, [string]$Url) {
  [IO.File]::WriteAllText($Entry, "[InternetShortcut]`r`nURL=$Url`r`n")
}

# Replaces the installed app, if any, and starts this one. Everything that can fail early happens before
# the running app is stopped. If a later step fails, the app that was installed before is brought back.
function Install-Runner([string]$Root, [string]$Entry, [string]$Node, [string]$User) {
  $new = New-RunnerTask $Root $Node $User
  $old = Get-ScheduledTask -TaskName $RunnerTask -ErrorAction SilentlyContinue
  $oldXml = if ($old) { Export-ScheduledTask -TaskName $RunnerTask -ErrorAction Stop }
  $oldRoot = Get-TaskRoot $old
  $other = Get-OtherRoot $Root $old
  $info = Get-RunnerInfo $Root $Node $other
  if ($other) { Write-Host "This replaces the Taskpilot that was installed from $other" }

  # Disabled, so that it cannot start before the old app has stopped.
  $new.Settings.Enabled = $false
  try {
    Register-ScheduledTask -TaskName $RunnerTask -Action $new.Action -Trigger $new.Trigger -Settings $new.Settings -Principal $new.Principal -Force -ErrorAction Stop | Out-Null
  } catch {
    $taskRoot = if ($oldRoot) { $oldRoot } else { $Root }
    throw "Nothing was changed. $(Get-TaskError $_ $taskRoot)"
  }

  $roots = @($other, $Root | Where-Object { $_ })
  $movedFromOther = $false
  $problem = $null
  try {
    foreach ($r in $roots) { Stop-Runner $r }
    Stop-ScheduledTask -TaskName $RunnerTask -ErrorAction SilentlyContinue
    $problem = Get-RunnerProblem (@($info.home) + @($roots | ForEach-Object { "$_\runner" })) $info.uiPort
    if ($problem) { throw $problem }
    # Files of an earlier version, which kept them in its project folder.
    foreach ($r in $roots) {
      & $Node "$Root\runner\home.js" --move "$r\runner"
      if ($LASTEXITCODE -ne 0) { throw "Could not move the files of Taskpilot out of $r\runner. See the message above." }
      if ($r -eq $other) { $movedFromOther = $true }
    }
    $info = Get-RunnerInfo $Root $Node
    Enable-ScheduledTask -TaskName $RunnerTask -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName $RunnerTask -ErrorAction Stop
  } catch {
    $why = $_.Exception.Message.Trim()
    $back = $false
    # Not once the files were moved away from another folder: its version may not find them.
    if ($old -and "$($old.State)" -ne 'Disabled' -and -not $movedFromOther -and (Test-Path -LiteralPath "$oldRoot\runner\index.js")) {
      try {
        Register-ScheduledTask -TaskName $RunnerTask -Xml $oldXml -Force -ErrorAction Stop | Out-Null
        Start-ScheduledTask -TaskName $RunnerTask -ErrorAction Stop
        $back = $true
      } catch { } # reported below
    }
    if ($back) { throw "$why`nThe update was undone, and the Taskpilot that was installed before was started again." }
    # At least it starts at the next log-on.
    Enable-ScheduledTask -TaskName $RunnerTask -ErrorAction SilentlyContinue | Out-Null
    $state = if ($problem) { 'Taskpilot was not started.' } else { 'Taskpilot is stopped now.' }
    throw "$why`n$state Double-click install-device.cmd to try again, or start-runner.cmd to run it in a window. Both are in $Root"
  }

  $url = "http://127.0.0.1:$($info.uiPort)"
  try { Write-StartMenuEntry $Entry $url } catch {
    Write-Host "Could not write the Start Menu entry ($($_.Exception.Message)). Taskpilot still runs: open $url in your browser."
  }
  Write-Host "Installed the task '$RunnerTask'. Remove it with:"
  Write-Host "  $(Get-InstallCommand $Root '-Role runner -Remove')"
}

function Get-OtherRootMessage([string]$Other) {
  $text = "Taskpilot on this PC was installed from $Other, so nothing was changed."
  if (Test-Path -LiteralPath "$Other\scripts\install-autostart.ps1") { "$text To remove it, run:`n  $(Get-InstallCommand $Other '-Role runner -Remove')" }
  else { "$text That folder is gone. To remove Taskpilot, first run install-device.cmd here, then this again." }
}

function Remove-Runner([string]$Root, [string]$Entry, [string]$Node) {
  $task = Get-ScheduledTask -TaskName $RunnerTask -ErrorAction SilentlyContinue
  $other = Get-OtherRoot $Root $task
  if ($other) { throw (Get-OtherRootMessage $other) }
  # First, so that the task does not start the app again.
  if ($task) {
    try { Disable-ScheduledTask -TaskName $RunnerTask -ErrorAction Stop | Out-Null } catch { throw "Nothing was changed. $(Get-TaskError $_ $Root)" }
  }
  Stop-Runner $Root
  if ($task) {
    Stop-ScheduledTask -TaskName $RunnerTask -ErrorAction SilentlyContinue
    try { Unregister-ScheduledTask -TaskName $RunnerTask -Confirm:$false -ErrorAction Stop } catch {
      throw "Taskpilot is stopped and does not start any more, but its task could not be removed. $(Get-TaskError $_ $Root)"
    }
    Write-Host "Removed the task '$RunnerTask'."
  } else {
    Write-Host "The task '$RunnerTask' is not installed."
  }
  if (Test-Path -LiteralPath $Entry) {
    Remove-Item -LiteralPath $Entry -ErrorAction Stop
    Write-Host "Removed the Start Menu entry 'Taskpilot'."
  }
  $info = Get-RunnerInfo $Root $Node
  $problem = Get-RunnerProblem @($info.home, "$Root\runner") $info.uiPort
  if ($problem) { throw "Taskpilot may still be running. $problem" }
  Write-Host "Taskpilot is stopped. Its settings and tasks stay in $($info.home)"
}
