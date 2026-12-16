@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js 22 LTS from https://nodejs.org then run this again. & pause & exit /b 1)
echo Installing packages (first run only)...
for %%d in (backend web demo) do (
  if not exist %%d\node_modules\.package-lock.json (
    pushd %%d
    call npm install --no-audit --no-fund || (popd & echo Install failed & pause & exit /b 1)
    popd
  )
)
set LAN=1
node demo\start.mjs
pause
