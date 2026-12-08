<#
.SYNOPSIS
  Finds and stops the Taskpilot runner of one project folder, also one of an earlier version or in a
  start-runner.cmd window. Defines functions for runner-task.ps1; does nothing when run alone.
  -Interrupt is for Stop-Runner itself.
#>
param([int]$Interrupt)

if (-not ('Taskpilot.Native' -as [type])) {
  Add-Type -Namespace Taskpilot -Name Native -MemberDefinition @'
[DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr[] info, int size, IntPtr returned);
[DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, IntPtr read);
[DllImport("kernel32.dll")] static extern bool FreeConsole();
[DllImport("kernel32.dll")] static extern bool AttachConsole(int pid);
[DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(int kind, int group);

static byte[] Read(IntPtr process, long address, int size) {
  byte[] buffer = new byte[size];
  return ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), IntPtr.Zero) ? buffer : null;
}

// The current folder of a process, which Windows only keeps in the memory of that process
// (PEB -> ProcessParameters -> CurrentDirectory, 64-bit layout). null when it cannot be read.
public static string Folder(IntPtr process) {
  if (IntPtr.Size != 8) return null;
  IntPtr[] info = new IntPtr[6];
  if (NtQueryInformationProcess(process, 0, info, 48, IntPtr.Zero) != 0) return null;
  byte[] parameters = Read(process, info[1].ToInt64() + 0x20, 8);
  if (parameters == null) return null;
  byte[] name = Read(process, BitConverter.ToInt64(parameters, 0) + 0x38, 16);
  if (name == null) return null;
  byte[] text = Read(process, BitConverter.ToInt64(name, 8), BitConverter.ToUInt16(name, 0));
  return text == null ? null : System.Text.Encoding.Unicode.GetString(text);
}

// Ctrl+C in the console of another process. The caller loses its own console.
public static bool CtrlC(int pid) {
  FreeConsole();
  if (!AttachConsole(pid)) return false;
  SetConsoleCtrlHandler(IntPtr.Zero, true);
  return GenerateConsoleCtrlEvent(0, 0);
}
'@
}

if ($Interrupt) { exit [int](-not [Taskpilot.Native]::CtrlC($Interrupt)) }

# The node processes that run <Root>\runner\index.js. The command line usually has a relative path, so
# the folder of the process decides. The returned objects hold a handle: the pid cannot be reused.
function Get-Runner([string]$Root) {
  $wanted = [IO.Path]::GetFullPath((Join-Path $Root 'runner\index.js'))
  foreach ($id in (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'").ProcessId) {
    try {
      $process = [Diagnostics.Process]::GetProcessById($id)
      $folder = [Taskpilot.Native]::Folder($process.Handle)
      $line = (Get-CimInstance Win32_Process -Filter "ProcessId = $id").CommandLine
      if (-not $folder -or $line -notmatch '^\s*(?:"[^"]*"|\S+)\s+(?:"([^"]+)"|(\S+))') { continue }
      $script = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
      if ([IO.Path]::GetFullPath([IO.Path]::Combine($folder, $script)) -eq $wanted) { $process }
    } catch { } # ended meanwhile, or belongs to another user
  }
}

function Get-Descendant([int]$Id) {
  $all = Get-CimInstance Win32_Process
  $parents = @($all | Where-Object { $_.ProcessId -eq $Id })
  while ($parents) {
    # A child is younger than its parent; otherwise the parent's pid was used before.
    $parents = @(foreach ($p in $parents) { $all | Where-Object { $_.ParentProcessId -eq $p.ProcessId -and $_.ProcessId -ne $p.ProcessId -and $_.CreationDate -ge $p.CreationDate } })
    $parents
  }
}

# Ctrl+C lets the runner end its agents and keep their tasks, which the next start resumes.
function Stop-Runner([string]$Root, [int]$WaitSeconds = 30) {
  foreach ($process in @(Get-Runner $Root)) {
    Write-Host "Stopping Taskpilot (pid $($process.Id)), this can take up to $WaitSeconds seconds..."
    # In a process of its own, because it gives up its console.
    $helper = Start-Process powershell.exe -WindowStyle Hidden -PassThru -Wait -ArgumentList `
      "-NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\runner-process.ps1`" -Interrupt $($process.Id)"
    if ($helper.ExitCode -ne 0 -or -not $process.WaitForExit($WaitSeconds * 1000)) {
      Write-Host 'It did not stop by itself, ending it.'
      # The runner first: if it saw its agents end, it would mark their tasks as failed.
      $children = @(Get-Descendant $process.Id)
      if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() }
      foreach ($child in $children) { Stop-Process -Id $child.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    Write-Host "Stopped Taskpilot (pid $($process.Id)). If it had a window, you can close that now."
  }
}

# What Stop-Runner could not recognise and still uses the files or the port of the app, for example a
# runner that was started as administrator. Nothing when all is stopped. $Folders: those with a data folder.
function Get-RunnerProblem([string[]]$Folders, [int]$Port) {
  foreach ($folder in $Folders) {
    $lock = Get-Item -LiteralPath "$folder\data\runner.lock" -ErrorAction SilentlyContinue
    if (-not $lock) { continue }
    $id = 0
    $null = [int]::TryParse([IO.File]::ReadAllText($lock.FullName), [ref]$id)
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $id and Name = 'node.exe'"
    # Started after the lock was written: only the pid is the same.
    if ($owner -and $owner.CreationDate -le $lock.LastWriteTime) { return "Another Taskpilot runner is still running (pid $id). Close it, then try again." }
  }
  $listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $name = (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    return "Port $Port is used by $name (pid $($listener.OwningProcess)). Close it, or set another uiPort in config.json, then try again."
  }
}
