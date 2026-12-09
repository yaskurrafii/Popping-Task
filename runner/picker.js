'use strict';
// The Windows folder dialog, shown by PowerShell. The start folder travels in the environment, never
// in the script text, so a path with quotes or $ cannot change what runs.
const { execFile } = require('child_process');

const ENV = 'TASKPILOT_PICK_START';
const SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$owner = New-Object System.Windows.Forms.Form",
  "$owner.TopMost = $true",
  "$owner.ShowInTaskbar = $false",
  "$owner.FormBorderStyle = 'None'",
  "$owner.Opacity = 0",
  "$owner.Size = New-Object System.Drawing.Size(1, 1)",
  "$owner.StartPosition = 'Manual'",
  "$owner.Location = New-Object System.Drawing.Point(0, 0)",
  "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$dialog.ShowNewFolderButton = $true",
  "$start = $env:" + ENV,
  "if ($start) { $dialog.SelectedPath = $start }",
  "$owner.Show()",
  "$owner.Activate()",
  "if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }",
  "$owner.Dispose()",
].join('; ');

const WINDOWS = { file: 'powershell.exe', args: ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT] };

const failure = (status, message) => Object.assign(new Error(message), { status });

// Why the dialog did not open, in one line: the first line PowerShell wrote to stderr, else the exit code.
// Never execFile's own message: it repeats the whole command line.
function reason(cmd, err, stderr) {
  const first = String(stderr || '').trim().split(/\r?\n/)[0].trim();
  if (first) return first;
  if (err.code === 'ENOENT') return cmd.file + ' was not found';
  if (typeof err.code === 'number') return 'exit code ' + err.code;
  if (err.signal) return 'stopped by ' + err.signal;
  return err.code || 'it did not start';
}

function create({ command } = {}) {
  let open = false;
  const cmd = command || (process.platform === 'win32' ? WINDOWS : null);
  const pick = (startDir) => {
    if (open) return Promise.reject(failure(409, 'The folder dialog is already open'));
    if (!cmd) return Promise.reject(failure(400, 'The folder dialog only works on Windows. Type the path instead.'));
    open = true;
    return new Promise((resolve, reject) => {
      try {
        execFile(cmd.file, cmd.args, {
          windowsHide: true,
          encoding: 'utf8',
          env: { ...process.env, [ENV]: String(startDir || '') },
        }, (err, stdout, stderr) => {
          open = false;
          if (err) return reject(failure(500, 'The folder dialog could not open: ' + reason(cmd, err, stderr)));
          resolve(String(stdout).trim() || null);
        });
      } catch (e) {
        open = false;
        reject(failure(500, 'The folder dialog could not open: ' + e.message.split(/\r?\n/)[0]));
      }
    });
  };
  // available: whether this device can show the dialog at all (the page offers "Choose…" only then).
  return { pick, busy: () => open, available: () => !!cmd };
}

module.exports = { create };
