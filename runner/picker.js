'use strict';
// The Windows folder dialog, shown by PowerShell. The start folder travels in the environment, never
// in the script text, so a path with quotes or $ cannot change what runs.
const { execFile } = require('child_process');

const ENV = 'TASKPILOT_PICK_START';
const SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$owner = New-Object System.Windows.Forms.Form",
  "$owner.TopMost = $true",
  "$owner.ShowInTaskbar = $false",
  "$owner.StartPosition = 'CenterScreen'",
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

function create({ command } = {}) {
  let open = false;
  const pick = (startDir) => {
    if (open) return Promise.reject(Object.assign(new Error('The folder dialog is already open'), { status: 409 }));
    const cmd = command || (process.platform === 'win32' ? WINDOWS : null);
    if (!cmd) return Promise.reject(new Error('The folder dialog only works on Windows. Type the path instead.'));
    open = true;
    return new Promise((resolve, reject) => {
      execFile(cmd.file, cmd.args, {
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, [ENV]: String(startDir || '') },
      }, (err, stdout) => {
        open = false;
        if (err) return reject(err);
        resolve(String(stdout).trim() || null);
      });
    });
  };
  return { pick, busy: () => open };
}

module.exports = { create };
