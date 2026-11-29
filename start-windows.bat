@echo off
setlocal
set "PATH=C:\Users\Didis\AppData\Local\Programs\REA;%PATH%"
cd /d "%~dp0"

:: Start Backend Watchdog (port 5200) silently if not already listening
netstat -ano | findstr ":5200 " | findstr "LISTENING" >nul 2>&1
if errorlevel 1 (
    wscript.exe "%~dp0start-background.vbs"
    timeout /t 2 /nobreak >nul
)

:: Open House Control (production server on 5200) in default browser
start "" "http://localhost:5200/"
