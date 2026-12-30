@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Please install Node 24 LTS and reopen this window.
  pause
  exit /b 1
)
node "%~dp0scripts\w10-experience.mjs" start %*
echo.
echo If you need the local demo login details, open .w10-experience\START-INFO.txt
endlocal
