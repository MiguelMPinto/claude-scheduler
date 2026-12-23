@echo off
setlocal
if "%~1"=="--server" goto :server
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
if not defined CLAUDE_SCHEDULER_PORT set "CLAUDE_SCHEDULER_PORT=3000"
set "APP_URL=http://127.0.0.1:%CLAUDE_SCHEDULER_PORT%"
rem The server window writes its exit code here, so that this window does not wait for nothing.
set "EXIT_FILE=%TEMP%\claude-scheduler-%RANDOM%%RANDOM%.txt"

call :is_running
if not errorlevel 1 goto :open_browser

if not exist "%APP_DIR%\node_modules\express\" goto :failed

start "Claude Scheduler Server" /min /d "%APP_DIR%" cmd /c ".\%~nx0 --server"

for /l %%I in (1,1,20) do (
  call :is_running
  if not errorlevel 1 goto :open_browser
  if exist "%EXIT_FILE%" goto :failed
  ping -n 2 127.0.0.1 >nul
)

:failed
rem Another launcher may have started the server meanwhile.
call :is_running
if not errorlevel 1 goto :open_browser
set "SERVER_EXIT="
if exist "%EXIT_FILE%" set /p SERVER_EXIT=<"%EXIT_FILE%"
del "%EXIT_FILE%" 2>nul
set "REASON=Check the 'Claude Scheduler Server' window in the taskbar for the error."
if "%SERVER_EXIT%"=="3" set "REASON=Port %CLAUDE_SCHEDULER_PORT% is being used by another program. Close it and try again."
if "%SERVER_EXIT%"=="9009" set "REASON=Node.js was not found. Install it and try again."
if not exist "%APP_DIR%\node_modules\express\" set "REASON=Its packages are missing. Run "npm install" in its folder and try again."
set "REASON=Claude Scheduler did not start. %REASON%"
echo %REASON%
rem The shortcut runs this window minimized, so the error needs a message box on top of the others.
if not defined CLAUDE_SCHEDULER_NO_BROWSER powershell -NoProfile -ExecutionPolicy Bypass -Command "$null = (New-Object -ComObject WScript.Shell).Popup($env:REASON, 0, 'Claude Scheduler', 4112)"
exit /b 1

:open_browser
del "%EXIT_FILE%" 2>nul
if not defined CLAUDE_SCHEDULER_NO_BROWSER start "" "%APP_URL%"
exit /b 0

:is_running
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { if ((Invoke-RestMethod -Uri '%APP_URL%/api/health' -TimeoutSec 2).app -eq 'claude-scheduler') { exit 0 } } catch {}; exit 1" >nul 2>nul
exit /b %errorlevel%

:server
node app.js
set "SERVER_EXIT=%errorlevel%"
if "%SERVER_EXIT%"=="0" exit /b 0
>"%EXIT_FILE%" echo %SERVER_EXIT%
rem The launcher explains these two by itself.
if "%SERVER_EXIT%"=="3" exit /b 3
if "%SERVER_EXIT%"=="9009" exit /b 9009
pause
exit /b %SERVER_EXIT%
