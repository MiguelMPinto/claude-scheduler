@echo off
setlocal
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
if not defined CLAUDE_SCHEDULER_PORT set "CLAUDE_SCHEDULER_PORT=3000"
set "APP_URL=http://127.0.0.1:%CLAUDE_SCHEDULER_PORT%"

call :is_running
if not errorlevel 1 goto :open_browser

start "Claude Scheduler Server" /min /d "%APP_DIR%" cmd /c "node app.js || pause"

for /l %%I in (1,1,20) do (
  call :is_running
  if not errorlevel 1 goto :open_browser
  ping -n 2 127.0.0.1 >nul
)

echo Claude Scheduler did not start at %APP_URL%.
echo Check the "Claude Scheduler Server" window for the error.
if not defined CLAUDE_SCHEDULER_NO_BROWSER pause
exit /b 1

:open_browser
if not defined CLAUDE_SCHEDULER_NO_BROWSER start "" "%APP_URL%"
exit /b 0

:is_running
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { if ((Invoke-RestMethod -Uri '%APP_URL%/api/health' -TimeoutSec 2).app -eq 'claude-scheduler') { exit 0 } } catch {}; exit 1" >nul 2>nul
exit /b %errorlevel%
