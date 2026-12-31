@echo off
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%" || exit /b 1

if not exist "%ROOT%\node_modules" (
  echo [W14] Installing root dependencies...
  call npm ci --no-audit --no-fund || exit /b 1
)
if not exist "%ROOT%\yingqin-app\node_modules" (
  echo [W14] Installing yingqin-app dependencies...
  pushd "%ROOT%\yingqin-app" && call npm ci --no-audit --no-fund
  popd || exit /b 1
)

if not exist "%ROOT%\w14-runtime" mkdir "%ROOT%\w14-runtime"

rem Isolated test database only; never touches real family data or the 3290 / 5275 services.
set "DATABASE_PATH=../w14-runtime/database.sqlite"
set "UPLOAD_DIR=../w14-runtime/uploads"
set "MEDIA_BACKUP_DIR=../w14-runtime/media-archive"
set "PORT=5281"
set "YINGQIN_SELF_REGISTRATION_ENABLED=1"
set "INITIAL_INVITATION_CODE=W14LOCAL%RANDOM%%RANDOM%"
for /f "delims=" %%S in ('node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"') do set "JWT_SECRET=%%S"
for /f "delims=" %%P in ('node -e "console.log(require('crypto').randomBytes(24).toString('base64'))"') do set "ADMIN_PASSWORD=%%P"

echo [W14] Starting API on 127.0.0.1:5281 ...
start "FamilyVault W14 API (5281)" /D "%ROOT%\server" cmd /k "node src\app.js"
echo [W14] Starting Muse M13 + W13.1 integrated app on 127.0.0.1:5280 ...
start "FamilyVault W14 Web (5280)" /D "%ROOT%\yingqin-app" cmd /k "npm run dev"
echo.
echo [W14] Open http://127.0.0.1:5280/  (stop with scripts\w14-stop.bat)
endlocal
