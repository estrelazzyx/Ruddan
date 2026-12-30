@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>24||a===24&&b>=2?0:1)" 2>nul
if errorlevel 1 (
  echo Install Node.js 24.2 or later, then start the receiver again.
  pause
  exit /b 1
)
node ".\ruddan-receiver.mjs" %*
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
