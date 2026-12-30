@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call ".\Start.cmd" --manage
set "result=%errorlevel%"
if "%result%"=="0" pause
exit /b %result%
