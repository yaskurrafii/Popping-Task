@echo off
rem Start the Taskpilot hub (web UI + API) on Windows without going through npm.ps1
rem (works even when PowerShell blocks scripts). Double-click or run: start-hub.cmd
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
node server\index.js
pause
