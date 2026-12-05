@echo off
rem Start Taskpilot on Windows without going through npm.ps1
rem (works even when PowerShell blocks scripts). Double-click or run: start.cmd
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
node server\index.js
pause
