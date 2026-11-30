@echo off
setlocal
cd /d "%~dp0"
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
if not exist node_modules (call npm ci --no-audit --no-fund || exit /b 1)
call npm run build || exit /b 1
if defined CARGO_TARGET_DIR (
  echo Build output: %CARGO_TARGET_DIR%\release
) else (
  echo Build output: %CD%\src-tauri\target\release
)
