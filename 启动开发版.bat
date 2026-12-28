@echo off
setlocal EnableDelayedExpansion

rem ============================================================
rem  TuLingJiePing (SnapTool) - dev launcher
rem  ASCII-only script. Auto-detects node / cargo when not on PATH.
rem ============================================================

cd /d "%~dp0"

rem Work directly in the real physical path. Using a SUBST drive made Node/Vite
rem mix virtual and real paths in dep prebundling, loading React twice and
rem crashing React mount ("Invalid hook call" -> blank window). MSVC env below
rem is set manually (no vcvars), so Chinese physical path works directly.
cd /d "%~dp0"

rem ---------- 1) Node.js ----------
set "NODE_DIR="
where node >nul 2>nul
if not errorlevel 1 (
    for /f "delims=" %%i in ('where node') do (
        if not defined NODE_DIR set "NODE_DIR=%%~dpi"
    )
)
if not defined NODE_DIR (
    for /d %%i in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
        if not defined NODE_DIR if exist "%%i\node.exe" set "NODE_DIR=%%i\"
    )
)
if not defined NODE_DIR (
    for /d %%i in ("%ProgramFiles%\nodejs*") do (
        if not defined NODE_DIR if exist "%%i\node.exe" set "NODE_DIR=%%i\"
    )
)
if not defined NODE_DIR (
    for /d %%i in ("%ProgramFiles(x86)%\nodejs*") do (
        if not defined NODE_DIR if exist "%%i\node.exe" set "NODE_DIR=%%i\"
    )
)
if not defined NODE_DIR (
    for /d %%i in ("%LOCALAPPDATA%\Programs\nodejs*") do (
        if not defined NODE_DIR if exist "%%i\node.exe" set "NODE_DIR=%%i\"
    )
)
if not defined NODE_DIR (
    echo [ERROR] Node.js not found.
    echo         Install Node.js 20+, or add its folder to PATH.
    pause
    exit /b 1
)
set "PATH=!NODE_DIR!;!PATH!"
echo [1/4] Node.js: !NODE_DIR!

rem ---------- 2) Rust ----------
set "CARGO_DIR="
where cargo >nul 2>nul
if not errorlevel 1 (
    for /f "delims=" %%i in ('where cargo') do (
        if not defined CARGO_DIR set "CARGO_DIR=%%~dpi"
    )
)
if not defined CARGO_DIR if exist "%USERPROFILE%\.cargo\bin\cargo.exe" set "CARGO_DIR=%USERPROFILE%\.cargo\bin\"
if not defined CARGO_DIR (
    echo [ERROR] Rust/cargo not found.
    echo         Install Rust ^(https://rustup.rs^) and retry.
    pause
    exit /b 1
)
set "PATH=!CARGO_DIR!;!PATH!"
echo [2/4] Rust: !CARGO_DIR!

rem ---------- 3) MSVC linker (manual env, avoid vcvars Chinese-path bug) ----------
set "VS_VER=14.44.35207"
set "WIN_SDK_VER=10.0.22621.0"
set "VS_ROOT=C://Program Files\Microsoft Visual Studio\2022\Community"
if not exist "!VS_ROOT!\VC\Tools\MSVC\!VS_VER!\bin\Hostx64\x64\cl.exe" (
    set "VS_ROOT=C://Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"
)
if not exist "!VS_ROOT!\VC\Tools\MSVC\!VS_VER!\bin\Hostx64\x64\cl.exe" (
    for /d %%i in ("!VS_ROOT!\VC\Tools\MSVC\14.*") do set "VS_VER=%%~nxi"
)
if exist "!VS_ROOT!\VC\Tools\MSVC\!VS_VER!\bin\Hostx64\x64\cl.exe" (
    set "PATH=!VS_ROOT!\VC\Tools\MSVC\!VS_VER!\bin\Hostx64\x64;!PATH!"
    set "INCLUDE=!VS_ROOT!\VC\Tools\MSVC\!VS_VER!\include;C://Program Files (x86)\Windows Kits\10\Include\!WIN_SDK_VER!\ucrt;C://Program Files (x86)\Windows Kits\10\Include\!WIN_SDK_VER!\um;C://Program Files (x86)\Windows Kits\10\Include\!WIN_SDK_VER!\shared"
    set "LIB=!VS_ROOT!\VC\Tools\MSVC\!VS_VER!\lib\x64;C://Program Files (x86)\Windows Kits\10\Lib\!WIN_SDK_VER!\ucrt\x64;C://Program Files (x86)\Windows Kits\10\Lib\!WIN_SDK_VER!\um\x64"
    set "PATH=C://Program Files (x86)\Windows Kits\10\bin\!WIN_SDK_VER!\x64;!PATH!"
    echo [3/4] MSVC configured: !VS_VER! ^(manual env, no vcvars^)
) else (
    echo [3/4] MSVC not found at expected paths ^(build may fail^)
)

rem ---------- stop stale snaptool instances from previous dev runs ----------
rem A leftover tray snaptool.exe holds the EBWebView profile lock and Alt+A,
rem causing a new launch to show an empty native window frame or dead overlay.
tasklist /FI "IMAGENAME eq snaptool.exe" 2>nul | findstr /I /C:"snaptool.exe" >nul 2>nul
if not errorlevel 1 (
    echo [INFO] Stopping previous snaptool.exe dev instances...
    taskkill /F /IM snaptool.exe >nul 2>nul
    timeout /t 1 /nobreak >nul
)

rem ---------- free port 1420 if a stale dev server holds it ----------
set "PORT_BUSY="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr ":1420 "') do set "PORT_BUSY=%%p"
if defined PORT_BUSY (
    echo [WARN] Port 1420 is in use by PID !PORT_BUSY! ^(stale dev server^). Stopping it...
    taskkill /F /PID !PORT_BUSY! >nul 2>nul
    timeout /t 1 /nobreak >nul
)
rem Wait boundedly until 1420 can truly be bound (vite uses strictPort)
set "PORT_WAIT=0"
:wait_port
if !PORT_WAIT! GEQ 10 goto port_ready
netstat -ano 2>nul | findstr /C:"127.0.0.1:1420" | findstr "LISTENING" >nul 2>nul
if errorlevel 1 goto port_ready
timeout /t 1 /nobreak >nul
set /a PORT_WAIT+=1
goto wait_port
:port_ready

rem ---------- 4) deps + dev ----------
if not exist "node_modules" (
    echo [4/4] Installing frontend dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
)

echo.
echo ============================================================
echo  Starting Tauri dev mode ...
echo  First compile may take several minutes.
echo ============================================================
echo.
call npm run tauri dev
if errorlevel 1 (
    echo.
    echo [ERROR] tauri dev failed with code %errorlevel%.
    pause
    exit /b 1
)

endlocal
