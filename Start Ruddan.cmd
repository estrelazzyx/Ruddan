@echo off
setlocal
pushd "%~dp0" || exit /b 1
where npm.cmd >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 with npm from https://nodejs.org/ and start Ruddan again.
  pause
  exit /b 1
)
call npm.cmd start -- --open
set "exitcode=%errorlevel%"
popd
if not "%exitcode%"=="0" pause
exit /b %exitcode%
