@echo off
setlocal
title HozorPlus Server
cd /d "%~dp0"

if not exist ".next\standalone\server.js" (
    echo [ERROR] The application is not installed yet.
    echo         Run INSTALL.bat first.
    pause
    exit /b 1
)
if not exist ".env" (
    echo [ERROR] .env not found. Run INSTALL.bat first.
    pause
    exit /b 1
)

REM v1.11.0 (offline build): prefer the BUNDLED runtime when it exists (the
REM offline installer ships runtime\node.exe) — source/online installs have
REM no runtime\ dir and keep using the system Node.js, exactly as before.
set "NODE_EXE=node"
if exist "runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"

"%NODE_EXE%" scripts\start-windows.js
echo.
echo HozorPlus stopped.
pause
