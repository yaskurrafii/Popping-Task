@echo off
rem Start the Taskpilot hub in Docker (api + web containers) and open it in the browser.
rem Double-click, or run: start-docker.cmd
setlocal
cd /d "%~dp0"

where docker >nul 2>nul
if errorlevel 1 (
  echo Docker is not installed. Install Docker Desktop: https://www.docker.com/products/docker-desktop/
  pause
  exit /b 1
)

if not exist ".env" (
  echo Missing .env. Copy .env.example to .env and set HUB_PASSWORD first.
  pause
  exit /b 1
)

docker info >nul 2>nul
if not errorlevel 1 goto ready
echo Starting Docker Desktop...
if exist "%ProgramFiles%\Docker\Docker\Docker Desktop.exe" start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
set /a tries=0
:wait
timeout /t 3 /nobreak >nul
docker info >nul 2>nul
if not errorlevel 1 goto ready
set /a tries+=1
if %tries% lss 60 goto wait
echo Docker Desktop did not start within 3 minutes. Open it once by hand, then run this again.
pause
exit /b 1

:ready
docker compose up -d --build
if errorlevel 1 (
  echo docker compose failed. See the messages above.
  pause
  exit /b 1
)

docker compose ps
echo.
echo Taskpilot is running at http://localhost:4321
start "" http://localhost:4321
endlocal
