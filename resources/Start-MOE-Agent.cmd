@echo off
setlocal
rem Fallback launcher. MOE Agent.exe (C# wrapper) already clears
rem ELECTRON_RUN_AS_NODE, isolates data dirs and falls back to --no-sandbox.
set "APP_DIR=%~dp0"
set "DATA_DIR=%APP_DIR%data"
if not exist "%DATA_DIR%\temp" mkdir "%DATA_DIR%\temp"
if not exist "%DATA_DIR%\roaming" mkdir "%DATA_DIR%\roaming"
if not exist "%DATA_DIR%\local" mkdir "%DATA_DIR%\local"
if not exist "%DATA_DIR%\userdata" mkdir "%DATA_DIR%\userdata"

set "ELECTRON_RUN_AS_NODE="
set "TEMP=%DATA_DIR%\temp"
set "TMP=%DATA_DIR%\temp"
set "APPDATA=%DATA_DIR%\roaming"
set "LOCALAPPDATA=%DATA_DIR%\local"

start "" "%APP_DIR%MOE Agent.exe" %*
