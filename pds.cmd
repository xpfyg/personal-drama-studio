@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
if exist "%SCRIPT_DIR%backend\dist\entry\pds.mjs" (
  where node >nul 2>nul
  if %ERRORLEVEL%==0 (
    node "%SCRIPT_DIR%backend\dist\entry\pds.mjs" %*
    exit /b %ERRORLEVEL%
  )
)
if exist "%SCRIPT_DIR%backend\node_modules\.bin\tsx.cmd" (
  call "%SCRIPT_DIR%backend\node_modules\.bin\tsx.cmd" "%SCRIPT_DIR%backend\src\cli\pds.ts" %*
  exit /b %ERRORLEVEL%
)
echo Tuotu Drama CLI requires Node.js (^>=20^). Or install Tuotu Drama Studio desktop app and use "%USERPROFILE%\.tuotu-drama\bin\pds.cmd". 1>&2
exit /b 1
