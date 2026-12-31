@echo off
echo [W14] Stopping integrated services on ports 5280 and 5281 only...
powershell -NoProfile -Command "foreach ($p in 5280,5281) { Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }"
echo [W14] Stopped. Other services (3290 / 5275) were not touched.
