@echo off
cd /d %~dp0
if not exist node_modules npm install
echo Yingqin M12: http://127.0.0.1:5275/
npm run dev
pause
