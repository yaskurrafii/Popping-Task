@echo off
rem Install Taskpilot on this PC or laptop: double-click this file once. Taskpilot then starts hidden
rem when you log in, and opens from the Start Menu. Run it again to update or repair the install.
rem install-device.cmd -DryRun only shows what it would do.
setlocal
cd /d "%~dp0"
set "missing="

node -e "const [a, b] = process.versions.node.split('.').map(Number); process.exit(a > 20 || (a === 20 && b >= 3) ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
  echo Node.js 20.3 or newer is missing. Install the LTS version from https://nodejs.org
  set "missing=1"
)
git --version >nul 2>nul
if errorlevel 1 (
  echo Git is missing. Install it from https://git-scm.com/download/win
  set "missing=1"
)
rem The project folder Taskpilot was installed from before: if it has settings, they will be taken over.
set "old="
for /f "delims=" %%r in ('powershell -NoProfile -Command "Get-ScheduledTask 'Taskpilot Runner' -ErrorAction SilentlyContinue | ForEach-Object { $_.Actions[0].WorkingDirectory }"') do set "old=%%r"
rem Started the way the runner starts it: that finds claude.exe, not the claude.cmd of an npm install.
if not defined missing node -e "const c = require('./runner/home').settings('runner', undefined, process.env.old && process.env.old + '/runner').claude; require('child_process').execFileSync(c.bin, [...c.prefixArgs, '--version'], { stdio: 'ignore' })" >nul 2>nul
if not defined missing if errorlevel 1 (
  echo Claude Code is missing. Run this in PowerShell, then run claude once and log in:  irm https://claude.ai/install.ps1 ^| iex
  set "missing=1"
)
if defined missing (
  echo.
  echo Then double-click install-device.cmd again.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Role runner %*
if errorlevel 1 (
  echo.
  echo Taskpilot was not installed. See the message above.
  pause
  exit /b 1
)
if not "%~1"=="" exit /b 0

echo Waiting for Taskpilot to start...
set "url="
for /f "delims=" %%u in ('node -p "'http://127.0.0.1:' + require('./runner/home').settings('runner').uiPort"') do set "url=%%u"
node -e "const end = Date.now() + 20000; (async function ask() { const r = await fetch(process.argv[1] + '/local/status', { signal: AbortSignal.timeout(2000) }).catch(() => null); if (r && r.ok) return; if (Date.now() > end) process.exit(1); setTimeout(ask, 500); })()" "%url%"
if errorlevel 1 (
  echo Taskpilot did not start within 20 seconds. Double-click start-runner.cmd to see why.
  pause
  exit /b 1
)
rem Opens the board, or the setup page when this device is not connected to a hub yet.
start "" "%url%"
echo Taskpilot is running. Open it from the Start Menu: Taskpilot
endlocal
