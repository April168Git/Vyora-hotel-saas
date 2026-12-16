@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js 22 LTS from https://nodejs.org then run this again. & pause & exit /b 1)
set "CF=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
if not exist "%CF%" set "CF=%ProgramFiles%\cloudflared\cloudflared.exe"
where cloudflared >nul 2>nul && set "CF=cloudflared"
if not "%CF%"=="cloudflared" if not exist "%CF%" (
  echo Installing cloudflared for the public link ^(first time only^)...
  winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
  set "CF=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
  if not exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CF=%ProgramFiles%\cloudflared\cloudflared.exe"
)
set "CLOUDFLARED=%CF%"
set SHARE=1
echo Installing packages (first run only)...
for %%d in (backend web demo) do (
  if not exist %%d\node_modules\.package-lock.json (
    pushd %%d
    call npm install --no-audit --no-fund || (popd & echo Install failed & pause & exit /b 1)
    popd
  )
)
node demo\start.mjs
pause
