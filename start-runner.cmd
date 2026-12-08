@echo off
rem For troubleshooting: run Taskpilot for this device in a window, to see its messages. Normally
rem install-device.cmd starts it hidden at log-on. start-runner.cmd --pair pairs with a code from the hub.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
node runner\index.js %*
pause
