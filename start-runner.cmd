@echo off
rem Start a Taskpilot runner (the part that runs Claude in your repos) on Windows without npm.ps1.
rem First start asks for the hub URL and a pairing code. Double-click or run: start-runner.cmd
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
node runner\index.js %*
pause
