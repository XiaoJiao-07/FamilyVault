@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
node "%~dp0scripts\w10-experience.mjs" stop %*
endlocal
